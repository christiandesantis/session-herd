'use strict';

/**
 * A stand-in for the `claude` program, for test/program.test.js: it keeps background sessions in
 * CLAUDE_CONFIG_DIR (or ~/.claude) the way Claude Code does, each with a process of its own that
 * listens for messages and writes them into its transcript. It also notes the arguments of every
 * call in `calls.jsonl`.
 */

const cp = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const WINDOWS = process.platform === 'win32';
const root = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const args = process.argv.slice(2);
const file = (...p) => path.join(root, ...p);
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const write = (f, data) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(data));
};
/** A file in a list, or an empty one: a session that starts or ends right now is half written, locked or gone. */
const readIfThere = (f) => {
  try {
    return [read(f)];
  } catch {
    return [];
  }
};
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const jobs = () => (fs.existsSync(file('jobs')) ? fs.readdirSync(file('jobs')) : []).map((id) => read(file('jobs', id, 'state.json')));
const registered = () => (fs.existsSync(file('sessions')) ? fs.readdirSync(file('sessions')).filter((f) => f.endsWith('.json')) : []).flatMap((f) => readIfThere(file('sessions', f)));

function until(what, answer) {
  for (let n = 0; n < 200; n++) {
    if (answer()) return;
    sleep(50);
  }
  throw new Error(`waited too long for ${what}`);
}

/** Start a session's process and wait until it is registered. FAKE_LAUNCHER is this program as the test runs it. */
function launch(job) {
  if (WINDOWS) cp.spawnSync(process.env.FAKE_LAUNCHER, ['detach', job.id], { cwd: job.cwd, stdio: 'ignore', windowsHide: true });
  else cp.spawn(process.env.FAKE_LAUNCHER, ['serve', job.id], { cwd: job.cwd, detached: true, stdio: 'ignore' }).unref();
  until('the session', () => registered().some((e) => e.jobId === job.id));
}

/** A session's process: registered under the pid of the program that started this script on Windows, else its own. */
function serve(id) {
  const job = read(file('jobs', id, 'state.json'));
  const pid = WINDOWS ? process.ppid : process.pid;
  const socket = WINDOWS ? `\\\\.\\pipe\\LOCAL\\fake-${crypto.randomUUID()}` : path.join(os.tmpdir(), `fake-${pid}.sock`);
  const transcript = file('projects', job.cwd.replace(/[^A-Za-z0-9]/g, '-'), `${job.sessionId}.jsonl`);
  const say = (entry) => {
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.appendFileSync(transcript, `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`);
  };
  const token = crypto.randomUUID();
  fs.appendFileSync(file('jobs', id, 'pids'), `${pid}\n`); // for the test to wait for before it cleans up
  if (job.prompt) say({ type: 'user', permissionMode: 'auto', message: { role: 'user', content: job.prompt } });
  say({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done with that.' }] } });
  const server = net.createServer((c) => {
    let text = '';
    c.on('error', () => {});
    c.on('data', (d) => { text += d; });
    c.on('end', () => {
      const lines = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const auth = lines[0].type === 'auth' ? lines.shift() : null;
      // As Claude Code does: Windows needs the key, and says nothing when it is wrong.
      if (WINDOWS && (!auth || auth.token !== token)) return;
      for (const m of lines) say({ type: 'user', isMeta: true, origin: { kind: 'peer', msg_id: m.msg_id }, message: m.message });
    });
  });
  const entry = file('sessions', `${pid}.json`);
  const key = file('sessions', `${pid}.${crypto.createHash('sha256').update(WINDOWS ? socket.toLowerCase() : socket).digest('hex')}.key`);
  server.listen(socket, () => {
    write(key, { peerToken: token });
    write(entry, { pid, kind: 'bg', jobId: id, sessionId: job.sessionId, name: job.name, cwd: job.cwd, peerProtocol: 1, messagingSocketPath: socket, status: 'idle' });
  });
  const end = Date.now() + 60000; // so that a failed test leaves nothing running
  setInterval(() => {
    if (!fs.existsSync(file('jobs', id, 'stop')) && Date.now() < end) return;
    server.close();
    for (const f of [entry, key, ...(WINDOWS ? [] : [socket])]) fs.rmSync(f, { force: true });
    process.exit(0);
  }, 50);
}

const commands = {
  '--version': () => '2.1.358 (Claude Code)',
  auth: () => '{"loggedIn":true}',
  agents: () => JSON.stringify(jobs().map((j) => {
    const live = registered().find((e) => e.jobId === j.id);
    return { ...(live ? { pid: live.pid, status: 'idle' } : {}), id: j.id, kind: 'background', cwd: j.cwd, sessionId: j.sessionId, name: j.name, state: j.state, startedAt: 1 };
  })),
  '--bg': () => {
    const id = crypto.randomUUID().slice(0, 8);
    const end = args.indexOf('--');
    const job = { id, state: 'done', sessionId: `${id}-full`, name: args[args.indexOf('--name') + 1], cwd: process.cwd(), prompt: end < 0 ? null : args[end + 1] };
    write(file('jobs', id, 'state.json'), job);
    launch(job);
    return `backgrounded · ${id} · ${job.name}`;
  },
  stop: () => {
    fs.writeFileSync(file('jobs', args[1], 'stop'), '');
    until('the session to end', () => !registered().some((e) => e.jobId === args[1]));
    return `stopped ${args[1]}`;
  },
  respawn: () => {
    fs.rmSync(file('jobs', args[1], 'stop'), { force: true });
    launch(read(file('jobs', args[1], 'state.json')));
    return `restarted ${args[1]}`;
  },
  logs: () => 'the screen of the session',
  attach: () => JSON.stringify({ attached: args[1], configDir: process.env.CLAUDE_CONFIG_DIR || null }),
};

if (args[0] === 'serve') serve(args[1]);
else if (args.length) { // the test runner starts every file in this folder, this one too
  fs.appendFileSync(process.env.FAKE_CALLS, `${JSON.stringify(args)}\n`);
  process.stdout.write(`${commands[args[0]]()}\n`);
}
