'use strict';

const test = require('node:test');
const assert = require('node:assert');
const cp = require('node:child_process');
const path = require('node:path');
const { machine } = require('./program');
const { dirs } = require('./helpers');

test('the argv of open and trust runs as it is, on the session\'s account, whatever the caller has set', (t) => {
  const { home, env, run, json } = machine(t);
  const client = path.join(home, 'client', 'portal');
  const work = path.join(home, '.claude-work');
  json('new', '--name', 'here', 'go');
  assert.strictEqual(run(['new', '--path', client, '--name', 'there', 'go']).status, 0);
  const attach = (name, configDir) => {
    const { argv } = json('open', name);
    const r = cp.spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', cwd: home, env: { ...env, CLAUDE_CONFIG_DIR: configDir } });
    assert.strictEqual(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  assert.strictEqual(attach('here', work).configDir, null);
  assert.strictEqual(attach('there', path.join(home, '.claude')).configDir, work);
  assert.strictEqual(json('trust').trusted, true, 'the case and slashes of a trusted path do not matter on Windows');
  dirs(home, ['code/new*']);
  const asked = json('trust', '--project', 'new');
  assert.deepStrictEqual([asked.trusted, asked.argv.length > 0], [false, true]);
  const refused = run(['new', '--project', 'new', 'x', '--json']);
  assert.deepStrictEqual([refused.status, JSON.parse(refused.stdout).code], [4, 'untrusted']);
});
