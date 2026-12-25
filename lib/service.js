'use strict';

/**
 * The systemd user units behind `agents service`: `session-herd-boot.service` runs
 * `agents boot` once at boot, and `session-herd-snapshot.timer` runs `agents snapshot` every
 * five minutes. Nothing here runs unless the user asks for it.
 */

const fs = require('node:fs');
const path = require('node:path');
const { APP, HostError } = require('./host');

const BOOT = `${APP}-boot.service`;
const SNAPSHOT = `${APP}-snapshot.service`;
const TIMER = `${APP}-snapshot.timer`;
// What the units need from the shell that installs them; a user manager starts with a bare environment.
const KEPT_ENV = ['PATH', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'AGENTS_CONFIG', 'AGENTS_STATE_DIR', 'AGENTS_CLAUDE_BIN', 'AGENTS_HOST'];

/** A value inside double quotes in a unit file: systemd expands `%` and reads backslashes. */
function quoted(v) {
  return `"${String(v).replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}"`;
}

/** An argument of ExecStart, where `$` is expanded too. */
function argument(v) {
  return quoted(v).replace(/\$/g, '$$$$');
}

/**
 * The unit files by name.
 * @param {{ node: string, script: string, env: Record<string, string|undefined> }} m the node binary, agents.js and the environment to keep
 * @returns {Record<string, string>}
 */
function unitFiles({ node, script, env }) {
  const kept = KEPT_ENV.filter((k) => env[k] && !/[\n\r]/.test(env[k])).map((k) => `Environment=${quoted(`${k}=${env[k]}`)}`).join('\n');
  const run = (verb) => `[Service]\nType=oneshot\n${kept ? `${kept}\n` : ''}ExecStart=${argument(node)} ${argument(script)} ${verb}\n`;
  return {
    [BOOT]: `[Unit]\nDescription=Respawn the Claude Code background sessions a reboot stopped (agents boot)\n\n${run('boot')}TimeoutStartSec=300\n\n[Install]\nWantedBy=default.target\n`,
    [SNAPSHOT]: `[Unit]\nDescription=Record which Claude Code background sessions run, for agents boot\n\n${run('snapshot')}`,
    // The first run waits until boot has respawned what the last reboot stopped; snapshot checks that too.
    [TIMER]: '[Unit]\nDescription=Record running Claude Code background sessions every 5 minutes\n\n[Timer]\nOnBootSec=10min\nOnUnitActiveSec=5min\nAccuracySec=30s\n\n[Install]\nWantedBy=timers.target\n',
  };
}

function unitDir(h) {
  return path.join(h.env.XDG_CONFIG_HOME || path.join(h.home, '.config'), 'systemd/user');
}

function systemctl(h, ...args) {
  return h.exec('systemctl', ['--user', ...args], { env: h.env, cwd: h.home });
}

function requireSystemd(h) {
  if (h.platform !== 'linux') throw new HostError('refused: agents service installs systemd user units, so it works on Linux only. Elsewhere, have your own scheduler run "agents boot" at login and "agents snapshot" every 5 minutes.', 'refused');
  const r = systemctl(h, 'show-environment');
  if (r.code !== 0) throw new HostError(`no systemd user manager answers here: ${r.stderr.trim().split('\n').pop() || `systemctl exit ${r.code}`}`, 'refused');
}

function must(h, ...args) {
  const r = systemctl(h, ...args);
  if (r.code !== 0) throw new HostError(`systemctl --user ${args.join(' ')} failed: ${(r.stderr || r.stdout).trim().split('\n').pop() || `exit ${r.code}`}`);
}

/** Whether user units start at boot without a login; null when loginctl cannot say. */
function lingering(h) {
  const r = h.exec('loginctl', ['show-user', String(h.uid === undefined ? process.getuid() : h.uid), '--property=Linger', '--value'], { env: h.env });
  const v = r.stdout.trim();
  return r.code === 0 && v ? v === 'yes' : null;
}

/**
 * Write the units, then enable the boot service and start the timer. Running it again updates them.
 * @param {object} h a lib/host.js context
 * @param {{ node?: string, script: string, dryRun?: boolean }} opts
 */
function install(h, { node = process.execPath, script, dryRun = false }) {
  if (h.platform === 'win32') requireSystemd(h);
  const dir = unitDir(h);
  const files = unitFiles({ node, script, env: h.env });
  if (dryRun) return { action: 'install', dryRun: true, dir, files };
  requireSystemd(h);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  must(h, 'daemon-reload');
  must(h, 'enable', BOOT);
  must(h, 'enable', '--now', TIMER);
  return { action: 'install', dryRun: false, dir, files, linger: lingering(h) };
}

/** Disable and remove the units. The saved state is kept. */
function uninstall(h, { dryRun = false } = {}) {
  const dir = unitDir(h);
  const present = [BOOT, SNAPSHOT, TIMER].filter((n) => fs.existsSync(path.join(dir, n)));
  if (dryRun || !present.length) return { action: 'uninstall', dryRun, dir, removed: present };
  requireSystemd(h);
  // Stopping the boot service would stop nothing: it is a oneshot that has ended.
  for (const n of present.filter((x) => x !== SNAPSHOT)) must(h, 'disable', '--now', n);
  for (const n of present) fs.unlinkSync(path.join(dir, n));
  must(h, 'daemon-reload');
  return { action: 'uninstall', dryRun: false, dir, removed: present };
}

/** What is installed, whether it is on, and when the last snapshot was saved. */
function status(h) {
  const dir = unitDir(h);
  const units = [BOOT, TIMER].map((name) => {
    const installed = fs.existsSync(path.join(dir, name));
    return { name, installed, enabled: installed && systemctl(h, 'is-enabled', name).stdout.trim() === 'enabled' };
  });
  let savedAt = null;
  try {
    savedAt = new Date(JSON.parse(fs.readFileSync(path.join(h.stateDir, 'running.json'), 'utf8')).savedAt).toISOString();
  } catch {}
  return { action: 'status', dir, units, linger: h.platform === 'linux' ? lingering(h) : null, lastSnapshot: savedAt };
}

module.exports = { BOOT, SNAPSHOT, TIMER, unitFiles, install, uninstall, status };
