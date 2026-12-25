'use strict';

/**
 * Everything `agents` does on one host: read its config file, list its Claude Code sessions on
 * every account, start, stop and look at background sessions, and the boot-time snapshot and
 * respawn. Node built-ins only and no other file of this package, because `agents` pipes this
 * file to `node -` over ssh to run it on another host.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');

const APP = 'session-herd'; // names the config and state folders and the systemd units
// The oldest Claude Code this works with: it reads --bg only before a bare --, and 2.1.281 and
// 2.1.257 brought the trust check and resuming in place that this also relies on.
const MIN_CLAUDE = '2.1.299';
const DEFAULT_ACCOUNT = 'default';
const RC_LINK_WAIT_MS = 12000; // a new session registers its Remote Control id a few seconds after it starts
const SESSION_ID_WAIT_MS = 5000; // how long a new session has to write down its session id

/** A refusal or failure with a code the CLI turns into an exit status. */
class HostError extends Error {
  constructor(message, code = 'failed') {
    super(message);
    this.code = code;
  }
}

/** Single-quote a word for sh and zsh. */
function shq(s) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(String(s)) ? String(s) : `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * A word for the shell a person on that platform pastes it into: sh, or on Windows PowerShell.
 * Double quotes where they do, because cmd reads those too.
 */
function quote(s, platform) {
  if (platform !== 'win32') return shq(s);
  const w = String(s);
  if (/^[A-Za-z0-9_+=:./\\~-]+$/.test(w)) return w;
  return /["$`%\u201c-\u201e]|\\$/.test(w) || !w ? `'${w.replace(/['\u2018-\u201b]/g, '$&$&')}'` : `"${w}"`;
}

/** A program and its arguments as one line to paste into that shell. */
function commandLine(argv, platform) {
  const line = argv.map((w) => quote(w, platform)).join(' ');
  // PowerShell takes a quoted first word for a string unless it is called with &.
  return platform === 'win32' && /^['"]/.test(line) ? `& ${line}` : line;
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Do something to a file that Windows refuses for a moment while another process (Claude Code, a
 * virus scanner) has it open. Elsewhere it is tried once.
 */
function whenFree(fn, tries) {
  for (let n = 1; ; n++) {
    try {
      return fn();
    } catch (e) {
      if (process.platform !== 'win32' || n >= tries || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      sleep(Math.min(10 * n, 100));
    }
  }
}

function readJson(file) {
  try {
    return JSON.parse(whenFree(() => fs.readFileSync(file, 'utf8'), 4));
  } catch {
    return null;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function defaultExec(bin, args, opts = {}) {
  const r = cp.spawnSync(bin, args, {
    cwd: opts.cwd, env: opts.env, encoding: 'utf8', timeout: opts.timeout || 30000,
    stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024, windowsHide: true,
  });
  const missing = Boolean(r.error && r.error.code === 'ENOENT');
  return { code: r.status === null ? 1 : r.status, stdout: r.stdout || '', stderr: r.stderr || (r.error ? r.error.message : ''), missing };
}

/** Start a process that outlives this one, in its own process group, with no terminal and no output kept. */
function defaultSpawnDetached(bin, args, opts = {}) {
  const child = cp.spawn(bin, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  return child.pid;
}

/** The command lines of the running processes by pid; on Windows the program names, which are quicker to get. */
function processTable(platform, exec, env) {
  const table = new Map();
  const r = platform === 'win32' ? exec(systemProgram(env, 'tasklist.exe'), ['/FO', 'CSV', '/NH']) : exec('ps', ['-axo', 'pid=,command=']);
  for (const line of r.stdout.split('\n')) {
    const m = platform === 'win32' ? /^"([^"]*)","(\d+)"/.exec(line) : /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m) table.set(Number(platform === 'win32' ? m[2] : m[1]), platform === 'win32' ? m[1] : m[2]);
  }
  return table;
}

/** A program that comes with Windows, by its full path: Windows looks for a bare name in the current folder first. */
function systemProgram(env, name) {
  return path.join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', 'System32', name);
}

/**
 * Whether a pid is a live Claude Code process. `claude agents --json` can carry the pid of a
 * process that has exited, and after a reboot that pid may belong to something else.
 */
function makeLiveCheck(platform, exec, env) {
  let table = null;
  return (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
    } catch (e) {
      if (e.code !== 'EPERM') return false;
    }
    if (platform === 'linux') {
      try {
        return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('claude');
      } catch {
        return false;
      }
    }
    table = table || processTable(platform, exec, env);
    // Without a list of programs, a live pid is all there is to go by.
    if (platform === 'win32') return !table.size || /^(claude|\d+\.\d+\.\d+)/i.test(table.get(pid) || '');
    return (table.get(pid) || '').includes('claude');
  };
}

// --- configuration --------------------------------------------------------------------------

const CONFIG_KEYS = ['remoteControl', 'projectsRoot', 'accounts', 'hosts', 'autoDoneAfterDays'];
const ACCOUNT_KEYS = ['name', 'configDir', 'folders'];
const HOST_KEYS = ['name', 'ssh', 'flag', 'hostnames'];
const RESERVED_FLAGS = ['h', 'n', 'v', 'w']; // one-letter flags the command uses itself

/** Where the config file is: AGENTS_CONFIG, else `session-herd/config.json` in the XDG config folder, on Windows in %APPDATA%. */
function configPath(home, env, platform = process.platform) {
  const usual = platform === 'win32' ? env.APPDATA || path.join(home, 'AppData', 'Roaming') : path.join(home, '.config');
  return env.AGENTS_CONFIG || path.join(env.XDG_CONFIG_HOME || usual, APP, 'config.json');
}

/** Where marks, snapshots and logs are kept: AGENTS_STATE_DIR, else `session-herd` in the XDG state folder, on Windows in %LOCALAPPDATA%. */
function statePath(home, env, platform = process.platform) {
  const usual = platform === 'win32' ? env.LOCALAPPDATA || path.join(home, 'AppData', 'Local') : path.join(home, '.local/state');
  return env.AGENTS_STATE_DIR || path.join(env.XDG_STATE_HOME || usual, APP);
}

function onlyKeys(v, allowed, at) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${at} must be an object`);
  const extra = Object.keys(v).filter((k) => !allowed.includes(k));
  if (extra.length) throw new Error(`${at} has unknown ${extra.length === 1 ? 'key' : 'keys'} ${extra.map((k) => `"${k}"`).join(', ')}; it takes ${allowed.join(', ')}`);
}

function folderIn(home, v, at) {
  if (typeof v !== 'string' || !(underHome(v) || path.isAbsolute(v))) throw new Error(`${at} must be a folder path that starts with ${path.sep === '/' ? '/' : 'a drive, such as C:/,'} or ~/`);
  return path.resolve(underHome(v) ? path.join(home, v.slice(2)) : v);
}

/** Whether a path starts at the home folder: `~`, `~/x`, or on Windows `~\\x`. */
function underHome(p) {
  return p === '~' || p.startsWith('~/') || p.startsWith(`~${path.sep}`);
}

function listOf(v, at) {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error(`${at} must be a list`);
  return v;
}

/**
 * Check a parsed config file and fill in the defaults. Every key is optional.
 * @param {object} raw
 * @param {string} home what `~` means
 * @returns {{ remoteControl: boolean, projectsRoot: string, accounts: { name: string, configDir: string, folders: string[] }[], hosts: { name: string, ssh: string, flag: string|null, hostnames: string[] }[], autoDoneAfterDays: number|null }}
 * @throws {Error} naming the key that is wrong
 */
function checkConfig(raw, home) {
  onlyKeys(raw, CONFIG_KEYS, 'the config');
  if (raw.remoteControl !== undefined && typeof raw.remoteControl !== 'boolean') throw new Error('"remoteControl" must be true or false');
  const days = raw.autoDoneAfterDays === undefined ? null : raw.autoDoneAfterDays;
  if (days !== null && !(Number.isInteger(days) && days >= 1)) throw new Error('"autoDoneAfterDays" must be a whole number of days, 1 or more, or null for off');
  const names = new Set([DEFAULT_ACCOUNT]);
  const accounts = listOf(raw.accounts, '"accounts"').map((a, i) => {
    const at = `accounts[${i}]`;
    onlyKeys(a, ACCOUNT_KEYS, at);
    if (typeof a.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(a.name)) throw new Error(`${at} needs a "name" of letters, digits, - and _`);
    if (names.has(a.name)) throw new Error(`${at}: the name ${a.name} is ${a.name === DEFAULT_ACCOUNT ? 'kept for the default account' : 'used twice'}`);
    names.add(a.name);
    return { name: a.name, configDir: folderIn(home, a.configDir, `${at}.configDir`), folders: listOf(a.folders, `${at}.folders`).map((f) => folderIn(home, f, `${at}.folders`)) };
  });
  const seen = new Set();
  const flags = new Set();
  const hosts = listOf(raw.hosts, '"hosts"').map((h, i) => {
    const at = `hosts[${i}]`;
    onlyKeys(h, HOST_KEYS, at);
    if (typeof h.name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(h.name)) throw new Error(`${at} needs a "name" of lower-case letters, digits and -`);
    if (seen.has(h.name)) throw new Error(`${at}: ${h.name} is listed twice`);
    seen.add(h.name);
    if (h.ssh !== undefined && (typeof h.ssh !== 'string' || !h.ssh || h.ssh.startsWith('-') || /\s/.test(h.ssh))) throw new Error(`${at}.ssh must be an ssh destination, such as an alias from ~/.ssh/config`);
    if (h.flag !== undefined && (typeof h.flag !== 'string' || !/^[a-z]$/.test(h.flag) || RESERVED_FLAGS.includes(h.flag) || flags.has(h.flag))) throw new Error(`${at}.flag must be a free single letter (${RESERVED_FLAGS.join(', ')} are taken)`);
    if (h.flag) flags.add(h.flag);
    const hostnames = listOf(h.hostnames, `${at}.hostnames`);
    if (hostnames.some((n) => typeof n !== 'string')) throw new Error(`${at}.hostnames must be a list of names`);
    return { name: h.name, ssh: h.ssh || h.name, flag: h.flag || null, hostnames };
  });
  return {
    remoteControl: raw.remoteControl === true,
    projectsRoot: raw.projectsRoot === undefined ? home : folderIn(home, raw.projectsRoot, '"projectsRoot"'),
    accounts, hosts, autoDoneAfterDays: days,
  };
}

/**
 * This host's checked config; the defaults when there is no config file.
 * @throws {HostError} code `config`, naming the file and what is wrong with it
 */
function loadConfig(home, env, platform = process.platform) {
  const file = configPath(home, env, platform);
  let text = '{}';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT' || env.AGENTS_CONFIG) throw new HostError(`${file} cannot be read (${e.code || e.message})`, 'config');
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new HostError(`${file} is not valid JSON: ${e.message}`, 'config');
  }
  try {
    return checkConfig(raw, home);
  } catch (e) {
    throw new HostError(`${file}: ${e.message}`, 'config');
  }
}

/**
 * The `.exe` an npm, pnpm or yarn `.cmd` shim runs; null for any other script. Node cannot run a
 * `.cmd` without cmd.exe, which would read a prompt's quotes, `%` and `&` as its own, so the
 * shim is read and its program run instead.
 */
function shimTarget(file) {
  try {
    const m = /"%(?:~dp0|dp0%)\\?([^"%]+\.exe)"\s+%\*/i.exec(fs.readFileSync(file, 'utf8'));
    const exe = m && path.join(path.dirname(file), m[1]);
    return exe && fs.statSync(exe).isFile() ? exe : null;
  } catch {
    return null;
  }
}

/** Whether Windows runs a file through a shell. */
function isScript(file) {
  return /\.(cmd|bat|ps1)$/i.test(file);
}

/**
 * The same as findBin for a program on Windows, always as a full path: Windows looks for a bare
 * name in the current folder first. A script that no program can be read from is given only when
 * there is nothing better, for the caller to refuse.
 */
function findExe(name, env, places) {
  const dirs = String(env.PATH || env.Path || '').split(';').map((d) => d.replace(/"/g, ''))
    // The aliases there open apps from the Store: `claude` would be the desktop app.
    .filter((d) => path.isAbsolute(d) && !/\\Microsoft\\WindowsApps\\?$/i.test(d));
  const tries = [...dirs.flatMap((d) => [path.join(d, `${name}.exe`), path.join(d, `${name}.cmd`)]), ...places].filter((p) => fs.existsSync(p));
  for (const p of tries) {
    const exe = isScript(p) ? shimTarget(p) : p;
    if (exe) return exe;
  }
  return tries[0] || places[0];
}

/** Where `claude` is on Windows: AGENTS_CLAUDE_BIN, PATH, or where the installer, npm or WinGet puts it. */
function claudeExe(home, env) {
  if (env.AGENTS_CLAUDE_BIN) return (isScript(env.AGENTS_CLAUDE_BIN) && shimTarget(env.AGENTS_CLAUDE_BIN)) || env.AGENTS_CLAUDE_BIN;
  return findExe('claude', env, [
    path.join(home, '.local', 'bin', 'claude.exe'),
    path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'npm', 'claude.cmd'),
    path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Microsoft', 'WinGet', 'Links', 'claude.exe'),
  ]);
}

/** The first executable of that name on PATH, else the first of the usual places that exists, else the bare name. */
function findBin(name, env, places) {
  for (const dir of String(env.PATH || '').split(path.delimiter).filter((d) => path.isAbsolute(d))) {
    const p = path.join(dir, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return places.find((p) => fs.existsSync(p)) || name;
}

/**
 * Where this host keeps things, and how to run commands on it. Every part can be replaced in tests.
 * `config` is a parsed config to use instead of the file. A non-interactive ssh shell often has a
 * short PATH, so `claude` is also looked for where its installers put it; AGENTS_CLAUDE_BIN
 * names it outright.
 * @param {{ home?: string, platform?: string, env?: object, config?: object, exec?: Function, isLive?: Function, now?: Function, uptime?: Function, sleep?: Function, spawnDetached?: Function }} [deps]
 */
function context(deps = {}) {
  const home = deps.home || os.homedir();
  const platform = deps.platform || process.platform;
  const env = deps.env || process.env;
  const exec = deps.exec || defaultExec;
  return {
    home,
    platform,
    env,
    exec,
    config: deps.config ? checkConfig(deps.config, home) : loadConfig(home, env, platform),
    claudeBin: platform === 'win32' ? claudeExe(home, env) : env.AGENTS_CLAUDE_BIN || findBin('claude', env, [path.join(home, '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']),
    stateDir: statePath(home, env, platform),
    isLive: deps.isLive || makeLiveCheck(platform, exec, env),
    // The check caches one process table, but on Linux; waiting for a process to end needs a fresh look each time.
    isLiveNow: deps.isLive || ((pid) => makeLiveCheck(platform, exec, env)(pid)),
    now: deps.now || Date.now,
    uptime: deps.uptime || os.uptime,
    sleep: deps.sleep || sleep,
    spawnDetached: deps.spawnDetached || defaultSpawnDetached,
  };
}

// --- Claude Code itself ---------------------------------------------------------------------

const checkedClaude = new WeakMap(); // the binary each exec was last checked with

/** Whether version `a` (`2.1.299`) is older than `b`. */
function olderThan(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}

/**
 * Check that Claude Code is installed here and new enough. A version line this cannot read
 * passes, so a change to it does not lock anyone out.
 * @throws {HostError} code `claude-missing` or `claude-old`
 */
function requireClaude(h) {
  // Once per process is enough, and `agents watch` lists many times in one.
  if (checkedClaude.get(h.exec) === h.claudeBin) return;
  if (h.platform === 'win32' && isScript(h.claudeBin)) throw new HostError(`${h.claudeBin} is a script, and this cannot tell which program it runs. Set AGENTS_CLAUDE_BIN to the path of claude.exe.`, 'claude-missing');
  const r = h.exec(h.claudeBin, ['--version'], { cwd: h.home, env: h.env, timeout: 30000 });
  if (r.missing) throw new HostError(`Claude Code is not installed on this host, or not on PATH (looked for ${h.claudeBin}). Install it from https://code.claude.com/docs/en/setup, or set AGENTS_CLAUDE_BIN to its path.`, 'claude-missing');
  const m = /(\d+\.\d+\.\d+)/.exec(r.stdout);
  if (r.code !== 0) throw new HostError(`${h.claudeBin} --version failed: ${(r.stderr || r.stdout).trim().split('\n').pop() || `exit ${r.code}`}`, 'claude-missing');
  if (m && olderThan(m[1], MIN_CLAUDE)) throw new HostError(`Claude Code ${m[1]} is too old: agents needs ${MIN_CLAUDE} or later. Update it with: claude update`, 'claude-old');
  checkedClaude.set(h.exec, h.claudeBin);
}

/**
 * Check that an account is signed in, from the exit code and JSON of `claude auth status`. An
 * answer this cannot read passes; Claude Code then reports the problem itself.
 * @throws {HostError} code `claude-login`, with the command that signs in
 */
function requireLogin(h, root) {
  const r = h.exec(h.claudeBin, ['auth', 'status'], { cwd: h.home, env: rootEnv(h, root), timeout: 30000 });
  if (r.code === 0) return;
  let status = null;
  try {
    status = JSON.parse(r.stdout);
  } catch {}
  if (status && status.loggedIn === false) throw new HostError(`Claude Code is not signed in on the ${root.account} account. Sign in with: ${rootPrefix(root, h.platform)}claude auth login`, 'claude-login');
}

// --- accounts and folders -------------------------------------------------------------------

/** Whether two paths name the same folder; on Windows without regard to case. */
function samePath(a, b) {
  const [x, y] = [a, b].map((p) => path.resolve(p));
  return x === y || (process.platform === 'win32' && x.toLowerCase() === y.toLowerCase());
}

/** The default account's config folder: the caller's CLAUDE_CONFIG_DIR when no configured account has it, else `~/.claude`. */
function defaultDir(h) {
  const usual = path.join(h.home, '.claude');
  if (!h.env.CLAUDE_CONFIG_DIR) return usual;
  const dir = path.resolve(h.env.CLAUDE_CONFIG_DIR);
  return h.config.accounts.some((a) => samePath(a.configDir, dir)) ? usual : dir;
}

/** A config folder as an account root. Claude Code keeps `.claude.json` inside it, except for `~/.claude`, whose file is next to it. */
function makeRoot(h, account, dir) {
  const plain = samePath(dir, path.join(h.home, '.claude'));
  return { account, dir, plain, configFile: plain ? path.join(h.home, '.claude.json') : path.join(dir, '.claude.json') };
}

/**
 * The accounts on this host whose config folder exists: the default one and the configured
 * ones. Each has its own background supervisor and its own sessions.
 * @returns {{ account: string, dir: string, plain: boolean, configFile: string }[]}
 */
function roots(h) {
  return [makeRoot(h, DEFAULT_ACCOUNT, defaultDir(h)), ...h.config.accounts.map((a) => makeRoot(h, a.name, a.configDir))].filter((r) => isDir(r.dir));
}

/** The environment that puts `claude` on an account; for `~/.claude` that is no CLAUDE_CONFIG_DIR at all. */
function rootEnv(h, root) {
  const env = { ...h.env };
  // Windows takes any case of the name for the same variable, a copy of the environment does not.
  for (const k of Object.keys(env)) if (k === 'CLAUDE_CONFIG_DIR' || (h.platform === 'win32' && k.toUpperCase() === 'CLAUDE_CONFIG_DIR')) delete env[k];
  if (!root.plain) env.CLAUDE_CONFIG_DIR = root.dir;
  return env;
}

/** The same as a shell prefix for a command a person runs: empty for `~/.claude`. */
function rootPrefix(root, platform) {
  if (root.plain) return '';
  return platform === 'win32' ? `$env:CLAUDE_CONFIG_DIR = '${root.dir.replace(/'/g, "''")}'; ` : `CLAUDE_CONFIG_DIR=${shq(root.dir)} `;
}

function registry(root) {
  const dir = path.join(root.dir, 'sessions');
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {}
  return files.map((f) => readJson(path.join(dir, f))).filter((e) => e && e.pid);
}

/** The claude.ai address of a Remote Control session id. */
function rcLink(bridgeId) {
  return bridgeId ? `https://claude.ai/code/${String(bridgeId).replace(/^cse_/, 'session_')}` : null;
}

/**
 * One account's sessions from `claude agents --json --all`, with stale pids dropped (an exited
 * interactive session goes; a background session stays, as not running), Remote Control from
 * the registry, and each background session's class. `--all` always, because without it Claude
 * Code leaves out a sleeping session whose state is `done`, which is the one that claims it
 * finished. `lastMessage` adds the end of each conversation, `subagents` the subagents of the
 * running sessions.
 * @param {{ lastMessage?: boolean, subagents?: boolean }} [extra]
 */
function listRoot(h, root, extra = {}) {
  const r = h.exec(h.claudeBin, ['agents', '--json', '--all'], { env: rootEnv(h, root), cwd: h.home, timeout: 30000 });
  if (r.code !== 0) throw new HostError(`claude agents --json failed on the ${root.account} account: ${(r.stderr || r.stdout).trim().split('\n').pop() || `exit ${r.code}`}`);
  let entries;
  try {
    entries = JSON.parse(r.stdout);
  } catch {
    throw new HostError(`claude agents --json printed something that is not JSON on the ${root.account} account`);
  }
  const reg0 = registry(root);
  const byPid = new Map(reg0.map((e) => [e.pid, e]));
  // A conversation a live process holds (open in a terminal, say) is not asleep, whatever its old job says.
  const heldIds = new Set(reg0.filter((e) => e.sessionId && h.isLive(e.pid)).map((e) => e.sessionId));
  const rows = [];
  let rec = null;
  for (const e of entries) {
    const background = e.kind === 'background';
    const live = Boolean(e.pid) && h.isLive(e.pid);
    if (e.pid && !live && !background) continue;
    const reg = live ? byPid.get(e.pid) : null;
    const held = background && !live && Boolean(e.sessionId) && heldIds.has(e.sessionId);
    const st = background ? jobState(root, e.id) : null;
    let sleepInfo = null;
    if (background && !live && !held) {
      // The log is read once per account, and only when a session there is asleep.
      rec = rec || safeLifecycle(h, root);
      sleepInfo = classify({ kind: 'background', running: false, state: e.state }, { ev: e.id ? rec.sessions[e.id] : null, st, mark: readMark(h, root.account, e.id) });
    }
    const waitingFor = live ? e.waitingFor || null : null;
    const row = {
      account: root.account,
      id: e.id || null,
      sessionId: e.sessionId || null,
      name: e.name || null,
      kind: background ? 'background' : 'interactive',
      running: background ? live : true,
      pid: live ? e.pid : null,
      status: live ? e.status || null : null,
      state: e.state || null,
      waitingFor,
      needs: live && (e.state === 'blocked' || e.status === 'waiting') ? (st && (st.needs || st.detail)) || waitingFor : (sleepInfo && sleepInfo.needs) || null,
      cwd: e.cwd || null,
      startedAt: e.startedAt || null,
      rc: Boolean(reg && reg.bridgeSessionId),
      link: rcLink(reg ? reg.bridgeSessionId : st && st.bridgeSessionId),
      job: jobFields(st),
      class: background ? (live || held ? 'running' : sleepInfo.class) : null,
      heldElsewhere: held,
      sleep: sleepInfo ? sleepFields(sleepInfo) : null,
    };
    if (extra.lastMessage) row.lastMessage = row.sessionId ? lastMessage(transcriptFile(root, row, st)) : null;
    if (extra.subagents) row.subagents = row.running ? subagents(transcriptFile(root, row, st), row, reg && reg.startedAt) : [];
    rows.push(row);
  }
  return rows;
}

/** Every session on every account of this host; an account that fails is reported, not fatal. */
function list(h, extra = {}) {
  requireClaude(h);
  const rs = roots(h);
  const sessions = [];
  const errors = [];
  for (const root of rs) {
    try {
      sessions.push(...listRoot(h, root, extra));
    } catch (e) {
      errors.push({ account: root.account, error: e.message });
    }
  }
  return { home: h.home, platform: h.platform, claudeBin: h.claudeBin, roots: rs.map((r) => ({ account: r.account, dir: r.dir, plain: r.plain })), sessions, errors };
}

function expandHome(h, p) {
  return underHome(p) ? path.join(h.home, p.slice(2)) : p;
}

function looksLikePath(q) {
  return q.startsWith('/') || q.startsWith('~') || q === '.' || q === '..' || q.startsWith('./') || q.startsWith('../') || /^[A-Za-z]:/.test(q);
}

/**
 * The folder a project name means on this host: `<projects root>/<name>` when that is a git
 * checkout, or a folder of that name one level further down. `group/name` is taken as it is.
 * The projects root is the config's `projectsRoot`, by default the home folder.
 * @returns {string} an existing folder
 */
function resolveProject(h, query) {
  const q = String(query).split(path.sep).join('/').replace(/\/+$/, '');
  const base = h.config.projectsRoot;
  if (looksLikePath(q)) throw new HostError(`--project takes a project name; for a folder use --path ${query}`, 'usage');
  if (!q || q.split('/').includes('..')) throw new HostError('--project takes a project name', 'usage');
  if (q.includes('/')) {
    const dir = path.join(base, q);
    if (!isDir(dir)) throw new HostError(`no project ${q} under ${base}`, 'not-found');
    return dir;
  }
  const hits = [];
  let groups = [];
  try {
    groups = fs.readdirSync(base).filter((a) => !a.startsWith('.')).sort();
  } catch {}
  for (const group of groups) {
    const p = path.join(base, group, q);
    if (isDir(p)) hits.push(p);
  }
  const flat = path.join(base, q);
  if (fs.existsSync(path.join(flat, '.git'))) hits.push(flat);
  if (!hits.length) throw new HostError(`no project "${q}" under ${base} (looked for ${q} and <folder>/${q}); set "projectsRoot" in the config file, or give --path`, 'not-found');
  if (hits.length > 1) throw new HostError(`"${q}" matches ${hits.length} folders: ${hits.join(', ')}. Give <folder>/${q} or a --path.`, 'ambiguous');
  return hits[0];
}

/** A folder given as a path (`~`, absolute, or relative to the caller's folder); it must exist. */
function resolvePath(h, p, cwd) {
  const dir = path.resolve(cwd || h.home, expandHome(h, String(p)));
  if (!isDir(dir)) throw new HostError(`no folder ${dir}`, 'not-found');
  return dir;
}

/**
 * The folder `agents new` starts in: `--project` (a name), `--path` (any folder), else the
 * caller's own folder, which a request from another host does not have.
 * @param {{ project?: string, path?: string, cwd?: string }} req
 */
function startFolder(h, req) {
  if (req.project && req.path) throw new HostError('give --project or --path, not both', 'usage');
  if (req.project) return resolveProject(h, req.project);
  if (req.path) return resolvePath(h, req.path, req.cwd);
  if (!req.cwd) throw new HostError('on another host, give --project or --path', 'usage');
  return path.resolve(req.cwd);
}

function realOrSelf(p) {
  try {
    // Only the native one spells out a short Windows name such as RUNNER~1.
    return process.platform === 'win32' ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return p;
  }
}

function isHome(h, dir) {
  return samePath(dir, h.home) || (process.platform === 'win32' && samePath(realOrSelf(dir), realOrSelf(h.home)));
}

function within(dir, p) {
  const rel = path.relative(dir, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * The account a folder's session runs on: the one named, else the configured account whose
 * `folders` hold it (the deepest one wins), else the default account. An account whose config
 * folder is missing is refused, so its work never lands on another account.
 */
function rootFor(h, dir, wanted) {
  const rs = roots(h);
  let name = wanted;
  if (!name) {
    const real = realOrSelf(dir);
    const rules = h.config.accounts.flatMap((a) => a.folders.map((f) => ({ name: a.name, folder: realOrSelf(f) })));
    const best = rules.filter((r) => within(r.folder, real)).sort((a, b) => b.folder.length - a.folder.length)[0];
    name = best ? best.name : DEFAULT_ACCOUNT;
  }
  const root = rs.find((r) => r.account === name);
  if (root) return root;
  const known = h.config.accounts.find((a) => a.name === name);
  if (known || name === DEFAULT_ACCOUNT) {
    const missing = known ? makeRoot(h, name, known.configDir) : makeRoot(h, name, defaultDir(h));
    throw new HostError(`the ${name} account has no config folder yet (${missing.dir}). Create it by signing in: ${rootPrefix(missing, h.platform)}claude auth login`, 'claude-login');
  }
  throw new HostError(`no account ${name} on this host (accounts: ${rs.map((r) => r.account).join(', ') || 'none'})`, 'refused');
}

/**
 * Whether Claude Code has the folder trusted on that account. Trust is kept per folder in
 * `.claude.json` and covers the folders below it. Null when that file cannot be read.
 */
function trusted(root, dir) {
  const cfg = readJson(root.configFile);
  if (!cfg) return null;
  // On Windows it writes them with /, and the case of a path means nothing.
  const key = (p) => (process.platform === 'win32' ? p.replace(/\\/g, '/').toLowerCase() : p);
  const accepted = new Set(Object.entries(cfg.projects || {}).filter(([, v]) => v && v.hasTrustDialogAccepted).map(([p]) => key(p)));
  // Claude Code records the real path, which differs under a linked folder.
  return [...new Set([dir, realOrSelf(dir)])].some((from) => {
    for (let p = from; ; p = path.dirname(p)) {
      if (accepted.has(key(p))) return true;
      if (path.dirname(p) === p) return false;
    }
  });
}

function untrusted(h, root, dir) {
  return new HostError(`refused: ${dir} is not trusted on the ${root.account} account yet. Only a person can trust it: run agents trust --path ${quote(dir, h.platform)}${root.account === DEFAULT_ACCOUNT ? '' : ` --account ${root.account}`} in a terminal, answer Claude Code's question, then try again.`, 'untrusted');
}

/** Remove terminal control sequences. */
function stripAnsi(s) {
  return String(s)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-_]/g, '');
}

/**
 * A readable tail of a background session's terminal output (`claude logs`), which is a raw
 * screen stream: cursor moves become line breaks, every other control sequence goes.
 */
function screenText(raw, lines = 15) {
  const text = String(raw)
    .replace(/\x1b\[\d*(?:;\d*)?[HfBE]/g, '\n')
    .replace(/\r/g, '\n');
  const out = [];
  for (const line of stripAnsi(text).split('\n')) {
    const t = line.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').replace(/\s+$/, '');
    // Spinner frames and redrawn counters are fragments of a few characters.
    if ((t.match(/[A-Za-z0-9]/g) || []).length < 4) continue;
    if (out.length && out[out.length - 1] === t) continue;
    out.push(t);
  }
  return out.slice(-lines).join('\n');
}

/** What a job's saved state says about the work, for `ls` and `summary`; null without one. */
function jobFields(st) {
  if (!st) return null;
  return {
    state: st.state || null, tempo: st.tempo || null, detail: st.detail || null, needs: st.needs || null,
    suggestedReply: st.suggestedReply || null, intent: st.intent || null, updatedAt: st.updatedAt || null,
    result: (st.output && st.output.result) || null,
  };
}

/** Look up a job's saved state on a root. */
function jobState(root, id) {
  return id ? readJson(path.join(root.dir, 'jobs', id, 'state.json')) : null;
}

/**
 * The name the last snapshot saw a background session run under on a root, or null. A session
 * that already came back nameless runs under its id, which is no name.
 */
function snapshotName(snap, root, id) {
  const e = ((snap && snap.roots && snap.roots[root.dir]) || []).find((x) => x && x.id === id);
  return e && e.name && e.name !== id ? e.name : null;
}

/** What to say when a background job keeps no name, or another one, so a restart shows it under that instead. */
function renameHint(id, stored, name) {
  return `its background job keeps ${stored ? `the name ${stored}` : 'no name'}, so a restart shows it as ${stored || id}, not ${name}; to fix that: agents open ${id}, then /rename ${name}`;
}

/**
 * Start a background session in a folder, on the folder's account, with Remote Control when
 * asked for or set in the config. Refuses a folder that is not trusted with the command that
 * trusts it.
 * @param {{ project?: string, path?: string, cwd?: string, name?: string, worktree?: string, model?: string, effort?: string, prompt?: string, account?: string, remoteControl?: boolean, waitMs?: number }} req
 */
function start(h, req) {
  requireClaude(h);
  const dir = startFolder(h, req);
  if (isHome(h, dir)) {
    throw new HostError('refused: Claude Code never keeps trust for the home folder, so a session there would wait at the trust prompt. Run it in a project folder, or give --project or --path.', 'refused');
  }
  const root = rootFor(h, dir, req.account);
  requireLogin(h, root);
  if (trusted(root, dir) === false) throw untrusted(h, root, dir);
  const remote = req.remoteControl === undefined ? h.config.remoteControl : req.remoteControl;
  // --remote-control takes an optional name, so it must not sit right before the prompt.
  const args = ['--bg'];
  if (remote) args.push('--remote-control');
  if (req.name) args.push('--name', req.name);
  if (req.worktree) args.push('--worktree', req.worktree);
  if (req.model) args.push('--model', req.model);
  if (req.effort) args.push('--effort', req.effort);
  if (req.prompt) args.push('--', req.prompt);
  const r = h.exec(h.claudeBin, args, { cwd: dir, env: rootEnv(h, root), timeout: 90000 });
  const out = stripAnsi(`${r.stdout}\n${r.stderr}`);
  if (/Workspace not trusted/.test(out)) throw untrusted(h, root, dir);
  const m = /backgrounded · ([0-9a-f]{6,}) · ([^\n]+)/.exec(out) || /backgrounded · ([0-9a-f]{6,})( \([^\n]*)?/.exec(out);
  if (r.code !== 0 || !m) throw new HostError(`claude --bg failed in ${dir}: ${out.trim().split('\n').pop() || `exit ${r.code}`}`);
  const id = m[1];
  const idle = / \(idle[^)]*\)\s*$/.test(m[2] || '');
  const name = (m[2] || '').replace(/ \(idle[^)]*\)\s*$/, '').trim() || req.name || id;
  const notes = [];
  if (idle) notes.push('no first prompt, so it waits idle; open it to give it one');
  let sessionId = null;
  let link = null;
  const until = h.now() + (req.waitMs === undefined ? (remote ? RC_LINK_WAIT_MS : SESSION_ID_WAIT_MS) : req.waitMs);
  for (;;) {
    const st = jobState(root, id);
    if (st && st.sessionId) sessionId = st.sessionId;
    const reg = registry(root).find((e) => e.jobId === id || (sessionId && e.sessionId === sessionId));
    if (reg && reg.sessionId) sessionId = reg.sessionId;
    if (reg && reg.bridgeSessionId) link = rcLink(reg.bridgeSessionId);
    if ((remote ? link : sessionId) || h.now() >= until) break;
    h.sleep(300);
  }
  if (remote && !link) notes.push('no Remote Control link yet; `agents ls` shows it once it connects. Remote Control needs a claude.ai subscription login');
  const listed = safeRows(h, root).find((s) => s.id === id);
  const session = { ...(listed || newRow(root, id, dir)), ...(link ? { link } : {}) };
  // The list can lag a moment behind the start.
  if (!session.name || session.name === id) session.name = name;
  if (!session.sessionId) session.sessionId = sessionId;
  return { id, name: session.name, sessionId: session.sessionId, dir, account: root.account, link: session.link, session, remoteControl: remote, notes };
}

function safeRows(h, root) {
  try {
    return listRoot(h, root);
  } catch {
    return [];
  }
}

/** The row of a session that started a moment ago and that Claude Code does not list yet. */
function newRow(root, id, dir) {
  return {
    account: root.account, id, sessionId: null, name: null, kind: 'background', running: true, pid: null, status: null, state: null, waitingFor: null,
    needs: null, cwd: dir, startedAt: null, rc: false, link: null, job: null, class: 'running', heldElsewhere: false, sleep: null,
  };
}

/**
 * The sessions a name or id can mean on this host, on one account when `account` is
 * given: an id or session id (or a prefix of one from 6 characters), else an exact name, else
 * part of a name. Copies of one conversation collapse to one: a running background session
 * wins over its own stopped or interactive copies.
 * @returns {{ by: string|null, matches: { session: object, root: { account: string, dir: string } }[], claudeBin: string, home: string }}
 */
function find(h, query, { account } = {}) {
  if (!query) throw new HostError('a session name or id is needed', 'usage');
  const q = String(query);
  const rs = roots(h);
  const { sessions: all } = list(h);
  const sessions = account ? all.filter((s) => s.account === account) : all;
  const byId = sessions.filter((s) => s.id === q || s.sessionId === q || (q.length >= 6 && ((s.id && s.id.startsWith(q)) || (s.sessionId && s.sessionId.startsWith(q)))));
  const exact = byId.length ? [] : sessions.filter((s) => s.name === q);
  const part = byId.length || exact.length ? [] : sessions.filter((s) => s.name && s.name.toLowerCase().includes(q.toLowerCase()));
  const by = byId.length ? 'id' : exact.length ? 'name' : part.length ? 'part' : null;
  let hits = byId.length ? byId : exact.length ? exact : part;
  if (hits.length > 1) {
    const bgRunning = hits.filter((s) => s.kind === 'background' && s.running);
    const lineages = new Set(hits.map((s) => s.sessionId || s.id));
    if (bgRunning.length === 1 && lineages.size === 1) hits = bgRunning;
    else if (lineages.size === 1) hits = [hits.find((s) => s.kind === 'background') || hits[0]];
  }
  const matches = hits.map((s) => {
    const root = rs.find((r) => r.account === s.account);
    return { session: s, root: { account: root.account, dir: root.dir, plain: root.plain } };
  });
  return { by, matches, claudeBin: h.claudeBin, home: h.home };
}

/** One line per match, for a refusal that asks the caller to pick. */
function matchLines(matches, hostName) {
  return matches.map((m) => {
    const s = m.session;
    const kind = s.kind === 'background' ? `background${s.running ? '' : ', stopped'}` : 'interactive';
    return `  ${hostName ? `${hostName}  ` : ''}${m.root.account}  ${s.name || '(unnamed)'}  ${s.id || (s.sessionId || '').slice(0, 8)}  ${kind}`;
  }).join('\n');
}

/** The one session a name or id means on this host (see find); refuses none or several. */
function resolve(h, query, opts = {}) {
  const f = find(h, query, opts);
  const q = String(query);
  if (!f.matches.length) throw new HostError(`no session "${q}"${opts.account ? ` on the ${opts.account} account` : ''} on this host`, 'not-found');
  if (f.matches.length > 1) {
    throw new HostError(`"${q}" matches ${f.matches.length} sessions; give the id, or --account to pick an account:\n${matchLines(f.matches)}`, 'ambiguous');
  }
  return { session: f.matches[0].session, root: f.matches[0].root, claudeBin: f.claudeBin, home: f.home };
}

function interactiveRefusal(s) {
  return `${s.name || s.sessionId} is open in a terminal, not a background session`;
}

/** Stop a background session (its conversation is kept). */
function stop(h, query, opts = {}) {
  const t = resolve(h, query, opts);
  const s = t.session;
  if (s.kind !== 'background') throw new HostError(`refused: ${interactiveRefusal(s)}; agents stops only background sessions`, 'refused');
  if (!s.running) return { ...t, stopped: false, note: 'it was not running' };
  const r = h.exec(h.claudeBin, ['stop', s.id], { env: rootEnv(h, t.root), cwd: h.home });
  if (r.code !== 0) throw new HostError(`claude stop ${s.id} failed: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
  return { ...t, session: stoppedRow(h, s, 'stopped-by-hand', 'stopped by hand'), stopped: true };
}

/** A session's row as it is once it has been stopped, or marked and stopped. */
function stoppedRow(h, s, cls, claim, mark = null) {
  const at = new Date(h.now()).toISOString();
  return { ...s, running: false, pid: null, status: null, waitingFor: null, rc: false, class: cls, sleep: sleepFields({ claim, since: at, cause: 'killed', state: s.state, needs: s.needs, mark }) };
}

const lastMessages = new Map(); // by transcript: its size and time when read, and what was found

/**
 * The last thing the session's assistant wrote, from the tail of its transcript, as
 * `{ at, text }`; null when there is none. Kept until the file changes.
 */
function lastMessage(file) {
  if (!file) return null;
  let stat;
  let text;
  try {
    stat = fs.statSync(file);
    const seen = lastMessages.get(file);
    if (seen && seen.size === stat.size && seen.mtimeMs === stat.mtimeMs) return seen.message;
    const buf = Buffer.alloc(Math.min(stat.size, 1024 * 1024));
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, buf, 0, buf.length, stat.size - buf.length);
    } finally {
      fs.closeSync(fd);
    }
    text = buf.toString('utf8');
  } catch {
    return null;
  }
  let message = null;
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0 && !message; i--) {
    if (!lines[i].includes('"type":"assistant"')) continue;
    let e;
    try {
      e = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (e.type !== 'assistant' || e.isSidechain || !e.message || !Array.isArray(e.message.content)) continue;
    const t = e.message.content.filter((c) => c.type === 'text' && c.text).map((c) => c.text).join('\n').trim();
    if (t) message = { at: e.timestamp || null, text: t };
  }
  lastMessages.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, message });
  return message;
}

/**
 * The subagents of a session, from the `subagents` folder Claude Code keeps next to its
 * transcript, oldest first. `parent` is the subagent that started it, null when the session's
 * own conversation did. A subagent counts as running while its session runs, Claude Code has not
 * written down that it finished, and its transcript changed since `since`, when the session's
 * process started (epoch milliseconds).
 * @returns {{ id: string, parent: string|null, type: string|null, description: string|null, model: string|null, running: boolean, startedAt: string|null, updatedAt: string|null }[]}
 */
function subagents(file, s, since = 0) {
  if (!file || !s.sessionId) return [];
  const dir = path.join(path.dirname(file), s.sessionId, 'subagents');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const m = /^agent-(.+)\.meta\.json$/.exec(name);
    const meta = m && readJson(path.join(dir, name));
    if (!meta) continue;
    let stat = null;
    try {
      stat = fs.statSync(path.join(dir, `agent-${m[1]}.jsonl`));
    } catch {}
    out.push({
      id: m[1], parent: meta.parentAgentId || null, type: meta.agentType || null, description: meta.description || null, model: meta.model || null,
      running: Boolean(s.running && !meta.finished && stat && stat.mtimeMs >= since),
      startedAt: firstTimestamp(path.join(dir, `agent-${m[1]}.jsonl`)), updatedAt: stat ? new Date(stat.mtimeMs).toISOString() : null,
    });
  }
  return out.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)) || a.id.localeCompare(b.id));
}

/** The first timestamp in a transcript, from its first bytes; null when there is none. */
function firstTimestamp(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(64 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const m = /"timestamp":"(\d{4}-[^"]+)"/.exec(buf.toString('utf8', 0, n));
      return m ? m[1] : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** State, last message and, for a background session, its recent screen. */
function peek(h, query, { lines = 15, account } = {}) {
  const t = resolve(h, query, { account });
  const s = t.session;
  const root = roots(h).find((r) => r.account === t.root.account);
  const st = s.kind === 'background' ? jobState(root, s.id) : null;
  let screen = null;
  if (s.kind === 'background') {
    const r = h.exec(h.claudeBin, ['logs', s.id], { env: rootEnv(h, root), cwd: h.home });
    if (r.code === 0) screen = screenText(r.stdout, lines);
  }
  return {
    ...t,
    detail: st && st.state === 'blocked' ? st.needs || st.detail || null : null,
    result: st && st.output ? st.output.result || null : null,
    lastMessage: lastMessage(transcriptFile(root, s, st)),
    screen,
    where: s.kind === 'interactive' ? interactiveRefusal(s) : null,
  };
}

// --- agent view -------------------------------------------------------------------------------

/**
 * Where agent view opens on an account: the caller's folder when that account trusts it, else
 * a folder the config gives the account and it trusts, so it does not stop at a trust prompt;
 * else the caller's folder, or the home folder for a caller on another host.
 * @param {{ account?: string, cwd?: string }} req
 */
function viewPlan(h, req) {
  requireClaude(h);
  const root = rootFor(h, req.cwd || h.home, req.account);
  const account = h.config.accounts.find((a) => a.name === root.account);
  const dir = [req.cwd, ...(account ? account.folders : [])].filter(Boolean).find((d) => isDir(d) && trusted(root, d) === true) || req.cwd || h.home;
  return { dir, root: { account: root.account, dir: root.dir, plain: root.plain }, claudeBin: h.claudeBin, remoteControl: h.config.remoteControl };
}

/**
 * What `agents trust` needs: the folder, its account, and whether Claude Code trusts it there.
 * Read only. Trust is a person's answer to Claude Code's own question, never written here.
 * @param {{ project?: string, path?: string, cwd?: string, account?: string }} req
 */
function trustPlan(h, req) {
  requireClaude(h);
  const dir = startFolder(h, req);
  if (isHome(h, dir)) throw new HostError('refused: Claude Code never keeps trust for the home folder', 'refused');
  const root = rootFor(h, dir, req.account);
  return { dir, account: root.account, trusted: trusted(root, dir) === true, root: { account: root.account, dir: root.dir, plain: root.plain }, claudeBin: h.claudeBin };
}

// --- transcripts ------------------------------------------------------------------------------

/**
 * The transcript of a session on a root: the job's own record of it for a background session,
 * else `<root>/projects/<cwd with every other character a dash>/<sessionId>.jsonl`, else that
 * file under any project folder (a long folder name is shortened there). Null when none exists.
 */
function transcriptFile(root, s, st) {
  if (!s.sessionId && !(st && st.linkScanPath)) return null;
  const tries = [];
  if (st && st.linkScanPath) tries.push(st.linkScanPath);
  if (s.sessionId && s.cwd) tries.push(path.join(root.dir, 'projects', s.cwd.replace(/[^A-Za-z0-9]/g, '-'), `${s.sessionId}.jsonl`));
  for (const f of tries) if (fs.existsSync(f)) return f;
  if (!s.sessionId) return null;
  let dirs = [];
  try {
    dirs = fs.readdirSync(path.join(root.dir, 'projects'));
  } catch {}
  for (const d of dirs) {
    const f = path.join(root.dir, 'projects', d, `${s.sessionId}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

/** Call fn with each line of a file, read in chunks so a transcript of hundreds of MB never sits in memory. */
function eachLine(file, fn) {
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(4 * 1024 * 1024);
  const utf8 = new StringDecoder('utf8'); // a character can straddle two chunks
  let rest = '';
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      const lines = (rest + utf8.write(buf.subarray(0, n))).split('\n');
      rest = lines.pop();
      for (const l of lines) fn(l);
    }
    if (rest) fn(rest);
  } finally {
    fs.closeSync(fd);
  }
}

function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (c.type === 'text' ? c.text || '' : c.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n');
}

const TOOL_TEXT_MAX = 4000; // a tool result kept for --tools is cut here

/**
 * Where a user entry starts a turn, and as what. A turn starts at each message that comes into
 * the conversation from outside the model: `user` (a person's prompt, typed, queued, through
 * a channel, or the first prompt of a background session), `peer` (another session
 * or subagent's message), `notification` (a background task or plugin telling the session
 * something), `command` (a slash command). Everything else (tool results, skill bodies and
 * other meta lines, a command's output) belongs to the turn it is in, and compaction summaries
 * belong to none.
 * @returns {'user'|'peer'|'notification'|'command'|'output'|'meta'|'tool'|'skip'}
 */
function entryKind(e) {
  if (e.isSidechain || e.isCompactSummary || e.isVisibleInTranscriptOnly) return 'skip';
  const c = e.message && e.message.content;
  if (Array.isArray(c) && c.some((x) => x.type === 'tool_result')) return 'tool';
  const text = blockText(c);
  const origin = e.origin && typeof e.origin === 'object' ? e.origin.kind : e.origin;
  if (origin === 'human' || origin === 'channel') return 'user';
  if (origin === 'peer') return 'peer';
  if (origin === 'task-notification' || origin === 'plugin') return 'notification';
  if (/^\s*<command-name>/.test(text)) return 'command';
  if (/^\s*<local-command-(stdout|stderr)>/.test(text)) return 'output';
  // Claude Code writes this when a turn is stopped; nobody typed it.
  if (e.isMeta || /^\[Request interrupted by user/.test(text)) return 'meta';
  if (origin) return 'notification';
  return 'user';
}

/** A message as a reader wants it: a slash command as `/name args`, a notification as its summary and result, reminders gone. */
function cleanText(kind, raw) {
  let t = String(raw).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '');
  if (kind === 'command') {
    const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(t);
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t);
    if (name) return `${name[1].trim()}${args && args[1].trim() ? ` ${args[1].trim()}` : ''}`;
  }
  if (kind === 'notification') {
    const sum = /<summary>([\s\S]*?)<\/summary>/.exec(t);
    const res = /<result>([\s\S]*?)<\/result>/.exec(t);
    if (sum) return `${sum[1].trim()}${res && res[1].trim() ? `\n${res[1].trim()}` : ''}`;
  }
  if (kind === 'output') t = t.replace(/<\/?local-command-(stdout|stderr)>/g, '');
  return t.trim();
}

function toolInput(input) {
  if (!input || typeof input !== 'object') return String(input || '');
  const main = input.command || input.file_path || input.pattern || input.url || input.query || input.description || input.prompt;
  const s = typeof main === 'string' ? main : JSON.stringify(input);
  return s.length > 300 ? `${s.slice(0, 300)}...` : s;
}

/**
 * Walk a transcript turn by turn (see entryKind for what a turn is), calling onTurn with each
 * finished turn: `{ turn, from, at, prompt, items }`, items being the assistant's text, a
 * command's output, and with `tools` the tool calls and their results (cut at 4000
 * characters). Thinking is never kept. Also gathers the session's titles. Turns count from 1.
 * @returns {{ turns: number, customTitle: string|null, aiTitle: string|null }}
 */
function scanTurns(file, { tools = false } = {}, onTurn = () => {}) {
  let cur = null;
  let count = 0;
  let customTitle = null;
  let aiTitle = null;
  const begin = (from, at, prompt) => {
    if (cur) onTurn(cur);
    count += 1;
    cur = { turn: count, from, at: at || null, prompt, items: [] };
  };
  eachLine(file, (line) => {
    const isUser = line.includes('"type":"user"');
    const isAssistant = !isUser && line.includes('"type":"assistant"');
    const isTitle = !isUser && !isAssistant && (line.includes('"type":"custom-title"') || line.includes('"type":"ai-title"'));
    if (!isUser && !isAssistant && !isTitle) return;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    if (e.type === 'custom-title' && e.customTitle) customTitle = e.customTitle;
    else if (e.type === 'ai-title' && e.aiTitle) aiTitle = e.aiTitle;
    else if (e.type === 'user') {
      const kind = entryKind(e);
      if (kind === 'skip' || (kind === 'meta' && !tools)) return;
      const c = e.message && e.message.content;
      if (kind === 'tool') {
        if (!tools || !cur) return;
        for (const r of c.filter((x) => x.type === 'tool_result')) {
          let text = typeof r.content === 'string' ? r.content : blockText(r.content);
          if (text.length > TOOL_TEXT_MAX) text = `${text.slice(0, TOOL_TEXT_MAX)}\n[cut at ${TOOL_TEXT_MAX} characters]`;
          cur.items.push({ type: 'result', error: Boolean(r.is_error), text });
        }
        return;
      }
      const text = cleanText(kind, blockText(c));
      if (kind === 'output' || kind === 'meta') {
        if (!cur) begin('user', e.timestamp, '');
        if (text) cur.items.push({ type: kind, text: kind === 'meta' && text.length > TOOL_TEXT_MAX ? `${text.slice(0, TOOL_TEXT_MAX)}\n[cut at ${TOOL_TEXT_MAX} characters]` : text });
        return;
      }
      begin(kind, e.timestamp, text);
    } else if (e.type === 'assistant' && !e.isSidechain && e.message && Array.isArray(e.message.content)) {
      for (const b of e.message.content) {
        if (b.type === 'text' && b.text && b.text.trim()) {
          if (!cur) begin('user', e.timestamp, '');
          cur.items.push({ type: 'text', at: e.timestamp || null, text: b.text.trim() });
        } else if (b.type === 'tool_use' && tools) {
          if (!cur) begin('user', e.timestamp, '');
          cur.items.push({ type: 'tool', name: b.name, input: toolInput(b.input) });
        }
      }
    }
  });
  if (cur) onTurn(cur);
  return { turns: count, customTitle, aiTitle };
}

/** The session, its root, its job state (background only) and its transcript file. */
function transcriptTarget(h, req) {
  const t = resolve(h, req.query, req);
  const s = t.session;
  const root = roots(h).find((r) => r.account === t.root.account);
  const st = s.kind === 'background' ? jobState(root, s.id) : null;
  const file = transcriptFile(root, s, st);
  return { t, s, st, file, root };
}

function requireTranscript(file, s) {
  if (!file) throw new HostError(`no transcript for ${s.name || s.id || s.sessionId} on this host`, 'not-found');
}

/**
 * What a session is about and where it stands, without its whole conversation: the job's
 * state for a background session (the status line agent view shows, what it needs, the reply
 * it suggests, the original ask, when it last changed), its name and title, its last few
 * prompts from a person and the assistant's last message, each with its turn number.
 * Compaction summaries are never used: they go stale.
 * @param {{ query: string, account?: string, prompts?: number }} req
 */
function summary(h, req) {
  const { t, s, st, file, root } = transcriptTarget(h, req);
  const want = req.prompts === undefined ? 3 : Math.max(0, Number(req.prompts) || 0);
  const prompts = [];
  let first = null;
  let last = null;
  let scan = { turns: 0, customTitle: null, aiTitle: null };
  if (file) {
    scan = scanTurns(file, {}, (turn) => {
      if (turn.from === 'user' && turn.prompt) {
        if (!first) first = { turn: turn.turn, at: turn.at, text: turn.prompt };
        prompts.push({ turn: turn.turn, at: turn.at, text: turn.prompt });
        if (prompts.length > want) prompts.shift();
      }
      const texts = turn.items.filter((i) => i.type === 'text');
      if (texts.length) last = { turn: turn.turn, at: texts[texts.length - 1].at || turn.at, text: texts[texts.length - 1].text };
    });
  }
  const job = jobFields(st);
  return {
    ...t,
    name: s.name || (st && st.name) || scan.customTitle || null,
    title: scan.aiTitle,
    job,
    intent: (job && job.intent) || (first && first.text) || null,
    intentFrom: job && job.intent ? 'job' : first ? 'transcript' : null,
    turns: scan.turns,
    prompts: want ? prompts : [],
    lastMessage: last,
    subagents: subagents(file, s, (registry(root).find((e) => e.pid === s.pid) || {}).startedAt),
    transcript: file,
  };
}

/** A short piece of text around the first of the words found in it. */
function snippet(text, words, width = 200) {
  const flat = text.replace(/\s+/g, ' ').trim();
  const low = flat.toLowerCase();
  const at = Math.min(...words.map((w) => low.indexOf(w)).filter((i) => i >= 0));
  const from = Math.max(0, at - Math.floor(width * 0.35));
  const to = Math.min(flat.length, from + width);
  return `${from > 0 ? '...' : ''}${flat.slice(from, to)}${to < flat.length ? '...' : ''}`;
}

/**
 * The turns of a session's transcript that hold every one of the words (any case, part of a
 * word counts), newest first, `limit` from `offset`, each with its turn number and a snippet
 * from the part that holds the most of them. Prompts and the assistant's text are searched;
 * with `tools` also tool calls, their results and meta lines.
 * @param {{ query: string, account?: string, words: string[], limit?: number, offset?: number, tools?: boolean }} req
 */
function search(h, req) {
  const words = (req.words || []).map((w) => String(w).toLowerCase()).filter(Boolean);
  if (!words.length) throw new HostError('give the words to search for', 'usage');
  const limit = req.limit === undefined ? 10 : Number(req.limit);
  const offset = req.offset === undefined ? 0 : Number(req.offset);
  if (!(Number.isInteger(limit) && limit > 0) || !(Number.isInteger(offset) && offset >= 0)) throw new HostError('--limit takes a positive whole number and --offset zero or more', 'usage');
  const { t, s, file } = transcriptTarget(h, req);
  requireTranscript(file, s);
  const hits = [];
  const scan = scanTurns(file, { tools: Boolean(req.tools) }, (turn) => {
    const parts = [{ part: 'prompt', text: turn.prompt || '' }, ...turn.items.map((i) => ({ part: i.type === 'text' ? 'reply' : i.type, text: i.type === 'tool' ? `${i.name} ${i.input}` : i.text }))];
    const lows = parts.map((p) => p.text.toLowerCase());
    if (!words.every((w) => lows.some((l) => l.includes(w)))) return;
    let best = 0;
    let bestN = -1;
    lows.forEach((l, i) => {
      const n = words.filter((w) => l.includes(w)).length;
      if (n > bestN) { best = i; bestN = n; }
    });
    hits.push({ turn: turn.turn, from: turn.from, at: turn.at, part: parts[best].part, snippet: snippet(parts[best].text, words) });
  });
  hits.reverse();
  const page = hits.slice(offset, offset + limit);
  return { ...t, words, total: hits.length, offset, limit, next: offset + limit < hits.length ? offset + limit : null, turns: scan.turns, matches: page };
}

/** `A-B`, `A`, or `A-` (to the last turn) as [from, to|null]. */
function parseTurns(spec) {
  const m = /^\s*(\d+)\s*(?:(-)\s*(\d+)?)?\s*$/.exec(String(spec || ''));
  if (!m) throw new HostError('--turns takes a turn number or a range: 12, 10-14 or 10-', 'usage');
  const from = Number(m[1]);
  const to = m[3] !== undefined ? Number(m[3]) : m[2] ? null : from;
  if (from < 1 || (to !== null && to < from)) throw new HostError('--turns counts from 1 and a range goes up', 'usage');
  return [from, to];
}

/**
 * Some turns of a session's transcript: the message that started each, the assistant's text
 * and a command's output, and with `tools` the tool calls and their results too.
 * @param {{ query: string, account?: string, turns: string, tools?: boolean }} req
 */
function read(h, req) {
  const [from, to] = parseTurns(req.turns);
  const { t, s, file } = transcriptTarget(h, req);
  requireTranscript(file, s);
  const kept = [];
  const scan = scanTurns(file, { tools: Boolean(req.tools) }, (turn) => {
    if (turn.turn >= from && (to === null || turn.turn <= to)) kept.push(turn);
  });
  if (from > scan.turns) throw new HostError(`it has ${scan.turns} turns`, 'not-found');
  return { ...t, from, to: to === null ? scan.turns : Math.min(to, scan.turns), total: scan.turns, turns: kept };
}

// --- dormant sessions: the supervisor's lifecycle log, marks and classes ------------------

const LOG_READ_MAX = 4 * 1024 * 1024; // the most of a supervisor log read at once; older lines are skipped
const LOG_HEAD_BYTES = 64; // the log's first bytes, compared to tell a rotated or rewritten log from a grown one
const SHUTDOWN_KILL_WINDOW_MS = 60000; // a supervisor kills its workers moments after it logs its shutdown
const STOP_WAIT_MIN_MS = 3000; // a session stopping itself waits at least this long
const STOP_WAIT_MAX_MS = 180000; // and at most this long for its reply to finish
// Every class of background session that may still have work left: all but running, parked and done.
const UNFINISHED = new Set(['asleep-says-finished', 'asleep-waiting-for-you', 'asleep-stuck', 'interrupted', 'stopped-by-hand', 'asleep-other']);
const REAPED_KEYS = ['deadEpochReapedAt', 'reapedMidWorkAt', 'reapedUnsettledAt'];

/**
 * One line of a root's `daemon.log` as a lifecycle event, or null for a line that is not one:
 * `[ts] [supervisor] shutting down (cause=x, ...)`, a supervisor start, and the `[bg]` lines
 * `bg retire <id>: <cause>, idle <N>[, ...]`, `bg settled <id> (<reason>)` and
 * `bg claimed|claimed-spare|spawned <id>`. The format is Claude Code's own and may change.
 */
function parseLogLine(line) {
  const m = /^\[([^\]]+)\] \[(\w+)\] (.*)$/.exec(line);
  if (!m) return null;
  const [, at, who, msg] = m;
  if (who === 'supervisor') {
    const sd = /^shutting down \(cause=([^,)\s]+)/.exec(msg);
    if (sd) return { at, kind: 'shutdown', cause: sd[1] };
    if (/daemon start|^workers=/.test(msg)) return { at, kind: 'supervisor-start' };
    return null;
  }
  if (who !== 'bg') return null;
  let x = /^bg retire ([0-9a-f]{6,}): ([A-Za-z-]+), idle ([^,\s]+)/.exec(msg);
  if (x) return { at, kind: 'retire', id: x[1], cause: x[2], idle: x[3] };
  x = /^bg settled ([0-9a-f]{6,}) \(([^)]*)\)/.exec(msg);
  if (x) return { at, kind: 'settled', id: x[1], reason: x[2] };
  x = /^bg (?:claimed-spare|claimed|spawned) ([0-9a-f]{6,})/.exec(msg);
  if (x) return { at, kind: 'started', id: x[1] };
  return null;
}

/**
 * Fold one event into a root's record, which keeps each session's last lifecycle event:
 * `started`, `retired` (with its cause and idle time), `killed` (`claude stop`),
 * `killed-by-shutdown` (a kill within moments of a supervisor's shutdown line, with its cause)
 * or `ended` (it settled some other way). The settle that follows a retire stays part of the
 * retire. Folding the same lines twice gives the same record.
 */
function applyLogEvent(rec, e) {
  if (e.kind === 'shutdown') {
    rec.shutdown = { cause: e.cause, at: e.at };
    return;
  }
  if (e.kind === 'supervisor-start') {
    rec.shutdown = null;
    return;
  }
  if (e.kind === 'started') {
    // A claim means a supervisor is running again.
    rec.shutdown = null;
    rec.sessions[e.id] = { event: 'started', at: e.at };
    return;
  }
  if (e.kind === 'retire') {
    rec.sessions[e.id] = { event: 'retired', at: e.at, cause: e.cause, idle: e.idle };
    return;
  }
  if (e.reason === 'killed') {
    const sd = rec.shutdown;
    const gap = sd ? Date.parse(e.at) - Date.parse(sd.at) : NaN;
    rec.sessions[e.id] = gap >= 0 && gap <= SHUTDOWN_KILL_WINDOW_MS ? { event: 'killed-by-shutdown', at: e.at, cause: sd.cause } : { event: 'killed', at: e.at };
    return;
  }
  const prev = rec.sessions[e.id];
  if (prev && prev.event === 'retired') {
    prev.settled = e.reason;
    return;
  }
  rec.sessions[e.id] = { event: 'ended', at: e.at, reason: e.reason };
}

/**
 * The whole lines a log gained since `saved` (`{ ino, head, headLen, offset }`), and where the
 * next read starts. A log that was replaced, truncated or rewritten (another inode, a size
 * below the offset, or other first bytes) is read from its start; more than LOG_READ_MAX is
 * cut to its tail. A last line still being written is left for the next read. Null when the
 * log does not exist.
 */
function readLogSince(file, saved) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    const headLen = saved && saved.headLen <= st.size ? saved.headLen : Math.min(LOG_HEAD_BYTES, st.size);
    const headBuf = Buffer.alloc(headLen);
    fs.readSync(fd, headBuf, 0, headLen, 0);
    const head = headBuf.toString('base64');
    const same = saved && saved.ino === st.ino && saved.head === head && saved.offset <= st.size;
    let start = same ? saved.offset : 0;
    let cut = false;
    if (st.size - start > LOG_READ_MAX) {
      start = st.size - LOG_READ_MAX;
      cut = true;
    }
    const buf = Buffer.alloc(st.size - start);
    if (buf.length) fs.readSync(fd, buf, 0, buf.length, start);
    const end = buf.lastIndexOf(0x0a) + 1;
    // A cut lands mid-line; that first part is not a line.
    const from = cut ? Math.min(end, buf.indexOf(0x0a) + 1) : 0;
    const fullHeadLen = Math.min(LOG_HEAD_BYTES, st.size);
    const next = { ino: st.ino, headLen, head, offset: start + end };
    // Once the log is long enough, keep the full head for later comparisons.
    if (headLen < fullHeadLen) {
      const b = Buffer.alloc(fullHeadLen);
      fs.readSync(fd, b, 0, fullHeadLen, 0);
      next.headLen = fullHeadLen;
      next.head = b.toString('base64');
    }
    return { text: buf.subarray(from, end).toString('utf8'), log: next, reset: Boolean(saved && saved.offset && !same) };
  } finally {
    fs.closeSync(fd);
  }
}

function lifecycleFile(h, root) {
  return path.join(h.stateDir, 'lifecycle', `${root.account}.json`);
}

/**
 * A root's lifecycle record: what `agents snapshot` saved, plus the log lines written since,
 * so it is current. With `save` the result is written back and sessions whose job folder is
 * gone are dropped from it.
 * @returns {{ log: object|null, shutdown: object|null, sessions: Record<string, object> }}
 */
function lifecycle(h, root, { save = false } = {}) {
  const file = lifecycleFile(h, root);
  const saved = readJson(file);
  const rec = saved && saved.sessions && typeof saved.sessions === 'object' ? saved : { log: null, shutdown: null, sessions: {} };
  const read = readLogSince(path.join(root.dir, 'daemon.log'), rec.log);
  if (read) {
    for (const line of read.text.split(/\r?\n/)) {
      const e = parseLogLine(line);
      if (e) applyLogEvent(rec, e);
    }
    rec.log = read.log;
  }
  if (save) {
    for (const id of Object.keys(rec.sessions)) if (!isDir(path.join(root.dir, 'jobs', id))) delete rec.sessions[id];
    rec.savedAt = new Date(h.now()).toISOString();
    writeJsonAtomic(file, rec);
  }
  return rec;
}

/** A root's lifecycle record for reading only; an empty one when the log or the record cannot be read. */
function safeLifecycle(h, root) {
  try {
    return lifecycle(h, root);
  } catch {
    return { log: null, shutdown: null, sessions: {} };
  }
}

/** What the 5-minute snapshot records of the supervisors' logs, root by root; never throws, a root that fails is reported. */
function recordLifecycle(h) {
  const out = [];
  try {
    for (const root of roots(h)) {
      try {
        out.push({ account: root.account, sessions: Object.keys(lifecycle(h, root, { save: true }).sessions).length });
      } catch (e) {
        out.push({ account: root.account, error: e.message });
      }
    }
  } catch (e) {
    out.push({ error: e.message });
  }
  return out;
}

function markFile(h, account, id) {
  return path.join(h.stateDir, 'marks', account, `${id}.json`);
}

/** The mark on a session (`parked` or `done`), kept by `agents` on this host; null when none. */
function readMark(h, account, id) {
  return id && /^[0-9a-f]{6,}$/.test(id) ? readJson(markFile(h, account, id)) : null;
}

/** Whether a mark still holds: not woken through `agents`, and the session has not started again since. */
function markHolds(mark, ev) {
  if (!mark || mark.wokenAt || !['parked', 'done'].includes(mark.mark)) return false;
  return !(ev && ev.event === 'started' && Date.parse(ev.at) > Date.parse(mark.at));
}

function toMs(v) {
  if (v === null || v === undefined || v === '') return NaN;
  return typeof v === 'number' ? v : Date.parse(v);
}

function isoOrNull(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * The class of a background session, from its live process, its mark, its last
 * lifecycle event and its job state. First match wins:
 *
 * | class | when |
 * |---|---|
 * | running | a live process |
 * | done, parked | a mark that holds |
 * | interrupted | reaped by Claude Code (a reaped marker newer than the last event), killed by a supervisor shutdown, or started with no settle and no process (its supervisor died) |
 * | asleep-waiting-for-you | state `blocked`, a question in `needs`, or retired with cause `idle-prompt` |
 * | asleep-stuck | retired with cause `abandoned-stale` |
 * | stopped-by-hand | killed with no shutdown (`claude stop`), or no event and state `stopped` |
 * | asleep-says-finished | retired with cause `settled` and state `done` |
 * | asleep-other | anything else: another retire cause, an end from outside, no record |
 *
 * @param {{ kind: string, running: boolean, state?: string }} s
 * @param {{ ev?: object|null, st?: object|null, mark?: object|null }} facts
 * @returns {{ class: string, claim: string, since: string|null, cause: string|null, state: string|null, needs: string|null, mark: object|null }|null}
 */
function classify(s, { ev = null, st = null, mark = null } = {}) {
  if (s.kind !== 'background') return null;
  const state = (st && st.state) || s.state || null;
  const base = { state, needs: (st && st.needs) || null, mark: mark || null };
  if (s.running) return { class: 'running', claim: 'running', since: null, cause: null, ...base };
  const evAt = ev ? toMs(ev.at) : NaN;
  const updated = st ? toMs(st.updatedAt) : NaN;
  const sinceEv = isoOrNull(Number.isFinite(evAt) ? evAt : updated);
  const out = (cls, claim, cause, since = sinceEv) => ({ class: cls, claim, since, cause, ...base });
  if (markHolds(mark, ev)) return out(mark.mark, mark.mark, null, mark.at);
  const reaped = Math.max(...REAPED_KEYS.map((k) => toMs(st && st[k])).filter(Number.isFinite));
  if (Number.isFinite(reaped) && !(evAt > reaped)) return out('interrupted', 'interrupted', 'reaped', isoOrNull(reaped));
  if (ev && ev.event === 'killed-by-shutdown') return out('interrupted', 'interrupted', `supervisor shutdown (${ev.cause})`);
  if (ev && ev.event === 'started') return out('interrupted', 'interrupted', 'its supervisor ended', isoOrNull(Math.max(evAt, Number.isFinite(updated) ? updated : -Infinity)));
  const retired = ev && ev.event === 'retired' ? ev.cause : null;
  if (state === 'blocked' || base.needs || retired === 'idle-prompt') return out('asleep-waiting-for-you', 'waiting for you', retired || (ev && ev.event) || state);
  if (retired === 'abandoned-stale') return out('asleep-stuck', 'stuck', retired);
  if ((ev && ev.event === 'killed') || (!ev && state === 'stopped')) return out('stopped-by-hand', 'stopped by hand', 'killed');
  if (retired === 'settled' && state === 'done') return out('asleep-says-finished', 'says finished', retired);
  if (retired) return out('asleep-other', `retired (${retired}${state ? `, ${state}` : ''})`, retired);
  if (ev && ev.event === 'ended') return out('asleep-other', `ended (${ev.reason})`, ev.reason);
  return out('asleep-other', 'no record', null);
}

/** What `ls` carries for a sleeping session: its class's details, the mark cut to what a reader needs. */
function sleepFields(c) {
  const m = c.mark;
  return {
    claim: c.claim, since: c.since, cause: c.cause, state: c.state, needs: c.needs,
    mark: m ? { mark: m.mark, at: m.at, handoff: m.handoff || null, note: m.note || null, wokenAt: m.wokenAt || null, auto: m.auto === true } : null,
  };
}

/**
 * Put a mark on a background session, then stop it: `parked` (with an optional
 * handoff file, which must exist on this host, and note) or `done`. Only `agents` reads the
 * mark; nothing is written into Claude Code's files. A session stopping itself (`self`) is
 * stopped by a detached process once its reply has finished (see stopWhenIdle), so the
 * command returns at once and the reply is not cut off.
 * @param {{ query: string, account?: string, mark: 'parked'|'done', note?: string, handoff?: string, self?: boolean }} req
 */
function markAndStop(h, req) {
  if (!['parked', 'done'].includes(req.mark)) throw new HostError(`unknown mark ${req.mark}`, 'usage');
  const t = resolve(h, req.query, req);
  const s = t.session;
  const verb = req.mark === 'parked' ? 'park' : 'done';
  if (s.kind !== 'background') throw new HostError(`refused: ${interactiveRefusal(s)}; agents ${verb} marks and stops only background sessions`, 'refused');
  let handoff = null;
  if (req.handoff) {
    handoff = path.resolve(expandHome(h, String(req.handoff)));
    if (!fs.existsSync(handoff)) throw new HostError(`no handoff file ${handoff} on this host`, 'not-found');
  }
  const root = roots(h).find((r) => r.account === t.root.account);
  const mark = { mark: req.mark, at: new Date(h.now()).toISOString(), id: s.id, sessionId: s.sessionId, name: s.name, account: root.account, cwd: s.cwd, handoff, note: req.note ? String(req.note) : null };
  writeJsonAtomic(markFile(h, root.account, s.id), mark);
  const after = () => stoppedRow(h, s, req.mark, req.mark, mark);
  if (!s.running) return { ...t, session: after(), mark, stopped: false, stopsLater: false, note: 'it was already asleep' };
  if (req.self) {
    // Only a local session can stop itself, and then this file is on disk to run again.
    if (!fs.existsSync(__filename)) throw new HostError('a session can stop itself only on its own host', 'refused');
    const job = Buffer.from(JSON.stringify({ op: 'stopWhenIdle', query: s.id, account: root.account, since: h.now() })).toString('base64');
    h.spawnDetached(process.execPath, ['-e', `require(${JSON.stringify(__filename)}).cli([${JSON.stringify(job)}])`], { env: rootEnv(h, root), cwd: h.home });
    return { ...t, mark, stopped: false, stopsLater: true };
  }
  const r = h.exec(h.claudeBin, ['stop', s.id], { env: rootEnv(h, root), cwd: h.home });
  if (r.code !== 0) throw new HostError(`marked ${req.mark}, but claude stop ${s.id} failed: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
  return { ...t, session: after(), mark, stopped: true, stopsLater: false };
}

/**
 * Stop a session once its reply has finished: wait at least STOP_WAIT_MIN_MS, then until its
 * registry entry says idle with a status newer than the request, at most STOP_WAIT_MAX_MS,
 * then `claude stop`. Run by the detached process markAndStop starts; logs to park.log.
 * @param {{ query: string, account: string, since?: number, minMs?: number, maxMs?: number }} req
 */
function stopWhenIdle(h, req) {
  const root = roots(h).find((r) => r.account === req.account);
  if (!root) throw new HostError(`no account ${req.account} on this host`, 'refused');
  const since = req.since || h.now();
  const minUntil = since + (req.minMs === undefined ? STOP_WAIT_MIN_MS : req.minMs);
  const maxUntil = since + (req.maxMs === undefined ? STOP_WAIT_MAX_MS : req.maxMs);
  let result;
  for (;;) {
    const now = h.now();
    const e = registry(root).find((x) => x.jobId === req.query && h.isLiveNow(x.pid));
    if (!e) {
      result = { stopped: false, why: 'it had already ended' };
      break;
    }
    const idle = e.status === 'idle' && !(e.statusUpdatedAt < since);
    if ((now >= minUntil && idle) || now >= maxUntil) {
      const r = h.exec(h.claudeBin, ['stop', req.query], { env: rootEnv(h, root), cwd: h.home });
      result = { stopped: r.code === 0, why: idle ? 'its reply finished' : 'it was still busy at the longest wait', error: r.code === 0 ? null : (r.stderr || r.stdout).trim().split('\n').pop() };
      break;
    }
    h.sleep(1000);
  }
  try {
    fs.mkdirSync(h.stateDir, { recursive: true });
    fs.appendFileSync(path.join(h.stateDir, 'park.log'), `${new Date(h.now()).toISOString()} ${root.account} ${req.query}: ${result.stopped ? 'stopped' : 'not stopped'}, ${result.why}${result.error ? ` (${result.error})` : ''}\n`);
  } catch {}
  return result;
}

/** Note on a session's mark that it was woken through `agents`, so the mark no longer counts; its handoff stays readable. */
function markWoken(h, account, id) {
  const mark = readMark(h, account, id);
  if (!mark || mark.wokenAt) return mark;
  mark.wokenAt = new Date(h.now()).toISOString();
  writeJsonAtomic(markFile(h, account, id), mark);
  return mark;
}

/**
 * Wake a sleeping background session without attaching: `claude respawn <id>` on its root,
 * which keeps its session id and Remote Control link, then wait for the link as `start` does.
 * A mark on it is noted as woken. A running session is left alone.
 * @param {{ query: string, account?: string, waitMs?: number }} req
 */
function wake(h, req) {
  const t = resolve(h, req.query, req);
  const s = t.session;
  if (s.kind !== 'background') throw new HostError(`refused: ${interactiveRefusal(s)}; agents wake respawns only background sessions`, 'refused');
  const root = roots(h).find((r) => r.account === t.root.account);
  if (!s.running) requireLogin(h, root);
  const before = jobState(root, s.id) || {};
  const oldLink = rcLink(before.bridgeSessionId) || s.link || null;
  if (s.running) return { ...t, woken: false, note: 'it is already running', link: s.link || oldLink, oldLink, sameLink: true, sessionId: s.sessionId, sameSession: true, notes: [] };
  // The respawn names it from its job alone; the last snapshot saw the name it ran under.
  const lostName = before.name ? null : snapshotName(readJson(path.join(h.stateDir, 'running.json')), root, s.id);
  const r = h.exec(h.claudeBin, ['respawn', s.id], { env: rootEnv(h, root), cwd: h.home, timeout: 90000 });
  if (r.code !== 0) throw new HostError(`claude respawn ${s.id} failed: ${(stripAnsi(r.stderr || r.stdout)).trim().split('\n').pop() || `exit ${r.code}`}`);
  markWoken(h, root.account, s.id);
  let link = null;
  let sessionId = null;
  // One that never had a link only has to come back; one that had it gets time to reconnect.
  const until = h.now() + (req.waitMs === undefined ? (oldLink ? RC_LINK_WAIT_MS : SESSION_ID_WAIT_MS) : req.waitMs);
  for (;;) {
    const e = registry(root).find((x) => x.jobId === s.id && h.isLiveNow(x.pid));
    if (e) sessionId = e.sessionId || sessionId;
    if (e && e.bridgeSessionId) link = rcLink(e.bridgeSessionId);
    // It can register under another id for a moment, before it takes up its conversation.
    const back = sessionId && (!s.sessionId || sessionId === s.sessionId);
    if ((back && (link || !oldLink)) || h.now() >= until) break;
    h.sleep(500);
  }
  const notes = [];
  if (!link && oldLink) notes.push('no Remote Control link yet; `agents ls` shows it once it connects');
  if (lostName) notes.push(renameHint(s.id, null, lostName));
  const row = { ...s, running: true, status: 'idle', class: 'running', sleep: null, rc: Boolean(link), link: link || oldLink, sessionId: sessionId || s.sessionId };
  return { ...t, session: row, woken: true, link, oldLink, sameLink: link === oldLink, sessionId: row.sessionId, sameSession: row.sessionId === s.sessionId, notes };
}

// --- messages to a session's socket -----------------------------------------------------------

const SEND_TIMEOUT_MS = 5000; // connecting and writing one line to a local socket
const VERIFY_WAIT_MS = 10000; // how long --verify looks for the message in the receiver's transcript
const TAIL_BYTES = 1024 * 1024; // the end of a transcript read for a recent entry

/**
 * The last permission mode a transcript records (`bypassPermissions`, `auto`, `default` and so
 * on), read backwards from its end in chunks so a long transcript is not read whole unless the
 * mode was never written; null when there is none or no file.
 */
function lastPermissionMode(file) {
  if (!file) return null;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const overlap = 64;
    for (let end = size; end > 0; end -= TAIL_BYTES - overlap) {
      const start = Math.max(0, end - TAIL_BYTES);
      const buf = Buffer.alloc(end - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const hits = [...buf.toString('utf8').matchAll(/"permissionMode":"([A-Za-z]+)"/g)];
      if (hits.length) return hits[hits.length - 1][1];
      if (start === 0) break;
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/** Whether the end of a file holds a string. */
function tailHas(file, needle) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, TAIL_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return buf.includes(needle);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * The line that opens a connection to a session's named pipe on Windows. Claude Code keeps a key
 * for other sessions of the same user next to the registry entry, in `<pid>.<sha256 of the pipe
 * name in lower case>.key`, and drops a connection that does not start with it. That key is not the session's own
 * CLAUDE_CODE_MESSAGING_TOKEN, which marks a message as the session's own and must not be used here.
 * @returns {string|null} null when there is no such key
 */
function pipeAuth(root, reg) {
  const name = crypto.createHash('sha256').update(reg.messagingSocketPath.toLowerCase()).digest('hex');
  const key = readJson(path.join(root.dir, 'sessions', `${reg.pid}.${name}.key`));
  return key && typeof key.peerToken === 'string' ? JSON.stringify({ type: 'auth', token: key.peerToken }) : null;
}

/** Write to a Unix socket or a Windows named pipe and close it; resolves once the far side has it, rejects on an error or after a timeout. */
function writeSocket(socketPath, text) {
  const net = require('node:net');
  return new Promise((resolve, reject) => {
    const c = net.createConnection(socketPath);
    const timer = setTimeout(() => {
      c.destroy();
      reject(new Error(`no answer within ${SEND_TIMEOUT_MS / 1000} s`));
    }, SEND_TIMEOUT_MS);
    c.on('connect', () => c.end(text));
    c.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    c.on('close', (hadError) => {
      clearTimeout(timer);
      if (!hadError) resolve();
    });
  });
}

/**
 * Deliver a cross-session message to a live session on this host, as Claude Code's own
 * SendMessage does: one JSON line (the frame the caller built) written to the socket the
 * session's registry entry names, then closed; on Windows that is a named pipe, and a line with
 * its key goes first (see pipeAuth). Refused for a session that is asleep, has no
 * socket, speaks another peer protocol, or is the sender itself. With `verify`, waits a few
 * seconds for the message's id to show up in the session's transcript.
 * @param {{ query: string, account?: string, frame: object, selfSocket?: string, verify?: boolean, waitMs?: number }} req
 */
async function send(h, req) {
  const t = resolve(h, req.query, req);
  const s = t.session;
  const who = `${s.name || s.id || s.sessionId} (${t.root.account} account)`;
  if (!s.running) {
    throw new HostError(`refused: ${who} is asleep, so nothing is listening; wake it with agents wake ${s.id} (or agents open ${s.id}), then send again`, 'refused');
  }
  const root = roots(h).find((r) => r.account === t.root.account);
  const reg = registry(root).find((e) => e.pid === s.pid);
  if (!reg || !reg.messagingSocketPath) throw new HostError(`refused: ${who} has no messaging socket in its registry entry`, 'refused');
  if (reg.peerProtocol !== 1) throw new HostError(`refused: ${who} speaks peer protocol ${reg.peerProtocol === undefined ? '(none)' : reg.peerProtocol}; agents send writes version 1`, 'refused');
  if (req.selfSocket && reg.messagingSocketPath === req.selfSocket) throw new HostError(`refused: ${who} is the session sending the message`, 'refused');
  const lines = [];
  if (h.platform === 'win32') {
    const auth = /^\\\\[.?]\\pipe\\/i.test(reg.messagingSocketPath) ? pipeAuth(root, reg) : null;
    if (!auth) throw new HostError(`refused: ${who} left no key for its message pipe that this can read, so it would drop the message`, 'refused');
    lines.push(auth);
  }
  const frame = req.frame || {};
  lines.push(JSON.stringify(frame));
  try {
    await writeSocket(reg.messagingSocketPath, `${lines.join('\n')}\n`);
  } catch (e) {
    throw new HostError(`could not deliver to ${who} through ${reg.messagingSocketPath}: ${e.message}`);
  }
  const mode = lastPermissionMode(transcriptFile(root, s, s.kind === 'background' ? jobState(root, s.id) : null));
  const out = { session: s, root: t.root, socket: reg.messagingSocketPath, msgId: frame.msg_id || null, receiverMode: mode, seen: null };
  if (req.verify) {
    const until = h.now() + (req.waitMs === undefined ? VERIFY_WAIT_MS : req.waitMs);
    out.seen = false;
    for (;;) {
      const file = transcriptFile(root, s, s.kind === 'background' ? jobState(root, s.id) : null);
      if (frame.msg_id && file && tailHas(file, `"msg_id":"${frame.msg_id}"`)) {
        out.seen = true;
        break;
      }
      if (h.now() >= until) break;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return out;
}

// --- auto-done: a session asleep past the configured limit is marked done -----------------------

const DAY_MS = 86400000;

/**
 * Whether a session is due to be marked done at `at`: a background session that is not running
 * and is in a class that may have work left, asleep for more than `afterDays`. Asleep counts
 * from its class's `since`, and never from before a lapsed mark or its waking, so a session
 * woken from a mark gets the full time again.
 */
function autoDoneDue(s, afterDays, at) {
  if (!s || s.kind !== 'background' || s.running || s.heldElsewhere || !UNFINISHED.has(s.class) || !s.sleep) return false;
  const since = toMs(s.sleep.since);
  if (!Number.isFinite(since)) return false;
  const m = s.sleep.mark;
  const from = Math.max(since, ...(m ? [toMs(m.at), toMs(m.wokenAt)].filter(Number.isFinite) : []));
  return at - from > afterDays * DAY_MS;
}

/**
 * One account's sessions that are due now, read from the job folders, the supervisor's
 * lifecycle record and the registry (no `claude` call), then marked done with `auto: true`.
 * A live process on the session, or a mark that holds, leaves it alone. A lapsed mark's handoff
 * is kept in the new one.
 */
function autoMarkRoot(h, root, afterDays) {
  let ids = [];
  try {
    ids = fs.readdirSync(path.join(root.dir, 'jobs'));
  } catch {
    return [];
  }
  const live = new Set();
  for (const e of registry(root)) {
    if (!h.isLive(e.pid)) continue;
    if (e.jobId) live.add(e.jobId);
    if (e.sessionId) live.add(e.sessionId);
  }
  const events = safeLifecycle(h, root).sessions;
  const now = h.now();
  const marked = [];
  for (const id of ids.sort()) {
    if (!/^[0-9a-f]{6,}$/.test(id) || live.has(id)) continue;
    const st = jobState(root, id);
    if (!st || (st.sessionId && live.has(st.sessionId))) continue;
    const prev = readMark(h, root.account, id);
    const c = classify({ kind: 'background', running: false, state: st.state }, { ev: events[id] || null, st, mark: prev });
    if (!autoDoneDue({ kind: 'background', running: false, class: c.class, sleep: sleepFields(c) }, afterDays, now)) continue;
    const mark = {
      mark: 'done', at: new Date(now).toISOString(), id, sessionId: st.sessionId || null, name: st.name || null, account: root.account, cwd: st.cwd || null,
      handoff: (prev && prev.handoff) || null, note: `auto: asleep over ${afterDays} days`, auto: true,
    };
    writeJsonAtomic(markFile(h, root.account, id), mark);
    marked.push({ account: root.account, id, name: mark.name, class: c.class, since: c.since });
  }
  return marked;
}

/**
 * The snapshot's auto-done step: when the config sets `autoDoneAfterDays`, mark done every
 * background session on every account that has slept past it. Never throws; an account that
 * fails is reported.
 * @returns {{ afterDays: number|null, marked: object[], errors: object[] }}
 */
function autoMarkDone(h) {
  const res = { afterDays: h.config.autoDoneAfterDays, marked: [], errors: [] };
  if (!res.afterDays) return res;
  for (const root of roots(h)) {
    try {
      res.marked.push(...autoMarkRoot(h, root, res.afterDays));
    } catch (e) {
      res.errors.push({ account: root.account, error: e.message });
    }
  }
  return res;
}

// --- after a reboot ---------------------------------------------------------------------

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  try {
    whenFree(() => fs.renameSync(tmp, file), 25);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

function bootTime(h) {
  return h.now() - h.uptime() * 1000;
}

/**
 * Record which background sessions run right now, per root, for `boot` to bring back after a
 * reboot. Read from the registry (no supervisor is started). Skipped until `boot` has run since
 * this machine started, so an early run cannot overwrite the list a reboot left behind.
 */
function snapshot(h) {
  const file = path.join(h.stateDir, 'running.json');
  const prev = readJson(file);
  const booted = readJson(path.join(h.stateDir, 'boot.json'));
  const since = bootTime(h);
  if (prev && prev.savedAt < since && !(booted && booted.at >= since)) {
    return { saved: false, file, reason: 'the list predates this boot and boot has not run yet' };
  }
  const out = { savedAt: h.now(), roots: {} };
  for (const root of roots(h)) {
    const live = registry(root).filter((e) => e.kind === 'bg' && e.jobId && h.isLive(e.pid));
    out.roots[root.dir] = live.map((e) => ({ id: e.jobId, sessionId: e.sessionId || null, name: e.name || null }));
  }
  writeJsonAtomic(file, out);
  return { saved: true, file, count: Object.values(out.roots).reduce((n, l) => n + l.length, 0) };
}

/**
 * What the 5-minute timer runs: the snapshot, then the supervisors' new log lines recorded
 * (see lifecycle), then sessions asleep past the auto-done limit marked done. No later step can
 * undo or fail the snapshot; their errors are reported in the result.
 */
function snapshotAll(h) {
  return { ...snapshot(h), lifecycle: recordLifecycle(h), autoDone: autoMarkDone(h) };
}

/**
 * The background sessions a reboot stopped, and only those: the ones in the last snapshot,
 * plus the workers a dead supervisor's roster still lists (a session started after the last
 * snapshot). Dropped: a session stopped by hand, one removed with `claude rm` (no job
 * folder), and one that already runs again (a live process holds its session id).
 *
 * A deliberate stop is told apart by the supervisor's log (see lifecycle): `claude stop` logs
 * `settled <id> (killed)`; a supervisor shutting down (a clean reboot, a restart) logs
 * `shutting down (cause=...)` and then the same `settled <id> (killed)` for each worker, which
 * is no deliberate stop and is respawned; a process ended from outside logs
 * `settled <id> (<its last state>)`; and a supervisor that dies with its workers (a power cut)
 * logs no settle at all. The job's state says `stopped` for a session stopped before it
 * finished a turn, so that counts as deliberate too, unless a shutdown killed it. Also left:
 * a session marked parked or done, and one the supervisor retired (put to sleep) on
 * its own. Decided for every session before any respawn, since a respawn starts the
 * supervisor, which may rewrite the others' state.
 */
function bootPlan(h) {
  const snap = readJson(path.join(h.stateDir, 'running.json')) || { roots: {} };
  const plan = [];
  for (const root of roots(h)) {
    const events = safeLifecycle(h, root).sessions;
    const ids = new Map();
    for (const e of snap.roots[root.dir] || []) ids.set(e.id, 'snapshot');
    const roster = readJson(path.join(root.dir, 'daemon', 'roster.json'));
    if (roster && roster.workers && !h.isLive(roster.supervisorPid)) {
      for (const id of Object.keys(roster.workers)) if (!ids.has(id)) ids.set(id, 'roster');
    }
    const liveIds = new Set();
    for (const e of registry(root)) {
      if (h.isLive(e.pid)) {
        if (e.sessionId) liveIds.add(e.sessionId);
        if (e.jobId) liveIds.add(e.jobId);
      }
    }
    for (const [id, from] of ids) {
      const st = jobState(root, id);
      const ev = events[id] || null;
      const mark = readMark(h, root.account, id);
      let skip = null;
      if (!st) skip = 'removed';
      else if (markHolds(mark, ev)) skip = mark.mark === 'parked' ? 'parked' : 'marked done';
      else if (ev && ev.event === 'killed-by-shutdown') skip = null;
      else if (st.state === 'stopped' || (ev && ev.event === 'killed')) skip = 'stopped on purpose';
      else if (ev && ev.event === 'retired') skip = `asleep (retired by its supervisor: ${ev.cause})`;
      if (!skip && st && (liveIds.has(id) || (st.sessionId && liveIds.has(st.sessionId)))) skip = 'already running';
      // A job that keeps no name comes back as its id; the snapshot still has the name it ran under.
      const lost = st && !st.name ? snapshotName(snap, root, id) : null;
      plan.push({ account: root.account, rootDir: root.dir, id, name: (st && st.name) || lost, from, skip, ...(lost ? { nameLost: true } : {}) });
    }
  }
  return plan;
}

/**
 * The command that respawns one background session. The first respawn starts the supervisor
 * as its child, and when boot runs as a systemd unit, systemd kills everything left in the
 * unit's cgroup once boot exits, the supervisor and the sessions it just restarted included.
 * Under systemd (INVOCATION_ID is set for every unit) the respawn therefore runs in its own
 * transient scope, which outlives the unit.
 * @returns {[string, string[]]}
 */
function respawnCommand(h, id) {
  const direct = [h.claudeBin, ['respawn', id]];
  if (h.platform !== 'linux' || !h.env.INVOCATION_ID) return direct;
  return ['systemd-run', ['--user', '--scope', '--collect', '--quiet',
    '--description=Claude Code background supervisor (agents boot)', direct[0], ...direct[1]]];
}

/** Respawn what `bootPlan` picks, log it, and mark that boot ran. */
function boot(h, { dryRun = false } = {}) {
  const plan = bootPlan(h);
  if (!dryRun && plan.some((p) => !p.skip)) requireClaude(h);
  const log = [];
  const rs = roots(h);
  for (const p of plan) {
    if (p.skip || dryRun) {
      p.result = p.skip ? `skipped: ${p.skip}` : 'would respawn';
      continue;
    }
    const root = rs.find((r) => r.dir === p.rootDir);
    const [bin, args] = respawnCommand(h, p.id);
    const r = h.exec(bin, args, { env: rootEnv(h, root), cwd: h.home, timeout: 90000 });
    p.result = r.code === 0 ? 'respawned' : `failed: ${(r.stderr || r.stdout).trim().split('\n').pop() || `exit ${r.code}`}`;
    if (r.code === 0 && p.nameLost) p.result += ` (${renameHint(p.id, null, p.name)})`;
  }
  if (!dryRun) {
    const at = h.now();
    for (const p of plan) log.push(`${new Date(at).toISOString()} ${p.account} ${p.id} ${p.name || ''} (${p.from}): ${p.result}`);
    fs.mkdirSync(h.stateDir, { recursive: true });
    fs.appendFileSync(path.join(h.stateDir, 'boot.log'), log.length ? log.join('\n') + '\n' : `${new Date(at).toISOString()} nothing to respawn\n`);
    writeJsonAtomic(path.join(h.stateDir, 'boot.json'), { at, plan });
  }
  return { dryRun, plan };
}

// --- entry ----------------------------------------------------------------------------------

/**
 * Run one request on this host.
 * @param {{ op: string } & object} req
 * @param {Parameters<typeof context>[0]} [deps]
 */
function handle(req, deps) {
  const h = context(deps);
  switch (req.op) {
    case 'list': return list(h, req);
    case 'start': return start(h, req);
    case 'find': return find(h, req.query, req);
    case 'stop': return stop(h, req.query, req);
    case 'peek': return peek(h, req.query, req);
    case 'viewPlan': return viewPlan(h, req);
    case 'trustPlan': return trustPlan(h, req);
    case 'summary': return summary(h, req);
    case 'search': return search(h, req);
    case 'read': return read(h, req);
    case 'snapshot': return snapshotAll(h);
    case 'boot': return boot(h, req);
    case 'mark': return markAndStop(h, req);
    case 'stopWhenIdle': return stopWhenIdle(h, req);
    case 'wake': return wake(h, req);
    case 'markWoken': return { mark: markWoken(h, req.account, req.id) };
    case 'send': return send(h, req);
    default: throw new HostError(`unknown operation ${req.op}`, 'usage');
  }
}

/**
 * `node - <base64 request>` on a remote host: prints one JSON line with the result or the error.
 * An operation that waits on a socket (send) answers with a promise, which is awaited.
 */
function cli(argv) {
  const print = (res) => process.stdout.write(`\n${JSON.stringify(res)}\n`);
  const failed = (e) => print({ ok: false, error: e.message, code: e.code || 'failed' });
  let result;
  try {
    const req = JSON.parse(Buffer.from(argv[0] || '', 'base64').toString('utf8'));
    result = handle(req);
  } catch (e) {
    return failed(e);
  }
  return Promise.resolve(result).then((r) => print({ ok: true, result: r }), failed);
}

module.exports = {
  APP, MIN_CLAUDE, DEFAULT_ACCOUNT, HostError, configPath, statePath, checkConfig, loadConfig, context, findBin, findExe, shimTarget, samePath, olderThan, requireClaude, requireLogin,
  roots, rootEnv, list, resolveProject, resolvePath, startFolder, rootFor, trusted, shq, quote, commandLine, stripAnsi, screenText, start, find, resolve, stop, peek,
  viewPlan, rcLink, transcriptFile, entryKind, scanTurns, subagents, summary, snippet, search, read, parseTurns,
  snapshot, snapshotAll, bootPlan, boot, respawnCommand, handle, cli,
  UNFINISHED, parseLogLine, applyLogEvent, readLogSince, lifecycle, classify, stopWhenIdle, wake, autoDoneDue, autoMarkDone,
  registry, lastPermissionMode, send,
};
