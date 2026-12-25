'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const service = require('../lib/service');
const { WINDOWS, tmpHome, write, hostDeps, cli } = require('./helpers');

/** A machine whose systemctl and loginctl are recorded; `answers` gives a call's result by its verb. */
function machine(t, { platform = 'linux', env = {}, answers = {} } = {}) {
  const home = tmpHome(t);
  const calls = [];
  const exec = (bin, args) => {
    calls.push([bin, ...args]);
    return { code: 0, stdout: '', stderr: '', ...(answers[bin === 'loginctl' ? 'loginctl' : args[1]] || {}) };
  };
  const deps = { hostDeps: hostDeps(home, { exec, platform, env }) };
  return { home, dir: path.join(home, '.config', 'systemd', 'user'), calls, deps };
}

test('install writes the units, enables them, and says when they only start at login', { skip: WINDOWS && 'systemd is Linux only' }, async (t) => {
  const { dir, calls, deps } = machine(t, { answers: { loginctl: { stdout: 'no\n' } } });
  const r = await cli(['service', 'install'], deps);
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['session-herd-boot.service', 'session-herd-snapshot.service', 'session-herd-snapshot.timer']);
  assert.deepStrictEqual(calls.filter((c) => c[0] === 'systemctl').map((c) => c.slice(2).join(' ')), ['show-environment', 'daemon-reload', 'enable session-herd-boot.service', 'enable --now session-herd-snapshot.timer']);
  assert.match(r.stdout, /loginctl enable-linger/);
  const boot = fs.readFileSync(path.join(dir, 'session-herd-boot.service'), 'utf8');
  assert.ok(boot.includes(`ExecStart="${process.execPath}" "${require.resolve('../agents.js')}" boot\n`));
  assert.ok(boot.includes('Environment="PATH=/usr/bin"\n'));
});

test('unit values are quoted for systemd', () => {
  const files = service.unitFiles({ node: '/opt/my node/bin/node', script: '/x/$y/100%/agents.js', env: { PATH: '/a "b"\\c:/50%', AGENTS_CONFIG: 'two\nlines', SECRET: 'never' } });
  const text = files['session-herd-snapshot.service'];
  assert.ok(text.includes('ExecStart="/opt/my node/bin/node" "/x/$$y/100%%/agents.js" snapshot\n'), text);
  assert.ok(text.includes('Environment="PATH=/a \\"b\\"\\\\c:/50%%"\n'), text);
  assert.ok(!/AGENTS_CONFIG|SECRET/.test(text));
});

test('install --dry-run shows the units and writes nothing', async (t) => {
  const { dir, calls, deps } = machine(t);
  const r = await cli(['service', 'install', '--dry-run'], deps);
  assert.match(r.stdout, /# .*session-herd-boot\.service\n\[Unit\][^]*OnUnitActiveSec=5min[^]*\(dry run: nothing written\)\n$/);
  assert.ok(!fs.existsSync(dir));
  assert.deepStrictEqual(calls, []);
});

test('refused where there is no systemd: another system, or no user manager', async (t) => {
  let r = await cli(['service', 'install'], machine(t, { platform: 'darwin' }).deps);
  assert.deepStrictEqual([r.code, r.error.code], [4, 'refused']);
  assert.match(r.error.message, /Linux only.*agents boot/);
  r = await cli(['service', 'install', '--dry-run'], machine(t, { platform: 'win32' }).deps);
  assert.deepStrictEqual([r.code, r.error.code], [4, 'refused'], 'units are no plan for Windows');
  const none = machine(t, { answers: { 'show-environment': { code: 1, stderr: 'Failed to connect to bus: No medium found\n' } } });
  r = await cli(['service', 'install'], none.deps);
  assert.match(r.error.message, /no systemd user manager answers here: Failed to connect to bus/);
  assert.ok(!fs.existsSync(none.dir));
});

test('status and uninstall', { skip: WINDOWS && 'systemd is Linux only' }, async (t) => {
  const { home, dir, calls, deps } = machine(t, { answers: { 'is-enabled': { stdout: 'enabled\n' }, loginctl: { stdout: 'yes\n' } } });
  assert.match((await cli(['service'], deps)).stdout, /session-herd-boot\.service\s+not installed\n.*not installed\nlast snapshot none yet\n$/);
  assert.match((await cli(['service', 'uninstall'], deps)).stdout, /^nothing installed/);
  await cli(['service', 'install'], deps);
  write(path.join(home, 'state/running.json'), { savedAt: Date.parse('2026-11-30T10:00:00.000Z'), roots: {} });
  assert.match((await cli(['service', 'status'], deps)).stdout, /boot\.service\s+on\n.*timer\s+on\nlast snapshot 2026-11-30 10:00 UTC\n$/);
  calls.length = 0;
  await cli(['service', 'uninstall'], deps);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  assert.deepStrictEqual(calls.map((c) => c.slice(2).join(' ')), ['show-environment', 'disable --now session-herd-boot.service', 'disable --now session-herd-snapshot.timer', 'daemon-reload']);
  assert.strictEqual((await cli(['service', 'bogus'], deps)).code, 2);
});
