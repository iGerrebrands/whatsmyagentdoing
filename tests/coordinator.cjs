'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createServer } = require('../src/server');
const coordinator = require('../src/coordinator');

test('Claude task launches use an argument vector and report process completion', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wmad-coordinator-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  let call, child;
  const launched = await coordinator.startClaude({ cwd, prompt: 'Keep this context', sessionId: 'session-123' }, (file, args, options) => {
    call = { file, args, options };
    child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
  if (process.platform === 'win32') {
    assert.match(call.file, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
    assert.deepEqual(call.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-EncodedCommand']);
    const script = Buffer.from(call.args[3], 'base64').toString('utf16le');
    assert.match(script, /\$env:WMAD_PROMPT/);
    assert.equal(script.includes('Keep this context'), false, 'the prompt is passed through the environment, not shell code');
    assert.equal(call.options.env.WMAD_PROMPT, 'Keep this context');
  } else {
    assert.equal(call.file, 'claude');
    assert.deepEqual(call.args, ['--print', '--resume', 'session-123', 'Keep this context']);
  }
  assert.equal(call.options.cwd, cwd);
  assert.equal(call.options.detached, true);
  assert.equal(call.options.stdio, 'ignore');
  assert.deepEqual(launched, { id: launched.id, status: 'running' });
  assert.equal(coordinator.getJob(launched.id).status, 'running');
  child.emit('close', 0, null);
  assert.deepEqual(coordinator.getJob(launched.id), { id: launched.id, status: 'completed', error: null, exitCode: 0 });

  const failedLaunch = coordinator.startClaude({ cwd, prompt: 'x' }, () => {
    const failed = new EventEmitter();
    queueMicrotask(() => failed.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' })));
    return failed;
  });
  await assert.rejects(failedLaunch, /Could not start Claude Code: ENOENT/);

  let failedChild;
  const run = await coordinator.startClaude({ cwd, prompt: 'x' }, () => {
    failedChild = new EventEmitter();
    failedChild.unref = () => {};
    queueMicrotask(() => failedChild.emit('spawn'));
    return failedChild;
  });
  failedChild.emit('close', 1, null);
  assert.deepEqual(coordinator.getJob(run.id), {
    id: run.id, status: 'failed', error: 'Claude Code exited with status 1', exitCode: 1,
  });
});

test('Copilot launches in a visible interactive terminal and retains resume context', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wmad-copilot-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  let call, child;
  const launched = await coordinator.startCopilot({ cwd, prompt: 'Handle a "quoted" task', sessionId: 'session-123' }, (file, args, options) => {
    call = { file, args, options };
    child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => { child.emit('spawn'); child.emit('close', 0); });
    return child;
  });
  assert.equal(launched.status, 'launched');
  assert.equal(coordinator.getJob(launched.id).status, 'launched');
  assert.equal(call.options.cwd, cwd);
  if (process.platform === 'win32') {
    assert.match(call.file, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
    assert.deepEqual(call.args.slice(0, 2), ['-NoProfile', '-NonInteractive']);
    const launcherScript = Buffer.from(call.args[3], 'base64').toString('utf16le');
    const terminalScript = Buffer.from(call.options.env.WMAD_TERMINAL_SCRIPT, 'base64').toString('utf16le');
    assert.match(launcherScript, /Start-Process/);
    assert.match(terminalScript, /--resume=/);
    assert.match(terminalScript, /--interactive=/);
    assert.equal(call.args.join(' ').includes('Handle a'), false, 'the prompt stays out of command-line shell code');
    assert.equal(call.options.env.WMAD_PROMPT, 'Handle a "quoted" task');
    assert.equal(call.options.env.WMAD_SESSION, 'session-123');
  } else if (process.platform === 'darwin') {
    assert.equal(call.file, 'osascript');
    assert.match(call.args[1], /Terminal/);
    assert.match(call.args[1], /copilot/);
    assert.equal(call.args.join(' ').includes('Handle a'), false, 'prompt data is base64 encoded before AppleScript');
  } else {
    assert.ok(['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xterm'].includes(call.file));
    assert.ok(call.args.includes('Handle a "quoted" task'));
  }
});

test('Claude task launch rejects unavailable folders, empty prompts, and invalid session IDs', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wmad-coordinator-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const neverSpawn = () => assert.fail('invalid requests must not start a process');
  assert.throws(() => coordinator.startClaude({ cwd: path.join(cwd, 'missing'), prompt: 'x' }, neverSpawn), /Project folder/);
  assert.throws(() => coordinator.startClaude({ cwd, prompt: '  ' }, neverSpawn), /Instruction/);
  assert.throws(() => coordinator.startClaude({ cwd, prompt: 'x', sessionId: 'bad\nid' }, neverSpawn), /session ID/);
  assert.throws(() => coordinator.startCopilot({ cwd, prompt: '  ' }, neverSpawn), /Instruction/);
  assert.throws(() => coordinator.startCopilot({ cwd, prompt: 'x', sessionId: 'bad\nid' }, neverSpawn), /session ID/);
});

function request(server, route, body, control = true) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      path: route,
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        host: `localhost:${server.address().port}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }),
        ...(control ? { 'x-whatsmyagentdoing': 'control' } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('Richard control is opt-in, scoped to local projects, and preserves Claude and Copilot resume IDs', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'wmad-coordinator-api-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const sessions = [
    { agent: 'codex', id: 'codex-one', cwd, subagent: false },
    { agent: 'claude', id: 'claude-one', cwd, subagent: false },
    { agent: 'copilot', id: 'copilot-one', sessionId: 'copilot-resume-id', cwd, subagent: false },
    { agent: 'claude', id: 'claude-child', cwd, subagent: true },
  ];
  const calls = [];
  const fakeControls = {
    async startClaude(options) {
      calls.push(options);
      return { id: '12345678-1234-1234-1234-123456789012', status: 'running' };
    },
    async startCopilot(options) {
      calls.push({ provider: 'copilot', ...options });
      return { id: '87654321-4321-4321-4321-210987654321', status: 'launched' };
    },
    getJob(id) { return id === '12345678-1234-1234-1234-123456789012' ? { id, status: 'running' } : null; },
  };
  const watcher = { sessions: () => sessions, on() {} };
  const server = createServer(watcher, {}, { controls: fakeControls });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));

  const newTask = { enabled: true, provider: 'claude', mode: 'new', project: cwd, prompt: 'Start a task' };
  assert.equal((await request(server, '/api/coordinator/run', newTask, false)).status, 403);
  assert.equal((await request(server, '/api/coordinator/run', { ...newTask, enabled: false })).status, 403);
  assert.equal((await request(server, '/api/coordinator/run', { ...newTask, project: path.join(cwd, 'other') })).status, 400);
  assert.equal((await request(server, '/api/coordinator/run', { ...newTask, mode: 'followup', sessionKey: 'codex:codex-one' })).status, 400);
  assert.equal((await request(server, '/api/coordinator/run', { ...newTask, mode: 'followup', sessionKey: 'claude:claude-child' })).status, 400);

  const started = await request(server, '/api/coordinator/run', newTask);
  assert.equal(started.status, 202);
  assert.equal(calls.at(-1).sessionId, null);
  const viewOnlyProject = path.join(cwd, '..');
  sessions.push({ agent: 'codex', id: 'codex-only', cwd: viewOnlyProject, subagent: false });
  const newClaudeInCodexProject = await request(server, '/api/coordinator/run', {
    ...newTask,
    project: viewOnlyProject,
  });
  assert.equal(newClaudeInCodexProject.status, 202, 'a read-only integration can identify a project for a new Claude task');
  assert.equal(calls.at(-1).cwd, viewOnlyProject);
  assert.equal(calls.at(-1).sessionId, null);
  const followup = await request(server, '/api/coordinator/run', {
    ...newTask,
    mode: 'followup',
    sessionKey: 'claude:claude-one',
    prompt: 'Continue the existing work',
  });
  assert.equal(followup.status, 202);
  assert.equal(calls.at(-1).sessionId, 'claude-one');
  assert.equal(calls.at(-1).cwd, cwd);

  const copilotNew = await request(server, '/api/coordinator/run', { ...newTask, provider: 'copilot' });
  assert.equal(copilotNew.status, 202);
  assert.equal(calls.at(-1).provider, 'copilot');
  assert.equal(calls.at(-1).sessionId, null);
  const copilotFollowup = await request(server, '/api/coordinator/run', {
    ...newTask,
    provider: 'copilot',
    mode: 'followup',
    sessionKey: 'copilot:copilot-one',
  });
  assert.equal(copilotFollowup.status, 202);
  assert.equal(calls.at(-1).sessionId, 'copilot-resume-id');
  assert.equal(calls.at(-1).cwd, cwd);
  assert.equal((await request(server, '/api/coordinator/run', { ...newTask, provider: 'codex' })).status, 400);
  assert.equal((await request(server, '/api/coordinator/run', {
    ...newTask, provider: 'copilot', mode: 'followup', sessionKey: 'claude:claude-one',
  })).status, 400);

  assert.deepEqual(await request(server, '/api/coordinator/jobs/12345678-1234-1234-1234-123456789012'), {
    status: 200,
    body: { id: '12345678-1234-1234-1234-123456789012', status: 'running' },
  });
});

test('Richard task control is unavailable in private and demo modes', async (t) => {
  for (const opts of [{ privacy: true }, { demo: true }]) {
    const watcher = { sessions: () => [], on() {} };
    const server = createServer(watcher, opts, { controls: { startClaude: () => assert.fail('must not launch') } });
    server.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const result = await request(server, '/api/coordinator/run', { enabled: true, mode: 'new' });
    assert.equal(result.status, 403);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
