const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('office labels show the chat title and a distinct workspace respecting visibility preferences', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const start = html.indexOf('const sessionLabel =');
  const end = html.indexOf('  onHover(s, at, click)', start);
  const state = { showTitle: 'all' };
  const options = vm.runInNewContext(html.slice(start, end) + '}; officeOpts;', {
    state, PIP: false, L: {}, AGENT_NAME: { copilot: 'Copilot' },
  });
  const session = { agent: 'copilot', title: 'Prepare release', project: 'Reporting', status: 'done' };
  assert.equal(options.label(session), 'Prepare release');
  assert.equal(options.subLabel(session), 'Reporting');
  assert.equal(options.subLabel({ ...session, project: session.title }), '');
  assert.equal(options.label({ ...session, title: null }), 'Reporting');
  assert.equal(options.subLabel({ ...session, title: null }), '');
  state.showTitle = 'off';
  assert.equal(options.subLabel(session), '');
  state.showTitle = 'needs';
  assert.equal(options.subLabel(session), '');
  assert.equal(options.subLabel({ ...session, status: 'waiting' }), 'Reporting');
});

test('completed agents retain their checkmark after three minutes and lose it on a status change', () => {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/office.js'), 'utf8'), {
    window, Image: class {},
  });
  const texts = [];
  const renderer = Object.create(window.Office.prototype);
  Object.assign(renderer, {
    ctx: {
      save() {}, restore() {}, beginPath() {}, arc() {}, fill() {},
      fillText(text) { texts.push(text); },
      measureText(text) { return { width: text.length * 6 }; },
    },
    t: 0, pal: { text: '#000', tagBg: '#fff' }, showAgent: false,
    label: () => 'Agent', subLabel: () => null, roundRect() {},
  });
  const person = {
    key: 'copilot:done', mode: 'wander', path: [],
    s: { agent: 'copilot', status: 'done', lastEventAt: Date.now() - 60 * 60_000 },
  };
  renderer.bubble(person, { x: 100, y: 100 });
  assert.ok(texts.includes('\u2713'), 'an hour-old completed turn still draws its checkmark');
  texts.length = 0;
  person.s.status = 'idle';
  renderer.bubble(person, { x: 100, y: 100 });
  assert.ok(!texts.includes('\u2713'), 'a session that is no longer done has no checkmark');
});

test('off-duty agents choose available desks more often and sit there', () => {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/office.js'), 'utf8'), {
    window, Image: class {}, Math: Object.assign(Object.create(Math), { random: () => 0.6 }),
  });
  const renderer = Object.create(window.Office.prototype);
  const desk = { seat: { x: 2, y: 3 }, side: 'n' };
  Object.assign(renderer, {
    plan: { noNap: false, desks: [desk], pois: [{ x: 5, y: 6, act: 'coffee' }] },
    deskOf: new Map(),
    goTo(person, target) { person.path = []; person.x = target.x; person.y = target.y; },
  });
  const person = { key: 'agent:done', s: { status: 'done' }, path: [], poi: null, napDesk: null };

  renderer.wander(person, 0);

  assert.equal(person.poi.desk, desk);
  assert.equal(person.poi.act, 'nap');
  assert.equal(desk.napper, person.key);
});
