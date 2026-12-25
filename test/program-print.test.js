'use strict';

const test = require('node:test');
const assert = require('node:assert');
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { machine } = require('./program');
const { WINDOWS, tmpHome, dirs } = require('./helpers');

test('the line open --print gives works in the shell a person pastes it into', (t) => {
  const { home, env, run, json } = machine(t);
  json('new', '--name', 'here', 'go');
  const line = run(['open', 'here', '--print']).stdout.trim();
  const powershell = path.join(process.env.SystemRoot || '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const [shell, ...flags] = WINDOWS ? [powershell, '-NoProfile', '-NonInteractive', '-Command'] : ['/bin/sh', '-c'];
  const r = cp.spawnSync(shell, [...flags, line], { encoding: 'utf8', cwd: home, env });
  assert.strictEqual(r.status, 0, `${line}\n${r.stdout}${r.stderr}`);
  assert.strictEqual(JSON.parse(r.stdout).attached, json('ls').sessions[0].id);
});

test('programs that save the same state at once all succeed, and leave one whole file', async (t) => {
  const home = tmpHome(t);
  dirs(home, ['.claude']);
  const script = `const host = require(${JSON.stringify(require.resolve('../lib/host'))}); for (let n = 0; n < 40; n++) host.snapshot(host.context({ home: ${JSON.stringify(home)}, env: {}, config: {} }));`;
  const codes = await Promise.all([1, 2, 3, 4].map(() => new Promise((r) => { cp.spawn(process.execPath, ['-e', script], { stdio: 'inherit' }).on('exit', r); })));
  assert.deepStrictEqual(codes, [0, 0, 0, 0]);
  const dir = path.dirname(require('../lib/host').snapshot(require('../lib/host').context({ home, env: {}, config: {} })).file);
  assert.deepStrictEqual(fs.readdirSync(dir), ['running.json']);
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'running.json'), 'utf8')).savedAt);
});
