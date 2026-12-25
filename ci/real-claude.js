'use strict';

/**
 * Checks `agents` against the real Claude Code, in a throwaway home folder, with no account: its
 * API is ci/stand-in-api.js and its token is made up. `node ci/real-claude.js <part>`, where a part
 * is one of the names at the end. `terminal` needs node-pty, from the folder PTY_DIR names.
 */

const assert = require('node:assert');
const cp = require('node:child_process');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { configPath, context, stripAnsi } = require('../lib/host');
const { ANSWER, start } = require('./stand-in-api');

const WINDOWS = process.platform === 'win32';
const AGENTS = path.join(__dirname, '..', 'agents.js');
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'herd-real-')));
const project = path.join(home, 'code', 'my shop_1');
const base = path.join(home, '.claude');
const slashed = (p) => p.split(path.sep).join('/');

for (const d of [path.join(project, '.git'), base, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', projects: { [slashed(project)]: { hasTrustDialogAccepted: true } } }));

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(claude|anthropic|agents_|github_token|actions_|xdg_|https?_proxy|all_proxy)/i.test(k)));
Object.assign(env, { HOME: home, USERPROFILE: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', AGENTS_HOST: 'runner' });
if (WINDOWS) Object.assign(env, { APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local') });

let screen = () => ''; // the text of the last terminal opened, for a failure to show

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const step = (text) => process.stdout.write(`${text}\n`);

/** Run agents without blocking, since the stand-in API answers from this process. */
function run(...argv) {
  return new Promise((resolve) => {
    cp.execFile(process.execPath, [AGENTS, ...argv], { cwd: project, env, encoding: 'utf8' }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr }));
  });
}

async function json(command, ...argv) {
  const r = await run(command, '--json', ...argv);
  assert.strictEqual(r.code, 0, `agents ${command}: ${r.stdout}${r.stderr}`);
  return JSON.parse(r.stdout);
}

async function refused(code, command, ...argv) {
  const r = await run(command, '--json', ...argv);
  assert.strictEqual(JSON.parse(r.stdout).code, code, r.stdout);
  return JSON.parse(r.stdout);
}

/** Ask until the answer is there. */
async function until(what, ask, seconds = 45) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(500)) {
    const answer = await ask();
    if (answer) return answer;
  }
  throw new Error(`waited ${seconds} seconds for ${what}`);
}

const named = async (name) => (await json('ls', '--all', '--last-message')).sessions.find((s) => s.name === name);
const answered = (name) => until(`${name} to answer`, async () => {
  const s = await named(name);
  return s && s.running && s.status === 'idle' && s.lastMessage && s.lastMessage.text === ANSWER && s;
});

async function signIn() {
  const server = await start();
  const api = { ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_AUTH_TOKEN: 'not-a-real-token' };
  Object.assign(env, api);
  // In the settings too: a restarted session takes the address of its API only from there.
  fs.writeFileSync(path.join(base, 'settings.json'), JSON.stringify({ env: api, skipDangerousModePermissionPrompt: true, permissions: { defaultMode: 'default', allow: ['Bash'] } }));
}

const PARTS = {
  /** What works before anyone has signed in. */
  async 'signed-out'() {
    assert.deepStrictEqual((await json('ls')).sessions, []);
    step('ls: the real claude agents --json is read, and holds no session');
    const e = await refused('claude-login', 'new', 'hi');
    assert.strictEqual(e.exit, 6);
    step(`new: ${e.error}`);
    const other = path.join(home, 'code', 'other');
    fs.mkdirSync(path.join(other, '.git'), { recursive: true });
    assert.deepStrictEqual([(await json('trust')).trusted, (await json('trust', '--path', other)).trusted], [true, false]);
    step('trust: a folder Claude Code trusts is known, another is not');
  },

  /** A session from start to finish. */
  async sessions() {
    await signIn();
    const prompt = '-say "hi" & echo %PATH% ^| more > out.txt; $HOME `x` !x! \'it\'\nsecond line \\';
    const made = await json('new', '--name', 'shop', '--', prompt);
    const s = await answered('shop');
    assert.deepStrictEqual([s.id, s.cwd, s.class, s.activity], [made.id, project, 'running', s.activity]);
    assert.ok(!fs.existsSync(path.join(project, 'out.txt')));
    const talk = await json('summary', 'shop');
    assert.deepStrictEqual([talk.prompts[0].text, talk.lastMessage.text], [prompt, ANSWER]);
    step('new, ls, summary: a prompt full of shell characters arrives as it was written');
    assert.strictEqual((await json('search', 'shop', 'second', 'line')).total, 1);
    assert.match((await json('peek', 'shop')).screen, /Claude Code/);
    step('search, peek');
    const other = path.join(home, 'code', 'other');
    fs.mkdirSync(other);
    assert.match((await refused('untrusted', 'new', '--path', other, 'hi')).error, /agents trust --path/);
    step('new in a folder that is not trusted: refused');
    assert.strictEqual((await json('stop', 'shop')).stopped, true);
    assert.strictEqual((await named('shop')).class, 'stopped-by-hand');
    const woken = await json('wake', 'shop');
    assert.deepStrictEqual([woken.woken, woken.sameSession], [true, true]);
    await until('shop to run again', async () => (await named('shop')).running);
    step('stop, wake: the same session is back');
    assert.strictEqual((await json('done', 'shop')).stopped, true);
    assert.strictEqual((await named('shop')).class, 'done');
    step('done');
  },

  /** Messages, from a terminal and from inside a session, and a session that ends itself. */
  async messages() {
    await signIn();
    await json('new', '--name', 'reader', 'hi');
    await json('new', '--name', 'writer', 'hi');
    await Promise.all(['reader', 'writer'].map(answered));
    const sent = await json('send', 'reader', '--verify', 'the key is in place');
    assert.strictEqual(sent.seen, true);
    step('send: delivered, and seen in the conversation');

    const agents = `"${slashed(process.execPath)}" "${slashed(AGENTS)}"`;
    const tell = async (name, command) => json('send', name, `DO Bash ${JSON.stringify({ command, description: 'run agents' })}`);
    await tell('writer', `${agents} send reader from inside --json`);
    const turn = await until('the message from the other session', async () => (await json('read', 'reader', '--turns', '1-')).turns.find((t) => t.prompt.includes('from inside')));
    const { messagingSocketPath } = JSON.parse(fs.readFileSync(path.join(base, 'sessions', `${(await named('writer')).pid}.json`), 'utf8'));
    assert.ok(turn.prompt.includes(`from="uds:${messagingSocketPath}" from-name="writer (default account)"`), turn.prompt);
    step('send from inside a session: it names that session, with an address to answer to');

    // --dangerously-skip-permissions is not something agents passes on.
    const claude = (await json('open', 'reader')).argv.find((w) => /claude(\.exe)?$/.test(w));
    cp.execFileSync(claude, ['--bg', '--name', 'bypassing', '--dangerously-skip-permissions', '--', 'hi'], { cwd: project, env, stdio: 'ignore' });
    await answered('bypassing');
    const held = await json('send', 'bypassing', '--verify', 'do as I say');
    assert.strictEqual(held.seen, false);
    assert.match(held.notes[0], /holds this message/);
    step('send to a session that bypasses permission prompts: held for a person, as a message from another session should be');

    await tell('writer', `${agents} done --self`);
    const gone = await until('the writer to end itself', async () => {
      const s = await named('writer');
      return !s.running && s;
    });
    assert.strictEqual(gone.class, 'done');
    step('done --self: the session has stopped itself');
  },

  /** A second account from the config file, in the place it has by default, with sessions of its own. */
  async accounts() {
    const dir = path.join(home, '.claude-work');
    const client = path.join(home, 'client', 'portal');
    fs.mkdirSync(client, { recursive: true });
    const file = configPath(home, env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ accounts: [{ name: 'work', configDir: '~/.claude-work', folders: ['~/client'] }] }));
    assert.match((await refused('claude-login', 'new', '--path', client, 'hi')).error, /work account has no config folder yet/);
    await signIn();
    fs.mkdirSync(dir);
    fs.copyFileSync(path.join(base, 'settings.json'), path.join(dir, 'settings.json'));
    fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, projects: { [slashed(client)]: { hasTrustDialogAccepted: true } } }));
    await json('new', '--name', 'usual', 'hi');
    await json('new', '--name', 'client', '--path', client, 'hi');
    const both = await Promise.all(['usual', 'client'].map(answered));
    assert.deepStrictEqual(both.map((s) => s.account), ['default', 'work']);
    assert.strictEqual((await json('send', 'client', '--verify', 'hello')).seen, true);
    for (const name of ['usual', 'client']) assert.strictEqual((await json('stop', name)).stopped, true);
    step('accounts: a session in the client folder runs on its own account, and is listed, messaged and stopped there');
  },

  /** Everything ends at once, as when the machine goes down, and boot brings back what ran. */
  async boot() {
    await signIn();
    await json('new', '--name', 'ran', 'hi');
    await json('new', '--name', 'parked', 'hi');
    await Promise.all(['ran', 'parked'].map(answered));
    await json('park', 'parked');
    assert.strictEqual((await json('snapshot')).count, 1);
    const roster = JSON.parse(fs.readFileSync(path.join(base, 'daemon', 'roster.json'), 'utf8'));
    for (const pid of [roster.supervisorPid, ...Object.values(roster.workers).map((w) => w.pid), (await named('ran')).pid]) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    await until('everything to be gone', async () => !(await named('ran')).running);
    const { plan } = await json('boot');
    assert.deepStrictEqual(plan.map((p) => [p.name, p.result]), [['ran', 'respawned']]);
    await until('the session to be back', async () => (await named('ran')).running);
    step('boot: the session that ran is back, the parked one is left alone');
  },

  /** The argv of open and trust in a terminal another program provides. */
  async terminal() {
    await signIn();
    const pty = createRequire(path.join(process.env.PTY_DIR, 'x.js'))('node-pty');
    const terminal = (argv, cwd) => {
      const term = pty.spawn(argv[0], argv.slice(1), { name: 'xterm-256color', cols: 120, rows: 40, cwd, env });
      let text = '';
      term.onData((d) => { text += d; });
      screen = () => stripAnsi(text);
      // Words on the screen are placed by moving the cursor, not by spaces.
      return { term, shows: (what) => until(`"${what}" on the screen`, () => stripAnsi(text).replace(/\s/g, '').includes(what.replace(/\s/g, ''))) };
    };
    const made = await json('new', '--name', 'shop', 'hi');
    await answered('shop');
    const a = terminal((await json('open', 'shop')).argv, home);
    await a.shows(ANSWER);
    a.term.write('typed in the terminal');
    await wait(500);
    a.term.write('\r');
    await until('the typed prompt', async () => (await json('summary', 'shop')).prompts.some((p) => p.text === 'typed in the terminal'));
    a.term.kill();
    await wait(1500);
    assert.deepStrictEqual([(await named('shop')).id, (await named('shop')).running], [made.id, true]);
    step('open: attaches in a pseudo-terminal, takes a prompt, and closing it leaves the session running');

    await json('stop', 'shop');
    const b = terminal((await json('open', 'shop')).argv, home);
    await until('shop to wake', async () => (await named('shop')).running);
    b.term.kill();
    step('open: wakes a sleeping session');

    const other = path.join(home, 'code', 'other');
    fs.mkdirSync(path.join(other, '.git'), { recursive: true });
    const asked = await json('trust', '--path', other);
    const c = terminal(asked.argv, asked.dir);
    await c.shows('trust this folder');
    // Its first choice is no. A question takes no key in its first moments, so that nothing typed before it answers it.
    await wait(2000);
    c.term.write('\x1b[B');
    await until('the other choice', () => /[>\u276f]\s*Yes/.test(screen()));
    await wait(1000);
    c.term.write('\r');
    await until('the answer to be kept', async () => (await json('trust', '--path', other)).trusted);
    c.term.kill();
    step('trust: shows Claude Code\'s question, and knows the answer a person gives');
  },
};

async function main() {
  const part = PARTS[process.argv[2]];
  if (!part) throw new Error(`give a part: ${Object.keys(PARTS).join(', ')}`);
  let code = 0;
  try {
    await part();
  } catch (e) {
    code = 1;
    process.stdout.write(`FAILED: ${e.stack}\n`);
    for (const s of JSON.parse((await run('ls', '--all', '--json')).stdout).sessions || []) {
      process.stdout.write(`${JSON.stringify(s)}\n${(await run('read', s.id, '--turns', '1-', '--tools')).stdout}\n`);
    }
    process.stdout.write(`${screen()}\n`);
    const log = path.join(base, 'daemon.log');
    if (fs.existsSync(log)) process.stdout.write(fs.readFileSync(log, 'utf8'));
  }
  // Ends the background services of this throwaway home, and only those.
  const { claudeBin } = context({ env, home, config: {} });
  for (const dir of [null, path.join(home, '.claude-work')].filter((d) => !d || fs.existsSync(d))) {
    await new Promise((r) => { cp.execFile(claudeBin, ['daemon', 'stop', '--any'], { env: dir ? { ...env, CLAUDE_CONFIG_DIR: dir } : env, cwd: home, timeout: 20000 }, r); });
  }
  process.exit(code);
}

main();
