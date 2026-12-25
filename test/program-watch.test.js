'use strict';

const test = require('node:test');
const assert = require('node:assert');
const cp = require('node:child_process');
const { AGENTS, machine } = require('./program');

test('watch says what changes, and ends when its reader goes away', async (t) => {
  const { project, env, json } = machine(t);
  json('new', '--name', 'shop', 'go');
  const child = cp.spawn(process.execPath, [AGENTS, 'watch', '--interval', '1'], { cwd: project, env, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const ended = new Promise((r) => { child.on('exit', r); });
  let text = '';
  child.stdout.on('data', (d) => { text += d; });
  const seen = async (event) => {
    for (let n = 0; n < 200 && !text.includes(`"event":"${event}"`); n++) await new Promise((r) => { setTimeout(r, 50); });
    return text.trim().split('\n').map((l) => JSON.parse(l)).find((l) => l.event === event);
  };
  assert.strictEqual((await seen('added')).session.name, 'shop');
  assert.ok(await seen('ready'));
  json('stop', 'shop');
  assert.strictEqual((await seen('changed')).session.activity, 'asleep');
  child.stdout.destroy();
  json('wake', 'shop');
  assert.strictEqual(await ended, 0);
});
