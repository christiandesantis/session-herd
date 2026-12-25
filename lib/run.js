'use strict';

/**
 * `node run.js <config folder, or - for the usual one> <claude> <arguments...>`: run Claude Code on
 * this terminal on an account, and exit as it does. `env` does this on Linux and macOS; Windows
 * has no such program, and `agents open --json` promises an argv that needs nothing set.
 */

const cp = require('node:child_process');

const [dir, bin, ...args] = process.argv.slice(2);
if (dir === '-') delete process.env.CLAUDE_CONFIG_DIR;
else process.env.CLAUDE_CONFIG_DIR = dir;
process.on('SIGINT', () => {}); // Ctrl+C is for Claude Code, and this has to outlive it
const r = cp.spawnSync(bin, args, { stdio: 'inherit' });
if (r.error) process.stderr.write(`agents: could not run ${bin}: ${r.error.message}\n`);
process.exitCode = r.status === null ? 1 : r.status;
