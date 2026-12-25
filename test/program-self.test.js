'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { machine } = require('./program');

test('a session that stops itself is stopped after the command has returned', async (t) => {
  const { run, json } = machine(t);
  const { sessionId } = json('new', 'go', '--name', 'selfish');
  const r = run(['done', '--self', '--json'], { CLAUDE_CODE_SESSION_ID: sessionId });
  assert.strictEqual(r.status, 0, r.stderr);
  const answer = JSON.parse(r.stdout);
  assert.deepStrictEqual([answer.stopped, answer.stopsLater, answer.session.running], [false, true, true]);
  for (let n = 0; n < 60 && json('ls', '--all').sessions[0].running; n++) await new Promise((next) => { setTimeout(next, 250); });
  assert.strictEqual(json('ls', '--all').sessions[0].class, 'done');
});
