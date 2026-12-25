'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const host = require('../lib/host');
const { tmpHome, write, dirs, fakeExec, hostDeps } = require('./helpers');

const at = (n) => `2026-11-26T10:${String(n).padStart(2, '0')}:00.000Z`;
const user = (n, content, extra = {}) => ({ type: 'user', isSidechain: false, timestamp: at(n), message: { role: 'user', content }, ...extra });
const said = (n, ...blocks) => ({ type: 'assistant', isSidechain: false, timestamp: at(n), message: { role: 'assistant', content: blocks } });
const text = (t) => ({ type: 'text', text: t });

/** A conversation with one of every kind of entry a transcript holds. */
const CONVERSATION = [
  { type: 'permission-mode', permissionMode: 'auto' },
  user(1, 'Build the deploy pipeline', { origin: { kind: 'human' }, promptSource: 'typed' }),
  said(2, { type: 'thinking', thinking: 'THINKING-NEVER-SHOWN' }, text('Starting on it.'), { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls /srv' } }),
  user(3, [{ type: 'tool_result', tool_use_id: 't1', content: 'file-a\nfile-b' }]),
  said(4, text('Found two files.')),
  user(5, [text('Base directory for this skill: /x')], { isMeta: true }),
  user(6, '<task-notification> <task-id>b1</task-id> <summary>Agent "rotate" completed</summary> <result>deploy key rotated</result> </task-notification>', { origin: { kind: 'task-notification' } }),
  said(7, text('The agent finished.')),
  { type: 'system', subtype: 'compact_boundary', timestamp: at(8) },
  user(8, 'This session is being continued. COMPACT-SUMMARY deploy key', { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
  user(9, '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>'),
  user(10, '<local-command-stdout>Set model to Opus</local-command-stdout>'),
  user(11, 'Another Claude session sent a message: hello there', { isMeta: true, origin: { kind: 'peer' } }),
  said(12, text('Got the message.')),
  { ...user(13, 'SIDECHAIN prompt'), isSidechain: true },
  { ...said(13, text('SIDECHAIN reply')), isSidechain: true },
  user(14, 'What about the deploy key?', { origin: { kind: 'human' } }),
  said(15, text('The deploy key is in the vault.')),
  { type: 'custom-title', customTitle: 'my-job' },
  { type: 'ai-title', aiTitle: 'Deploy pipeline' },
  'not json at all',
  user(16, '<channel source="plugin:chat:chat">hi from the phone</channel>', { isMeta: true, origin: { kind: 'channel' } }),
  said(17, text('Hello phone.')),
];

function writeTranscript(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n');
}

/** A host with the conversation as a background job (with job state) and as an interactive session. */
function setup(t) {
  const home = tmpHome(t);
  dirs(home, ['.claude', 'code/k']);
  const base = path.join(home, '.claude');
  const cwd = path.join(home, 'code/k');
  const slug = cwd.replace(/[^A-Za-z0-9]/g, '-');
  const bgFile = path.join(base, 'projects', slug, 'bgjob001-full.jsonl');
  writeTranscript(bgFile, CONVERSATION);
  writeTranscript(path.join(base, 'projects', slug, 'int00001-full.jsonl'), CONVERSATION);
  write(path.join(base, 'jobs/bgjob001/state.json'), {
    state: 'blocked', tempo: 'blocked', detail: 'waiting on the key', needs: 'say which vault', suggestedReply: 'use the shared one',
    intent: 'Build the deploy pipeline', updatedAt: at(18), name: 'my-job', linkScanPath: bgFile, output: null,
  });
  write(path.join(base, 'sessions/52.json'), { pid: 52, kind: 'interactive', sessionId: 'int00001-full' });
  const fx = fakeExec({
    home,
    agents: { [base]: [
      { id: 'bgjob001', kind: 'background', cwd, sessionId: 'bgjob001-full', name: 'my-job', state: 'blocked' },
      { pid: 52, kind: 'interactive', cwd, sessionId: 'int00001-full', name: 'inter-k', status: 'idle' },
    ] },
  });
  return { home, bgFile, h: host.context(hostDeps(home, { exec: fx.exec, live: [52] })) };
}

test('entry kinds: what starts a turn and what belongs to one', () => {
  const kinds = CONVERSATION.filter((e) => typeof e !== 'string' && e.type === 'user').map((e) => host.entryKind(e));
  assert.deepStrictEqual(kinds, ['user', 'tool', 'meta', 'notification', 'skip', 'command', 'output', 'peer', 'skip', 'user', 'user']);
  assert.strictEqual(host.entryKind(user(1, 'first prompt of claude --bg', { promptSource: 'sdk' })), 'user');
  assert.strictEqual(host.entryKind(user(1, 'a plugin speaks', { origin: { kind: 'plugin' } })), 'notification');
  assert.strictEqual(host.entryKind(user(1, [text('[Request interrupted by user]')])), 'meta');
  assert.strictEqual(host.entryKind(user(1, [text('[Request interrupted by user for tool use]')])), 'meta');
});

test('turns: one per message from outside, numbered from 1; thinking, sidechains and compaction summaries never appear', (t) => {
  const { bgFile } = setup(t);
  const turns = [];
  const scan = host.scanTurns(bgFile, {}, (x) => turns.push(x));
  assert.deepStrictEqual(scan, { turns: 6, customTitle: 'my-job', aiTitle: 'Deploy pipeline' });
  assert.deepStrictEqual(turns.map((x) => [x.turn, x.from, x.prompt]), [
    [1, 'user', 'Build the deploy pipeline'],
    [2, 'notification', 'Agent "rotate" completed\ndeploy key rotated'],
    [3, 'command', '/model opus'],
    [4, 'peer', 'Another Claude session sent a message: hello there'],
    [5, 'user', 'What about the deploy key?'],
    [6, 'user', '<channel source="plugin:chat:chat">hi from the phone</channel>'],
  ]);
  assert.deepStrictEqual(turns[0].items.map((i) => [i.type, i.text]), [['text', 'Starting on it.'], ['text', 'Found two files.']]);
  assert.deepStrictEqual(turns[2].items.map((i) => [i.type, i.text]), [['output', 'Set model to Opus']]);
  const all = JSON.stringify(turns);
  for (const hidden of ['THINKING-NEVER-SHOWN', 'SIDECHAIN', 'COMPACT-SUMMARY', 'file-b', 'Base directory']) assert.ok(!all.includes(hidden), hidden);
});

test('turns with tools: tool calls, their results and meta lines are kept, results cut at 4000 characters', (t) => {
  const home = tmpHome(t);
  const file = path.join(home, 't.jsonl');
  writeTranscript(file, [...CONVERSATION.slice(0, 6), user(18, [{ type: 'tool_result', tool_use_id: 't2', content: [text('x'.repeat(5000))] }])]);
  const turns = [];
  host.scanTurns(file, { tools: true }, (x) => turns.push(x));
  assert.deepStrictEqual(turns[0].items.map((i) => i.type), ['text', 'tool', 'result', 'text', 'meta', 'result']);
  assert.deepStrictEqual(turns[0].items[1], { type: 'tool', name: 'Bash', input: 'ls /srv' });
  assert.strictEqual(turns[0].items[2].text, 'file-a\nfile-b');
  assert.match(turns[0].items[5].text, /^x{4000}\n\[cut at 4000 characters\]$/);
});

test('a line longer than a read chunk is still one line', (t) => {
  const home = tmpHome(t);
  const file = path.join(home, 'big.jsonl');
  const long = 'y'.repeat(5 * 1024 * 1024);
  writeTranscript(file, [user(1, 'start', { origin: { kind: 'human' } }), said(2, text(long)), user(3, 'next', { origin: { kind: 'human' } })]);
  const turns = [];
  assert.strictEqual(host.scanTurns(file, {}, (x) => turns.push(x)).turns, 2);
  assert.strictEqual(turns[0].items[0].text.length, long.length);
});

test('summary of a background session: its job state, names, last prompts from a person and last message', (t) => {
  const { h, bgFile } = setup(t);
  const r = host.summary(h, { query: 'my-job' });
  assert.strictEqual(r.session.id, 'bgjob001');
  assert.deepStrictEqual(r.job, { state: 'blocked', tempo: 'blocked', detail: 'waiting on the key', needs: 'say which vault', suggestedReply: 'use the shared one', intent: 'Build the deploy pipeline', updatedAt: at(18), result: null });
  assert.deepStrictEqual([r.name, r.title, r.intent, r.intentFrom, r.turns, r.transcript], ['my-job', 'Deploy pipeline', 'Build the deploy pipeline', 'job', 6, bgFile]);
  assert.deepStrictEqual(r.prompts.map((p) => [p.turn, p.at]), [[1, at(1)], [5, at(14)], [6, at(16)]]);
  assert.deepStrictEqual(r.lastMessage, { turn: 6, at: at(17), text: 'Hello phone.' });
  assert.deepStrictEqual(host.summary(h, { query: 'my-job', prompts: 1 }).prompts.map((p) => p.turn), [6]);
  assert.ok(!JSON.stringify(r).includes('COMPACT-SUMMARY'));
});

test('summary of an interactive session: no job state, so the ask and name come from the transcript', (t) => {
  const { h } = setup(t);
  const r = host.summary(h, { query: 'inter-k' });
  assert.strictEqual(r.job, null);
  assert.deepStrictEqual([r.name, r.intent, r.intentFrom, r.turns], ['inter-k', 'Build the deploy pipeline', 'transcript', 6]);
});

test('search: every word, newest first, paginated, with a snippet from the part that holds most of them', (t) => {
  const { h } = setup(t);
  const r = host.search(h, { query: 'my-job', words: ['Deploy', 'KEY'], limit: 1 });
  assert.deepStrictEqual([r.total, r.turns, r.next, r.matches.length], [2, 6, 1, 1]);
  assert.deepStrictEqual(r.matches[0], { turn: 5, from: 'user', at: at(14), part: 'prompt', snippet: 'What about the deploy key?' });
  const p2 = host.search(h, { query: 'my-job', words: ['deploy', 'key'], limit: 1, offset: 1 });
  assert.deepStrictEqual(p2.matches.map((m) => [m.turn, m.part]), [[2, 'prompt']]);
  assert.strictEqual(p2.next, null);
  assert.strictEqual(host.search(h, { query: 'my-job', words: ['file-b'] }).total, 0);
  assert.deepStrictEqual(host.search(h, { query: 'my-job', words: ['file-b'], tools: true }).matches.map((m) => [m.turn, m.part]), [[1, 'result']]);
  assert.strictEqual(host.search(h, { query: 'my-job', words: ['compact-summary'] }).total, 0);
  assert.throws(() => host.search(h, { query: 'my-job', words: [] }), (e) => e.code === 'usage');
  assert.throws(() => host.search(h, { query: 'my-job', words: ['x'], limit: 0 }), (e) => e.code === 'usage');
});

test('snippets are cut around the first word with dots on the cut sides, whitespace collapsed', () => {
  const long = `${'a '.repeat(200)}needle\n\n${'b '.repeat(200)}`;
  const sn = host.snippet(long, ['needle']);
  assert.match(sn, /^\.\.\.(a )+needle (b )+b?\.\.\.$/);
  assert.ok(sn.length <= 206);
  assert.strictEqual(host.snippet('short needle text', ['needle', 'text']), 'short needle text');
  assert.strictEqual(host.snippet('needle first then more', ['more']), 'needle first then more');
});

test('read: one turn, a range, to the end; text only unless --tools', (t) => {
  const { h } = setup(t);
  const one = host.read(h, { query: 'my-job', turns: '1' });
  assert.deepStrictEqual([one.from, one.to, one.total, one.turns.length], [1, 1, 6, 1]);
  assert.deepStrictEqual(one.turns[0].items.map((i) => i.type), ['text', 'text']);
  assert.deepStrictEqual(host.read(h, { query: 'my-job', turns: '1', tools: true }).turns[0].items.map((i) => i.type), ['text', 'tool', 'result', 'text', 'meta']);
  assert.deepStrictEqual(host.read(h, { query: 'my-job', turns: '2-3' }).turns.map((x) => x.turn), [2, 3]);
  const tail = host.read(h, { query: 'my-job', turns: '5-' });
  assert.deepStrictEqual([tail.turns.map((x) => x.turn), tail.to], [[5, 6], 6]);
  assert.strictEqual(host.read(h, { query: 'my-job', turns: '5-99' }).to, 6);
  assert.throws(() => host.read(h, { query: 'my-job', turns: '9' }), (e) => e.code === 'not-found' && /it has 6 turns/.test(e.message));
});

test('turn ranges: A, A-B, A-; nothing else', () => {
  assert.deepStrictEqual(host.parseTurns('7'), [7, 7]);
  assert.deepStrictEqual(host.parseTurns('3-9'), [3, 9]);
  assert.deepStrictEqual(host.parseTurns('3-'), [3, null]);
  for (const bad of ['', 'x', '0', '5-2', '-3', '1,2']) assert.throws(() => host.parseTurns(bad), (e) => e.code === 'usage', bad);
});

test('the transcript is found by the job\'s record, by its folder, or under any project folder', (t) => {
  const home = tmpHome(t);
  const root = { account: 'default', dir: path.join(home, '.claude') };
  const elsewhere = path.join(root.dir, 'projects', '-shortened-name-abc123', 'sid-1.jsonl');
  writeTranscript(elsewhere, []);
  assert.strictEqual(host.transcriptFile(root, { sessionId: 'sid-1', cwd: '/very/long/folder' }, null), elsewhere);
  const byCwd = path.join(root.dir, 'projects', '-a-b', 'sid-2.jsonl');
  writeTranscript(byCwd, []);
  assert.strictEqual(host.transcriptFile(root, { sessionId: 'sid-2', cwd: '/a/b' }, null), byCwd);
  assert.strictEqual(host.transcriptFile(root, { sessionId: 'sid-2', cwd: '/a/b' }, { linkScanPath: elsewhere }), elsewhere);
  assert.strictEqual(host.transcriptFile(root, { sessionId: 'nope', cwd: '/a/b' }, null), null);
});

test('no transcript: summary still answers, search and read say so', (t) => {
  const home = tmpHome(t);
  dirs(home, ['.claude']);
  const base = path.join(home, '.claude');
  const fx = fakeExec({ home, agents: { [base]: [{ id: 'new00001', kind: 'background', cwd: '/x', sessionId: 'new00001-full', name: 'fresh', state: 'working' }] } });
  const h = host.context(hostDeps(home, { exec: fx.exec }));
  const r = host.summary(h, { query: 'fresh' });
  assert.deepStrictEqual([r.transcript, r.turns, r.prompts, r.lastMessage], [null, 0, [], null]);
  assert.throws(() => host.search(h, { query: 'fresh', words: ['x'] }), (e) => e.code === 'not-found');
  assert.throws(() => host.read(h, { query: 'fresh', turns: '1' }), (e) => e.code === 'not-found');
});
