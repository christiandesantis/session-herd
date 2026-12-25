'use strict';

/**
 * The hosts `agents` reaches and how: this host in-process, every other one by piping
 * `lib/host.js` to `node -` over ssh, all of them in parallel with a short connect timeout so
 * an unreachable host costs a few seconds and never fails the whole command. The hosts come
 * from the config file; without one there is only this host. A remote host reads its own
 * config file for its accounts and folders.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const host = require('./host');

const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2'];
const LIST_TIMEOUT_MS = 25000;
// The operations that take longer than a list; a long transcript is a few hundred MB to scan.
const TIMEOUTS_MS = { summary: 60000, search: 60000, read: 60000, send: 60000, start: 120000, wake: 120000 };

/** @typedef {{ hosts: { name: string, ssh: string, flag: string|null, hostnames: string[] }[], here: string, ssh?: Function, hostDeps?: object }} Fleet */

/**
 * This host's name: AGENTS_HOST, else the configured host whose name or `hostnames` has this
 * machine's short hostname, else that hostname.
 * @param {Fleet['hosts']} hosts
 */
function thisHost(hosts, { env = process.env, hostname = os.hostname() } = {}) {
  if (env.AGENTS_HOST) return env.AGENTS_HOST;
  const short = hostname.split('.')[0].toLowerCase() || 'localhost';
  const hit = hosts.find((h) => h.name === short || h.hostnames.some((n) => n.toLowerCase() === short));
  return hit ? hit.name : short;
}

/** The ssh destination of a host name. */
function sshAlias(hosts, name) {
  const h = hosts.find((x) => x.name === name);
  return h ? h.ssh : name;
}

/** This host first, then the configured ones in order. */
function hostOrder({ hosts, here }) {
  return [here, ...hosts.map((h) => h.name).filter((n) => n !== here)];
}

function usage(message) {
  return Object.assign(new Error(message), { exit: 2, code: 'usage' });
}

/**
 * The host a command line picks: `--host` (a name, or a prefix of one from three letters) or a
 * host's one-letter flag; null when it picks none.
 * @param {Record<string, string|boolean>} opts
 * @param {Fleet} fleet
 */
function pickHost(opts, fleet) {
  const picked = fleet.hosts.filter((h) => h.flag && opts[h.flag]);
  if (picked.length > 1) throw usage(`use ${picked.map((h) => `-${h.flag}`).join(' or ')}, not both`);
  if (opts.host !== undefined && picked.length) throw usage(`use --host or -${picked[0].flag}, not both`);
  if (picked.length) return picked[0].name;
  if (opts.host === undefined) return null;
  const names = hostOrder(fleet);
  const v = String(opts.host).toLowerCase();
  if (names.includes(v)) return v;
  const near = v.length >= 3 ? names.filter((n) => n.startsWith(v)) : [];
  if (near.length === 1) return near[0];
  throw usage(`unknown host "${opts.host}"; hosts are ${names.join(', ')}. Add one under "hosts" in the config file`);
}

/** How to name a host on the command line, for the hints the output gives; empty for this host. */
function hostFlag(name, { hosts, here }) {
  if (name === here) return '';
  const h = hosts.find((x) => x.name === name);
  return h && h.flag ? `-${h.flag}` : `--host ${name}`;
}

/**
 * The remote shell command: find node, which a non-interactive shell may not have on PATH, and
 * run the script from stdin with the request as its one argument.
 * @param {string} b64 the request
 */
function remoteCommand(b64) {
  return 'for n in node "$HOME/.local/bin/node" /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do '
    + `if command -v "$n" >/dev/null 2>&1; then exec "$n" - ${b64}; fi; done; `
    + 'echo "agents: no node on this host" >&2; exit 127';
}

function hostSource() {
  return `${fs.readFileSync(path.join(__dirname, 'host.js'), 'utf8')}\nmodule.exports.cli(process.argv.slice(2));\n`;
}

/** The `ssh` to run: on Windows its full path, because Windows looks for a bare name in the current folder first. */
function sshProgram(platform = process.platform, env = process.env) {
  return platform === 'win32' ? host.findExe('ssh', env, [path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')]) : 'ssh';
}

/** Run ssh with stdin, collecting output; resolves {code, stdout, stderr}. */
function defaultSsh(alias, command, input, timeoutMs) {
  return new Promise((resolve) => {
    const child = cp.spawn(sshProgram(), [...SSH_OPTS, alias, command], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      stderr += `\ntimed out after ${Math.round(timeoutMs / 1000)} s`;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { stderr += e.message; });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code === null ? 255 : code, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/**
 * Run one host operation on a host and return `{ ok, result }` or `{ ok: false, error, code }`;
 * `code: 'unreachable'` when ssh or node on that host did not answer.
 * @param {string} name
 * @param {object} req
 * @param {Fleet} deps
 */
async function run(name, req, deps) {
  if (name === deps.here) {
    try {
      return { ok: true, result: await host.handle(req, deps.hostDeps) };
    } catch (e) {
      return { ok: false, error: e.message, code: e.code || 'failed' };
    }
  }
  const b64 = Buffer.from(JSON.stringify(req)).toString('base64');
  const r = await (deps.ssh || defaultSsh)(sshAlias(deps.hosts, name), remoteCommand(b64), hostSource(), TIMEOUTS_MS[req.op] || LIST_TIMEOUT_MS);
  try {
    const res = JSON.parse(r.stdout.trim().split('\n').pop());
    if (res && typeof res.ok === 'boolean') return res;
  } catch {}
  const why = r.stderr.trim().split('\n').filter(Boolean).pop() || `ssh exit ${r.code}`;
  return { ok: false, error: why, code: 'unreachable' };
}

/** Run the same request on several hosts at once; results in host order. */
async function fanOut(names, req, deps) {
  const results = await Promise.all(names.map((n) => run(n, req, deps)));
  return names.map((n, i) => ({ host: n, ...results[i] }));
}

module.exports = { thisHost, sshAlias, sshProgram, hostOrder, pickHost, hostFlag, remoteCommand, run, fanOut };
