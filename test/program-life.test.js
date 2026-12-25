'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { machine } = require('./program');

test('a session from start to finish, through a real claude program', (t) => {
  const { home, project, run, json, calls } = machine(t);
  // Everything a shell would read as its own.
  const prompt = '-say "hi" & echo %PATH% ^| more > out.txt; $HOME `x` $(x) !x! \\"\\\\ \'it\'\nsecond line \u00f1 \\';
  const made = json('new', '--name', 'shop', '--', prompt);
  assert.deepStrictEqual([made.name, made.dir, made.account], ['shop', project, 'default']);
  assert.deepStrictEqual(calls().find((c) => c[0] === '--bg'), ['--bg', '--name', 'shop', '--', prompt]);
  assert.deepStrictEqual(fs.readdirSync(project), ['.git'], 'no shell ran any of it');

  const [s] = json('ls').sessions;
  assert.deepStrictEqual([s.id, s.name, s.activity, s.class, s.cwd, s.running], [made.id, 'shop', 'idle', 'running', project, true]);
  assert.ok(run(['ls']).stdout.includes(`~${path.sep}code${path.sep}my shop`));

  const sent = json('send', 'shop', 'the key is in place', '--verify');
  assert.deepStrictEqual([sent.seen, sent.notes], [true, []]);
  const talk = json('summary', 'shop');
  assert.strictEqual(talk.lastMessage.text, 'Done with that.');
  assert.strictEqual(talk.prompts[0].text, prompt);
  assert.match(json('read', 'shop', '--turns', '2').turns[0].prompt, /the key is in place/);
  assert.strictEqual(json('peek', 'shop').screen, 'the screen of the session');

  assert.deepStrictEqual([json('stop', 'shop').stopped, json('ls').sessions[0].activity], [true, 'asleep']);
  const woken = json('wake', 'shop');
  assert.deepStrictEqual([woken.woken, woken.sameSession, json('ls').sessions[0].running], [true, true, true]);
  assert.strictEqual(json('snapshot').count, 1);
  assert.strictEqual(json('done', 'shop').stopped, true);
  assert.deepStrictEqual([json('ls').sessions, json('ls').hiddenDone], [[], 1]);
  assert.deepStrictEqual(fs.readdirSync(path.join(home, 'state')).sort(), ['lifecycle', 'marks', 'running.json']);
});
