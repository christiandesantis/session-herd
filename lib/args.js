'use strict';

const VALUE_FLAGS = new Set(['host', 'name', 'worktree', 'model', 'effort', 'account', 'project', 'path', 'lines', 'turns', 'limit', 'offset', 'prompts', 'note', 'handoff', 'from', 'interval']);
const BOOL_FLAGS = new Set(['json', 'all', 'full', 'dry-run', 'help', 'version', 'tools', 'yes', 'unfinished', 'self', 'verify', 'print', 'last-message', 'subagents', 'remote-control', 'no-remote-control']);
const SHORT = { h: 'help', n: 'name', v: 'version', w: 'worktree' };

const CAMEL = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

/** A usage error: exit 2. */
class UsageError extends Error {
  constructor(message) {
    super(message);
    this.exit = 2;
    this.code = 'usage';
  }
}

/**
 * `[command] [positionals] [--flag value | --flag=value | --bool | -r] [-- text...]`.
 * Flags go anywhere. Everything after `--` is kept verbatim as `after`, for a prompt that
 * starts with a dash. `hostFlags` are the one-letter flags the config gives its hosts.
 * @param {string[]} argv
 * @param {{ hostFlags?: string[] }} [options]
 * @returns {{ cmd: string|null, positional: string[], opts: Record<string, string|boolean>, after: string[] }}
 */
function parse(argv, { hostFlags = [] } = {}) {
  const letters = new Set(hostFlags);
  const opts = {};
  const positional = [];
  const after = [];
  let seenSep = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (seenSep) { after.push(a); continue; }
    if (a === '--') { seenSep = true; continue; }
    const long = /^--([a-z][a-z-]*)(?:=([\s\S]*))?$/.exec(a);
    const short = /^-([A-Za-z])$/.exec(a);
    if (long || short) {
      const name = long ? long[1] : letters.has(short[1]) ? short[1] : SHORT[short[1]];
      if (!name || (long && name.length === 1)) throw new UsageError(`unknown flag ${a}`);
      if (letters.has(name) || BOOL_FLAGS.has(name)) {
        if (long && long[2] !== undefined) throw new UsageError(`--${name} takes no value`);
        opts[CAMEL(name)] = true;
        continue;
      }
      if (!VALUE_FLAGS.has(name)) throw new UsageError(`unknown flag --${name}`);
      let value = long ? long[2] : undefined;
      if (value === undefined) {
        if (i + 1 >= argv.length) throw new UsageError(`--${name} needs a value`);
        value = argv[++i];
      }
      opts[CAMEL(name)] = value;
      continue;
    }
    positional.push(a);
  }
  const cmd = positional.length ? positional.shift() : null;
  return { cmd, positional, opts, after };
}

module.exports = { parse, UsageError };
