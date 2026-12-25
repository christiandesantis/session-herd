'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { parse } = require('../lib/args');
const { HELP } = require('../agents.js');
const { sshProgram } = require('../lib/fleet');
const { commandLine, quote, configPath } = require('../lib/host');
const { WINDOWS, WORK, HOSTS, localArgv, tmpHome, write, dirs, trust, fakeExec, hostDeps, cli, stubSsh } = require('./helpers');

const REMOTE_CLAUDE = '/home/sam/.local/bin/claude';

/** This machine with one running background session, and the other hosts in its config unless told otherwise. */
function localHost(t, { hosts = HOSTS, ...fake } = {}) {
  const home = tmpHome(t);
  dirs(home, ['.claude']);
  const base = path.join(home, '.claude');
  write(path.join(base, 'sessions/11.json'), { pid: 11, kind: 'bg', jobId: 'aaa00001', sessionId: 'aaa00001-full', bridgeSessionId: 'session_01loc' });
  const fx = fakeExec({ home, agents: { [base]: [{ pid: 11, id: 'aaa00001', kind: 'background', cwd: `${home}/x`, sessionId: 'aaa00001-full', name: 'here-one', status: 'idle', state: 'done' }] }, ...fake });
  return { home, hostDeps: hostDeps(home, { exec: fx.exec, live: [11], config: { hosts } }), calls: fx.calls };
}

const row = (over) => ({ account: 'default', id: 'dev00001', sessionId: 'dev00001-full', name: 'dev-one', kind: 'background', running: true, status: 'idle', state: 'done', cwd: '/home/sam/x', class: 'running', sleep: null, ...over });
const usual = { account: 'default', dir: '/home/sam/.claude', plain: true };
const work = { account: 'work', dir: '/home/sam/.claude-work', plain: false };
const listed = (sessions, roots = [usual]) => () => ({ ok: true, result: { home: '/home/sam', claudeBin: REMOTE_CLAUDE, roots, errors: [], sessions } });
const found = (by, session, root = usual) => ({ ok: true, result: { by, matches: session ? [{ session, root }] : [], claudeBin: REMOTE_CLAUDE, home: '/home/sam' } });
const none = () => found(null, null);

/** A spawn that records what would have run. */
function spawner() {
  const spawned = [];
  return { spawned, spawn: (bin, args, opts = {}) => { spawned.push({ argv: [bin, ...args], cwd: opts.cwd }); return 0; } };
}

// --- arguments, help, hosts ---------------------------------------------------------------

test('args: flags anywhere, host letters from the config, and a prompt after --', () => {
  const p = parse(['open', 'webapp', '-r'], { hostFlags: ['r'] });
  assert.deepStrictEqual([p.cmd, p.positional, p.opts.r], ['open', ['webapp'], true]);
  const n = parse(['new', '--name', 'x', '--host=devbox', '--', '--weird', 'prompt']);
  assert.deepStrictEqual([n.positional, n.opts.name, n.opts.host, n.after], [[], 'x', 'devbox', ['--weird', 'prompt']]);
  assert.throws(() => parse(['ls', '--bogus']), /unknown flag/);
  assert.throws(() => parse(['ls', '-r']), /unknown flag -r/);
  assert.throws(() => parse(['ls', '--r'], { hostFlags: ['r'] }), /unknown flag/);
  assert.throws(() => parse(['ls', '--all=yes']), /takes no value/);
  assert.throws(() => parse(['new', '--name']), /needs a value/);
});

test('help and version answer even with a broken config, and an unknown command is a usage error', async (t) => {
  const home = tmpHome(t);
  write(configPath(home, {}), '{ broken');
  const deps = { hostDeps: hostDeps(home) };
  for (const argv of [['help'], ['--help'], ['ls', '-h']]) assert.strictEqual((await cli(argv, deps)).stdout, `${HELP}\n`);
  assert.match((await cli(['version'], deps)).stdout, /^\d+\.\d+\.\d+\n$/);
  const broken = await cli(['ls'], deps);
  assert.deepStrictEqual([broken.error.code, /config\.json is not valid JSON/.test(broken.error.message)], ['config', true]);
  const r = await cli(['toString'], { hostDeps: hostDeps(tmpHome(t)) });
  assert.strictEqual(r.code, 2);
});

test('nothing the CLI prints uses emoji', async (t) => {
  const local = localHost(t);
  const r = await cli(['ls'], { here: 'laptop', ssh: stubSsh().ssh, hostDeps: local.hostDeps });
  for (const s of [r.stdout, HELP]) assert.ok(!/\p{Extended_Pictographic}/u.test(s));
});

// --- ls -----------------------------------------------------------------------------------

test('ls with no config: one machine, one account, no ssh, and no columns for either', async (t) => {
  const local = localHost(t, { hosts: [] });
  const { ssh, calls } = stubSsh();
  const r = await cli(['ls'], { here: 'laptop', ssh, hostDeps: local.hostDeps });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.match(r.stdout, /^NAME\s+ID\s+STATUS\s+KIND\s+FOLDER\nhere-one\s+aaa00001\s+idle, done\s+background\s+~\/x\n$/);
  assert.deepStrictEqual(calls, []);
});

test('ls: every host at the same time over ssh, this one in-process, an unreachable one listed and not fatal', async (t) => {
  const local = localHost(t);
  let running = 0;
  let most = 0;
  const slow = (sessions, roots) => async () => {
    most = Math.max(most, ++running);
    await new Promise((r) => { setTimeout(r, 50); });
    running--;
    return listed(sessions, roots)();
  };
  const { ssh, calls } = stubSsh({
    devbox: slow([row({ account: 'work', status: 'busy', state: 'working', cwd: '/home/sam/client/portal' })], [usual, work]),
    'devbox-two': slow([row({ id: null, sessionId: 'ff000001-full', name: 'in-term', kind: 'interactive', state: null, class: null, cwd: '/home/sam/code' })]),
  });
  const r = await cli(['ls'], { here: 'laptop', ssh, hostDeps: local.hostDeps });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.strictEqual(most, 2, 'the two slow hosts ran at the same time');
  assert.deepStrictEqual(calls.map((c) => c.alias).sort(), ['devbox', 'devbox-two', 'hub']);
  assert.ok(calls.every((c) => c.input.includes('module.exports.cli(process.argv.slice(2))')));
  assert.match(r.stdout, /^HOST\s+ACCOUNT\s+NAME\s+ID\s+STATUS\s+KIND\s+FOLDER\n/);
  assert.match(r.stdout, /laptop\s+default\s+here-one\s+aaa00001\s+idle, done\s+background\s+~\/x/);
  assert.match(r.stdout, /devbox\s+work\s+dev-one\s+dev00001\s+busy, working\s+background\s+~\/client\/portal/);
  assert.match(r.stdout, /devbox-two\s+default\s+in-term\s+ff000001\s+idle\s+interactive\s+~\/code/);
  assert.match(r.stdout, /\nhub: unreachable \(ssh: connect to host hub port 22: Connection timed out\)\n$/);
});

test('ls --host and a host letter ask that host alone, --account keeps one account', async (t) => {
  const local = localHost(t);
  const { ssh, calls } = stubSsh({ hub: listed([row({ name: 'central' }), row({ id: 'eee00001', account: 'work', name: 'other' })], [usual, work]) });
  for (const pick of [['-r'], ['--host', 'hub']]) {
    const r = await cli(['ls', ...pick], { here: 'laptop', ssh, hostDeps: local.hostDeps });
    assert.match(r.stdout, /central/);
    assert.doesNotMatch(r.stdout, /here-one/);
  }
  assert.deepStrictEqual([...new Set(calls.map((c) => c.alias))], ['hub']);
  const mine = JSON.parse((await cli(['ls', '-r', '--account', 'work', '--json'], { here: 'laptop', ssh, hostDeps: local.hostDeps })).stdout);
  assert.deepStrictEqual(mine.sessions.map((s) => s.name), ['other']);
});

// --- Claude Code itself -------------------------------------------------------------------

test('Claude Code missing or too old: a clear error and exit 6, and a list elsewhere still works', async (t) => {
  const missing = localHost(t, { hosts: [], version: null });
  let r = await cli(['ls'], { here: 'laptop', hostDeps: missing.hostDeps });
  assert.deepStrictEqual([r.code, r.error.code], [6, 'claude-missing']);
  assert.match(r.error.message, /^Claude Code is not installed on this host, or not on PATH.*code\.claude\.com\/docs\/en\/setup/);
  const old = localHost(t, { version: '2.1.298 (Claude Code)' });
  r = await cli(['summary', 'x', '--host', 'laptop'], { here: 'laptop', hostDeps: old.hostDeps });
  assert.deepStrictEqual([r.code, r.error.code], [6, 'claude-old']);
  assert.match(r.error.message, /^Claude Code 2\.1\.298 is too old: agents needs 2\.1\.299 or later\. Update it with: claude update$/);
  r = await cli(['ls'], { here: 'laptop', hostDeps: old.hostDeps, ssh: stubSsh({ devbox: listed([row()]) }).ssh });
  assert.strictEqual(r.code, 0);
  assert.match(r.stdout, /dev-one[^]*laptop: failed \(Claude Code 2\.1\.298 is too old/);
});

// --- finding a session --------------------------------------------------------------------

test('a name on two hosts is refused with the matches and how to pick', async (t) => {
  const local = localHost(t);
  const { ssh } = stubSsh({ devbox: () => found('name', row({ id: 'd1000001', name: 'dup' }), work), 'devbox-two': () => found('name', row({ id: 'e1000001', name: 'dup' })) });
  const r = await cli(['peek', 'dup'], { here: 'laptop', ssh, hostDeps: local.hostDeps });
  assert.strictEqual(r.code, 2);
  assert.match(r.error.message, /"dup" matches 2 sessions; pick one with --host or --account, or give the id \(not reachable: hub\):/);
  assert.match(r.error.message, /\n {2}devbox {2}work {2}dup {2}d1000001 {2}background\n {2}devbox-two {2}default {2}dup {2}e1000001 {2}background$/);
});

test('an id found here is taken without asking the others; an exact name beats part of one', async (t) => {
  const local = localHost(t);
  const { ssh, calls } = stubSsh({ devbox: () => found('part', row({ name: 'here-one-more' })) });
  assert.strictEqual((await cli(['peek', 'aaa00001'], { here: 'laptop', ssh, hostDeps: local.hostDeps })).code, 0);
  assert.deepStrictEqual(calls, []);
  const r = await cli(['stop', 'here-one'], { here: 'laptop', ssh, hostDeps: local.hostDeps });
  assert.match(r.stdout, /^stopped here-one \(aaa00001\) on laptop; its conversation is kept: agents open aaa00001 restarts it\n$/);
  assert.deepStrictEqual(local.calls.filter((c) => c.args[0] === 'stop').map((c) => c.args), [['stop', 'aaa00001']]);
});

test('no session of that name, or a named host that is down: exit 5 and 3', async (t) => {
  const local = localHost(t);
  const deps = { here: 'laptop', ssh: stubSsh({ devbox: none }).ssh, hostDeps: local.hostDeps };
  let r = await cli(['peek', 'nope'], deps);
  assert.deepStrictEqual([r.code, r.error.message], [5, 'no session "nope" on laptop, devbox (not reachable: hub, devbox-two)']);
  r = await cli(['peek', 'nope', '--host', 'hub'], deps);
  assert.deepStrictEqual([r.code, r.error.code], [3, 'unreachable']);
});

// --- new and trust ------------------------------------------------------------------------

test('new on another host: the request, without the caller\'s folder, and how to open it', async (t) => {
  const local = localHost(t);
  const session = row({ id: 'ab123456', name: 'job', cwd: '/home/sam/code/webapp', link: 'https://claude.ai/code/session_01x' });
  const { ssh, calls } = stubSsh({ 'devbox-two': () => ({ ok: true, result: { id: 'ab123456', name: 'job', sessionId: 'x', dir: session.cwd, account: 'default', link: session.link, session, remoteControl: true, notes: [] } }) });
  const r = await cli(['new', '--project', 'webapp', '--name', 'job', '--remote-control', '--host', 'devbox-two', '--', 'do the thing'], { here: 'laptop', ssh, hostDeps: local.hostDeps, cwd: '/somewhere' });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.deepStrictEqual(calls[0].req, { op: 'start', project: 'webapp', name: 'job', prompt: 'do the thing', remoteControl: true });
  assert.strictEqual(r.stdout, 'started  job  (id ab123456) on devbox-two, default account\nfolder   /home/sam/code/webapp\nremote   https://claude.ai/code/session_01x\nopen     agents open --host devbox-two ab123456\n');
});

test('new: the prompt is the bare words or everything after --, never both; a refusal keeps its code', async (t) => {
  const local = localHost(t);
  const seen = [];
  const { ssh } = stubSsh({ devbox: (req) => { seen.push(req); return { ok: false, error: 'refused: /x is not trusted', code: 'untrusted' }; } });
  const run = (...argv) => cli(['new', ...argv, '--host', 'devbox'], { here: 'laptop', ssh, hostDeps: local.hostDeps });
  const r = await run('reply', 'OK');
  assert.deepStrictEqual([seen.pop().prompt, r.code, r.error.code, r.error.message], ['reply OK', 4, 'untrusted', 'devbox: refused: /x is not trusted']);
  assert.strictEqual((await cli(['new', 'one', '--', 'two'], { here: 'laptop', hostDeps: local.hostDeps })).code, 2);
  assert.strictEqual((await run('--project', 'a', '--path', '/b')).code, 2);
  assert.strictEqual((await run('--remote-control', '--no-remote-control')).code, 2);
});

test('new --path on another host: this machine\'s home becomes ~ there', async (t) => {
  const local = localHost(t);
  const { ssh, calls } = stubSsh({ devbox: () => ({ ok: false, error: 'x', code: 'failed' }) });
  await cli(['new', '--path', path.join(local.home, 'code/x'), '--host', 'devbox', 'go'], { here: 'laptop', ssh, hostDeps: local.hostDeps, cwd: local.home });
  assert.deepStrictEqual(calls[0].req, { op: 'start', path: '~/code/x', prompt: 'go' });
});

test('new here starts in the caller\'s folder', async (t) => {
  const local = localHost(t, { hosts: [], bg: () => { write(path.join(local.home, '.claude/jobs/abcd1234/state.json'), { sessionId: 'abcd1234-full' }); return { code: 0, stdout: 'backgrounded · abcd1234 · fresh\n', stderr: '' }; } });
  dirs(local.home, ['code/webapp*']);
  trust(path.join(local.home, '.claude.json'), [path.join(local.home, 'code')]);
  const r = await cli(['new', 'hello'], { here: 'laptop', hostDeps: local.hostDeps, cwd: path.join(local.home, 'code/webapp') });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.strictEqual(local.calls.find((c) => c.args[0] === '--bg').cwd, path.join(local.home, 'code/webapp'));
  assert.match(r.stdout, /^started {2}fresh {2}\(id abcd1234\) on laptop, default account\nfolder .*[\\/]code[\\/]webapp\nopen {5}agents open abcd1234\n$/);
});

test('trust opens Claude Code in the folder for the person to answer, and writes nothing itself', async (t) => {
  const local = localHost(t, { hosts: [] });
  dirs(local.home, ['code/webapp*']);
  const dir = path.join(local.home, 'code/webapp');
  const file = path.join(local.home, '.claude.json');
  write(file, { projects: {} });
  const deps = { here: 'laptop', hostDeps: local.hostDeps, cwd: dir };
  const { spawn, spawned } = spawner();
  // the person says no: still untrusted, and the command never says otherwise
  let r = await cli(['trust'], { ...deps, tty: true, spawn });
  assert.deepStrictEqual([r.code, r.error.code], [4, 'untrusted']);
  assert.deepStrictEqual(spawned, [{ argv: localArgv(null, 'claude'), cwd: dir }]);
  assert.strictEqual(require('node:fs').readFileSync(file, 'utf8'), '{"projects":{}}');
  // the person says yes, which Claude Code records
  r = await cli(['trust'], { ...deps, tty: true, spawn: () => { trust(file, [dir]); return 0; } });
  assert.strictEqual(r.code, 0);
  assert.match(r.stdout, /is trusted now\n$/);
  r = await cli(['trust'], { ...deps, tty: true, spawn: () => assert.fail('already trusted') });
  assert.match(r.stdout, /is already trusted\n$/);
});

test('trust without a terminal refuses, and --print gives the command', async (t) => {
  const local = localHost(t, { hosts: [] });
  dirs(local.home, ['code/webapp*']);
  write(path.join(local.home, '.claude.json'), { projects: {} });
  const deps = { here: 'laptop', hostDeps: local.hostDeps, cwd: local.home, tty: false };
  assert.strictEqual((await cli(['trust', '--project', 'webapp'], deps)).code, 4);
  const r = await cli(['trust', '--project', 'webapp', '--print'], deps);
  const dir = quote(path.join(local.home, 'code', 'webapp'), process.platform);
  assert.strictEqual(r.stdout, WINDOWS ? `Set-Location -LiteralPath ${dir}; ${commandLine(localArgv(null, 'claude'), 'win32')}\n` : `cd ${dir} && env -u CLAUDE_CONFIG_DIR claude\n`);
  assert.strictEqual((await cli(['trust'], deps)).code, 4, 'the home folder is never kept as trusted');
});

// --- open and agent view ------------------------------------------------------------------

test('open attaches by id: here as it is, on another host over ssh -t, each on its account', async (t) => {
  const local = localHost(t);
  const { ssh } = stubSsh({ devbox: (req) => (req.query === 'dev-one' ? found('name', row(), work) : none()), hub: (req) => (req.query === 'central' ? found('name', row({ id: 'bbb00001' })) : none()) });
  const { spawn, spawned } = spawner();
  for (const name of ['here-one', 'dev-one', 'central']) assert.strictEqual((await cli(['open', name], { here: 'laptop', ssh, hostDeps: local.hostDeps, tty: true, spawn })).code, 0);
  assert.deepStrictEqual(spawned.map((s) => s.argv), [
    localArgv(null, 'claude', 'attach', 'aaa00001'),
    [sshProgram(), '-t', 'devbox', `cd ~ && env CLAUDE_CONFIG_DIR=/home/sam/.claude-work ${REMOTE_CLAUDE} attach dev00001`],
    [sshProgram(), '-t', 'hub', `cd ~ && env -u CLAUDE_CONFIG_DIR ${REMOTE_CLAUDE} attach bbb00001`],
  ]);
});

test('open without a terminal refuses and names --print, which prints the command', async (t) => {
  const local = localHost(t);
  const deps = { here: 'laptop', ssh: stubSsh().ssh, hostDeps: local.hostDeps, tty: false };
  const r = await cli(['open', 'here-one'], deps);
  assert.strictEqual(r.code, 4);
  assert.match(r.error.message, /agents open here-one --print/);
  assert.strictEqual((await cli(['open', 'here-one', '--print'], deps)).stdout, `${commandLine(localArgv(null, 'claude', 'attach', 'aaa00001'), process.platform)}\n`);
  assert.strictEqual((await cli(['open'], deps)).code, 4);
  assert.strictEqual((await cli(['open', '--print'], deps)).code, 2);
});

test('open refuses a session that is open in a terminal', async (t) => {
  const local = localHost(t);
  const { ssh } = stubSsh({ devbox: () => found('name', row({ id: null, name: 'in-term', kind: 'interactive' })) });
  const r = await cli(['open', 'in-term', '--host', 'devbox'], { here: 'laptop', ssh, hostDeps: local.hostDeps, tty: true, spawn: () => assert.fail('nothing to open') });
  assert.strictEqual(r.code, 4);
  assert.match(r.error.message, /already open in a terminal/);
});

test('open with no name: a numbered list of background sessions, then the one picked is opened', async (t) => {
  const local = localHost(t);
  const { ssh } = stubSsh({ devbox: listed([row({ account: 'work' }), row({ id: null, name: 'in-term', kind: 'interactive' })], [usual, work]) });
  const { spawn, spawned } = spawner();
  const asked = [];
  const deps = (reply) => ({ here: 'laptop', ssh, hostDeps: local.hostDeps, tty: true, spawn, ask: async (q) => { asked.push(q); return reply; } });
  let r = await cli(['open'], deps('2'));
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.match(r.stdout, /\n1\s+laptop\s+default\s+here-one\s+aaa00001[^]*\n2\s+devbox\s+work\s+dev-one\s+dev00001/);
  assert.match(r.stdout, /hub: unreachable/);
  assert.deepStrictEqual(asked, ['open which (1-2, Enter for none): ']);
  assert.deepStrictEqual(spawned.map((s) => s.argv.slice(0, 3)), [[sshProgram(), '-t', 'devbox']]);
  r = await cli(['open'], deps(''));
  assert.match(r.stdout, /nothing opened/);
  assert.strictEqual((await cli(['open'], deps('9'))).code, 2);
  assert.strictEqual(spawned.length, 1);
});

test('agents alone opens agent view: in this folder, on its account, with Remote Control only when the config says so', async (t) => {
  const home = tmpHome(t);
  dirs(home, ['.claude', '.claude-work', 'client', 'code']);
  trust(path.join(home, '.claude-work/.claude.json'), [path.join(home, 'client')]);
  const deps = (config) => ({ here: 'laptop', hostDeps: hostDeps(home, { exec: fakeExec({ home }).exec, config }), tty: true });
  const { spawn, spawned } = spawner();
  await cli([], { ...deps({}), cwd: path.join(home, 'code'), spawn });
  assert.deepStrictEqual(spawned.pop(), { argv: localArgv(null, 'claude', 'agents'), cwd: path.join(home, 'code') });
  // the work account does not trust ~/code, so it opens in the folder the config gives it
  await cli(['--account', 'work'], { ...deps({ accounts: [WORK], remoteControl: true }), cwd: path.join(home, 'code'), spawn });
  assert.deepStrictEqual(spawned.pop(), { argv: localArgv(path.join(home, '.claude-work'), 'claude', 'agents', '--settings', '{"remoteControlAtStartup":true}'), cwd: path.join(home, 'client') });
  assert.strictEqual((await cli(['--account', 'nope'], { ...deps({}), cwd: home, spawn })).code, 4);
  assert.strictEqual((await cli([], { ...deps({}), tty: false, cwd: home, spawn })).code, 4);
  assert.strictEqual(spawned.length, 0);
});

// --- reading ------------------------------------------------------------------------------

test('summary, search and read go to the session\'s host by its exact id and account', async (t) => {
  const local = localHost(t);
  const sess = row({ account: 'work', running: false, state: 'blocked', status: null, class: 'asleep-waiting-for-you' });
  const { ssh, calls } = stubSsh({
    devbox: (req) => {
      if (req.op === 'find') return found('name', sess, work);
      if (req.op === 'summary') return { ok: true, result: { session: sess, name: 'dev-one', title: 'A title', job: { state: 'blocked', tempo: 'blocked', detail: 'needs a decision', needs: 'pick A or B', suggestedReply: 'A', intent: 'build it', updatedAt: '2026-11-26T10:00:00.000Z' }, intent: 'build it', intentFrom: 'job', turns: 12, prompts: [{ turn: 11, at: '2026-11-26T09:00:00.000Z', text: 'and now?' }], lastMessage: { turn: 12, at: '2026-11-26T09:59:00.000Z', text: 'A or B?' }, subagents: [{ id: 'a1', parent: null, type: 'Explore', description: 'look around', running: true }], transcript: '/w/dev00001-full.jsonl' } };
      if (req.op === 'search') return { ok: true, result: { session: sess, words: req.words, total: 3, offset: 0, limit: 2, next: 2, turns: 12, matches: [{ turn: 9, from: 'user', at: '2026-11-26T08:00:00.000Z', part: 'reply', snippet: '...the deploy key...' }, { turn: 4, from: 'peer', at: null, part: 'prompt', snippet: 'deploy key' }] } };
      return { ok: true, result: { session: sess, from: 4, to: 5, total: 12, turns: [{ turn: 4, from: 'user', at: '2026-11-26T08:00:00.000Z', prompt: 'do it', items: [{ type: 'text', text: 'done' }] }, { turn: 5, from: 'command', at: null, prompt: '/model opus', items: [{ type: 'output', text: 'Set model' }] }] } };
    },
  });
  const deps = { here: 'laptop', ssh, hostDeps: local.hostDeps };
  const last = () => calls[calls.length - 1].req;
  let r = await cli(['summary', 'dev-one', '--host', 'devbox'], deps);
  assert.deepStrictEqual(last(), { op: 'summary', query: 'dev00001', account: 'work' });
  assert.match(r.stdout, /^dev-one {2}dev00001 {2}on devbox, work account\ntitle {4}A title\nstatus {3}stopped \(blocked\)\njob {6}blocked, updated 2026-11-26 10:00 UTC\ndetail {3}needs a decision\nneeds {4}pick A or B\nreply {4}A \(suggested\)\nasked {4}build it\n/);
  assert.match(r.stdout, /turns {4}12; agents read --host devbox dev00001 --turns 11-12/);
  assert.match(r.stdout, /last prompts:\n {2}turn 11, 2026-11-26 09:00 UTC:\n {4}and now\?\n\nrunning subagents:\n {2}Explore: look around\n\nlast message \(turn 12, 2026-11-26 09:59 UTC\):\n {2}A or B\?/);
  r = await cli(['search', 'dev-one', 'deploy', 'key', '--limit', '2', '--host', 'devbox'], deps);
  assert.deepStrictEqual(last(), { op: 'search', query: 'dev00001', account: 'work', words: ['deploy', 'key'], limit: 2, tools: false });
  assert.match(r.stdout, /3 of 12 turns hold "deploy" and "key"; newest first, 1-2 shown/);
  assert.match(r.stdout, /read one: agents read --host devbox dev00001 --turns 9; more: --offset 2/);
  r = await cli(['read', 'dev-one', '--turns', '4-5', '--host', 'devbox'], deps);
  assert.deepStrictEqual(last(), { op: 'read', query: 'dev00001', account: 'work', turns: '4-5', tools: false });
  assert.match(r.stdout, /turns 4-5 of 12\n\n=== turn 4 \(user, 2026-11-26 08:00 UTC\)\n {2}do it\n\n--- assistant\n {2}done\n\n=== turn 5 \(command, \)\n {2}\/model opus\n\n--- output\n {2}Set model/);
  assert.strictEqual((await cli(['search', 'dev-one'], deps)).code, 2);
  assert.strictEqual((await cli(['read', 'dev-one'], deps)).code, 2);
});
