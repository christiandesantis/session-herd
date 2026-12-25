'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const host = require('../lib/host');
const { WINDOWS, WORK, tmpHome, write, dirs, trust, fakeExec, hostDeps } = require('./helpers');

function setup(t, { bg, config, ...fake } = {}) {
  const home = tmpHome(t);
  dirs(home, ['.claude', '.claude-work', 'code/webapp*', 'client/portal*']);
  trust(path.join(home, '.claude.json'), [path.join(home, 'code')]);
  trust(path.join(home, '.claude-work/.claude.json'), [path.join(home, 'client')]);
  const fx = fakeExec({
    home,
    ...fake,
    bg: bg || ((args, opts, root) => {
      write(path.join(root, 'jobs/abcd1234/state.json'), { sessionId: 'abcd1234-full' });
      write(path.join(root, 'sessions/999.json'), { pid: 999, kind: 'bg', jobId: 'abcd1234', sessionId: 'abcd1234-full', bridgeSessionId: 'session_01new' });
      return { code: 0, stdout: 'Starting background service…\nbackgrounded · abcd1234 · fix-it\n  claude agents  list sessions\n', stderr: '' };
    }),
  });
  return { home, h: host.context(hostDeps(home, { exec: fx.exec, config: { accounts: [WORK], ...config } })), calls: fx.calls, checks: fx.checks };
}

test('start: Remote Control when asked for, before the name; the prompt after --, in the project folder', (t) => {
  const { home, h, calls } = setup(t);
  const r = host.start(h, { project: 'webapp', name: 'fix-it', prompt: '-starts with a dash', remoteControl: true, waitMs: 0 });
  const bg = calls.find((c) => c.args[0] === '--bg');
  assert.deepStrictEqual(bg.args, ['--bg', '--remote-control', '--name', 'fix-it', '--', '-starts with a dash']);
  assert.strictEqual(bg.cwd, path.join(home, 'code/webapp'));
  assert.strictEqual(bg.configDirSet, false);
  assert.deepStrictEqual({ id: r.id, name: r.name, sessionId: r.sessionId, account: r.account, link: r.link }, {
    id: 'abcd1234', name: 'fix-it', sessionId: 'abcd1234-full', account: 'default', link: 'https://claude.ai/code/session_01new',
  });
});

test('start: a folder, a worktree is passed on', (t) => {
  const { home, h, calls } = setup(t);
  const r = host.start(h, { project: 'portal', worktree: 'ticket-9', waitMs: 0 });
  const bg = calls.find((c) => c.args[0] === '--bg');
  assert.deepStrictEqual(bg.args, ['--bg', '--worktree', 'ticket-9']);
  assert.strictEqual(bg.root, path.join(home, '.claude-work'));
  assert.strictEqual(r.account, 'work');
});

test('start: no project or path means the caller\'s folder, and there is none on another host', (t) => {
  const { home, h, calls } = setup(t);
  host.start(h, { cwd: path.join(home, 'code/webapp'), prompt: 'hello', waitMs: 0 });
  assert.strictEqual(calls.find((c) => c.args[0] === '--bg').cwd, path.join(home, 'code/webapp'));
  assert.throws(() => host.start(h, { prompt: 'hello' }), (e) => e.code === 'usage' && /give --project or --path/.test(e.message));
});

test('start: Remote Control follows the config unless the command says otherwise', (t) => {
  const { h, calls } = setup(t, { config: { remoteControl: true } });
  const args = () => calls.filter((c) => c.args[0] === '--bg').pop().args;
  host.start(h, { project: 'webapp', waitMs: 0 });
  assert.deepStrictEqual(args(), ['--bg', '--remote-control']);
  host.start(h, { project: 'webapp', remoteControl: false, waitMs: 0 });
  assert.deepStrictEqual(args(), ['--bg']);
});

test('start: an untrusted folder is refused with the command that asks, before claude starts', (t) => {
  const { home, h, calls } = setup(t);
  dirs(home, ['side/library*']);
  assert.throws(() => host.start(h, { project: 'library' }), (e) => e.code === 'untrusted' && e.message.includes(`run agents trust --path ${path.join(home, 'side/library')} in a terminal`));
  assert.ok(!calls.some((c) => c.args[0] === '--bg'));
});

test('start: Claude Code\'s own trust refusal is reported the same way', (t) => {
  const { home, h } = setup(t, { bg: () => ({ code: 1, stdout: '', stderr: 'Workspace not trusted. Run `claude` in /x once and accept the trust prompt, then retry.\n' }) });
  write(path.join(home, '.claude.json'), 'not json');
  assert.throws(() => host.start(h, { project: 'webapp' }), (e) => e.code === 'untrusted');
});

test('start: the home folder is refused as a --path, and --project takes no path', (t) => {
  const { home, h } = setup(t);
  assert.throws(() => host.start(h, { path: home }), (e) => e.code === 'refused');
  assert.throws(() => host.start(h, { project: home }), (e) => e.code === 'usage' && /--path/.test(e.message));
  assert.throws(() => host.start(h, { project: 'webapp', path: home }), (e) => e.code === 'usage');
});

test('start: --path takes any folder, relative to the caller', (t) => {
  const { home, h, calls } = setup(t);
  dirs(home, ['code/scratch']);
  host.start(h, { path: 'scratch', cwd: path.join(home, 'code'), waitMs: 0 });
  assert.strictEqual(calls.find((c) => c.args[0] === '--bg').cwd, path.join(home, 'code/scratch'));
});

test('start: a session with no prompt is reported as waiting idle, and a missing link is noted', (t) => {
  const { h } = setup(t, { bg: () => ({ code: 0, stdout: 'backgrounded · 1234abcd · idle-one (idle \u2014 send a prompt to start)\n', stderr: '' }) });
  const r = host.start(h, { project: 'webapp', name: 'idle-one', remoteControl: true, waitMs: 0 });
  assert.strictEqual(r.name, 'idle-one');
  assert.strictEqual(r.link, null);
  assert.ok(r.notes.some((n) => /waits idle/.test(n)));
  assert.ok(r.notes.some((n) => /no Remote Control link yet/.test(n)));
});

test('start: an account that is not signed in is refused with the command that signs in, before claude starts', (t) => {
  const { home, h, calls } = setup(t, { auth: { code: 1, stdout: '{"loggedIn":false,"authMethod":"none"}' } });
  assert.throws(() => host.start(h, { project: 'webapp' }), (e) => e.code === 'claude-login' && /not signed in on the default account. Sign in with: claude auth login$/.test(e.message));
  assert.throws(() => host.start(h, { project: 'portal' }), (e) => e.message.endsWith(WINDOWS ? `$env:CLAUDE_CONFIG_DIR = '${home}\\.claude-work'; claude auth login` : `CLAUDE_CONFIG_DIR=${home}/.claude-work claude auth login`));
  assert.deepStrictEqual(calls, []);
});

test('start: a sign-in answer that cannot be read is no refusal', (t) => {
  const { h } = setup(t, { auth: { code: 1, stdout: 'unknown command auth' } });
  assert.strictEqual(host.start(h, { project: 'webapp', waitMs: 0 }).id, 'abcd1234');
});
