// Synthetic Copilot CLI events only; no real sessions.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { newSession, applyCopilot } = require('../src/parsers');
const { snapshot } = require('../src/server');

const NOW = Date.now();
const ev = (type, data = {}, ms = NOW) => ({ type, timestamp: new Date(ms).toISOString(), data });

test('Copilot events map to thinking, tool, reply, error and done', () => {
  const s = newSession('copilot', 'folder', null);
  applyCopilot(s, ev('session.start', { sessionId: 'real-id', context: { cwd: '/work/app' }, selectedModel: 'model-a' }));
  assert.equal(s.sessionId, 'real-id');
  assert.equal(s.cwd, '/work/app');
  assert.equal(s.model, 'model-a');
  applyCopilot(s, ev('user.message', { content: 'Fix the build' }));
  assert.equal(s.status, 'thinking');
  assert.equal(s.prompt, 'Fix the build');
  applyCopilot(s, ev('tool.execution_start', { toolName: 'bash', arguments: { command: 'npm test' } }));
  assert.equal(s.status, 'tool');
  assert.equal(s.activity, 'Shell: npm test');
  applyCopilot(s, ev('tool.execution_error', { message: 'exit code 1' }));
  assert.equal(s.status, 'error');
  assert.equal(s.error, 'exit code 1');
  applyCopilot(s, ev('assistant.message', { content: [{ type: 'text', text: 'Fixed it' }] }));
  assert.equal(s.status, 'typing');
  assert.equal(s.reply, 'Fixed it');
  applyCopilot(s, ev('session.end'));
  assert.equal(s.status, 'done');
});

test('Copilot replies never include tool arguments, and deep content is bounded', () => {
  const s = newSession('copilot', 'folder', null);
  applyCopilot(s, ev('assistant.message', { toolRequests: [{ arguments: { command: 'cat ~/.ssh/id_rsa' } }] }));
  assert.equal(s.reply, null);
  let deep = { text: 'too deep' };
  for (let i = 0; i < 1000; i++) deep = { content: [deep] };
  assert.doesNotThrow(() => applyCopilot(s, ev('assistant.message', { content: [deep] })));
  applyCopilot(s, null);
  applyCopilot(s, ev('unknown.event'));
});

test('Copilot background events do not refresh chat activity', () => {
  const s = newSession('copilot', 'abc', null);
  applyCopilot(s, ev('session.start', { startTime: new Date(NOW).toISOString() }));
  assert.equal(s.lastEventAt, null);
  applyCopilot(s, ev('user.message', { content: 'Work' }, NOW - 30 * 3600000));
  applyCopilot(s, ev('assistant.turn_end', {}, NOW - 29 * 3600000));
  assert.equal(s.status, 'done');
  applyCopilot(s, ev('session.warning', {}, NOW));
  applyCopilot(s, ev('session.resume', {}, NOW));
  assert.equal(s.lastEventAt, NOW - 29 * 3600000);
  assert.equal(s.status, 'done');
});

test('Copilot shutdown sends a completed session home until it resumes', () => {
  const s = newSession('copilot', 'folder', null);
  applyCopilot(s, ev('session.start'));
  applyCopilot(s, ev('user.message', { content: 'Fix it' }));
  applyCopilot(s, ev('assistant.message', { content: 'Done' }));
  applyCopilot(s, ev('assistant.turn_end'));
  assert.notEqual(snapshot({ sessions: () => [s] }, {}).sessions[0].closed, true);
  applyCopilot(s, ev('session.task_complete'));
  assert.notEqual(snapshot({ sessions: () => [s] }, {}).sessions[0].closed, true);

  applyCopilot(s, ev('session.shutdown'));
  let row = snapshot({ sessions: () => [s] }, {}).sessions[0];
  assert.equal(row.closed, true);
  assert.equal(row.reply, 'Done');

  applyCopilot(s, ev('session.resume'));
  row = snapshot({ sessions: () => [s] }, {}).sessions[0];
  assert.notEqual(row.closed, true);

  applyCopilot(s, ev('session.shutdown'));
  applyCopilot(s, ev('user.message', { content: 'Continue' }));
  assert.notEqual(snapshot({ sessions: () => [s] }, {}).sessions[0].closed, true);
  assert.equal(s.status, 'thinking');
  applyCopilot(s, ev('session.end'));
  assert.equal(snapshot({ sessions: () => [s] }, {}).sessions[0].closed, true);
  applyCopilot(s, ev('session.start'));
  assert.notEqual(snapshot({ sessions: () => [s] }, {}).sessions[0].closed, true);
});

test('Copilot sessions are discovered from session-state and labeled by workspace', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wmad-copilot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(__dirname, '../src/watcher.js');
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module: mod, Buffer, Date, process: { env: {} }, console, setInterval, clearInterval,
    require: name => name === 'os' ? { homedir: () => root } : createRequire(file)(name),
  }, { filename: file });
  const log = path.join(root, '.copilot/session-state/abc/events.jsonl');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, [ev('session.start', { sessionId: 'abc', context: { cwd: '/work/app' } }),
    ev('user.message', { content: 'Hello' })].map(x => JSON.stringify(x)).join('\n') + '\n');
  const old = path.join(root, '.copilot/session-state/old/events.jsonl');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, JSON.stringify(ev('user.message', { content: 'Old' })) + '\n');
  fs.utimesSync(old, new Date(NOW - 30 * 3600000), new Date(NOW - 30 * 3600000));
  const w = new mod.exports.Watcher();
  w.tick();
  const rows = snapshot(w, { privacy: false }).sessions;
  assert.equal(rows.length, 1, 'sessions outside the hours window are skipped');
  assert.equal(rows[0].agent, 'copilot');
  assert.equal(rows[0].project, 'app');
  assert.equal(rows[0].status, 'thinking');
  fs.appendFileSync(log, [ev('assistant.message', { content: 'Finished' }), ev('session.task_complete'),
    ev('session.shutdown')].map(x => JSON.stringify(x)).join('\n') + '\n');
  w.tick();
  assert.equal(snapshot(w, { privacy: false }).sessions[0].closed, true);
  fs.appendFileSync(log, JSON.stringify(ev('session.resume')) + '\n');
  w.tick();
  assert.notEqual(snapshot(w, { privacy: false }).sessions[0].closed, true);
});

test('Copilot stale chats stay hidden after background writes and reappear on new activity', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wmad-copilot-stale-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(__dirname, '../src/watcher.js');
  const mod = { exports: {} };
  let now = NOW;
  class Clock extends Date { static now() { return now; } }
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module: mod, Buffer, Date: Clock, process: { env: {} }, console, setInterval, clearInterval,
    require: name => name === 'os' ? { homedir: () => root } : createRequire(file)(name),
  }, { filename: file });
  const log = path.join(root, '.copilot/session-state/abc/events.jsonl');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const append = (...events) => fs.appendFileSync(log, events.map(x => JSON.stringify(x)).join('\n') + '\n');
  append(ev('session.start', { sessionId: 'abc', context: { cwd: '/work/app' } }, NOW - 31 * 3600000),
    ev('user.message', { content: 'Old chat' }, NOW - 30 * 3600000),
    ev('assistant.turn_end', {}, NOW - 29 * 3600000),
    ev('session.resume'));
  const w = new mod.exports.Watcher();
  w.tick();
  assert.equal(w.sessions().length, 0, 'a recently rewritten log does not make an old chat active');
  append(ev('session.warning'));
  w.tick();
  assert.equal(w.sessions().length, 0, 'background events keep the old chat hidden');
  append(ev('user.message', { content: 'New work' }));
  w.tick();
  assert.equal(w.sessions().length, 1, 'a new message makes the chat visible again');
  assert.equal(w.sessions()[0].status, 'thinking');
  append(ev('session.task_complete'));
  w.tick();
  assert.equal(w.sessions()[0].status, 'done');
  now += 25 * 3600000;
  append(ev('session.warning', {}, now));
  w.tick();
  assert.equal(w.sessions().length, 0, 'a visible chat expires even if background events continue');
});

test('deleted Copilot logs are removed even after the discovery scan drops them', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wmad-copilot-deleted-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(__dirname, '../src/watcher.js');
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module: mod, Buffer, Date, process: { env: {} }, console, setInterval, clearInterval,
    require: name => name === 'os' ? { homedir: () => root } : createRequire(file)(name),
  }, { filename: file });
  const log = path.join(root, '.copilot/session-state/abc/events.jsonl');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const createLog = () => fs.writeFileSync(log, JSON.stringify(ev('user.message', { content: 'Work' })) + '\n');
  createLog();
  const w = new mod.exports.Watcher();
  let changes = 0;
  w.on('change', () => changes++);
  w.tick();
  assert.equal(w.sessions().length, 1);
  fs.unlinkSync(log);
  w.lastScan = 0;
  const before = changes;
  w.tick();
  assert.equal(w.sessions().length, 0);
  assert.ok(changes > before, 'deletion is published to connected clients');
  createLog();
  w.lastScan = 0;
  w.tick();
  assert.equal(w.sessions().length, 1, 'a recreated log can be discovered again');
});

test('VS Code chat titles use the SDK session ID and update on rename', t => {
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch { t.skip('node:sqlite is unavailable'); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wmad-copilot-titles-'));
  const dbPath = path.join(root, 'Code', 'User', 'globalStorage', 'agent-host.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  db.exec('CREATE TABLE chats_v2 (provider_data TEXT, metadata TEXT, tombstoned INTEGER)');
  const insert = db.prepare('INSERT INTO chats_v2 VALUES (?, ?, ?)');
  insert.run(JSON.stringify({ sdkSessionId: 'abc' }), JSON.stringify({ data: { summary: 'First title' } }), 0);
  insert.run(JSON.stringify({ sdkSessionId: 'other' }), JSON.stringify({ data: { summary: 'Deleted' } }), 1);

  const file = path.join(__dirname, '../src/watcher.js');
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module: mod, Buffer, Date, process: { env: { APPDATA: root }, platform: 'win32' }, console, setInterval, clearInterval,
    require: name => name === 'os' ? { homedir: () => root } : createRequire(file)(name),
  }, { filename: file });
  const log = path.join(root, '.copilot/session-state/abc/events.jsonl');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, [ev('session.start', { context: { cwd: '/work/app' } }),
    ev('user.message', { content: 'Work' })].map(x => JSON.stringify(x)).join('\n') + '\n');
  const w = new mod.exports.Watcher();
  w.tick();
  assert.equal(w.sessions()[0].title, 'First title');
  db.prepare('UPDATE chats_v2 SET metadata = ? WHERE tombstoned = 0')
    .run(JSON.stringify({ data: { summary: 'Renamed chat' } }));
  w.lastScan = 0;
  w.tick();
  assert.equal(w.sessions()[0].title, 'Renamed chat');
  db.prepare('UPDATE chats_v2 SET tombstoned = 1').run();
  w.lastScan = 0;
  w.tick();
  assert.equal(w.sessions()[0].title, null);
});

test('VS Code archived sessions and chats leave the office and return when unarchived', t => {
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch { t.skip('node:sqlite is unavailable'); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wmad-copilot-archive-'));
  const dbPath = path.join(root, 'Code', 'User', 'globalStorage', 'agent-host.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE chats_v2 (owner_session_uri TEXT, provider_data TEXT, metadata TEXT, archived INTEGER, tombstoned INTEGER);
    CREATE TABLE session_state_values (session_uri TEXT, key TEXT, value TEXT)`);
  const insert = db.prepare('INSERT INTO chats_v2 VALUES (?, ?, ?, ?, ?)');
  for (const [id, owner] of [['main', 'owner'], ['child', 'owner'], ['other', 'other']]) {
    insert.run(owner, JSON.stringify({ sdkSessionId: id }), '{}', 0, 0);
  }
  insert.run('deleted', JSON.stringify({ sdkSessionId: 'cli' }), '{}', 1, 1);
  const state = db.prepare('INSERT INTO session_state_values VALUES (?, ?, ?)');
  state.run('owner', 'isArchived', 'true');

  const file = path.join(__dirname, '../src/watcher.js');
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module: mod, Buffer, Date, process: { env: { APPDATA: root }, platform: 'win32' }, console, setInterval, clearInterval,
    require: name => name === 'os' ? { homedir: () => root } : createRequire(file)(name),
  }, { filename: file });
  for (const id of ['main', 'child', 'other', 'cli']) {
    const log = path.join(root, '.copilot/session-state', id, 'events.jsonl');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, [ev('session.start'), ev('user.message', { content: 'Work' }),
      ev('assistant.turn_end')].map(x => JSON.stringify(x)).join('\n') + '\n');
  }
  const w = new mod.exports.Watcher();
  let changes = 0;
  w.on('change', () => changes++);
  const refresh = () => { w.lastScan = 0; w.tick(); };
  const row = id => snapshot(w, {}).sessions.find(s => s.id === id);
  refresh();
  assert.equal(row('main').closed, true);
  assert.equal(row('child').closed, true);
  assert.notEqual(row('other').closed, true);
  assert.notEqual(row('cli').closed, true, 'unrelated CLI sessions are not treated as archived');

  db.prepare("UPDATE session_state_values SET value = '' WHERE session_uri = 'owner'").run();
  db.prepare("UPDATE chats_v2 SET archived = 1 WHERE provider_data = ?").run(JSON.stringify({ sdkSessionId: 'child' }));
  const before = changes;
  refresh();
  assert.ok(changes > before, 'archive-only changes are published');
  assert.notEqual(row('main').closed, true);
  assert.equal(row('child').closed, true, 'an archived nested chat stays closed');

  db.prepare('UPDATE chats_v2 SET archived = 0').run();
  refresh();
  assert.notEqual(row('child').closed, true);
  const mainLog = path.join(root, '.copilot/session-state/main/events.jsonl');
  fs.appendFileSync(mainLog, JSON.stringify(ev('session.shutdown')) + '\n');
  w.tick();
  assert.notEqual(row('main').closed, true, 'SDK shutdown does not close an open VS Code chat');
  assert.equal(row('main').status, 'done');
  db.prepare("UPDATE session_state_values SET value = 'true' WHERE session_uri = 'owner'").run();
  refresh();
  assert.equal(row('main').closed, true, 'archiving still sends the person home after SDK shutdown');
  fs.appendFileSync(mainLog, JSON.stringify(ev('session.resume')) + '\n');
  w.tick();
  assert.equal(row('main').closed, true, 'SDK resume does not reopen an archived VS Code chat');
  db.prepare("UPDATE session_state_values SET value = '' WHERE session_uri = 'owner'").run();
  refresh();
  assert.notEqual(row('main').closed, true);
  fs.appendFileSync(path.join(root, '.copilot/session-state/cli/events.jsonl'),
    JSON.stringify(ev('session.shutdown')) + '\n');
  w.tick();
  assert.equal(row('cli').closed, true, 'CLI-only sessions retain log-driven shutdown behavior');
});
