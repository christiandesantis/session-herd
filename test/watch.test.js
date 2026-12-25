'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { watch } = require('../lib/watch');
const { tmpHome, dirs, fakeExec, hostDeps, cli } = require('./helpers');

const s = (id, over = {}) => ({ account: 'default', id, sessionId: `${id}-full`, name: id, kind: 'background', running: true, status: 'idle', state: 'done', class: 'running', ...over });
const ok = (sessions, errors = []) => ({ ok: true, result: { sessions, errors } });
const down = { ok: false, error: 'timed out', code: 'unreachable' };

/** Run the watcher over a list of answers per host, one per round, and give the events it printed. */
async function follow(rounds, opts = {}) {
  const names = Object.keys(rounds);
  const lines = [];
  const left = Object.fromEntries(names.map((n) => [n, [...rounds[n]]]));
  const waits = [];
  let current = null;
  await watch({
    here: names[0], names, now: () => 0, print: (l) => lines.push(l), ...opts,
    list: async (name) => { current = name; return left[name].shift(); },
    wait: async (ms) => { waits.push(ms); return left[current].length > 0; },
  });
  assert.ok(lines.every((l) => l.endsWith('\n') && !l.slice(0, -1).includes('\n')), 'one line each');
  const events = lines.map((l) => JSON.parse(l));
  assert.ok(events.every((e) => e.schema === 1 && e.at === '1970-01-01T00:00:00.000Z'));
  return { waits, events: events.map((e) => (e.session ? `${e.event} ${e.session.name} ${e.session.activity}` : e.event === 'host' ? `host ${e.host} ${e.reachable} ${e.error}` : e.event)), raw: events };
}

test('every session first, then ready, then only what changed', async () => {
  const { events, raw, waits } = await follow({ laptop: [
    ok([s('a'), s('b')]),
    ok([s('a'), s('b')]),
    ok([s('a', { status: 'busy', state: 'working' }), s('b')]),
    ok([s('a', { status: 'busy', state: 'working', job: { state: 'working', updatedAt: 'later' } }), s('c')]),
    ok([s('a', { status: 'busy', state: 'working', job: { state: 'working', updatedAt: 'later still' } }), s('c')]),
  ] });
  assert.deepStrictEqual(events, ['added a idle', 'added b idle', 'ready', 'changed a working', 'changed a working', 'added c idle', 'removed b idle']);
  assert.deepStrictEqual(Object.keys(raw[0]), ['schema', 'at', 'event', 'session']);
  assert.deepStrictEqual([...new Set(waits)], [2000]);
});

test('a host that stops answering keeps its sessions and is told once, and again when it is back', async () => {
  const { events, raw } = await follow({ laptop: [ok([s('a')]), down, down, ok([s('a')])] });
  assert.deepStrictEqual(events, ['added a idle', 'ready', 'host laptop false timed out', 'host laptop true null']);
  assert.deepStrictEqual(Object.keys(raw[2]), ['schema', 'at', 'event', 'host', 'reachable', 'error']);
});

test('an account that fails to list keeps its sessions', async () => {
  const { events } = await follow({ laptop: [ok([s('a'), s('w', { account: 'work' })]), ok([s('a')], [{ account: 'work', error: 'boom' }]), ok([s('a')])] });
  assert.deepStrictEqual(events, ['added a idle', 'added w idle', 'ready', 'host laptop true work account: boom', 'host laptop true null', 'removed w idle']);
});

test('ready waits for every host, and another host is asked less often', async () => {
  const { events, waits } = await follow({ laptop: [ok([])], hub: [down] });
  assert.deepStrictEqual(events, ['host hub false timed out', 'ready']);
  assert.deepStrictEqual(waits.sort((a, b) => a - b), [2000, 10000]);
  assert.deepStrictEqual((await follow({ laptop: [ok([])] }, { seconds: 5 })).waits, [5000]);
});

test('agents watch checks Claude Code once and lists again each round', async (t) => {
  const home = tmpHome(t);
  dirs(home, ['.claude']);
  const agents = { [path.join(home, '.claude')]: [{ id: 'aaaa0001', kind: 'background', cwd: home, sessionId: 'x', name: 'one', state: 'done' }] };
  const fx = fakeExec({ home, agents });
  let rounds = 0;
  const r = await cli(['watch', '--interval', '3'], { here: 'laptop', hostDeps: hostDeps(home, { exec: fx.exec }), wait: async () => ++rounds < 3 });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.deepStrictEqual(r.stdout.trim().split('\n').map((l) => JSON.parse(l).event), ['added', 'ready']);
  assert.deepStrictEqual([fx.calls.length, fx.checks.length], [3, 1]);
  assert.strictEqual((await cli(['watch', '--interval', '0'], { hostDeps: hostDeps(home) })).code, 2);
});
