'use strict';

/**
 * Pins the JSON other programs build on. A failure here means a change to the interface: a new
 * key is added to the lists below and to the README; anything else needs a new schema number.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const cp = require('node:child_process');
const json = require('../lib/json');
const { localArgv, socketPath, writeKey, tmpHome, write, dirs, trust, fakeExec, hostDeps, cli } = require('./helpers');

const SESSION = ['host', 'account', 'id', 'sessionId', 'name', 'kind', 'activity', 'running', 'pid', 'status', 'state', 'waitingFor', 'needs', 'cwd', 'startedAt', 'rc', 'link', 'class', 'heldElsewhere', 'job', 'sleep', 'lastMessage', 'subagents'];
const JOB = ['state', 'tempo', 'detail', 'needs', 'suggestedReply', 'intent', 'updatedAt', 'result'];
const SLEEP = ['claim', 'since', 'cause', 'state', 'needs', 'mark'];
const MARK = ['mark', 'at', 'handoff', 'note', 'wokenAt', 'auto'];
const SUBAGENT = ['id', 'parent', 'parentKind', 'type', 'description', 'model', 'state', 'startedAt', 'updatedAt'];
const ABOUT = ['schema', 'ok', 'host', 'hostFlag', 'session'];

const NOW = Date.parse('2026-11-30T20:00:00.000Z');
const at = (hhmm) => `2026-11-30T${hhmm}:00.000Z`;
const keys = (o, expected, what) => assert.deepStrictEqual(Object.keys(o), expected, what);

/** A machine with a session that waits for an answer and has two subagents, and one that sleeps. */
function machine(t) {
  const home = tmpHome(t);
  dirs(home, ['.claude', 'code/webapp*']);
  const base = path.join(home, '.claude');
  const cwd = path.join(home, 'code/webapp');
  trust(path.join(home, '.claude.json'), [cwd]);
  const slug = path.join(base, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  const socket = socketPath(home);
  writeKey(base, 21, socket, 'key');
  write(path.join(base, 'sessions/21.json'), { pid: 21, kind: 'bg', jobId: 'aaaa0001', sessionId: 'aaaa0001-full', name: 'payments', cwd, startedAt: 1, bridgeSessionId: 'session_01pay', messagingSocketPath: socket, peerProtocol: 1 });
  write(path.join(base, 'jobs/aaaa0001/state.json'), { state: 'blocked', tempo: 'blocked', detail: 'picking a provider', needs: 'Which provider?', suggestedReply: 'the first', intent: 'add payments', updatedAt: at('19:00'), name: 'payments', sessionId: 'aaaa0001-full' });
  write(path.join(base, 'jobs/aaaa0002/state.json'), { state: 'done', detail: 'all green', updatedAt: at('18:00'), name: 'tests', sessionId: 'aaaa0002-full', output: { result: 'fixed' } });
  write(path.join(base, 'daemon.log'), `[${at('18:30')}] [bg] bg retire aaaa0002: settled, idle 60m\n`);
  const line = (type, hhmm, text) => JSON.stringify({ type, timestamp: at(hhmm), message: { role: type, content: type === 'user' ? text : [{ type: 'text', text }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } });
  const talk = `${line('user', '17:00', 'add payments')}\n${line('assistant', '17:05', 'Which provider?')}\n`;
  write(path.join(slug, 'aaaa0001-full.jsonl'), talk);
  write(path.join(slug, 'aaaa0002-full.jsonl'), talk);
  const sub = (id, meta) => {
    write(path.join(slug, 'aaaa0001-full/subagents', `agent-${id}.meta.json`), { agentType: 'Explore', description: `look at ${id}`, model: 'some-model', ...meta });
    write(path.join(slug, 'aaaa0001-full/subagents', `agent-${id}.jsonl`), `${line('user', id === 'one' ? '17:01' : '17:02', 'go')}\n`);
  };
  sub('one', {});
  sub('two', { parentAgentId: 'one', finished: true });
  const agents = [
    { pid: 21, id: 'aaaa0001', kind: 'background', cwd, sessionId: 'aaaa0001-full', name: 'payments', status: 'idle', state: 'blocked', startedAt: 1764522000000 },
    { id: 'aaaa0002', kind: 'background', cwd, sessionId: 'aaaa0002-full', name: 'tests', state: 'done', startedAt: 1764522000000 },
  ];
  const fx = fakeExec({ home, agents: { [base]: agents }, logs: 'the screen of the session' });
  const live = new Set([21]);
  const exec = (bin, args, opts) => {
    if (args[0] === 'respawn') {
      write(path.join(base, 'sessions/31.json'), { pid: 31, kind: 'bg', jobId: args[1], sessionId: `${args[1]}-full` });
      live.add(31);
    }
    if (args[0] === '--bg') write(path.join(base, 'jobs/abcd1234/state.json'), { sessionId: 'abcd1234-full' });
    return fx.exec(bin, args, opts);
  };
  const d = hostDeps(home, { exec, now: () => NOW });
  d.isLive = (pid) => live.has(pid);
  const run = async (...argv) => {
    const r = await cli([...argv, '--json'], { here: 'laptop', hostDeps: d, cwd, now: () => NOW });
    assert.strictEqual(r.code, 0, r.error && r.error.message);
    const j = JSON.parse(r.stdout);
    assert.deepStrictEqual([j.schema, j.ok], [1, true]);
    if (j.session) keys(j.session, SESSION);
    return j;
  };
  return { home, cwd, socket, slug, run };
}

test('ls: the envelope, the hosts and every key of a session', async (t) => {
  const { home, cwd, run } = machine(t);
  const j = await run('ls', '--all', '--last-message', '--subagents');
  keys(j, ['schema', 'ok', 'at', 'here', 'hosts', 'sessions', 'unfinished', 'hiddenDone']);
  assert.deepStrictEqual(j.hosts, [{ host: 'laptop', reachable: true, error: null, roots: [{ account: 'default', dir: path.join(home, '.claude') }], errors: [] }]);
  const [asleep, waiting] = j.sessions;
  assert.deepStrictEqual(waiting, {
    host: 'laptop', account: 'default', id: 'aaaa0001', sessionId: 'aaaa0001-full', name: 'payments', kind: 'background', activity: 'waiting', running: true, pid: 21,
    status: 'idle', state: 'blocked', waitingFor: null, needs: 'Which provider?', cwd, startedAt: 1764522000000, rc: true, link: 'https://claude.ai/code/session_01pay', class: 'running', heldElsewhere: false,
    job: { state: 'blocked', tempo: 'blocked', detail: 'picking a provider', needs: 'Which provider?', suggestedReply: 'the first', intent: 'add payments', updatedAt: at('19:00'), result: null },
    sleep: null,
    lastMessage: { at: at('17:05'), text: 'Which provider?', truncated: false },
    subagents: [
      { id: 'one', parent: 'aaaa0001-full', parentKind: 'session', type: 'Explore', description: 'look at one', model: 'some-model', state: 'running', startedAt: at('17:01'), updatedAt: waiting.subagents[0].updatedAt },
      { id: 'two', parent: 'one', parentKind: 'subagent', type: 'Explore', description: 'look at two', model: 'some-model', state: 'finished', startedAt: at('17:02'), updatedAt: waiting.subagents[1].updatedAt },
    ],
  });
  keys(waiting, SESSION);
  keys(waiting.job, JOB);
  keys(waiting.subagents[0], SUBAGENT);
  assert.strictEqual(asleep.activity, 'asleep');
  assert.deepStrictEqual(asleep.sleep, { claim: 'says finished', since: at('18:30'), cause: 'settled', state: 'done', needs: null, mark: null });
  const plain = await run('ls');
  assert.deepStrictEqual(plain.sessions.map((s) => [s.lastMessage, s.subagents]), [[null, null], [null, null]]);
});

test('summary, read, search and peek', async (t) => {
  const { slug, run } = machine(t);
  const s = await run('summary', 'payments');
  keys(s, [...ABOUT, 'name', 'title', 'job', 'intent', 'intentFrom', 'turns', 'prompts', 'lastMessage', 'subagents', 'transcript']);
  keys(s.job, JOB);
  keys(s.subagents[0], SUBAGENT);
  assert.deepStrictEqual([s.intent, s.intentFrom, s.turns, s.transcript], ['add payments', 'job', 1, path.join(slug, 'aaaa0001-full.jsonl')]);
  assert.deepStrictEqual(s.prompts, [{ turn: 1, at: at('17:00'), text: 'add payments' }]);
  assert.deepStrictEqual(s.lastMessage, { turn: 1, at: at('17:05'), text: 'Which provider?' });
  const r = await run('read', 'payments', '--turns', '1', '--tools');
  keys(r, [...ABOUT, 'from', 'to', 'total', 'turns']);
  assert.deepStrictEqual(r.turns, [{ turn: 1, from: 'user', at: at('17:00'), prompt: 'add payments', items: [{ type: 'text', at: at('17:05'), text: 'Which provider?' }, { type: 'tool', name: 'Bash', input: 'ls' }] }]);
  const f = await run('search', 'payments', 'provider');
  keys(f, [...ABOUT, 'words', 'total', 'offset', 'limit', 'next', 'turns', 'matches']);
  assert.deepStrictEqual(f.matches, [{ turn: 1, from: 'user', at: at('17:00'), part: 'reply', snippet: 'Which provider?' }]);
  const p = await run('peek', 'payments');
  keys(p, [...ABOUT, 'detail', 'result', 'lastMessage', 'screen', 'where']);
  assert.deepStrictEqual([p.detail, p.result, p.lastMessage, p.screen, p.where], ['Which provider?', null, 'Which provider?', 'the screen of the session', null]);
});

test('new, open and trust', async (t) => {
  const { cwd, run } = machine(t);
  const n = await run('new', 'go');
  keys(n, [...ABOUT, 'id', 'name', 'sessionId', 'dir', 'account', 'link', 'from', 'notes']);
  assert.deepStrictEqual([n.id, n.name, n.sessionId, n.dir, n.account, n.link, n.from, n.notes], ['abcd1234', 'fresh', 'abcd1234-full', cwd, 'default', null, null, []]);
  assert.deepStrictEqual([n.session.id, n.session.name, n.session.cwd, n.session.running], ['abcd1234', 'fresh', cwd, true]);
  const o = await run('open', 'payments');
  keys(o, ['schema', 'ok', 'host', 'session', 'argv']);
  assert.deepStrictEqual(o.argv, localArgv(null, 'claude', 'attach', 'aaaa0001'));
  const q = await run('trust');
  assert.deepStrictEqual(q, { schema: 1, ok: true, host: 'laptop', dir: cwd, account: 'default', trusted: true, argv: null });
});

test('stop, done, park and wake carry the session as it is afterwards', async (t) => {
  const { run } = machine(t);
  const s = await run('stop', 'payments');
  keys(s, [...ABOUT, 'stopped', 'note']);
  keys(s.session.sleep, SLEEP);
  assert.deepStrictEqual([s.stopped, s.note, s.session.activity, s.session.class, s.session.sleep.since], [true, null, 'asleep', 'stopped-by-hand', new Date(NOW).toISOString()]);
  const d = await run('done', 'tests', '--note', 'shipped');
  keys(d, [...ABOUT, 'self', 'mark', 'stopped', 'stopsLater', 'note']);
  keys(d.mark, MARK);
  assert.deepStrictEqual([d.stopped, d.stopsLater, d.note, d.mark.note, d.session.class, d.session.sleep.mark.mark], [false, false, 'it was already asleep', 'shipped', 'done', 'done']);
  keys(await run('park', 'tests'), Object.keys(d));
  const w = await run('wake', 'tests');
  keys(w, [...ABOUT, 'woken', 'note', 'link', 'oldLink', 'sameLink', 'sessionId', 'sameSession', 'notes']);
  assert.deepStrictEqual([w.woken, w.session.activity, w.session.sleep, w.sessionId, w.sameSession], [true, 'idle', null, 'aaaa0002-full', true]);
});

test('send', async (t) => {
  const { socket, run } = machine(t);
  const server = net.createServer((c) => c.resume());
  await new Promise((r) => { server.listen(socket, r); });
  t.after(() => server.close());
  const m = await run('send', 'payments', 'the first one');
  keys(m, [...ABOUT, 'account', 'msgId', 'fromName', 'from', 'fromMode', 'replyHint', 'seen', 'notes']);
  assert.deepStrictEqual([m.account, m.from, m.fromMode, m.seen, m.notes], ['default', null, null, null, []]);
  assert.match(m.msgId, /^[0-9a-f-]{36}$/);
});

test('activity: one word from what Claude Code reports', () => {
  const live = (status, state) => json.activityOf({ running: true, status, state });
  assert.deepStrictEqual([live('busy', 'working'), live('waiting', 'working'), live('idle', 'blocked'), live('idle', 'working'), live('idle', 'done'), live('idle', null), live('busy', 'blocked')], ['working', 'waiting', 'waiting', 'working', 'idle', 'idle', 'working']);
  assert.strictEqual(json.activityOf({ running: false, status: null, state: 'blocked' }), 'asleep');
});

test('a last message in a list is cut and says so', () => {
  const s = json.sessionOf('laptop', { running: true, lastMessage: { at: null, text: 'x'.repeat(json.PREVIEW_MAX + 1) } });
  assert.deepStrictEqual([s.lastMessage.text.length, s.lastMessage.truncated], [json.PREVIEW_MAX, true]);
});

test('the program itself: version with the schema, and a failure as JSON on stdout with its code and exit', (t) => {
  const home = tmpHome(t);
  const run = (...argv) => cp.spawnSync(process.execPath, [require.resolve('../agents.js'), ...argv], { encoding: 'utf8', cwd: home, env: { HOME: home, PATH: '', AGENTS_CLAUDE_BIN: path.join(home, 'no-claude') } });
  const v = JSON.parse(run('version', '--json').stdout);
  assert.deepStrictEqual(v, { schema: 1, ok: true, version: require('../package.json').version, minimumClaudeCode: '2.1.299' });
  const f = run('ls', '--json');
  const j = JSON.parse(f.stdout);
  keys(j, ['schema', 'ok', 'error', 'code', 'exit']);
  assert.deepStrictEqual([j.ok, j.code, j.exit, f.status], [false, 'claude-missing', 6, 6]);
  assert.strictEqual(f.stderr, `agents: ${j.error}\n`);
  assert.deepStrictEqual([run('ls', '--bogus', '--json').status, JSON.parse(run('ls', '--bogus', '--json').stdout).code], [2, 'usage']);
  assert.ok(!fs.existsSync(path.join(home, '.local')), 'nothing is written');
});
