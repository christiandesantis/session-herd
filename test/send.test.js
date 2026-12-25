'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const host = require('../lib/host');
const send = require('../lib/send');
const { WINDOWS, WORK, HOSTS, socketPath, writeKey, tmpHome, write, dirs, fakeExec, hostDeps, cli } = require('./helpers');

// The parser the receiving session runs on a message, as Claude Code 2.1.341 ships it.
const RECEIVER_RE = /^<cross-session-message(?: from="([A-Za-z0-9%:_/.\\-]+)")?(?: from-session="([A-Za-z0-9_-]{1,80})")?(?: hop-chain="([0-9a-f]{24}(?:,[0-9a-f]{24}){0,31})")?(?: from-name="([^"<>\n\r]+)")?(?: from-mode="(bypass|prompting)")?(?: from-plugin="([^"<>\n\r]+)")?>\n([\s\S]*)\n<\/cross-session-message>$/;

const parsed = (content) => {
  const m = RECEIVER_RE.exec(content);
  return m && { from: m[1] || null, fromName: m[4] || null, fromMode: m[5] || null, body: m[7] };
};

const session = (over = {}) => ({ kind: 'session', host: 'devbox', account: 'default', name: 'webapp', ref: 'webapp', socket: '/run/user/1000/cc-socks/42.sock', mode: 'auto', ...over });
const terminal = { kind: 'terminal', host: 'devbox', user: 'sam' };

/** A listening socket that keeps every line written to it, on Windows after the key each connection has to start with. */
async function listener(t, file) {
  const lines = [];
  const server = net.createServer((c) => {
    let buf = '';
    c.on('data', (d) => { buf += d; });
    c.on('end', () => {
      const got = buf.split('\n').filter(Boolean);
      if (WINDOWS) assert.deepStrictEqual(JSON.parse(got.shift()), { type: 'auth', token: 'the key' });
      lines.push(...got);
    });
  });
  await new Promise((r) => server.listen(file, r));
  t.after(() => server.close());
  return lines;
}

/**
 * A host with one live work session and one sleeping base one, each in its registry with a
 * socket; the work session's transcript records its permission mode.
 */
function fleetHost(t, { protocol = 1, socket = true, mode = 'auto' } = {}) {
  const home = tmpHome(t);
  dirs(home, ['.claude', '.claude-work']);
  const work = path.join(home, '.claude-work');
  const base = path.join(home, '.claude');
  const sock = socketPath(home);
  writeKey(work, 21, sock, 'the key');
  const reg = { pid: 21, kind: 'bg', jobId: 'wrk00001', sessionId: 'wrk00001-full', name: 'api-review', cwd: `${home}/x`, peerProtocol: protocol };
  if (socket) reg.messagingSocketPath = sock;
  write(path.join(work, 'sessions/21.json'), reg);
  write(path.join(work, 'projects', `${home}/x`.replace(/[^A-Za-z0-9]/g, '-'), 'wrk00001-full.jsonl'), `${JSON.stringify({ type: 'permission-mode', permissionMode: mode })}\n`);
  const fx = fakeExec({
    home,
    agents: {
      [work]: [{ pid: 21, id: 'wrk00001', kind: 'background', cwd: `${home}/x`, sessionId: 'wrk00001-full', name: 'api-review', status: 'idle', state: 'done' }],
      [base]: [{ pid: 31, id: 'per00001', kind: 'background', cwd: `${home}/x`, sessionId: 'per00001-full', name: 'asleep-one', state: 'done' }],
    },
  });
  return { home, sock, work, deps: hostDeps(home, { exec: fx.exec, live: [21], env: { USER: 'sam' }, config: { accounts: [WORK], hosts: [{ name: 'laptop' }, ...HOSTS] } }) };
}

const transcript = (h) => path.join(h.work, 'projects', `${h.home}/x`.replace(/[^A-Za-z0-9]/g, '-'), 'wrk00001-full.jsonl');

test('from-name: no quotes, angle brackets or line breaks, spaces collapsed, cut short, never empty', () => {
  assert.strictEqual(send.sanitizeName('a "b" <c>\n\r d'), 'a b c d');
  assert.strictEqual(send.sanitizeName('x'.repeat(100)).length, send.NAME_MAX);
  assert.strictEqual(send.sanitizeName('   '), 'unnamed');
  assert.strictEqual(send.sanitizeName(null), 'unnamed');
});

test('the permission class is bypass only for bypassPermissions, and unknown without a mode', () => {
  assert.strictEqual(send.permissionClass('bypassPermissions'), 'bypass');
  for (const m of ['default', 'auto', 'acceptEdits', 'dontAsk', 'plan']) assert.strictEqual(send.permissionClass(m), 'prompting');
  assert.strictEqual(send.permissionClass(null), null);
});

test('a session on the same host sends with its socket as the reply address, in the order the receiver parses', () => {
  const m = send.build({ sender: session(), target: { host: 'devbox', account: 'work' }, body: 'hello\nsecond line\n', msgId: 'id-1' });
  assert.deepStrictEqual(Object.keys(m.frame), ['msgV', 'msg_id', 'type', 'message', 'priority', 'from']);
  assert.deepStrictEqual([m.frame.msgV, m.frame.msg_id, m.frame.type, m.frame.priority, m.frame.from], [1, 'id-1', 'user', 'next', 'uds:/run/user/1000/cc-socks/42.sock']);
  assert.deepStrictEqual(m.frame.message.role, 'user');
  assert.deepStrictEqual(parsed(m.frame.message.content), { from: 'uds:/run/user/1000/cc-socks/42.sock', fromName: 'webapp (default account)', fromMode: 'prompting', body: 'hello\nsecond line' });
  assert.strictEqual(m.hint, null);
  assert.strictEqual(m.native, false);
});

test('the same account on the same host is flagged as one SendMessage reaches natively', () => {
  const m = send.build({ sender: session(), target: { host: 'devbox', account: 'default' }, body: 'hi' });
  assert.strictEqual(m.native, true);
  assert.match(m.msgId, /^[0-9a-f-]{36}$/);
});

test('a session on another host sends no reply address and ends the message with the command that answers', () => {
  const m = send.build({ sender: session({ mode: 'bypassPermissions', name: 'my "odd" <name>', ref: 'my odd name' }), target: { host: 'laptop', account: 'default' }, body: 'hi' });
  assert.ok(!('from' in m.frame));
  const p = parsed(m.frame.message.content);
  assert.deepStrictEqual([p.from, p.fromName, p.fromMode], [null, 'my odd name (default account, devbox)', 'bypass']);
  assert.strictEqual(p.body, 'hi\n\nReply with: agents send \'my odd name\' --account default --host devbox "<your reply>"');
});

test('a reply address the receiver would not parse is left out, with the command that answers instead', () => {
  const m = send.build({ sender: session({ socket: '/tmp/odd dir/1.sock' }), target: { host: 'devbox', account: 'work' }, body: 'hi' });
  assert.ok(!('from' in m.frame));
  assert.match(parsed(m.frame.message.content).body, /\n\nReply with: agents send webapp --account default --host devbox/);
});

test('a session whose mode is unknown claims no permission class', () => {
  const m = send.build({ sender: session({ mode: null }), target: { host: 'devbox', account: 'work' }, body: 'hi' });
  assert.strictEqual(parsed(m.frame.message.content).fromMode, null);
});

test('a terminal sends no address and no mode, and says it cannot be answered', () => {
  const m = send.build({ sender: terminal, target: { host: 'devbox', account: 'work' }, body: 'hi' });
  assert.ok(!('from' in m.frame));
  const p = parsed(m.frame.message.content);
  assert.deepStrictEqual([p.from, p.fromName, p.fromMode], [null, 'terminal (sam@devbox)', null]);
  assert.match(p.body, /^hi\n\nSent with agents send from a terminal, not from a session, so there is no address to reply to\.$/);
  assert.throws(() => send.build({ sender: terminal, target: { host: 'x', account: 'y' }, body: ' \n' }), /empty/);
});

test('the sender is the session named by CLAUDE_PID on the account CLAUDE_CONFIG_DIR names, else a terminal', (t) => {
  const home = tmpHome(t);
  dirs(home, ['.claude', '.claude-work']);
  const work = path.join(home, '.claude-work');
  write(path.join(work, 'sessions/77.json'), { pid: 77, sessionId: 's77-full', jobId: 'j77', name: 'api-review', cwd: '/w', messagingSocketPath: '/run/s/77.sock', peerProtocol: 1 });
  write(path.join(work, 'projects/-w/s77-full.jsonl'), '{"permissionMode":"default"}\n{"type":"permission-mode","permissionMode":"bypassPermissions"}\n');
  const env = { CLAUDE_PID: '77', CLAUDE_CODE_MESSAGING_SOCKET: '/run/s/77.sock', CLAUDE_CONFIG_DIR: work, USER: 'sam' };
  const id = send.senderIdentity(host.context(hostDeps(home, { env, config: { accounts: [WORK] } })), 'devbox');
  assert.deepStrictEqual(id, { kind: 'session', host: 'devbox', account: 'work', name: 'api-review', ref: 'api-review', socket: '/run/s/77.sock', mode: 'bypassPermissions' });
  assert.strictEqual(send.senderIdentity(host.context(hostDeps(home, { env: { USER: 'sam' } })), 'devbox').kind, 'terminal');
  // A pid with no registry entry on its account (here the default one, CLAUDE_CONFIG_DIR unset) is not a session.
  const stray = send.senderIdentity(host.context(hostDeps(home, { env: { ...env, CLAUDE_CONFIG_DIR: '' }, config: { accounts: [WORK] } })), 'devbox');
  assert.deepStrictEqual(stray, { kind: 'terminal', host: 'devbox', user: 'sam' });
});

test('the last permission mode is found however far back it was written', (t) => {
  const home = tmpHome(t);
  const file = path.join(home, 't.jsonl');
  write(file, `{"type":"permission-mode","permissionMode":"acceptEdits"}\n${`${JSON.stringify({ type: 'assistant', text: 'x'.repeat(1000) })}\n`.repeat(3000)}`);
  assert.strictEqual(host.lastPermissionMode(file), 'acceptEdits');
  fs.appendFileSync(file, '{"type":"user","permissionMode":"auto"}\n');
  assert.strictEqual(host.lastPermissionMode(file), 'auto');
  assert.strictEqual(host.lastPermissionMode(path.join(home, 'none.jsonl')), null);
});

test('the host writes the frame as one line to the socket the registry names, and --verify finds it in the transcript', async (t) => {
  const h = fleetHost(t);
  const lines = await listener(t, h.sock);
  const frame = send.build({ sender: terminal, target: { host: 'devbox', account: 'work' }, body: 'hi', msgId: 'mid-1' }).frame;
  setTimeout(() => fs.appendFileSync(transcript(h), `${JSON.stringify({ type: 'user', origin: { kind: 'peer', msg_id: 'mid-1' } })}\n`), 300);
  const r = await host.handle({ op: 'send', query: 'api-review', frame, verify: true, waitMs: 3000 }, h.deps);
  assert.deepStrictEqual(lines.map((l) => JSON.parse(l)), [frame]);
  assert.deepStrictEqual([r.seen, r.msgId, r.socket, r.receiverMode, r.root.account], [true, 'mid-1', h.sock, 'auto', 'work']);
  const later = await host.handle({ op: 'send', query: 'api-review', frame: { ...frame, msg_id: 'mid-2' }, verify: true, waitMs: 0 }, h.deps);
  assert.strictEqual(later.seen, false);
});

test('the host refuses a sleeping session, one with no socket or another protocol, and the sender itself', async (t) => {
  const frame = { msgV: 1, msg_id: 'm' };
  const h = fleetHost(t);
  await assert.rejects(host.handle({ op: 'send', query: 'asleep-one', frame }, h.deps), (e) => e.code === 'refused' && /asleep.*agents wake per00001/.test(e.message));
  await assert.rejects(host.handle({ op: 'send', query: 'api-review', frame, selfSocket: h.sock }, h.deps), /is the session sending the message/);
  await assert.rejects(host.handle({ op: 'send', query: 'api-review', frame }, fleetHost(t, { socket: false }).deps), /has no messaging socket/);
  await assert.rejects(host.handle({ op: 'send', query: 'api-review', frame }, fleetHost(t, { protocol: 2 }).deps), /speaks peer protocol 2/);
  // Nothing listening on the socket is a failure, not a refusal.
  await assert.rejects(host.handle({ op: 'send', query: 'api-review', frame }, h.deps), (e) => e.code === 'failed' && /could not deliver/.test(e.message));
});

test('send from a terminal here: one line out, a note for a receiver in bypass mode, the message from stdin with -', async (t) => {
  const h = fleetHost(t, { mode: 'bypassPermissions' });
  const lines = await listener(t, h.sock);
  const r = await cli(['send', 'api-review', '-'], { here: 'devbox', hostDeps: h.deps, stdin: 'from stdin\n' });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  const f = JSON.parse(lines[0]);
  const p = parsed(f.message.content);
  assert.deepStrictEqual([p.fromName, p.body.split('\n')[0]], ['terminal (sam@devbox)', 'from stdin']);
  assert.match(r.stdout, new RegExp(`^delivered to api-review \\(wrk00001\\), work account on devbox, msg_id ${f.msg_id}\n`));
  assert.match(r.stdout, /note: it runs in bypass mode, so Claude Code holds this message until someone approves it there/);
});

test('send from a session to its own account and host says SendMessage does that natively', async (t) => {
  const h = fleetHost(t);
  await listener(t, h.sock);
  write(path.join(h.work, 'sessions/55.json'), { pid: 55, sessionId: 's55', name: 'me', messagingSocketPath: '/run/s/55.sock', peerProtocol: 1 });
  h.deps.env = { ...h.deps.env, CLAUDE_PID: '55', CLAUDE_CODE_MESSAGING_SOCKET: '/run/s/55.sock', CLAUDE_CONFIG_DIR: h.work };
  const r = await cli(['send', 'api-review', 'hello', 'there', '--json'], { here: 'devbox', hostDeps: h.deps });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  const out = JSON.parse(r.stdout);
  assert.deepStrictEqual([out.from, out.fromName, out.notes[0]], ['uds:/run/s/55.sock', 'me (work account)', 'Claude\'s own SendMessage tool reaches it too (to: "api-review"): same account and host']);
});

test('send to another host runs the write there, with no reply address and the command that answers', async (t) => {
  const h = fleetHost(t);
  write(path.join(h.home, '.claude/sessions/55.json'), { pid: 55, sessionId: 's55', name: 'me', messagingSocketPath: '/run/s/55.sock', peerProtocol: 1 });
  h.deps.env = { ...h.deps.env, CLAUDE_PID: '55', CLAUDE_CODE_MESSAGING_SOCKET: '/run/s/55.sock' };
  const reqs = [];
  const remote = { session: { account: 'default', name: 'far', id: 'far00001', running: true, kind: 'background' }, root: { account: 'default', dir: '/home/sam/.claude' } };
  const ssh = async (alias, command) => {
    const req = JSON.parse(Buffer.from(/ - ([A-Za-z0-9+/=]+);/.exec(command)[1], 'base64').toString('utf8'));
    reqs.push({ alias, req });
    if (req.op === 'find') return { code: 0, stdout: `${JSON.stringify({ ok: true, result: { by: 'name', matches: alias === 'laptop' ? [remote] : [], claudeBin: 'claude', tmuxBin: 'tmux', home: '/home/sam' } })}\n`, stderr: '' };
    return { code: 0, stdout: `${JSON.stringify({ ok: true, result: { ...remote, msgId: req.frame.msg_id, seen: true, receiverMode: 'auto' } })}\n`, stderr: '' };
  };
  const r = await cli(['send', 'far', 'over', 'there', '--verify'], { here: 'devbox', hostDeps: h.deps, ssh });
  assert.strictEqual(r.code, 0, r.error && r.error.message);
  const sent = reqs.find((x) => x.req.op === 'send');
  assert.strictEqual(sent.alias, 'laptop');
  assert.deepStrictEqual([sent.req.query, sent.req.account, sent.req.verify, sent.req.selfSocket], ['far00001', 'default', true, undefined]);
  assert.ok(!('from' in sent.req.frame));
  const p = parsed(sent.req.frame.message.content);
  assert.deepStrictEqual([p.fromName, p.body], ['me (default account, devbox)', 'over there\n\nReply with: agents send me --account default --host devbox "<your reply>"']);
  assert.match(r.stdout, /^delivered to far \(far00001\), default account on laptop, msg_id [0-9a-f-]{36}; seen in its conversation\n$/);
});

test('send refuses a sleeping session before writing, an empty message, and a name that means two sessions', async (t) => {
  const h = fleetHost(t);
  const asleep = await cli(['send', 'asleep-one', 'hi', '--host', 'devbox'], { here: 'devbox', hostDeps: h.deps });
  assert.strictEqual(asleep.code, 4);
  assert.match(asleep.error.message, /asleep-one \(default account\) on devbox is asleep.*agents wake per00001/);
  const empty = await cli(['send', 'api-review', '--host', 'devbox'], { here: 'devbox', hostDeps: h.deps });
  assert.strictEqual(empty.code, 2);
  const both = await cli(['send', 'e', 'hi', '--host', 'devbox'], { here: 'devbox', hostDeps: h.deps });
  assert.match(both.error.message, /"e" matches 2 sessions/);
});
