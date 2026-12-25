'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const host = require('../lib/host');
const { WORK, tmpHome, write, dirs, fakeExec, hostDeps } = require('./helpers');

const HOUR = 3600 * 1000;

/**
 * A default and a work account after a reboot: the snapshot lists four sessions, the work
 * supervisor died with a worker on its roster that started after the snapshot.
 */
function rebooted(t) {
  const home = tmpHome(t);
  dirs(home, ['.claude', '.claude-work']);
  const base = path.join(home, '.claude');
  const work = path.join(home, '.claude-work');
  const job = (root, id, state) => write(path.join(root, 'jobs', id, 'state.json'), { state, name: `n-${id}`, sessionId: `${id}-full` });
  job(base, 'aaaa0001', 'done'); // running at the reboot
  job(base, 'aaaa0002', 'done'); // stopped with `claude stop` after the snapshot, after it finished a turn
  job(base, 'aaaa0003', 'stopped'); // stopped before it finished a turn
  job(base, 'aaaa0005', 'blocked'); // already back (something else respawned it)
  job(work, 'bbbb0001', 'working'); // on the dead supervisor's roster only
  write(path.join(base, 'daemon.log'), [
    '[t] [bg] bg claimed-spare aaaa0001 (shell)',
    '[t] [bg] bg claimed-spare aaaa0002 (shell)',
    '[t] [bg] bg settled aaaa0002 (killed)',
    '[t] [bg] bg claimed-spare aaaa0003 (shell)',
    '[t] [bg] bg settled aaaa0003 (killed)',
  ].join('\n'));
  write(path.join(base, 'sessions/77.json'), { pid: 77, kind: 'bg', jobId: 'aaaa0005', sessionId: 'aaaa0005-full' });
  write(path.join(work, 'daemon/roster.json'), { supervisorPid: 4242, workers: { bbbb0001: { pid: 4243 } } });
  const now = 100 * HOUR;
  write(path.join(home, 'state/running.json'), {
    savedAt: now - 2 * HOUR,
    roots: { [base]: ['aaaa0001', 'aaaa0002', 'aaaa0003', 'aaaa0004', 'aaaa0005'].map((id) => ({ id })) },
  });
  const fx = fakeExec({ home });
  const h = host.context(hostDeps(home, { exec: fx.exec, live: [77], uptime: 60, now: () => now, config: { accounts: [WORK] } }));
  return { home, h, calls: fx.calls, base, work };
}

test('boot respawns only what the reboot stopped', (t) => {
  const { h, calls, work } = rebooted(t);
  const r = host.boot(h);
  const by = Object.fromEntries(r.plan.map((p) => [p.id, p.result]));
  assert.deepStrictEqual(by, {
    aaaa0001: 'respawned',
    aaaa0002: 'skipped: stopped on purpose',
    aaaa0003: 'skipped: stopped on purpose',
    aaaa0004: 'skipped: removed',
    aaaa0005: 'skipped: already running',
    bbbb0001: 'respawned',
  });
  const respawns = calls.filter((c) => c.args[0] === 'respawn');
  assert.deepStrictEqual(respawns.map((c) => [c.args[1], c.root]), [['aaaa0001', path.join(h.home, '.claude')], ['bbbb0001', work]]);
  assert.strictEqual(respawns[0].configDirSet, false);
});

test('boot decides everything before the first respawn', (t) => {
  const { h, base } = rebooted(t);
  const inner = h.exec;
  h.exec = (bin, args, opts) => {
    // a respawn starts the supervisor, which may rewrite the other sessions' state
    if (args[0] === 'respawn') write(path.join(base, 'jobs/aaaa0002/state.json'), { state: 'done' });
    return inner(bin, args, opts);
  };
  const plan = host.boot(h).plan;
  assert.strictEqual(plan.find((p) => p.id === 'aaaa0002').result, 'skipped: stopped on purpose');
});

test('boot --dry-run respawns nothing and writes nothing', (t) => {
  const { h, calls } = rebooted(t);
  const r = host.boot(h, { dryRun: true });
  assert.strictEqual(r.plan.find((p) => p.id === 'aaaa0001').result, 'would respawn');
  assert.ok(!calls.some((c) => c.args[0] === 'respawn'));
  assert.ok(!fs.existsSync(path.join(h.stateDir, 'boot.json')));
});

test('a live supervisor\'s roster is not a reboot', (t) => {
  const { h } = rebooted(t);
  h.isLive = (pid) => pid === 77 || pid === 4242;
  assert.ok(!host.bootPlan(h).some((p) => p.id === 'bbbb0001'));
});

test('boot logs what it did and marks that it ran', (t) => {
  const { h } = rebooted(t);
  host.boot(h);
  const log = fs.readFileSync(path.join(h.stateDir, 'boot.log'), 'utf8');
  assert.match(log, /default aaaa0001 n-aaaa0001 \(snapshot\): respawned/);
  assert.match(log, /work bbbb0001 n-bbbb0001 \(roster\): respawned/);
  assert.ok(JSON.parse(fs.readFileSync(path.join(h.stateDir, 'boot.json'), 'utf8')).at > 0);
});

test('snapshot keeps the list a reboot left until boot has run, then records what runs', (t) => {
  const { h, base } = rebooted(t);
  const before = fs.readFileSync(path.join(h.stateDir, 'running.json'), 'utf8');
  assert.strictEqual(host.snapshot(h).saved, false);
  assert.strictEqual(fs.readFileSync(path.join(h.stateDir, 'running.json'), 'utf8'), before);
  host.boot(h);
  write(path.join(base, 'sessions/88.json'), { pid: 88, kind: 'bg', jobId: 'aaaa0001', sessionId: 'aaaa0001-full', name: 'n' });
  write(path.join(base, 'sessions/89.json'), { pid: 89, kind: 'interactive', sessionId: 'x' });
  h.isLive = (pid) => [77, 88, 89].includes(pid);
  const r = host.snapshot(h);
  assert.strictEqual(r.saved, true);
  const saved = JSON.parse(fs.readFileSync(path.join(h.stateDir, 'running.json'), 'utf8'));
  assert.deepStrictEqual(saved.roots[base].map((e) => e.id).sort(), ['aaaa0001', 'aaaa0005']);
});

test('the supervisor log gives each session its last event', (t) => {
  const { h, base } = rebooted(t);
  const rec = host.lifecycle(h, { account: 'default', dir: base });
  assert.strictEqual(rec.sessions.aaaa0001.event, 'started');
  assert.strictEqual(rec.sessions.aaaa0002.event, 'killed');
});

/**
 * Four sessions in the snapshot, each ended a different way before the reboot: killed by a
 * supervisor shutdown, stopped by hand, parked by hand, and put to sleep by the supervisor.
 */
function endedFourWays(t) {
  const home = tmpHome(t);
  dirs(home, ['.claude']);
  const base = path.join(home, '.claude');
  const ids = ['cccc0001', 'cccc0002', 'cccc0003', 'cccc0004'];
  for (const id of ids) write(path.join(base, 'jobs', id, 'state.json'), { state: 'done', name: `n-${id}`, sessionId: `${id}-full` });
  write(path.join(base, 'daemon.log'), [
    ...ids.map((id) => `[2026-11-30T10:00:00.000Z] [bg] bg claimed-spare ${id} (shell)`),
    '[2026-11-30T11:00:00.000Z] [bg] bg settled cccc0002 (killed)',
    '[2026-11-30T11:30:00.000Z] [bg] bg settled cccc0003 (killed)',
    '[2026-11-30T11:45:00.000Z] [bg] bg retire cccc0004: settled, idle 60m',
    '[2026-11-30T11:45:00.050Z] [bg] bg settled cccc0004 (done)',
    '[2026-11-30T12:00:00.000Z] [supervisor] shutting down (cause=signal, uptime=7200s, leases=0, live_workers=1)',
    '[2026-11-30T12:00:00.004Z] [bg] bg settled cccc0001 (killed)',
    '',
  ].join('\n'));
  write(path.join(home, 'state/marks/default/cccc0003.json'), { mark: 'parked', at: '2026-11-30T11:29:58.000Z', id: 'cccc0003' });
  const now = Date.parse('2026-11-30T12:05:00.000Z');
  write(path.join(home, 'state/running.json'), { savedAt: now - 3 * HOUR, roots: { [base]: ids.map((id) => ({ id })) } });
  const fx = fakeExec({ home });
  const h = host.context(hostDeps(home, { exec: fx.exec, uptime: 60, now: () => now }));
  return { h, calls: fx.calls };
}

test('boot respawns a session a supervisor shutdown killed, and not one stopped by hand, parked or put to sleep', (t) => {
  const { h, calls } = endedFourWays(t);
  const by = Object.fromEntries(host.boot(h).plan.map((p) => [p.id, p.result]));
  assert.deepStrictEqual(by, {
    cccc0001: 'respawned',
    cccc0002: 'skipped: stopped on purpose',
    cccc0003: 'skipped: parked',
    cccc0004: 'skipped: asleep (retired by its supervisor: settled)',
  });
  assert.deepStrictEqual(calls.filter((c) => c.args[0] === 'respawn').map((c) => c.args[1]), ['cccc0001']);
});

test('a shutdown kill is respawned even when the job state says stopped', (t) => {
  const { h } = endedFourWays(t);
  write(path.join(h.home, '.claude/jobs/cccc0001/state.json'), { state: 'stopped', sessionId: 'cccc0001-full' });
  assert.strictEqual(host.bootPlan(h).find((p) => p.id === 'cccc0001').skip, null);
});

test('under systemd each respawn runs in its own scope, so the supervisor outlives the unit', (t) => {
  const home = tmpHome(t);
  const linux = (env) => host.context(hostDeps(home, { platform: 'linux', env }));
  assert.deepStrictEqual(host.respawnCommand(linux({}), 'aaaa0001'), ['claude', ['respawn', 'aaaa0001']]);
  assert.deepStrictEqual(host.respawnCommand(linux({ INVOCATION_ID: 'x' }), 'aaaa0001'), ['systemd-run', [
    '--user', '--scope', '--collect', '--quiet', '--description=Claude Code background supervisor (agents boot)',
    'claude', 'respawn', 'aaaa0001']]);
  const mac = host.context(hostDeps(home, { platform: 'darwin', env: { INVOCATION_ID: 'x' } }));
  assert.deepStrictEqual(host.respawnCommand(mac, 'aaaa0001'), ['claude', ['respawn', 'aaaa0001']]);
});

test('boot: a job that keeps no name is respawned, and the log says how to name it again', (t) => {
  const { home, h, base } = rebooted(t);
  write(path.join(base, 'jobs/aaaa0006/state.json'), { state: 'done', sessionId: 'aaaa0006-full' });
  const snap = JSON.parse(fs.readFileSync(path.join(home, 'state/running.json'), 'utf8'));
  snap.roots[base].push({ id: 'aaaa0006', sessionId: 'aaaa0006-full', name: 'moved-to-bg' }, { id: 'aaaa0007', sessionId: 'aaaa0007-full', name: 'aaaa0007' });
  write(path.join(base, 'jobs/aaaa0007/state.json'), { state: 'done', sessionId: 'aaaa0007-full' });
  write(path.join(home, 'state/running.json'), snap);
  const plan = host.boot(h).plan;
  const p = plan.find((x) => x.id === 'aaaa0006');
  // One that already came back nameless ran under its id, which says nothing about its name.
  assert.deepStrictEqual(plan.filter((x) => x.id === 'aaaa0007').map((x) => [x.name, x.result]), [[null, 'respawned']]);
  assert.strictEqual(p.name, 'moved-to-bg');
  assert.strictEqual(p.result, 'respawned (its background job keeps no name, so a restart shows it as aaaa0006, not moved-to-bg; to fix that: agents open aaaa0006, then /rename moved-to-bg)');
  assert.match(fs.readFileSync(path.join(home, 'state/boot.log'), 'utf8'), /aaaa0006 moved-to-bg \(snapshot\): respawned \(its background job keeps no name/);
});
