'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const host = require('../lib/host');
const view = require('../lib/view');
const { localArgv, WORK, HOSTS, tmpHome, write, dirs, fakeExec, hostDeps, cli, stubSsh } = require('./helpers');

const NOW = Date.parse('2026-11-30T20:00:00.000Z');
const day = (hhmm, rest = ':00.000Z') => `2026-11-30T${hhmm}${rest}`;

/** Supervisor log lines as Claude Code 2.1.332 writes them. */
const L = {
  start: (ts) => `[${ts}] [supervisor] ─── daemon start ─── version=2.1.332 pid=4242 origin=transient`,
  workers: (ts) => `[${ts}] [supervisor] workers=0`,
  auth: (ts) => `[${ts}] [supervisor] auth: scheduling proactive refresh in 26203s`,
  claimed: (ts, id, from = 'shell') => `[${ts}] [bg] bg claimed-spare ${id} (${from})`,
  spawned: (ts, id) => `[${ts}] [bg] bg spawned ${id} (fleet)`,
  spare: (ts) => `[${ts}] [bg] bg spare spawned host pid=4343`,
  retire: (ts, id, cause, idle = '60m', extra = '') => `[${ts}] [bg] bg retire ${id}: ${cause}, idle ${idle}${extra}`,
  settled: (ts, id, reason) => `[${ts}] [bg] bg settled ${id} (${reason})`,
  shutdown: (ts, cause, n = 1) => `[${ts}] [supervisor] shutting down (cause=${cause}, uptime=37773s, leases=0, live_workers=${n})`,
};

const logText = (lines) => `${lines.join('\n')}\n`;

// --- the log ------------------------------------------------------------------------------

test('log lines: each lifecycle line is read, everything else is not', () => {
  assert.deepStrictEqual(host.parseLogLine(L.retire(day('17:41'), 'aaaa1111', 'settled')), { at: day('17:41'), kind: 'retire', id: 'aaaa1111', cause: 'settled', idle: '60m' });
  assert.deepStrictEqual(host.parseLogLine(L.retire(day('00:17'), 'aaaa2222', 'abandoned-stale', '48h', ', worker 2.1.326 (daemon 2.1.328)')), { at: day('00:17'), kind: 'retire', id: 'aaaa2222', cause: 'abandoned-stale', idle: '48h' });
  for (const cause of ['idle-prompt', 'empty-idle', 'empty-quit']) assert.strictEqual(host.parseLogLine(L.retire(day('01:00'), 'abcd1234', cause)).cause, cause);
  assert.deepStrictEqual(host.parseLogLine(L.settled(day('16:40'), 'aaaa3333', 'killed')), { at: day('16:40'), kind: 'settled', id: 'aaaa3333', reason: 'killed' });
  assert.deepStrictEqual(host.parseLogLine(L.shutdown(day('16:40'), 'shutdown_op', 2)), { at: day('16:40'), kind: 'shutdown', cause: 'shutdown_op' });
  assert.strictEqual(host.parseLogLine(L.claimed(day('16:41'), 'aaaa3333', 'fleet')).kind, 'started');
  assert.strictEqual(host.parseLogLine(L.spawned(day('16:41'), 'aaaa4444')).kind, 'started');
  assert.strictEqual(host.parseLogLine(L.start(day('06:00'))).kind, 'supervisor-start');
  assert.strictEqual(host.parseLogLine(L.workers(day('06:00'))).kind, 'supervisor-start');
  assert.strictEqual(host.parseLogLine(L.auth(day('06:00'))), null);
  assert.strictEqual(host.parseLogLine(L.spare(day('06:00'))), null);
  assert.strictEqual(host.parseLogLine('[2026-11-27T05:57:13.127Z] [bg] bg adopt: adopted=0 respawned=0 dead=1'), null);
  assert.strictEqual(host.parseLogLine('not a log line'), null);
});

test('the record keeps each session\'s last event: retire with cause, kill, kill by a shutdown with its cause, start', (t) => {
  const home = tmpHome(t);
  dirs(home, ['.claude']);
  const root = { account: 'default', dir: path.join(home, '.claude') };
  write(path.join(root.dir, 'daemon.log'), logText([
    L.start(day('10:00')), L.claimed(day('10:00', ':01.000Z'), 'aaaa0001'), L.claimed(day('10:00', ':02.000Z'), 'aaaa0002'),
    L.claimed(day('10:00', ':03.000Z'), 'aaaa0003'), L.claimed(day('10:00', ':04.000Z'), 'aaaa0004'), L.claimed(day('10:00', ':05.000Z'), 'aaaa0005'),
    L.retire(day('11:00'), 'aaaa0001', 'settled'), L.settled(day('11:00', ':00.060Z'), 'aaaa0001', 'done'),
    L.settled(day('11:30'), 'aaaa0002', 'killed'),
    L.settled(day('11:40'), 'aaaa0005', 'blocked'),
    L.shutdown(day('12:00'), 'shutdown_op', 2), L.settled(day('12:00', ':00.004Z'), 'aaaa0003', 'killed'),
    // A stop two minutes after a shutdown line is no part of that shutdown.
    L.settled(day('12:02'), 'aaaa0004', 'killed'),
    L.workers(day('12:05')), L.claimed(day('12:05', ':01.000Z'), 'aaaa0006', 'fleet'),
  ]));
  const s = host.lifecycle(host.context(hostDeps(home)), root).sessions;
  assert.deepStrictEqual(s.aaaa0001, { event: 'retired', at: day('11:00'), cause: 'settled', idle: '60m', settled: 'done' });
  assert.deepStrictEqual(s.aaaa0002, { event: 'killed', at: day('11:30') });
  assert.deepStrictEqual(s.aaaa0003, { event: 'killed-by-shutdown', at: day('12:00', ':00.004Z'), cause: 'shutdown_op' });
  assert.deepStrictEqual(s.aaaa0004, { event: 'killed', at: day('12:02') });
  assert.deepStrictEqual(s.aaaa0005, { event: 'ended', at: day('11:40'), reason: 'blocked' });
  assert.deepStrictEqual(s.aaaa0006, { event: 'started', at: day('12:05', ':01.000Z') });
});

test('a new supervisor ends the shutdown: a later kill is a stop by hand', () => {
  const rec = { shutdown: null, sessions: {} };
  for (const line of [L.shutdown(day('12:00'), 'idle_exit', 0), L.workers(day('12:00', ':10.000Z')), L.settled(day('12:00', ':20.000Z'), 'bbbb0001', 'killed')]) host.applyLogEvent(rec, host.parseLogLine(line));
  assert.strictEqual(rec.sessions.bbbb0001.event, 'killed');
});

test('offsets: only lines added since the last read are read, and a line still being written waits', (t) => {
  const home = tmpHome(t);
  const file = path.join(home, 'daemon.log');
  write(file, logText([L.start(day('10:00')), L.claimed(day('10:01'), 'aaaa0001')]));
  const first = host.readLogSince(file, null);
  assert.strictEqual(first.text.split('\n').filter(Boolean).length, 2);
  assert.strictEqual(first.log.offset, fs.statSync(file).size);
  const settledLine = L.settled(day('11:01'), 'aaaa0001', 'done');
  fs.appendFileSync(file, `${L.retire(day('11:01'), 'aaaa0001', 'settled')}\n${settledLine.slice(0, -3)}`);
  const second = host.readLogSince(file, first.log);
  assert.strictEqual(second.text, `${L.retire(day('11:01'), 'aaaa0001', 'settled')}\n`);
  assert.strictEqual(second.reset, false);
  fs.appendFileSync(file, `${settledLine.slice(-3)}\n`);
  const third = host.readLogSince(file, second.log);
  assert.strictEqual(third.text, `${L.settled(day('11:01'), 'aaaa0001', 'done')}\n`);
  assert.strictEqual(host.readLogSince(file, third.log).text, '');
});

test('offsets: a truncated, replaced or rewritten log is read again from its start', (t) => {
  const home = tmpHome(t);
  const file = path.join(home, 'daemon.log');
  write(file, logText([L.start(day('10:00')), L.claimed(day('10:01'), 'aaaa0001'), L.claimed(day('10:02'), 'aaaa0002')]));
  const saved = host.readLogSince(file, null).log;
  // truncated
  fs.writeFileSync(file, logText([L.start(day('13:00'))]));
  let r = host.readLogSince(file, saved);
  assert.strictEqual(r.reset, true);
  assert.strictEqual(r.text, logText([L.start(day('13:00'))]));
  // rotated: a new file in its place, longer than the old offset
  const old = host.readLogSince(file, null).log;
  fs.renameSync(file, `${file}.1`);
  write(file, logText([L.start(day('14:00')), L.claimed(day('14:01'), 'aaaa0003'), L.claimed(day('14:02'), 'aaaa0004')]));
  r = host.readLogSince(file, old);
  assert.strictEqual(r.reset, true);
  assert.match(r.text, /aaaa0003/);
  // rewritten in place (same inode) with other first bytes, grown past the offset
  const now = host.readLogSince(file, null).log;
  fs.writeFileSync(file, logText([L.start(day('15:00')), L.claimed(day('15:01'), 'aaaa0005'), L.claimed(day('15:02'), 'aaaa0006'), L.claimed(day('15:03'), 'aaaa0007')]));
  r = host.readLogSince(file, now);
  assert.strictEqual(r.reset, true);
  assert.match(r.text, /aaaa0005/);
});

test('offsets: a log far past the last read is cut to its tail, from a whole line', (t) => {
  const home = tmpHome(t);
  const file = path.join(home, 'daemon.log');
  const filler = L.auth(day('09:00'));
  const lines = Array.from({ length: Math.ceil((5 * 1024 * 1024) / filler.length) }, () => filler);
  write(file, logText([...lines, L.claimed(day('10:00'), 'aaaa0001')]));
  const r = host.readLogSince(file, null);
  assert.ok(r.text.length <= 4 * 1024 * 1024);
  assert.ok(r.text.startsWith('[2026'));
  assert.match(r.text, /aaaa0001\s\(shell\)\n$/);
});

test('reading the same lines twice gives the same record', (t) => {
  const home = tmpHome(t);
  dirs(home, ['.claude']);
  const h = host.context(hostDeps(home));
  const root = { account: 'default', dir: path.join(home, '.claude') };
  const lines = [L.claimed(day('10:00'), 'aaaa0001'), L.retire(day('11:00'), 'aaaa0001', 'idle-prompt'), L.settled(day('11:00', ':00.050Z'), 'aaaa0001', 'done'), L.shutdown(day('12:00'), 'signal'), L.settled(day('12:00', ':00.002Z'), 'aaaa0002', 'killed')];
  const once = { shutdown: null, sessions: {} };
  const twice = { shutdown: null, sessions: {} };
  for (const l of lines) host.applyLogEvent(once, host.parseLogLine(l));
  for (const l of [...lines, ...lines]) host.applyLogEvent(twice, host.parseLogLine(l));
  assert.deepStrictEqual(twice.sessions, once.sessions);
  write(path.join(root.dir, 'daemon.log'), logText(lines));
  assert.deepStrictEqual(host.lifecycle(h, root).sessions, once.sessions);
});

// --- the snapshot -------------------------------------------------------------------------

test('snapshot saves the record per root and picks up from its offset next time', (t) => {
  const home = tmpHome(t);
  dirs(home, ['.claude', '.claude-work']);
  const base = path.join(home, '.claude');
  const work = path.join(home, '.claude-work');
  write(path.join(base, 'jobs/aaaa0001/state.json'), { state: 'done' });
  write(path.join(work, 'jobs/bbbb0001/state.json'), { state: 'done' });
  write(path.join(base, 'daemon.log'), logText([L.claimed(day('10:00'), 'aaaa0001'), L.claimed(day('10:00'), 'ffff0001')]));
  write(path.join(work, 'daemon.log'), logText([L.claimed(day('10:00'), 'bbbb0001')]));
  const fx = fakeExec({ home });
  const h = host.context(hostDeps(home, { exec: fx.exec, config: { accounts: [WORK] } }));
  const r = host.snapshotAll(h);
  assert.strictEqual(r.saved, true);
  assert.deepStrictEqual(r.lifecycle, [{ account: 'default', sessions: 1 }, { account: 'work', sessions: 1 }]);
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'state/lifecycle/default.json'), 'utf8'));
  // a spare or a removed session has no job folder and is not kept
  assert.deepStrictEqual(Object.keys(saved.sessions), ['aaaa0001']);
  assert.strictEqual(saved.log.offset, fs.statSync(path.join(base, 'daemon.log')).size);
  fs.appendFileSync(path.join(base, 'daemon.log'), `${L.retire(day('11:00'), 'aaaa0001', 'settled')}\n`);
  host.snapshotAll(h);
  const again = JSON.parse(fs.readFileSync(path.join(home, 'state/lifecycle/default.json'), 'utf8'));
  assert.strictEqual(again.sessions.aaaa0001.event, 'retired');
});

test('snapshot never fails because of the log record', (t) => {
  const home = tmpHome(t);
  dirs(home, ['.claude']);
  write(path.join(home, '.claude/daemon.log'), logText([L.claimed(day('10:00'), 'aaaa0001')]));
  // a file where the record's folder should be makes every save fail
  write(path.join(home, 'state/lifecycle'), 'in the way');
  const fx = fakeExec({ home });
  const r = host.snapshotAll(host.context(hostDeps(home, { exec: fx.exec })));
  assert.strictEqual(r.saved, true);
  assert.strictEqual(r.lifecycle.length, 1);
  assert.strictEqual(r.lifecycle[0].account, 'default');
  assert.ok(r.lifecycle[0].error);
  assert.ok(fs.existsSync(path.join(home, 'state/running.json')));
});

// --- classes ------------------------------------------------------------------------------

test('classes: every way a background session can be', () => {
  const bg = { kind: 'background', running: false };
  const c = (facts, s = bg) => host.classify(s, facts);
  const ev = (event, extra = {}) => ({ event, at: day('12:00'), ...extra });
  const st = (state, extra = {}) => ({ state, updatedAt: day('11:00'), ...extra });
  const rows = [
    [c({}, { kind: 'background', running: true }), 'running', 'running'],
    [c({ ev: ev('killed'), st: st('done'), mark: { mark: 'parked', at: day('11:59') } }), 'parked', 'parked'],
    [c({ ev: ev('killed'), st: st('done'), mark: { mark: 'done', at: day('11:59') } }), 'done', 'done'],
    [c({ ev: ev('retired', { cause: 'settled' }), st: st('done') }), 'asleep-says-finished', 'says finished'],
    [c({ ev: ev('retired', { cause: 'idle-prompt' }), st: st('done') }), 'asleep-waiting-for-you', 'waiting for you'],
    [c({ ev: ev('ended', { reason: 'blocked' }), st: st('blocked') }), 'asleep-waiting-for-you', 'waiting for you'],
    [c({ ev: ev('retired', { cause: 'settled' }), st: st('done', { needs: 'Which branch?' }) }), 'asleep-waiting-for-you', 'waiting for you'],
    [c({ ev: ev('retired', { cause: 'abandoned-stale' }), st: st('working') }), 'asleep-stuck', 'stuck'],
    [c({ ev: ev('killed-by-shutdown', { cause: 'shutdown_op' }), st: st('done') }), 'interrupted', 'interrupted'],
    [c({ ev: ev('started'), st: st('working', { reapedMidWorkAt: day('12:30') }) }), 'interrupted', 'interrupted'],
    [c({ st: st('working', { deadEpochReapedAt: day('12:30') }) }), 'interrupted', 'interrupted'],
    [c({ ev: ev('started'), st: st('working') }), 'interrupted', 'interrupted'],
    [c({ ev: ev('killed'), st: st('done') }), 'stopped-by-hand', 'stopped by hand'],
    [c({ st: st('stopped') }), 'stopped-by-hand', 'stopped by hand'],
    [c({ ev: ev('retired', { cause: 'empty-idle' }), st: st('done') }), 'asleep-other', 'retired (empty-idle, done)'],
    [c({ ev: ev('retired', { cause: 'settled' }), st: st('failed') }), 'asleep-other', 'retired (settled, failed)'],
    [c({ ev: ev('ended', { reason: 'done' }), st: st('done') }), 'asleep-other', 'ended (done)'],
    [c({ st: st('done') }), 'asleep-other', 'no record'],
  ];
  for (const [got, cls, claim] of rows) assert.deepStrictEqual([got.class, got.claim], [cls, claim]);
  assert.strictEqual(c({ ev: ev('killed-by-shutdown', { cause: 'signal' }) }).cause, 'supervisor shutdown (signal)');
  assert.strictEqual(c({ ev: ev('retired', { cause: 'settled' }), st: st('done') }).since, day('12:00'));
  assert.strictEqual(c({ st: st('stopped') }).since, day('11:00'));
  assert.strictEqual(host.classify({ kind: 'interactive' }, {}), null);
});

test('classes: a mark holds until the session is woken or starts again, and an old reap gives way to newer events', () => {
  const bg = { kind: 'background', running: false };
  const retired = { event: 'retired', cause: 'settled', at: day('12:00') };
  const st = { state: 'done' };
  assert.strictEqual(host.classify(bg, { ev: retired, st, mark: { mark: 'parked', at: day('11:00'), wokenAt: day('11:30') } }).class, 'asleep-says-finished');
  assert.strictEqual(host.classify(bg, { ev: { event: 'started', at: day('12:00') }, st: { state: 'working' }, mark: { mark: 'done', at: day('11:00') } }).class, 'interrupted');
  assert.strictEqual(host.classify(bg, { ev: { event: 'killed', at: day('12:00') }, st, mark: { mark: 'done', at: day('11:59') } }).class, 'done');
  assert.strictEqual(host.classify(bg, { ev: retired, st: { state: 'done', reapedUnsettledAt: day('09:00') } }).class, 'asleep-says-finished');
  assert.strictEqual(host.classify(bg, { ev: retired, st, mark: { mark: 'snoozed', at: day('11:00') } }).class, 'asleep-says-finished');
});

// --- ls -----------------------------------------------------------------------------------

/**
 * One host with a background session in every class: the supervisor log, job states and
 * marks as they would be at NOW. Names are the class in short.
 */
function sleepers(t, { exec: wrap } = {}) {
  const home = tmpHome(t);
  dirs(home, ['.claude']);
  const base = path.join(home, '.claude');
  const sessions = {
    aa000001: { name: 'running', state: 'working', pid: 11 },
    bb000001: { name: 'finished', state: 'done' },
    cc000001: { name: 'waiting', state: 'done' },
    dd000001: { name: 'blocked', state: 'blocked', needs: 'Which database?' },
    ee000001: { name: 'stuck', state: 'working' },
    ff000001: { name: 'interrupted', state: 'done' },
    a0000002: { name: 'reaped', state: 'working', reapedMidWorkAt: day('10:30') },
    b0000002: { name: 'by-hand', state: 'done' },
    c0000002: { name: 'empty', state: 'done' },
    d0000002: { name: 'parked', state: 'done' },
    e0000002: { name: 'done', state: 'done' },
  };
  for (const [id, s] of Object.entries(sessions)) {
    write(path.join(base, 'jobs', id, 'state.json'), { state: s.state, needs: s.needs || null, sessionId: `${id}-full`, updatedAt: day('10:00'), bridgeSessionId: `cse_01${id}`, ...(s.reapedMidWorkAt ? { reapedMidWorkAt: s.reapedMidWorkAt } : {}) });
  }
  const lines = [
    L.start(day('09:59')),
    ...Object.keys(sessions).map((id) => L.claimed(day('10:00'), id)),
    L.settled(day('11:00', ':05.000Z'), 'e0000002', 'killed'),
    L.settled(day('12:00', ':05.000Z'), 'd0000002', 'killed'),
    L.retire(day('13:00'), 'c0000002', 'empty-idle'), L.settled(day('13:00', ':00.050Z'), 'c0000002', 'done'),
    L.settled(day('14:00'), 'b0000002', 'killed'),
    L.retire(day('16:00'), 'ee000001', 'abandoned-stale', '48h', ', worker 2.1.326 (daemon 2.1.328)'), L.settled(day('16:00', ':00.050Z'), 'ee000001', 'done'),
    L.settled(day('17:00'), 'dd000001', 'blocked'),
    L.retire(day('18:00'), 'cc000001', 'idle-prompt'), L.settled(day('18:00', ':00.050Z'), 'cc000001', 'done'),
    L.retire(day('19:00'), 'bb000001', 'settled'), L.settled(day('19:00', ':00.050Z'), 'bb000001', 'done'),
    L.shutdown(day('19:30'), 'shutdown_op', 2), L.settled(day('19:30', ':00.004Z'), 'ff000001', 'killed'),
    L.workers(day('19:30', ':09.000Z')), L.claimed(day('19:30', ':10.000Z'), 'aa000001', 'fleet'),
  ];
  write(path.join(base, 'daemon.log'), logText(lines));
  write(path.join(home, 'state/marks/default/d0000002.json'), { mark: 'parked', at: day('12:00'), id: 'd0000002', handoff: '/notes/2026-11-30-handoff-parked.md' });
  write(path.join(home, 'state/marks/default/e0000002.json'), { mark: 'done', at: day('11:00'), id: 'e0000002' });
  write(path.join(base, 'sessions/11.json'), { pid: 11, kind: 'bg', jobId: 'aa000001', sessionId: 'aa000001-full', bridgeSessionId: 'session_01run', status: 'busy' });
  const agents = Object.entries(sessions).map(([id, s], i) => ({ ...(s.pid ? { pid: s.pid, status: 'busy' } : {}), id, kind: 'background', cwd: `${home}/code/x`, sessionId: `${id}-full`, name: s.name, state: s.state, startedAt: i }));
  const fx = fakeExec({ home, agents: { [base]: agents } });
  const exec = wrap ? wrap(fx.exec) : fx.exec;
  const d = hostDeps(home, { exec, live: [11], now: () => NOW, config: { hosts: HOSTS } });
  return { home, base, hostDeps: d, calls: fx.calls };
}

test('ls on a host: each background session carries its class, and a sleeping one its saved link', (t) => {
  const { hostDeps: d, calls } = sleepers(t);
  const by = Object.fromEntries(host.list(host.context(d)).sessions.map((s) => [s.name, s]));
  // without --all Claude Code leaves out a sleeping session whose state is done
  assert.deepStrictEqual(calls.filter((c) => c.args[0] === 'agents').map((c) => c.args), [['agents', '--json', '--all']]);
  assert.deepStrictEqual(Object.fromEntries(Object.entries(by).map(([n, s]) => [n, s.class])), {
    running: 'running', finished: 'asleep-says-finished', waiting: 'asleep-waiting-for-you', blocked: 'asleep-waiting-for-you',
    stuck: 'asleep-stuck', interrupted: 'interrupted', reaped: 'interrupted', 'by-hand': 'stopped-by-hand', empty: 'asleep-other',
    parked: 'parked', done: 'done',
  });
  assert.strictEqual(by.finished.link, 'https://claude.ai/code/session_01bb000001');
  assert.strictEqual(by.running.sleep, null);
  assert.strictEqual(by.parked.sleep.mark.handoff, '/notes/2026-11-30-handoff-parked.md');
  assert.strictEqual(by.interrupted.sleep.cause, 'supervisor shutdown (shutdown_op)');
});

test('a background session whose conversation a live process holds is not asleep', (t) => {
  const { base, hostDeps: d } = sleepers(t);
  write(path.join(base, 'sessions/12.json'), { pid: 12, kind: 'interactive', sessionId: 'cc000001-full' });
  d.isLive = (pid) => pid === 11 || pid === 12;
  const s = host.list(host.context(d)).sessions.find((x) => x.name === 'waiting');
  assert.deepStrictEqual([s.class, s.running, s.heldElsewhere, s.sleep], ['running', false, true, null]);
  assert.strictEqual(view.statusText(s), 'open elsewhere (same conversation)');
  assert.strictEqual(view.arrange([{ ...s, host: 'laptop' }]).unfinished, 0);
});

const names = (stdout) => stdout.split('\n').slice(1).filter((l) => /^laptop /.test(l)).map((l) => l.split(/\s{2,}/)[1]);

test('ls: possibly unfinished first, most recently asleep first, with how long and their claim; done hidden unless --all', async (t) => {
  const { hostDeps: d } = sleepers(t);
  const r = await cli(['ls'], { now: () => NOW, here: 'laptop', hostDeps: d, ssh: stubSsh().ssh });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.deepStrictEqual(names(r.stdout), ['interrupted', 'finished', 'waiting', 'blocked', 'stuck', 'by-hand', 'empty', 'reaped', 'running', 'parked']);
  assert.match(r.stdout, /finished\s+bb000001\s+asleep 1h, says finished/);
  assert.match(r.stdout, /waiting\s+cc000001\s+asleep 2h, waiting for you/);
  assert.match(r.stdout, /stuck\s+ee000001\s+asleep 4h, stuck/);
  assert.match(r.stdout, /interrupted\s+ff000001\s+asleep 29m, interrupted/);
  assert.match(r.stdout, /by-hand\s+b0000002\s+asleep 6h, stopped by hand/);
  assert.match(r.stdout, /empty\s+c0000002\s+asleep 7h, retired \(empty-idle, done\)/);
  assert.match(r.stdout, /parked\s+d0000002\s+parked 8h ago/);
  assert.match(r.stdout, /8 possibly unfinished, listed first/);
  assert.match(r.stdout, /1 marked done, hidden; --all shows them/);
  const all = await cli(['ls', '--all'], { now: () => NOW, here: 'laptop', hostDeps: d, ssh: stubSsh().ssh });
  assert.deepStrictEqual(names(all.stdout).slice(-1), ['done']);
  assert.match(all.stdout, /done\s+e0000002\s+done 9h ago/);
  const json = JSON.parse((await cli(['ls', '--json'], { here: 'laptop', hostDeps: d, ssh: stubSsh().ssh })).stdout);
  assert.strictEqual(json.unfinished, 8);
  assert.strictEqual(json.hiddenDone, 1);
  assert.strictEqual(json.sessions[0].class, 'interrupted');
});

test('ls --unfinished: only those, across hosts; an unreachable host is noted and is no failure', async (t) => {
  const { hostDeps: d } = sleepers(t);
  const remote = stubSsh({
    devbox: () => ({ ok: true, result: { home: '/home/sam', roots: [{ account: 'work' }], errors: [], sessions: [
      { account: 'work', id: 'dev00001', sessionId: 'dev00001-full', name: 'api-docs', kind: 'background', running: false, cwd: '/home/sam/client/api', class: 'asleep-waiting-for-you', link: null, sleep: { claim: 'waiting for you', since: day('19:45'), cause: 'idle-prompt', state: 'done', needs: null, mark: null } },
      { account: 'work', id: 'dev00002', name: 'live', kind: 'background', running: true, class: 'running', sleep: null },
    ] } }),
  });
  const r = await cli(['ls', '--unfinished'], { now: () => NOW, here: 'laptop', hostDeps: d, ssh: remote.ssh });
  assert.strictEqual(r.code, 0);
  const rows = r.stdout.split('\n').filter((l) => /^(laptop|devbox) /.test(l)).map((l) => l.split(/\s{2,}/)[2]);
  assert.deepStrictEqual(rows, ['api-docs', 'interrupted', 'finished', 'waiting', 'blocked', 'stuck', 'by-hand', 'empty', 'reaped']);
  assert.match(r.stdout, /^HOST\s+ACCOUNT\s+NAME\s+ID\s+ASLEEP\s+CLAIM\s+FOLDER/);
  assert.match(r.stdout, /api-docs\s+dev00001\s+15m\s+waiting for you\s+~\/client\/api/);
  assert.match(r.stdout, /devbox-two: unreachable/);
});

test('ls --unfinished --json: only those, exit 0 with hosts down', async (t) => {
  const { hostDeps: d } = sleepers(t);
  const r = await cli(['ls', '--unfinished', '--json'], { here: 'laptop', hostDeps: d, ssh: stubSsh().ssh, now: () => NOW });
  assert.strictEqual(r.code, 0);
  const j = JSON.parse(r.stdout);
  assert.deepStrictEqual([j.at, j.here], [new Date(NOW).toISOString(), 'laptop']);
  assert.deepStrictEqual(j.hosts.map((h) => [h.host, h.reachable]), [['laptop', true], ['hub', false], ['devbox', false], ['devbox-two', false]]);
  assert.strictEqual(j.sessions.length, 8);
  assert.deepStrictEqual(j.sessions.map((x) => x.name).slice(0, 2), ['interrupted', 'finished']);
  assert.deepStrictEqual(j.sessions[1].sleep, { claim: 'says finished', since: day('19:00'), cause: 'settled', state: 'done', needs: null, mark: null });
  assert.strictEqual(j.sessions.find((s) => s.name === 'blocked').needs, 'Which database?');
});

test('ls: a host that answers with an error is reachable but says so', async (t) => {
  const { hostDeps: d } = sleepers(t);
  const remote = stubSsh({ devbox: () => ({ ok: false, error: 'claude agents --json failed', code: 'failed' }) });
  const j = JSON.parse((await cli(['ls', '--unfinished', '--json'], { here: 'laptop', hostDeps: d, ssh: remote.ssh })).stdout);
  assert.deepStrictEqual(j.hosts.find((h) => h.host === 'devbox'), { host: 'devbox', reachable: true, error: 'claude agents --json failed', roots: [], errors: [] });
});

// --- marks: park and done -----------------------------------------------------------------

/** One running background session here, with what each claude call and detached spawn did. */
function oneRunning(t) {
  const home = tmpHome(t);
  dirs(home, ['.claude', 'notes']);
  const base = path.join(home, '.claude');
  write(path.join(base, 'sessions/21.json'), { pid: 21, kind: 'bg', jobId: '5e1f0001', sessionId: '5e1f0001-full', bridgeSessionId: 'session_01self', status: 'busy', statusUpdatedAt: NOW - 1000 });
  write(path.join(base, 'jobs/5e1f0001/state.json'), { state: 'working', sessionId: '5e1f0001-full', bridgeSessionId: 'session_01self' });
  write(path.join(base, 'jobs/5ee90001/state.json'), { state: 'done', sessionId: '5ee90001-full', bridgeSessionId: 'session_01slep', name: 'sleepy' });
  const agents = [
    { pid: 21, id: '5e1f0001', kind: 'background', cwd: `${home}/code/webapp`, sessionId: '5e1f0001-full', name: 'Webapp Payments', status: 'busy', state: 'working' },
    { id: '5ee90001', kind: 'background', cwd: `${home}/code/webapp`, sessionId: '5ee90001-full', name: 'sleepy', state: 'done' },
    { pid: 22, kind: 'interactive', cwd: home, sessionId: 'tty00001-full', name: 'in-a-terminal', status: 'idle' },
  ];
  const fx = fakeExec({ home, agents: { [base]: agents } });
  const marksAtStop = [];
  const exec = (bin, args, opts) => {
    if (args[0] === 'stop') marksAtStop.push(fs.existsSync(path.join(home, 'state/marks/default', `${args[1]}.json`)));
    // A new session registers its Remote Control id, which start waits for.
    if (args[0] === '--bg') write(path.join(base, 'sessions/41.json'), { pid: 41, kind: 'bg', jobId: 'abcd1234', sessionId: 'abcd1234-full', bridgeSessionId: 'session_01new' });
    return fx.exec(bin, args, opts);
  };
  const spawned = [];
  const d = hostDeps(home, { exec, live: [21, 22], now: () => NOW });
  d.spawnDetached = (bin, args, opts) => spawned.push({ bin, args, opts });
  const handoff = path.join(home, 'notes/2026-11-30-handoff-webapp-payments.md');
  write(handoff, '# handoff\n');
  return { home, base, hostDeps: d, calls: fx.calls, spawned, marksAtStop, handoff };
}

const readMark = (home, id) => JSON.parse(fs.readFileSync(path.join(home, 'state/marks/default', `${id}.json`), 'utf8'));

test('park from outside: the mark is written first, then the session is stopped on its root', async (t) => {
  const { home, hostDeps: d, calls, marksAtStop, spawned } = oneRunning(t);
  const r = await cli(['park', 'Webapp Payments', '--note', 'waiting on the API key'], { here: 'laptop', hostDeps: d, ssh: stubSsh().ssh });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.deepStrictEqual(calls.filter((c) => c.args[0] === 'stop').map((c) => [c.args[1], c.root, c.configDirSet]), [['5e1f0001', path.join(home, '.claude'), false]]);
  assert.deepStrictEqual(marksAtStop, [true]);
  assert.strictEqual(spawned.length, 0);
  const m = readMark(home, '5e1f0001');
  assert.deepStrictEqual([m.mark, m.at, m.note, m.handoff, m.sessionId, m.account], ['parked', new Date(NOW).toISOString(), 'waiting on the API key', null, '5e1f0001-full', 'default']);
  assert.match(r.stdout, /^parked\s+Webapp Payments \(5e1f0001\) on laptop, default account/);
  assert.match(r.stdout, /stop\s+stopped; its conversation is kept/);
  assert.match(r.stdout, /wake\s+agents wake 5e1f0001/);
});

test('park --self: the session is found by CLAUDE_CODE_SESSION_ID and stopped later by a detached process', async (t) => {
  const { home, hostDeps: d, calls, spawned, handoff } = oneRunning(t);
  const r = await cli(['park', '--self', '--handoff', handoff], { here: 'laptop', hostDeps: d, ssh: stubSsh().ssh, env: { CLAUDE_CODE_SESSION_ID: '5e1f0001-full' } });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.ok(!calls.some((c) => c.args[0] === 'stop'));
  assert.strictEqual(spawned.length, 1);
  const s = spawned[0];
  assert.strictEqual(s.bin, process.execPath);
  assert.strictEqual(s.args[0], '-e');
  assert.ok(s.args[1].includes(JSON.stringify(require.resolve('../lib/host.js'))));
  const job = JSON.parse(Buffer.from(/cli\(\["([A-Za-z0-9+/=]+)"\]\)/.exec(s.args[1])[1], 'base64').toString('utf8'));
  assert.deepStrictEqual(job, { op: 'stopWhenIdle', query: '5e1f0001', account: 'default', since: NOW });
  assert.ok(!('CLAUDE_CONFIG_DIR' in s.opts.env));
  assert.strictEqual(readMark(home, '5e1f0001').handoff, handoff);
  assert.match(r.stdout, /handoff\s+.*handoff-webapp-payments\.md/);
  assert.match(r.stdout, /stop\s+in a few seconds, once this reply has finished/);
  assert.match(r.stdout, /carry on agents new --from 5e1f0001/);
});

test('park naming the caller itself is a self-park too; done --self works the same way', async (t) => {
  const { home, hostDeps: d, calls, spawned } = oneRunning(t);
  const env = { CLAUDE_CODE_SESSION_ID: '5e1f0001-full' };
  await cli(['park', '5e1f0001'], { here: 'laptop', hostDeps: d, ssh: stubSsh().ssh, env });
  assert.strictEqual(spawned.length, 1);
  const r = await cli(['done', '--self', '--note', 'shipped'], { here: 'laptop', hostDeps: d, ssh: stubSsh().ssh, env });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.strictEqual(spawned.length, 2);
  assert.ok(!calls.some((c) => c.args[0] === 'stop'));
  assert.deepStrictEqual([readMark(home, '5e1f0001').mark, readMark(home, '5e1f0001').note], ['done', 'shipped']);
  assert.match(r.stdout, /^done\s+Webapp Payments/);
});

test('park and done refusals: --self outside a session, an interactive session, a missing handoff, --handoff on done', async (t) => {
  const { hostDeps: d, handoff } = oneRunning(t);
  const deps = { here: 'laptop', hostDeps: d, ssh: stubSsh().ssh };
  let r = await cli(['park', '--self'], deps);
  assert.strictEqual(r.code, 4);
  assert.match(r.error.message, /CLAUDE_CODE_SESSION_ID/);
  r = await cli(['park', 'in-a-terminal'], deps);
  assert.strictEqual(r.code, 4);
  assert.match(r.error.message, /not a background session/);
  r = await cli(['park', '5e1f0001', '--handoff', '/no/such/handoff.md'], deps);
  assert.strictEqual(r.code, 5);
  r = await cli(['done', '5e1f0001', '--handoff', handoff], deps);
  assert.strictEqual(r.code, 2);
  r = await cli(['park', '5e1f0001', '--self'], { ...deps, env: { CLAUDE_CODE_SESSION_ID: '5e1f0001-full' } });
  assert.strictEqual(r.code, 2);
  r = await cli(['park'], deps);
  assert.strictEqual(r.code, 2);
});

test('park of a session already asleep only marks it', async (t) => {
  const { home, hostDeps: d, calls } = oneRunning(t);
  const r = await cli(['park', 'sleepy'], { here: 'laptop', hostDeps: d, ssh: stubSsh().ssh });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.ok(!calls.some((c) => c.args[0] === 'stop'));
  assert.strictEqual(readMark(home, '5ee90001').mark, 'parked');
  assert.match(r.stdout, /stop\s+it was already asleep/);
});

test('park --self --dry-run names the session and a place for the handoff, and does nothing', async (t) => {
  const { home, hostDeps: d, calls, spawned } = oneRunning(t);
  const r = await cli(['park', '--self', '--dry-run'], { here: 'laptop', hostDeps: d, ssh: stubSsh().ssh, env: { CLAUDE_CODE_SESSION_ID: '5e1f0001-full' } });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.match(r.stdout, /Webapp Payments \(5e1f0001\) on laptop, default account, this session/);
  assert.ok(r.stdout.includes(`handoff  ${path.join(home, 'state', 'handoffs', '2026-11-30-webapp-payments.md')}`));
  assert.ok(!fs.existsSync(path.join(home, 'state/marks')));
  assert.strictEqual(spawned.length + calls.filter((c) => c.args[0] === 'stop').length, 0);
});

test('the detached stop waits for the reply to finish, at least the shortest wait, at most the longest', (t) => {
  const { home, base, hostDeps: d, calls } = oneRunning(t);
  let clock = NOW;
  d.now = () => clock;
  const reg = path.join(base, 'sessions/21.json');
  const entry = JSON.parse(fs.readFileSync(reg, 'utf8'));
  // busy for 10 s after the request, then idle
  d.sleep = (ms) => {
    clock += ms;
    if (clock >= NOW + 10000 && entry.status !== 'idle') write(reg, { ...entry, status: 'idle', statusUpdatedAt: clock });
  };
  const h = host.context(d);
  const r = host.stopWhenIdle(h, { query: '5e1f0001', account: 'default', since: NOW });
  assert.deepStrictEqual([r.stopped, r.why], [true, 'its reply finished']);
  assert.strictEqual(clock, NOW + 10000);
  assert.deepStrictEqual(calls.filter((c) => c.args[0] === 'stop').map((c) => c.args[1]), ['5e1f0001']);
  assert.match(fs.readFileSync(path.join(home, 'state/park.log'), 'utf8'), /default 5e1f0001: stopped, its reply finished/);
});

test('the detached stop: an idle status from before the request does not count; the longest wait stops anyway; a session gone is left', (t) => {
  const { base, hostDeps: d, calls } = oneRunning(t);
  let clock = NOW;
  d.now = () => clock;
  d.sleep = (ms) => { clock += ms; };
  write(path.join(base, 'sessions/21.json'), { pid: 21, kind: 'bg', jobId: '5e1f0001', status: 'idle', statusUpdatedAt: NOW - 5000 });
  const h = host.context(d);
  const r = host.stopWhenIdle(h, { query: '5e1f0001', account: 'default', since: NOW, maxMs: 20000 });
  assert.deepStrictEqual([r.stopped, r.why], [true, 'it was still busy at the longest wait']);
  assert.strictEqual(clock, NOW + 20000);
  write(path.join(base, 'sessions/21.json'), { pid: 21, kind: 'bg', jobId: '5e1f0001', status: 'idle', statusUpdatedAt: NOW + 1 });
  clock = NOW;
  assert.strictEqual(host.stopWhenIdle(h, { query: '5e1f0001', account: 'default', since: NOW }).stopped, true);
  assert.strictEqual(clock, NOW + 3000);
  h.isLiveNow = () => false;
  const stops = calls.filter((c) => c.args[0] === 'stop').length;
  assert.deepStrictEqual(host.stopWhenIdle(h, { query: '5e1f0001', account: 'default', since: NOW }), { stopped: false, why: 'it had already ended' });
  assert.strictEqual(calls.filter((c) => c.args[0] === 'stop').length, stops);
});

// --- waking -------------------------------------------------------------------------------

/** oneRunning, with `claude respawn` bringing the sleeping session back under a live pid with its link. */
function respawnable(t) {
  const f = oneRunning(t);
  const live = new Set([21, 22]);
  f.hostDeps.isLive = (pid) => live.has(pid);
  const inner = f.hostDeps.exec;
  f.hostDeps.exec = (bin, args, opts) => {
    if (args[0] === 'respawn') {
      write(path.join(f.base, 'sessions/31.json'), { pid: 31, kind: 'bg', jobId: args[1], sessionId: `${args[1]}-full`, bridgeSessionId: 'session_01slep' });
      live.add(31);
    }
    return inner(bin, args, opts);
  };
  return f;
}

test('wake: respawns a sleeping session on its root, prints its link (the same one), and ends a parked mark', async (t) => {
  const { home, hostDeps: d, calls } = respawnable(t);
  write(path.join(home, 'state/marks/default/5ee90001.json'), { mark: 'parked', at: day('12:00'), id: '5ee90001', handoff: '/x/handoff.md' });
  const r = await cli(['wake', 'sleepy'], { here: 'laptop', hostDeps: d, ssh: stubSsh().ssh });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.deepStrictEqual(calls.filter((c) => c.args[0] === 'respawn').map((c) => [c.args[1], c.configDirSet]), [['5ee90001', false]]);
  assert.match(r.stdout, /^woken\s+sleepy \(5ee90001\) on laptop, default account/);
  assert.match(r.stdout, /remote\s+https:\/\/claude\.ai\/code\/session_01slep \(same link\)/);
  const m = readMark(home, '5ee90001');
  assert.strictEqual(m.wokenAt, new Date(NOW).toISOString());
  assert.strictEqual(m.handoff, '/x/handoff.md');
});

test('wake: a job that keeps no name says how to name it again, with the name the last snapshot saw', async (t) => {
  const { home, base, hostDeps: d } = respawnable(t);
  write(path.join(base, 'jobs/5ee90002/state.json'), { state: 'done', sessionId: '5ee90002-full', bridgeSessionId: 'session_01slep' });
  write(path.join(home, 'state/running.json'), { savedAt: NOW - 1000, roots: { [base]: [{ id: '5ee90002', sessionId: '5ee90002-full', name: 'moved-to-bg' }] } });
  const agents = JSON.parse(d.exec('claude', ['agents'], {}).stdout);
  const inner = d.exec;
  d.exec = (bin, args, opts) => (args[0] === 'agents' ? { code: 0, stdout: JSON.stringify([...agents, { id: '5ee90002', kind: 'background', cwd: home, sessionId: '5ee90002-full', state: 'done' }]), stderr: '' } : inner(bin, args, opts));
  const r = await cli(['wake', '5ee90002'], { here: 'laptop', hostDeps: d, ssh: stubSsh().ssh });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.match(r.stdout, /note\s+its background job keeps no name, so a restart shows it as 5ee90002, not moved-to-bg; to fix that: agents open 5ee90002, then \/rename moved-to-bg/);
  const named = await cli(['wake', 'sleepy'], { here: 'laptop', hostDeps: d, ssh: stubSsh().ssh });
  assert.doesNotMatch(named.stdout, /keeps no name/);
});

test('wake leaves a running session alone', async (t) => {
  const { hostDeps: d, calls } = respawnable(t);
  const r = await cli(['wake', '5e1f0001'], { here: 'laptop', hostDeps: d, ssh: stubSsh().ssh });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.ok(!calls.some((c) => c.args[0] === 'respawn'));
  assert.match(r.stdout, /^running\s+Webapp Payments \(5e1f0001\).*already running/);
});

test('open on a parked sleeping session ends its mark, then attaches by id', async (t) => {
  const { home, hostDeps: d } = oneRunning(t);
  write(path.join(home, 'state/marks/default/5ee90001.json'), { mark: 'parked', at: day('12:00'), id: '5ee90001' });
  const spawns = [];
  const r = await cli(['open', 'sleepy'], { here: 'laptop', hostDeps: d, ssh: stubSsh().ssh, tty: true, spawn: (bin, args) => { spawns.push([bin, args]); return 0; } });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  const [argv0, ...args] = localArgv(null, 'claude', 'attach', '5ee90001');
  assert.deepStrictEqual(spawns, [[argv0, args]]);
  assert.strictEqual(readMark(home, '5ee90001').wokenAt, new Date(NOW).toISOString());
});

test('new --from: a fresh session in the parked one\'s folder and account, its prompt pointing at the handoff', async (t) => {
  const { home, hostDeps: d, calls } = oneRunning(t);
  dirs(home, ['code/webapp']);
  write(path.join(home, '.claude.json'), { projects: { [`${home}/code`]: { hasTrustDialogAccepted: true } } });
  write(path.join(home, 'state/marks/default/5ee90001.json'), { mark: 'parked', at: day('12:00'), id: '5ee90001', handoff: '/notes/2026-11-30-handoff-sleepy.md' });
  const r = await cli(['new', '--from', 'sleepy', '--name', 'sleepy-2'], { here: 'laptop', hostDeps: d, ssh: stubSsh().ssh, cwd: '/tmp' });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  const bg = calls.find((c) => c.args[0] === '--bg');
  assert.strictEqual(bg.cwd, path.join(home, 'code', 'webapp'));
  assert.strictEqual(bg.configDirSet, false);
  assert.deepStrictEqual(bg.args.slice(0, 4), ['--bg', '--name', 'sleepy-2', '--']);
  assert.strictEqual(bg.args[bg.args.length - 1], 'Read the handoff at /notes/2026-11-30-handoff-sleepy.md, written by the earlier session sleepy (5ee90001) when it was parked, and carry on from where it left off.');
  assert.match(r.stdout, /note\s+from sleepy \(5ee90001\), handoff \/notes\/2026-11-30-handoff-sleepy\.md/);
  const withWords = await cli(['new', 'Finish the tests', '--from', 'sleepy'], { here: 'laptop', hostDeps: d, ssh: stubSsh().ssh, cwd: '/tmp' });
  assert.strictEqual(withWords.code, 0);
  const last = calls.filter((c) => c.args[0] === '--bg').pop();
  assert.strictEqual(last.args[last.args.length - 1], 'Finish the tests\n\nThe handoff from the earlier session sleepy (5ee90001) is at /notes/2026-11-30-handoff-sleepy.md; read it first.');
});

test('new --from refuses a session with no handoff unless a prompt is given, and takes no folder of its own', async (t) => {
  const { home, hostDeps: d, calls } = oneRunning(t);
  dirs(home, ['code/webapp']);
  write(path.join(home, '.claude.json'), { projects: { [`${home}/code`]: { hasTrustDialogAccepted: true } } });
  const deps = { here: 'laptop', hostDeps: d, ssh: stubSsh().ssh, cwd: '/tmp' };
  let r = await cli(['new', '--from', 'sleepy'], deps);
  assert.strictEqual(r.code, 4);
  assert.match(r.error.message, /has no handoff/);
  r = await cli(['new', 'Look at the failing test', '--from', 'sleepy'], deps);
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  const bg = calls.filter((c) => c.args[0] === '--bg').pop();
  assert.strictEqual(bg.args[bg.args.length - 1], 'Look at the failing test');
  r = await cli(['new', '--from', 'sleepy', '--path', '/tmp'], deps);
  assert.strictEqual(r.code, 2);
});

// --- the view -----------------------------------------------------------------------------

test('time asleep is told in one unit', () => {
  assert.deepStrictEqual([view.ago(59 * 60000), view.ago(60 * 60000), view.ago(47 * 3600000), view.ago(48 * 3600000), view.ago(-5)], ['59m', '1h', '47h', '2d', '0m']);
});
