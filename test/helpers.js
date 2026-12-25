'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WINDOWS = process.platform === 'win32';
// Tests run as Linux on macOS too, for the parts that differ; paths leave no such choice on Windows.
const PLATFORM = WINDOWS ? 'win32' : 'linux';

/** The argv that runs `claude` here on an account: `dir` is its config folder, null for the usual one. */
function localArgv(dir, ...args) {
  if (WINDOWS) return [process.execPath, require.resolve('../lib/run.js'), dir || '-', ...args];
  return ['env', ...(dir ? [`CLAUDE_CONFIG_DIR=${dir}`] : ['-u', 'CLAUDE_CONFIG_DIR']), ...args];
}

/** Where a session of a test listens for messages: a socket in its home, or on Windows a pipe. */
function socketPath(home) {
  return WINDOWS ? `\\\\.\\pipe\\${path.basename(home)}` : path.join(home, 's.sock');
}

/** The key Claude Code leaves next to a session's registry entry, for the other sessions of the same user. */
function writeKey(root, pid, socket, token) {
  write(path.join(root, 'sessions', `${pid}.${crypto.createHash('sha256').update(WINDOWS ? socket.toLowerCase() : socket).digest('hex')}.key`), { peerToken: token });
}

/**
 * A throwaway home folder, removed after the test. Its real path, because a temporary folder
 * is behind a link on macOS and can have a short name on Windows.
 * @param {import('node:test').TestContext} t
 */
function tmpHome(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'herd-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return home;
}

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
}

/** Make folders (relative to home), with `.git` for a checkout when the name ends in `*`. */
function dirs(home, list) {
  for (const d of list) {
    const git = d.endsWith('*');
    const p = path.join(home, git ? d.slice(0, -1) : d);
    fs.mkdirSync(p, { recursive: true });
    if (git) fs.mkdirSync(path.join(p, '.git'));
  }
}

/** Trust folders on an account, as Claude Code records it. */
function trust(configFile, folders) {
  const cfg = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, 'utf8')) : {};
  cfg.projects = cfg.projects || {};
  for (const f of folders) cfg.projects[f] = { hasTrustDialogAccepted: true };
  write(configFile, cfg);
}

// A second account whose folder is ~/client, and three more machines.
const WORK = { name: 'work', configDir: '~/.claude-work', folders: ['~/client'] };
const HOSTS = [{ name: 'hub', flag: 'r' }, { name: 'devbox' }, { name: 'devbox-two' }];

/**
 * A fake `exec` for lib/host.js. `agents` maps a config folder to what `claude agents --json`
 * prints there; every call is recorded with its config folder, but for the version and sign-in
 * checks, which are in `checks`.
 */
function fakeExec({ home, agents = {}, bg, logs = '', version = '2.1.358 (Claude Code)', auth = { code: 0, stdout: '{"loggedIn":true}' } } = {}) {
  const calls = [];
  const checks = [];
  const exec = (bin, args, opts = {}) => {
    const root = opts.env && opts.env.CLAUDE_CONFIG_DIR ? opts.env.CLAUDE_CONFIG_DIR : path.join(home, '.claude');
    const call = { bin, args, cwd: opts.cwd, root, configDirSet: Boolean(opts.env && 'CLAUDE_CONFIG_DIR' in opts.env) };
    if (args[0] === '--version' || args[0] === 'auth') {
      checks.push(call);
      if (args[0] === 'auth') return { stderr: '', ...auth };
      return version === null ? { code: 1, stdout: '', stderr: 'spawnSync claude ENOENT', missing: true } : { code: 0, stdout: `${version}\n`, stderr: '' };
    }
    calls.push(call);
    if (args[0] === 'agents') return { code: 0, stdout: JSON.stringify(agents[root] || []), stderr: '' };
    if (args[0] === '--bg') return bg ? bg(args, opts, root) : { code: 0, stdout: 'backgrounded · abcd1234 · fresh\n', stderr: '' };
    if (args[0] === 'logs') return { code: 0, stdout: logs, stderr: '' };
    if (args[0] === 'stop' || args[0] === 'respawn') return { code: 0, stdout: `${args[0]}ped ${args[1]}\n`, stderr: '' };
    return { code: 1, stdout: '', stderr: `unexpected ${bin} ${args.join(' ')}` };
  };
  return { exec, calls, checks };
}

/**
 * Host deps for lib/host.js: a fake home, on Linux unless told otherwise or on Windows, with given live pids.
 * Without a `config` the config file in that home counts, which is none unless a test writes it.
 */
function hostDeps(home, { exec, live = [], platform = PLATFORM, env = {}, uptime = 1e6, now, config } = {}) {
  const alive = new Set(live);
  return {
    home,
    platform,
    config,
    env: { PATH: '/usr/bin', AGENTS_CLAUDE_BIN: 'claude', AGENTS_STATE_DIR: path.join(home, 'state'), ...env },
    exec,
    isLive: (pid) => alive.has(pid),
    uptime: () => uptime,
    now: now || Date.now,
  };
}

/** Run the CLI with this host faked; returns the exit code and what it printed. */
async function cli(argv, deps) {
  const { main, setOutput } = require('../agents.js');
  const chunks = [];
  setOutput((s) => chunks.push(s));
  try {
    const code = await main(argv, { env: {}, ...deps });
    return { code, stdout: chunks.join(''), error: null };
  } catch (e) {
    return { code: e.exit || 1, stdout: chunks.join(''), error: e };
  } finally {
    setOutput(null);
  }
}

/** A stub ssh: each destination answers a request with `answers[destination](request)`, or is unreachable. */
function stubSsh(answers = {}) {
  const calls = [];
  const ssh = async (alias, command, input, timeoutMs) => {
    const req = JSON.parse(Buffer.from(/ - ([A-Za-z0-9+/=]+);/.exec(command)[1], 'base64').toString('utf8'));
    calls.push({ alias, command, input, timeoutMs, req });
    if (!answers[alias]) return { code: 255, stdout: '', stderr: `ssh: connect to host ${alias} port 22: Connection timed out` };
    return { code: 0, stdout: `\n${JSON.stringify(await answers[alias](req))}\n`, stderr: '' };
  };
  return { ssh, calls };
}

module.exports = { WINDOWS, localArgv, socketPath, writeKey, WORK, HOSTS, tmpHome, write, dirs, trust, fakeExec, hostDeps, cli, stubSsh };
