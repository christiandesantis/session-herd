'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const host = require('../lib/host');
const view = require('../lib/view');
const { tmpHome, write, dirs, fakeExec, hostDeps, cli } = require('./helpers');

const AFTER = Date.parse('2027-01-05T12:00:00.000Z');

const L = {
  claimed: (ts, id) => `[${ts}] [bg] bg claimed-spare ${id} (shell)`,
  retire: (ts, id, cause) => `[${ts}] [bg] bg retire ${id}: ${cause}, idle 60m`,
  settled: (ts, id, reason) => `[${ts}] [bg] bg settled ${id} (${reason})`,
};

/**
 * One host with a background session in each case the rule must tell apart, on a clock the
 * test sets. Names say what the rule should do with each.
 */
function fixture(t, { now = AFTER, autoDoneAfterDays = 30 } = {}) {
  const home = tmpHome(t);
  dirs(home, ['.claude']);
  const base = path.join(home, '.claude');
  const jobs = {
    a1000001: { name: 'running', state: 'working' },
    b1000001: { name: 'finished-old', state: 'done' },
    c1000001: { name: 'waiting-recent', state: 'done' },
    d1000001: { name: 'parked', state: 'done' },
    e1000001: { name: 'done', state: 'done' },
    f1000001: { name: 'by-hand-old', state: 'done' },
    a2000001: { name: 'held-elsewhere', state: 'done' },
    b2000001: { name: 'lapsed-mark', state: 'done' },
    c2000001: { name: 'woken-recently', state: 'done' },
    d2000001: { name: 'no-since', state: 'done', noUpdated: true },
  };
  for (const [id, j] of Object.entries(jobs)) {
    write(path.join(base, 'jobs', id, 'state.json'), { state: j.state, sessionId: `${id}-full`, name: j.name, cwd: `${home}/code/x`, ...(j.noUpdated ? {} : { updatedAt: '2026-09-01T00:00:00.000Z' }) });
  }
  write(path.join(base, 'daemon.log'), `${[
    L.claimed('2026-10-01T09:00:00.000Z', 'a1000001'),
    L.retire('2026-11-20T10:00:00.000Z', 'b1000001', 'settled'), L.settled('2026-11-20T10:00:00.050Z', 'b1000001', 'done'),
    L.retire('2026-12-20T10:00:00.000Z', 'c1000001', 'idle-prompt'), L.settled('2026-12-20T10:00:00.050Z', 'c1000001', 'done'),
    L.settled('2026-11-01T10:00:00.000Z', 'd1000001', 'killed'),
    L.settled('2026-11-01T10:00:00.000Z', 'e1000001', 'killed'),
    L.settled('2026-11-10T10:00:00.000Z', 'f1000001', 'killed'),
    L.retire('2026-11-01T10:00:00.000Z', 'a2000001', 'settled'), L.settled('2026-11-01T10:00:00.050Z', 'a2000001', 'done'),
    L.retire('2026-10-03T10:00:00.000Z', 'b2000001', 'settled'), L.settled('2026-10-03T10:00:00.050Z', 'b2000001', 'done'),
    L.retire('2026-10-03T10:00:00.000Z', 'c2000001', 'settled'), L.settled('2026-10-03T10:00:00.050Z', 'c2000001', 'done'),
  ].join('\n')}\n`);
  const marks = path.join(home, 'state/marks/default');
  write(path.join(marks, 'd1000001.json'), { mark: 'parked', at: '2026-11-01T10:00:00.000Z', id: 'd1000001', handoff: '/notes/x.md' });
  write(path.join(marks, 'e1000001.json'), { mark: 'done', at: '2026-11-01T10:00:00.000Z', id: 'e1000001' });
  write(path.join(marks, 'b2000001.json'), { mark: 'parked', at: '2026-10-01T10:00:00.000Z', wokenAt: '2026-10-02T10:00:00.000Z', id: 'b2000001', handoff: '/notes/lapsed.md' });
  write(path.join(marks, 'c2000001.json'), { mark: 'done', at: '2026-10-01T10:00:00.000Z', wokenAt: '2026-12-10T10:00:00.000Z', id: 'c2000001' });
  // a1 runs as a background worker; a2's conversation is open in a terminal.
  write(path.join(base, 'sessions/11.json'), { pid: 11, kind: 'bg', jobId: 'a1000001', sessionId: 'a1000001-full' });
  write(path.join(base, 'sessions/12.json'), { pid: 12, kind: 'interactive', sessionId: 'a2000001-full' });
  const agents = Object.entries(jobs).map(([id, j]) => ({ ...(id === 'a1000001' ? { pid: 11, status: 'busy' } : {}), id, kind: 'background', cwd: `${home}/code/x`, sessionId: `${id}-full`, name: j.name, state: j.state }));
  agents.push({ pid: 12, kind: 'interactive', cwd: home, sessionId: 'a2000001-full', name: 'held-elsewhere', status: 'idle' });
  const fx = fakeExec({ home, agents: { [base]: agents } });
  const d = hostDeps(home, { exec: fx.exec, live: [11, 12], now: () => now, config: { autoDoneAfterDays } });
  return { home, base, marks, hostDeps: d, calls: fx.calls };
}

const markFiles = (marks) => fs.readdirSync(marks).sort();
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

// --- the snapshot -------------------------------------------------------------------------

test('without autoDoneAfterDays the snapshot marks nothing', (t) => {
  const { marks, hostDeps: d } = fixture(t, { autoDoneAfterDays: null });
  const before = markFiles(marks);
  const r = host.snapshotAll(host.context(d));
  assert.strictEqual(r.saved, true);
  assert.deepStrictEqual(r.autoDone, { afterDays: null, marked: [], errors: [] });
  assert.deepStrictEqual(markFiles(marks), before);
});

test('the snapshot marks done only sessions asleep over the limit, never running, held, parked or marked ones', (t) => {
  const { home, marks, hostDeps: d, calls } = fixture(t, { now: AFTER });
  const r = host.snapshotAll(host.context(d));
  assert.strictEqual(r.saved, true);
  assert.deepStrictEqual(r.autoDone.marked.map((m) => m.name), ['finished-old', 'lapsed-mark', 'by-hand-old']);
  // it reads job folders and the registry, and never asks claude for its list or stops anything
  assert.deepStrictEqual(calls.filter((c) => c.bin === 'claude'), []);
  const m = readJson(path.join(marks, 'b1000001.json'));
  assert.deepStrictEqual(m, {
    mark: 'done', at: new Date(AFTER).toISOString(), id: 'b1000001', sessionId: 'b1000001-full', name: 'finished-old', account: 'default',
    cwd: `${home}/code/x`, handoff: null, note: 'auto: asleep over 30 days', auto: true,
  });
  // a lapsed mark's handoff stays readable in the new one
  assert.strictEqual(readJson(path.join(marks, 'b2000001.json')).handoff, '/notes/lapsed.md');
  // the parked, done and recently woken marks are as they were
  assert.deepStrictEqual(readJson(path.join(marks, 'd1000001.json')), { mark: 'parked', at: '2026-11-01T10:00:00.000Z', id: 'd1000001', handoff: '/notes/x.md' });
  assert.strictEqual(readJson(path.join(marks, 'e1000001.json')).auto, undefined);
  assert.strictEqual(readJson(path.join(marks, 'c2000001.json')).auto, undefined);
  for (const id of ['a1000001', 'c1000001', 'a2000001', 'd2000001']) assert.ok(!fs.existsSync(path.join(marks, `${id}.json`)), id);
});

test('the auto marks are idempotent: the next snapshot marks nothing and rewrites nothing', (t) => {
  let now = AFTER;
  const { marks, hostDeps: d } = fixture(t, { now: AFTER });
  d.now = () => now;
  host.snapshotAll(host.context(d));
  const first = Object.fromEntries(markFiles(marks).map((f) => [f, fs.readFileSync(path.join(marks, f), 'utf8')]));
  now += 5 * 60000;
  const r = host.snapshotAll(host.context(d));
  assert.deepStrictEqual(r.autoDone.marked, []);
  assert.deepStrictEqual(Object.fromEntries(markFiles(marks).map((f) => [f, fs.readFileSync(path.join(marks, f), 'utf8')])), first);
});

test('an auto mark shows as done (auto) and is hidden; waking the session ends it the usual way, with the full time again', async (t) => {
  let now = AFTER;
  const { hostDeps: d } = fixture(t, { now: AFTER });
  d.now = () => now;
  host.snapshotAll(host.context(d));
  const by = Object.fromEntries(host.list(host.context(d)).sessions.map((s) => [s.name, s]));
  assert.strictEqual(by['finished-old'].class, 'done');
  assert.strictEqual(by['finished-old'].sleep.mark.auto, true);
  assert.strictEqual(view.statusText(by['finished-old'], now), 'done (auto) 0m ago');
  const ls = await cli(['ls', '--all'], { here: 'laptop', hostDeps: d, now: () => now });
  assert.match(ls.stdout, /finished-old\s+b1000001\s+done \(auto\) 0m ago/);
  host.handle({ op: 'markWoken', account: 'default', id: 'b1000001' }, d);
  now += 60000;
  const woken = host.list(host.context(d)).sessions.find((s) => s.name === 'finished-old');
  assert.strictEqual(woken.class, 'asleep-says-finished');
  // asleep counts from the waking, so the next snapshot leaves it alone
  assert.deepStrictEqual(host.snapshotAll(host.context(d)).autoDone.marked, []);
});

test('an account whose marks cannot be written is reported, and the snapshot is still saved', (t) => {
  const { home, hostDeps: d } = fixture(t, { now: AFTER });
  fs.rmSync(path.join(home, 'state/marks'), { recursive: true });
  write(path.join(home, 'state/marks'), 'in the way');
  const r = host.snapshotAll(host.context(d));
  assert.strictEqual(r.saved, true);
  assert.strictEqual(r.autoDone.errors.length, 1);
  assert.strictEqual(r.autoDone.errors[0].account, 'default');
});

test('snapshot prints how many it marked', async (t) => {
  const { hostDeps: d } = fixture(t, { now: AFTER });
  const r = await cli(['snapshot'], { here: 'laptop', hostDeps: d });
  assert.strictEqual(r.code, 0);
  assert.match(r.stdout, /; marked 3 sessions done \(asleep over 30 days\)$/m);
});
