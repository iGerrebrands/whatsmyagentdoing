'use strict';

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const jobs = new Map();
const MAX_JOBS = 40;
const JOB_TTL = 5 * 60_000;
const ACTIVE_JOBS = new Set(['starting', 'running', 'launched']);

function pruneJobs(now = Date.now()) {
  for (const [id, job] of jobs) {
    if (!ACTIVE_JOBS.has(job.status) && now - job.updatedAt > JOB_TTL) jobs.delete(id);
  }
  while (jobs.size > MAX_JOBS) {
    const finished = [...jobs].find(([, job]) => !ACTIVE_JOBS.has(job.status));
    if (!finished) break;
    jobs.delete(finished[0]);
  }
}

function command(cwd, prompt, sessionId) {
  const args = ['--print'];
  if (sessionId) args.push('--resume', sessionId);
  args.push(prompt);
  if (process.platform !== 'win32') return { file: 'claude', args, options: { cwd, detached: true, stdio: 'ignore' } };

  // Keep prompt and paths in the child environment, not in an interpolated shell command.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Set-Location -LiteralPath $env:WMAD_PROJECT',
    'if ($env:WMAD_SESSION) { & claude --print --resume $env:WMAD_SESSION $env:WMAD_PROMPT }',
    'else { & claude --print $env:WMAD_PROMPT }',
    'exit $LASTEXITCODE',
  ].join('\n');
  return {
    file: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    options: {
      cwd,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: { ...process.env, WMAD_PROJECT: cwd, WMAD_SESSION: sessionId || '', WMAD_PROMPT: prompt },
    },
  };
}

function validateTask({ cwd, prompt, sessionId }) {
  if (typeof cwd !== 'string' || !cwd || !path.isAbsolute(cwd) || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw Object.assign(new Error('Project folder is not available'), { status: 400 });
  }
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8000) {
    throw Object.assign(new Error('Instruction must be between 1 and 8000 characters'), { status: 400 });
  }
  if (sessionId !== null && (typeof sessionId !== 'string' || !/^[\w.:-]{1,200}$/.test(sessionId))) {
    throw Object.assign(new Error('Invalid session ID'), { status: 400 });
  }
}

function createJob() {
  pruneJobs();
  if ([...jobs.values()].filter((job) => ACTIVE_JOBS.has(job.status)).length >= MAX_JOBS) {
    throw Object.assign(new Error('Too many agent tasks are already running'), { status: 429 });
  }
  const id = crypto.randomUUID();
  const job = { id, status: 'starting', error: null, exitCode: null, updatedAt: Date.now() };
  jobs.set(id, job);
  return job;
}

function startClaude({ cwd, prompt, sessionId = null } = {}, spawnProcess = spawn) {
  validateTask({ cwd, prompt, sessionId });
  const job = createJob();
  const spec = command(cwd, prompt.trim(), sessionId);

  return new Promise((resolve, reject) => {
    let spawned = false;
    let child;
    try {
      child = spawnProcess(spec.file, spec.args, spec.options);
    } catch (error) {
      job.status = 'failed';
      job.error = `Could not start Claude Code: ${error.message}`;
      job.updatedAt = Date.now();
      reject(new Error(job.error));
      return;
    }
    child.once('spawn', () => {
      spawned = true;
      job.status = 'running';
      job.updatedAt = Date.now();
      child.unref?.();
      resolve({ id: job.id, status: job.status });
    });
    child.once('error', (error) => {
      job.status = 'failed';
      job.error = `Could not start Claude Code: ${error.code || error.message}`;
      job.updatedAt = Date.now();
      if (!spawned) reject(new Error(job.error));
    });
    child.once('close', (code, signal) => {
      job.status = code === 0 ? 'completed' : 'failed';
      job.exitCode = Number.isInteger(code) ? code : null;
      job.error = job.status === 'failed'
        ? `Claude Code exited${signal ? ` after ${signal}` : ` with status ${code}`}`
        : null;
      job.updatedAt = Date.now();
    });
  });
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function copilotCommand(cwd, prompt, sessionId) {
  const args = [];
  if (sessionId) args.push(`--resume=${sessionId}`);
  args.push(`--interactive=${prompt}`);
  if (process.platform === 'win32') {
    const script = [
      'Set-Location -LiteralPath $env:WMAD_PROJECT',
      'if ($env:WMAD_SESSION) { copilot "--resume=$($env:WMAD_SESSION)" "--interactive=$($env:WMAD_PROMPT)" }',
      'else { copilot "--interactive=$($env:WMAD_PROMPT)" }',
      'exit $LASTEXITCODE',
    ].join('\n');
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const terminalScript = Buffer.from(script, 'utf16le').toString('base64');
    const launcherScript = [
      "$ErrorActionPreference = 'Stop'",
      "Start-Process -FilePath $env:WMAD_POWERSHELL -WindowStyle Normal -ArgumentList @('-NoProfile', '-NoExit', '-EncodedCommand', $env:WMAD_TERMINAL_SCRIPT) -WorkingDirectory $env:WMAD_PROJECT | Out-Null",
    ].join('\n');
    return {
      file: powershell,
      args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(launcherScript, 'utf16le').toString('base64')],
      options: {
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          WMAD_PROJECT: cwd,
          WMAD_SESSION: sessionId || '',
          WMAD_PROMPT: prompt,
          WMAD_POWERSHELL: powershell,
          WMAD_TERMINAL_SCRIPT: terminalScript,
        },
      },
      waitForExit: true,
    };
  }
  if (process.platform === 'darwin') {
    const shellValue = (value) => `"$(printf %s '${Buffer.from(value).toString('base64')}' | base64 -D)"`;
    const command = `cd ${shellValue(cwd)} && copilot ` +
      `${sessionId ? `--resume=${shellValue(sessionId)} ` : ''}--interactive=${shellValue(prompt)}`;
    const appleScript = `tell application "Terminal" to do script "${command.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    return { file: 'osascript', args: ['-e', appleScript], options: { cwd, stdio: ['ignore', 'pipe', 'pipe'] }, waitForExit: true };
  }
  const commonArgs = [...args];
  return {
    candidates: [
      ['x-terminal-emulator', ['-e', 'copilot', ...commonArgs]],
      ['gnome-terminal', ['--', 'copilot', ...commonArgs]],
      ['konsole', ['-e', 'copilot', ...commonArgs]],
      ['xterm', ['-e', 'copilot', ...commonArgs]],
    ],
    options: { cwd, detached: true, stdio: 'ignore' },
  };
}

function startCopilot({ cwd, prompt, sessionId = null } = {}, spawnProcess = spawn) {
  validateTask({ cwd, prompt, sessionId });
  const job = createJob();
  const spec = copilotCommand(cwd, prompt.trim(), sessionId);
  const launch = spec.candidates || [[spec.file, spec.args]];
  let index = 0;
  const tryLaunch = () => new Promise((resolve, reject) => {
    const [file, args] = launch[index++];
    let child;
    try { child = spawnProcess(file, args, spec.options); }
    catch (error) {
      if (error.code === 'ENOENT' && index < launch.length) return resolve(tryLaunch());
      reject(error);
      return;
    }

    let stderr = '';
    child.stderr?.on('data', (chunk) => { if (stderr.length < 2000) stderr += chunk.toString(); });
    let spawned = false;
    child.once('error', (error) => {
      if (error.code === 'ENOENT' && index < launch.length) resolve(tryLaunch());
      else if (!spawned) reject(error);
    });
    child.once('spawn', () => {
      spawned = true;
      if (spec.waitForExit) return;
      job.status = 'launched';
      job.updatedAt = Date.now();
      child.unref?.();
      resolve();
    });
    if (spec.waitForExit) child.once('close', (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || `Terminal launcher exited with status ${code}`));
        return;
      }
      job.status = 'launched';
      job.updatedAt = Date.now();
      resolve();
    });
  }).then(() => {
    if (job.status === 'starting') {
      job.status = 'launched';
      job.updatedAt = Date.now();
    }
    return { id: job.id, status: job.status };
  }).catch((error) => {
    job.status = 'failed';
    job.error = `Could not open Copilot in a terminal: ${error.message}`;
    job.updatedAt = Date.now();
    throw Object.assign(new Error(job.error), { status: error.status || 503 });
  });
  return tryLaunch();
}

function getJob(id) {
  pruneJobs();
  const job = jobs.get(id);
  if (!job) return null;
  const { updatedAt, ...publicJob } = job;
  return publicJob;
}

module.exports = { startClaude, startCopilot, getJob, command, copilotCommand };
