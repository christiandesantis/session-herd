'use strict';

/** What differs on Windows and can be checked by itself. Paths are Windows paths only there, so some of it runs only there. */

const test = require('node:test');
const assert = require('node:assert');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const host = require('../lib/host');
const send = require('../lib/send');
const { WINDOWS, WORK, tmpHome, write, dirs, trust, fakeExec, hostDeps } = require('./helpers');

const onWindows = { skip: !WINDOWS && 'needs Windows' };

test('the config and state folders are the ones Windows gives a program', () => {
  const home = path.resolve('/home/sam');
  const env = { APPDATA: path.resolve('/r'), LOCALAPPDATA: path.resolve('/l') };
  assert.strictEqual(host.configPath(home, env, 'win32'), path.join(env.APPDATA, 'session-herd', 'config.json'));
  assert.strictEqual(host.statePath(home, env, 'win32'), path.join(env.LOCALAPPDATA, 'session-herd'));
  assert.strictEqual(host.configPath(home, {}, 'win32'), path.join(home, 'AppData', 'Roaming', 'session-herd', 'config.json'));
  assert.strictEqual(host.statePath(home, {}, 'win32'), path.join(home, 'AppData', 'Local', 'session-herd'));
  assert.strictEqual(host.statePath(home, { ...env, XDG_STATE_HOME: path.resolve('/x') }, 'win32'), path.join(path.resolve('/x'), 'session-herd'));
});

test('a live session is a live pid whose program is Claude Code', () => {
  const live = (table) => {
    const calls = [];
    const h = host.context({ home: path.resolve('/home/sam'), platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, config: {}, exec: (bin, args) => { calls.push([bin, ...args]); return { code: 0, stdout: table, stderr: '' }; } });
    const r = [h.isLive(process.pid), h.isLive(process.pid)];
    assert.strictEqual(calls.length, 1, 'one list of programs serves every check');
    assert.match(calls[0][0], /^C:\\Windows.System32.tasklist\.exe$/);
    assert.strictEqual(r[0], r[1]);
    return r[0];
  };
  const line = (name) => `"System","4","Services","0","144 K"\r\n"${name}","${process.pid}","Console","1","69,964 K"\r\n`;
  assert.deepStrictEqual(['claude.exe', 'Claude.exe', '2.1.358', 'node.exe', 'notclaude.exe'].map((n) => live(line(n))), [true, true, true, false, false]);
  assert.strictEqual(live('"System","4","Services","0","144 K"\r\n'), false);
  assert.strictEqual(live(''), true, 'with no list to look in, a live pid is enough');
});

test('a pid that has ended is not live, whatever runs', () => {
  const { pid } = cp.spawnSync(process.execPath, ['-e', '']);
  const h = host.context({ home: path.resolve('/home/sam'), platform: 'win32', env: {}, config: {}, exec: () => assert.fail('no need to look') });
  assert.strictEqual(h.isLive(pid), false);
});

test('an npm, pnpm or yarn shim gives the program it runs; another script gives none', (t) => {
  const home = tmpHome(t);
  const exe = path.join(home, 'node_modules', 'pkg', 'claude.exe');
  write(exe, '');
  const target = (text) => {
    const file = path.join(home, 'claude.cmd');
    write(file, text);
    return host.shimTarget(file);
  };
  const sub = ['node_modules', 'pkg', 'claude.exe'].join(path.sep);
  assert.strictEqual(target(`@ECHO off\r\nCALL :find_dp0\r\n"%dp0%\\${sub}"   %*\r\n`), exe);
  assert.strictEqual(target(`@SETLOCAL\r\n@"%~dp0\\${sub}"   %*\r\n`), exe);
  assert.strictEqual(target(`"%dp0%\\${sub.replace('pkg', 'gone')}" %*\r\n`), null);
  assert.strictEqual(target('@node "%~dp0\\claude.js" %*\r\n'), null);
  assert.strictEqual(host.shimTarget(path.join(home, 'none.cmd')), null);
});

test('claude is found on PATH, a .exe before a .cmd, or where an installer puts it, and never by a bare name', (t) => {
  const home = tmpHome(t);
  const native = path.join(home, '.local', 'bin', 'claude.exe');
  const bin = (dirsOnPath, extra = {}) => host.context({ home, platform: 'win32', env: { PATH: dirsOnPath.join(';'), ...extra }, config: {} }).claudeBin;
  assert.strictEqual(bin([]), native, 'the place to name when there is none');
  const npm = path.join(home, 'AppData', 'Roaming', 'npm');
  write(path.join(npm, 'claude.cmd'), `"%dp0%\\bin${path.sep}claude.exe" %*\r\n`);
  write(path.join(npm, 'bin', 'claude.exe'), '');
  assert.strictEqual(bin([]), path.join(npm, 'bin', 'claude.exe'));
  write(native, '');
  assert.strictEqual(bin([]), native);
  assert.strictEqual(bin(['relative', `"${npm}"`]), path.join(npm, 'bin', 'claude.exe'), 'PATH comes first, and may be quoted');
  const both = path.join(home, 'both');
  write(path.join(both, 'claude.cmd'), '@echo no\r\n');
  assert.strictEqual(bin([both]), native, 'a script nothing can be read from is passed over');
  write(path.join(both, 'claude.exe'), '');
  assert.strictEqual(bin([both]), path.join(both, 'claude.exe'));
  assert.strictEqual(bin([both], { AGENTS_CLAUDE_BIN: path.join(npm, 'claude.cmd') }), path.join(npm, 'bin', 'claude.exe'));
});

test('a script whose program cannot be read is refused, not run through a shell', (t) => {
  const home = tmpHome(t);
  const file = path.join(home, 'claude.cmd');
  write(file, '@node x.js %*\r\n');
  const h = host.context({ home, platform: 'win32', env: { AGENTS_CLAUDE_BIN: file }, config: {}, exec: () => assert.fail('nothing is run') });
  assert.throws(() => host.list(h), (e) => e.code === 'claude-missing' && /AGENTS_CLAUDE_BIN to the path of claude\.exe/.test(e.message));
});

test('a line to paste is one PowerShell reads back as the same words', () => {
  const q = (s) => host.quote(s, 'win32');
  assert.deepStrictEqual(['C:\\code\\app', 'C:\\my code', 'it\'s', '$HOME', '100%', 'a "b"', '', '-x'].map(q), ['C:\\code\\app', '"C:\\my code"', '"it\'s"', '\'$HOME\'', '\'100%\'', '\'a "b"\'', '\'\'', '-x']);
  assert.strictEqual(q('a \u2019 $'), '\'a \u2019\u2019 $\'', 'PowerShell takes a curly quote for a straight one');
  assert.strictEqual(host.commandLine(['C:\\Program Files\\nodejs\\node.exe', 'x'], 'win32'), '& "C:\\Program Files\\nodejs\\node.exe" x');
  assert.strictEqual(host.commandLine(['C:\\node.exe', 'x y'], 'win32'), 'C:\\node.exe "x y"');
  assert.strictEqual(host.commandLine(['env', 'it\'s'], 'linux'), 'env \'it\'\\\'\'s\'');
});

test('an account\'s environment has one CLAUDE_CONFIG_DIR, whatever case the caller wrote it in', () => {
  const h = { env: { Claude_Config_Dir: 'x', Path: 'p' }, platform: 'win32' };
  assert.deepStrictEqual(host.rootEnv(h, { plain: true }), { Path: 'p' });
  assert.deepStrictEqual(host.rootEnv(h, { plain: false, dir: 'y' }), { Path: 'p', CLAUDE_CONFIG_DIR: 'y' });
});

test('a pipe is a reply address the receiver can parse', () => {
  const socket = '\\\\.\\pipe\\LOCAL\\cc-msg-00ff';
  const m = send.build({ sender: { kind: 'session', host: 'pc', account: 'default', name: 'a', ref: 'a', socket, mode: 'auto' }, target: { host: 'pc', account: 'work' }, body: 'hi' });
  assert.deepStrictEqual([m.from, m.hint], [`uds:${socket}`, null]);
});

test('send refuses, before connecting, a session on Windows whose key is missing or whose address is no pipe of this machine', async (t) => {
  const home = tmpHome(t);
  const base = path.join(home, '.claude');
  const reg = { pid: 21, kind: 'bg', jobId: 'aaaa0001', sessionId: 'aaaa0001-full', peerProtocol: 1 };
  const agents = { [base]: [{ pid: 21, id: 'aaaa0001', kind: 'background', cwd: home, sessionId: 'aaaa0001-full', name: 'one', status: 'idle' }] };
  const deps = hostDeps(home, { exec: fakeExec({ home, agents }).exec, live: [21], platform: 'win32' });
  const refused = (e) => e.code === 'refused' && /left no key/.test(e.message);
  for (const [address, withKey] of [['\\\\.\\pipe\\herd-none', false], ['\\\\elsewhere\\pipe\\herd-none', true]]) {
    write(path.join(base, 'sessions/21.json'), { ...reg, messagingSocketPath: address });
    if (withKey) write(path.join(base, 'sessions', `21.${crypto.createHash('sha256').update(address.toLowerCase()).digest('hex')}.key`), { peerToken: 'x' });
    await assert.rejects(host.handle({ op: 'send', query: 'one', frame: {} }, deps), refused, address);
  }
});

test('project names and folders may be written with either slash; a path is no project name', onWindows, (t) => {
  const home = tmpHome(t);
  dirs(home, ['.claude', 'code/webapp*']);
  const h = host.context(hostDeps(home, { config: {} }));
  const webapp = path.join(home, 'code', 'webapp');
  assert.deepStrictEqual([host.resolveProject(h, 'code\\webapp'), host.resolveProject(h, 'code/webapp\\'), host.resolveProject(h, 'webapp')], [webapp, webapp, webapp]);
  for (const bad of ['C:\\code', 'c:/code', 'C:code', '\\code', '\\\\server\\share', '.\\x', '..\\x', '~\\x', 'a\\..\\b']) assert.throws(() => host.resolveProject(h, bad), (e) => e.code === 'usage', bad);
  for (const p of ['~\\code\\webapp', '~/code/webapp', webapp, webapp.replace(/\\/g, '/'), '.\\webapp', '..\\code\\webapp\\']) assert.strictEqual(host.resolvePath(h, p, path.join(home, 'code')), webapp, p);
});

test('the home folder and an account\'s folder are known in any case', onWindows, (t) => {
  const home = tmpHome(t);
  dirs(home, ['.claude', '.claude-work', 'client/portal']);
  const h = host.context(hostDeps(home, { exec: fakeExec({ home }).exec, config: { accounts: [WORK] }, env: { CLAUDE_CONFIG_DIR: path.join(home, '.CLAUDE-WORK') } }));
  assert.throws(() => host.start(h, { path: home.toUpperCase() }), (e) => e.code === 'refused' && /home folder/.test(e.message));
  assert.deepStrictEqual(host.roots(h).map((r) => [r.account, r.plain]), [['default', true], ['work', false]]);
  assert.strictEqual(host.rootFor(h, path.join(home, 'CLIENT', 'portal')).account, 'work');
});

test('trust is found as Claude Code writes it: forward slashes, any case, and through a short name or a junction', onWindows, (t) => {
  const home = tmpHome(t);
  dirs(home, ['.claude', 'code/a long folder name', 'other']);
  const real = path.join(home, 'code', 'a long folder name');
  trust(path.join(home, '.claude.json'), [real.replace(/\\/g, '/').replace(/^[A-Z]/, (d) => d.toLowerCase())]);
  const [root] = host.roots(host.context(hostDeps(home, { config: {} })));
  fs.symlinkSync(real, path.join(home, 'link'), 'junction');
  for (const p of [real, real.toUpperCase(), path.join(real, 'deeper'), path.join(home, 'link')]) assert.strictEqual(host.trusted(root, p), true, p);
  assert.strictEqual(host.trusted(root, path.join(home, 'other')), false);
});

test('a transcript is found in the folder Claude Code names after a Windows path', onWindows, (t) => {
  const root = { dir: tmpHome(t) };
  const file = path.join(root.dir, 'projects', 'C--Users-sam-my-shop-1', 'sid.jsonl');
  write(file, '');
  write(path.join(root.dir, 'projects', 'a', 'sid.jsonl'), '');
  assert.strictEqual(host.transcriptFile(root, { sessionId: 'sid', cwd: 'C:\\Users\\sam\\my shop_1' }, null), file);
});

test('a state file another program holds for a moment is still replaced', onWindows, async (t) => {
  const home = tmpHome(t);
  dirs(home, ['.claude']);
  const h = host.context(hostDeps(home, { config: {} }));
  const { file } = host.snapshot(h);
  const hold = `$f = [IO.File]::Open('${file}', 'Open', 'Read', 'None'); [Console]::Out.WriteLine('held'); Start-Sleep -Milliseconds 700; $f.Close()`;
  const holder = cp.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', hold], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => { holder.stdout.once('data', r); });
  assert.throws(() => fs.readFileSync(file), (e) => e.code === 'EBUSY', 'it is held');
  const later = host.snapshot({ ...h, now: () => 7 });
  assert.strictEqual(later.saved, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).savedAt, 7);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['running.json']);
});
