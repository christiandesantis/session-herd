'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const host = require('../lib/host');
const fleet = require('../lib/fleet');
const { WINDOWS, tmpHome, write, hostDeps } = require('./helpers');

const HOME = path.resolve('/home/sam');
const check = (raw) => host.checkConfig(raw, HOME);

test('no config file means the defaults: one account, this machine, nothing switched on', (t) => {
  const home = tmpHome(t);
  assert.deepStrictEqual(host.loadConfig(home, {}), { remoteControl: false, projectsRoot: home, accounts: [], hosts: [], autoDoneAfterDays: null });
});

test('a full config is read, with ~ as the home folder', () => {
  assert.deepStrictEqual(check({
    remoteControl: true,
    projectsRoot: '~/code',
    accounts: [{ name: 'work', configDir: '~/.claude-work', folders: ['~/client', '/srv/client'] }],
    hosts: [{ name: 'devbox', ssh: 'sam@devbox.lan', flag: 'd', hostnames: ['DEVBOX-VM'] }, { name: 'hub' }],
    autoDoneAfterDays: 30,
  }), {
    remoteControl: true,
    projectsRoot: path.resolve('/home/sam/code'),
    accounts: [{ name: 'work', configDir: path.resolve('/home/sam/.claude-work'), folders: [path.resolve('/home/sam/client'), path.resolve('/srv/client')] }],
    hosts: [{ name: 'devbox', ssh: 'sam@devbox.lan', flag: 'd', hostnames: ['DEVBOX-VM'] }, { name: 'hub', ssh: 'hub', flag: null, hostnames: [] }],
    autoDoneAfterDays: 30,
  });
});

test('the file is AGENTS_CONFIG, else in XDG_CONFIG_HOME, else in ~/.config', (t) => {
  assert.strictEqual(host.configPath(HOME, {}, 'linux'), path.join(HOME, '.config/session-herd/config.json'));
  assert.strictEqual(host.configPath(HOME, { XDG_CONFIG_HOME: '/x' }), path.join('/x/session-herd/config.json'));
  const home = tmpHome(t);
  const file = path.join(home, 'mine.json');
  write(file, { remoteControl: true });
  assert.strictEqual(host.context(hostDeps(home, { env: { AGENTS_CONFIG: file } })).config.remoteControl, true);
  assert.throws(() => host.loadConfig(home, { AGENTS_CONFIG: path.join(home, 'none.json') }), (e) => e.code === 'config' && /none\.json cannot be read \(ENOENT\)/.test(e.message));
});

test('a bad config is refused, naming the file and the key', (t) => {
  const home = tmpHome(t);
  const file = host.configPath(home, {});
  write(file, { remotecontrol: true });
  assert.throws(() => host.loadConfig(home, {}), (e) => e.code === 'config' && e.message.startsWith(`${file}: `) && /unknown key "remotecontrol"/.test(e.message));
  fs.writeFileSync(file, '{ "hosts": [');
  assert.throws(() => host.loadConfig(home, {}), /config\.json is not valid JSON/);
  for (const [raw, why] of [
    [[], /must be an object/],
    [{ remoteControl: 'yes' }, /"remoteControl" must be true or false/],
    [{ projectsRoot: 'code' }, /"projectsRoot" must be a folder path/],
    [{ autoDoneAfterDays: 0 }, /"autoDoneAfterDays"/],
    [{ accounts: {} }, /"accounts" must be a list/],
    [{ accounts: [{ name: 'work' }] }, /accounts\[0\]\.configDir must be a folder path/],
    [{ accounts: [{ name: '../x', configDir: '/x' }] }, /accounts\[0\] needs a "name"/],
    [{ accounts: [{ name: 'default', configDir: '/x' }] }, /kept for the default account/],
    [{ accounts: [{ name: 'a', configDir: '/x' }, { name: 'a', configDir: '/y' }] }, /used twice/],
    [{ hosts: [{ name: 'Devbox' }] }, /hosts\[0\] needs a "name" of lower-case/],
    [{ hosts: [{ name: 'a' }, { name: 'a' }] }, /listed twice/],
    [{ hosts: [{ name: 'a', flag: 'n' }] }, /free single letter/],
    [{ hosts: [{ name: 'a', flag: 'x' }, { name: 'b', flag: 'x' }] }, /free single letter/],
    [{ hosts: [{ name: 'a', ssh: '-oProxyCommand=x' }] }, /must be an ssh destination/],
    [{ hosts: [{ name: 'a', port: 22 }] }, /unknown key "port"/],
  ]) assert.throws(() => check(raw), why, JSON.stringify(raw));
});

test('hosts: names, prefixes, letters, this machine by its hostname, and its ssh destination', async () => {
  const { hosts } = check({ hosts: [{ name: 'hub', flag: 'r' }, { name: 'devbox', flag: 'd', ssh: 'dev.lan', hostnames: ['DEV-VM'] }, { name: 'devbox-two' }] });
  const f = { hosts, here: 'laptop' };
  assert.deepStrictEqual(fleet.hostOrder(f), ['laptop', 'hub', 'devbox', 'devbox-two']);
  assert.deepStrictEqual(fleet.hostOrder({ hosts, here: 'devbox' }), ['devbox', 'hub', 'devbox-two']);
  assert.strictEqual(fleet.pickHost({}, f), null);
  assert.strictEqual(fleet.pickHost({ r: true }, f), 'hub');
  assert.strictEqual(fleet.pickHost({ host: 'devbox' }, f), 'devbox');
  assert.strictEqual(fleet.pickHost({ host: 'devbox-t' }, f), 'devbox-two');
  assert.strictEqual(fleet.pickHost({ host: 'laptop' }, f), 'laptop');
  assert.throws(() => fleet.pickHost({ host: 'dev' }, f), /unknown host "dev"; hosts are laptop, hub, devbox, devbox-two/);
  assert.throws(() => fleet.pickHost({ r: true, d: true }, f), /use -r or -d, not both/);
  assert.throws(() => fleet.pickHost({ r: true, host: 'hub' }, f), /use --host or -r, not both/);
  assert.deepStrictEqual(['laptop', 'hub', 'devbox-two'].map((n) => fleet.hostFlag(n, f)), ['', '-r', '--host devbox-two']);
  assert.strictEqual(fleet.thisHost(hosts, { env: {}, hostname: 'dev-vm.local' }), 'devbox');
  assert.strictEqual(fleet.thisHost(hosts, { env: {}, hostname: 'Elsewhere.lan' }), 'elsewhere');
  assert.strictEqual(fleet.thisHost(hosts, { env: { AGENTS_HOST: 'hub' }, hostname: 'x' }), 'hub');
  const aliases = [];
  await fleet.run('devbox', { op: 'list' }, { ...f, ssh: async (alias) => { aliases.push(alias); return { code: 255, stdout: '', stderr: 'down' }; } });
  assert.deepStrictEqual(aliases, ['dev.lan']);
});

test('the remote command finds node without a login shell, and lib/host.js answers there from stdin alone', { skip: WINDOWS && 'another host answers with sh' }, (t) => {
  const cp = require('node:child_process');
  const home = tmpHome(t);
  const b64 = Buffer.from(JSON.stringify({ op: 'nope' })).toString('base64');
  const command = fleet.remoteCommand(b64);
  assert.match(command, /\/opt\/homebrew\/bin\/node/);
  const input = `${fs.readFileSync(require.resolve('../lib/host.js'), 'utf8')}\nmodule.exports.cli(process.argv.slice(2));\n`;
  const r = cp.spawnSync('/bin/sh', ['-c', command], { input, encoding: 'utf8', cwd: home, env: { HOME: home, PATH: path.dirname(process.execPath) } });
  assert.deepStrictEqual(JSON.parse(r.stdout.trim()), { ok: false, error: 'unknown operation nope', code: 'usage' }, r.stderr);
});

test('claude is AGENTS_CLAUDE_BIN, else the first on PATH, else where the installer puts it, else the bare name', { skip: WINDOWS && 'see windows.test.js' }, (t) => {
  const home = tmpHome(t);
  const bin = (env) => host.context({ home, env, config: {} }).claudeBin;
  const make = (p) => { write(p, ''); fs.chmodSync(p, 0o755); return p; };
  assert.strictEqual(host.findBin('claude', { PATH: '' }, [path.join(home, 'none')]), 'claude');
  const local = make(path.join(home, '.local/bin/claude'));
  assert.strictEqual(bin({ PATH: '' }), local);
  const first = make(path.join(home, 'tools/claude'));
  assert.strictEqual(bin({ PATH: `relative:${path.join(home, 'none')}:${path.join(home, 'tools')}` }), first);
  assert.strictEqual(bin({ PATH: path.join(home, 'tools'), AGENTS_CLAUDE_BIN: '/opt/claude' }), '/opt/claude');
});

test('versions compare by number', () => {
  assert.deepStrictEqual([['2.1.299', '2.1.299'], ['2.1.300', '2.1.299'], ['2.1.99', '2.1.299'], ['3.0.0', '2.1.299'], ['2.0.999', '2.1.0']].map(([a, b]) => host.olderThan(a, b)), [false, false, true, false, true]);
});
