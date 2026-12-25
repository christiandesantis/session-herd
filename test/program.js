'use strict';

/** For the tests that run the program as a person does, with test/fake-claude.js as a `claude` program on PATH. */

const assert = require('node:assert');
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { WINDOWS, tmpHome, write, dirs, trust } = require('./helpers');

const AGENTS = require.resolve('../agents.js');
const FAKE = require.resolve('./fake-claude.js');

// Windows runs programs, not scripts, so there the fake is behind a small one that passes its
// command line on unread. `detach` starts a session's process through the Windows shell: one
// started by Node would hold the output of the command that started it open.
const LAUNCHER = `using System; using System.Diagnostics;
class Launcher {
  static int Main(string[] argv) {
    if (argv.Length == 2 && argv[0] == "detach") {
      var session = new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName, "serve " + argv[1]);
      session.UseShellExecute = true;
      session.WindowStyle = ProcessWindowStyle.Hidden;
      Process.Start(session);
      return 0;
    }
    string line = Environment.CommandLine;
    int end = line[0] == '"' ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
    string args = end < 0 ? "" : line.Substring(end).TrimStart();
    var info = new ProcessStartInfo(Environment.GetEnvironmentVariable("FAKE_NODE"), "\\"" + Environment.GetEnvironmentVariable("FAKE_SCRIPT") + "\\" " + args);
    info.UseShellExecute = false;
    using (var p = Process.Start(info)) { p.WaitForExit(); return p.ExitCode; }
  }
}`;

// What npm writes next to a program it installs on Windows.
const SHIM = `@ECHO off\r
GOTO start\r
:find_dp0\r
SET dp0=%~dp0\r
EXIT /b\r
:start\r
SETLOCAL\r
CALL :find_dp0\r
"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r
`;

/** Put a `claude` in `dir` the way npm does; gives the program behind it. */
function installFake(dir) {
  if (!WINDOWS) {
    const file = path.join(dir, 'claude');
    write(file, '#!/bin/sh\nexec "$FAKE_NODE" "$FAKE_SCRIPT" "$@"\n');
    fs.chmodSync(file, 0o755);
    return file;
  }
  const exe = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  const source = path.join(dir, 'launcher.cs');
  write(source, LAUNCHER);
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  const csc = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const r = cp.spawnSync(csc, ['/nologo', `/out:${exe}`, source], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stdout);
  write(path.join(dir, 'claude.cmd'), SHIM);
  return exe;
}

function running(pid) {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** A home folder with a trusted project, a second account, and the fake on PATH. */
function machine(t) {
  let home;
  // No session outlives its test, whatever went wrong. Before tmpHome, whose removal has to come after.
  t.after(() => {
    const jobs = ['.claude', '.claude-work'].map((r) => path.join(home, r, 'jobs')).filter((d) => fs.existsSync(d)).flatMap((d) => fs.readdirSync(d).map((id) => path.join(d, id)));
    for (const job of jobs) fs.writeFileSync(path.join(job, 'stop'), '');
    // Windows removes no folder that a process still runs in.
    const pids = jobs.map((job) => path.join(job, 'pids')).filter((f) => fs.existsSync(f)).flatMap((f) => fs.readFileSync(f, 'utf8').trim().split('\n').map(Number));
    for (let n = 0; n < 200 && pids.some(running); n++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  });
  home = tmpHome(t);
  dirs(home, ['.claude', '.claude-work', 'code/my shop*', 'client/portal*']);
  const bin = path.join(home, 'npm prefix');
  const claude = installFake(bin);
  const project = path.join(home, 'code', 'my shop');
  trust(path.join(home, '.claude.json'), [WINDOWS ? project.replace(/\\/g, '/').toUpperCase() : project]);
  trust(path.join(home, '.claude-work', '.claude.json'), [path.join(home, 'client').split(path.sep).join('/')]);
  write(path.join(home, 'config.json'), { projectsRoot: '~/code', accounts: [{ name: 'work', configDir: '~/.claude-work', folders: ['~/client'] }] });
  const calls = path.join(home, 'calls.jsonl');
  const env = {
    HOME: home, USERPROFILE: home, PATH: [bin, ...(WINDOWS ? [] : ['/usr/bin', '/bin'])].join(path.delimiter), TMPDIR: home, TEMP: home, TMP: home,
    AGENTS_CONFIG: path.join(home, 'config.json'), AGENTS_STATE_DIR: path.join(home, 'state'), AGENTS_HOST: 'laptop',
    FAKE_NODE: process.execPath, FAKE_SCRIPT: FAKE, FAKE_CALLS: calls, FAKE_LAUNCHER: claude,
    ...(WINDOWS ? { SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT } : {}),
  };
  const run = (argv, { cwd = project, ...extra } = {}) => cp.spawnSync(process.execPath, [AGENTS, ...argv], { encoding: 'utf8', cwd, env: { ...env, ...extra } });
  const json = (...argv) => {
    const r = run([argv[0], '--json', ...argv.slice(1)]);
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  };
  return { home, bin, claude, project, env, run, json, calls: () => fs.readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) };
}

module.exports = { AGENTS, machine };
