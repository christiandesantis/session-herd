#!/usr/bin/env node
'use strict';

/**
 * agents: list, start, read, message and stop Claude Code background sessions. Built on Claude
 * Code's own `claude --bg`, `claude agents --json`, `attach`, `logs`, `stop` and `respawn`; see
 * DESIGN.md.
 */

const cp = require('node:child_process');
const dns = require('node:dns');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parse, UsageError } = require('./lib/args');
const host = require('./lib/host');
const fleet = require('./lib/fleet');
const json = require('./lib/json');
const view = require('./lib/view');
const send = require('./lib/send');
const service = require('./lib/service');
const watcher = require('./lib/watch');
const { version } = require('./package.json');

const RC_SETTINGS = '{"remoteControlAtStartup":true}';
const NETWORK_WAIT_MS = 90000; // how long boot waits for the network before respawning anyway

const HELP = `agents: Claude Code background sessions from the command line

  agents [--account A] [--host H]   open Claude Code's agent view
  agents ls [--all] [--unfinished] [--last-message] [--subagents]
                                    every session. Sleeping ones that may have work left come
                                    first, with how long they have slept and why; ones marked done
                                    only with --all. --unfinished lists only the first kind.
                                    --last-message and --subagents add those to --json
  agents watch [--interval SECONDS] [--last-message] [--subagents]
                                    one JSON line for each change to a session, until stopped
  agents new [prompt] [--project P | --path DIR] [--name N] [--worktree W] [--model M]
             [--effort E] [--remote-control | --no-remote-control]
                                    start a background session, in this folder unless told
                                    otherwise. A prompt that starts with a dash goes after --
  agents new --from <name|id> [prompt]
                                    a fresh session in the folder and account of a parked one, its
                                    first prompt pointing at that session's handoff
  agents trust [--project P | --path DIR] [--print]
                                    open Claude Code in a folder it does not trust yet, so you can
                                    answer its trust question; nothing is ever trusted for you
  agents open [name|id] [--print]   attach in this terminal, waking a sleeping session. No name:
                                    pick from a list. --print gives the command instead of running it
  agents summary <name|id> [--prompts N] [--full]
                                    what it is doing, needs and was asked, and its last message
  agents search <name|id> <words...> [--limit N] [--offset N] [--tools]
                                    turns that hold every word, newest first
  agents read <name|id> --turns A-B [--tools]
                                    those turns, text only (tool calls and results with --tools)
  agents peek <name|id> [--full] [--lines N]
                                    state, last message and recent screen
  agents send <name|id> <message...> [--verify]
                                    message a running session, marked as coming from another session
                                    and never as your own words; - reads the message from stdin
  agents stop <name|id>             stop a session; its conversation is kept
  agents park <name|id> [--note T] [--handoff PATH] [--dry-run]
                                    mark a session parked, with work left for later, and stop it
  agents done <name|id> [--note T] [--dry-run]
                                    mark a session done and stop it; ls hides it
  agents wake <name|id>             restart a sleeping session without attaching
  agents service install | uninstall | status [--dry-run]
                                    the systemd user units that bring sessions back after a reboot
  agents snapshot | boot [--dry-run]
                                    what those units run
  agents version

  Every command takes --json (README, "JSON output"), --account NAME and --host NAME; accounts
  and hosts beyond this machine's own come from the config file. park and done take --self
  inside a session. A turn is a message that came into the conversation from outside (a prompt,
  another session's message, a notification, a slash command) and everything up to the next one;
  turns count from 1.

  Exit: 0 ok, 1 failed, 2 usage or config, 3 a host did not answer, 4 refused, 5 not found,
  6 Claude Code is missing, too old or not signed in.`;

const EXIT = { usage: 2, ambiguous: 2, config: 2, unreachable: 3, refused: 4, untrusted: 4, 'not-found': 5, 'claude-missing': 6, 'claude-old': 6, 'claude-login': 6 };

class AgentsError extends Error {
  constructor(message, code = 'failed') {
    super(message);
    this.code = code;
    this.exit = EXIT[code] || 1;
  }
}

let out = (s) => process.stdout.write(s);

function emit(opts, human, data) {
  out(opts.json ? `${JSON.stringify(data)}\n` : `${human}\n`);
}

function fail(res, where) {
  return new AgentsError(where ? `${where}: ${res.error}` : res.error, res.code);
}

/** A session's short id, for messages. */
function sid(s) {
  return s.id || (s.sessionId || '').slice(0, 8);
}

/**
 * The host and session a name or id means. With a host given, only there. Otherwise an id
 * found here is taken at once; a name is looked for on every host at the same time, and the
 * best kind of match wins (an id over an exact name over part of a name). More than one is
 * refused with the matches, so the caller picks with --host, --account or the id.
 */
async function findTarget(query, opts, deps) {
  if (!query) throw new UsageError('a session name or id is needed');
  const req = { op: 'find', query, account: opts.account };
  const chosen = fleet.pickHost(opts, deps);
  let found;
  if (chosen) {
    found = [{ host: chosen, ...(await fleet.run(chosen, req, deps)) }];
  } else {
    const local = { host: deps.here, ...(await fleet.run(deps.here, req, deps)) };
    if (local.ok && local.result.by === 'id' && local.result.matches.length === 1) found = [local];
    else found = [local, ...(await fleet.fanOut(fleet.hostOrder(deps).slice(1), req, deps))];
  }
  const ranks = ['id', 'name', 'part'];
  const ok = found.filter((r) => r.ok && r.result.matches.length);
  const best = Math.min(...ok.map((r) => ranks.indexOf(r.result.by)));
  const hits = ok.filter((r) => ranks.indexOf(r.result.by) === best)
    .flatMap((r) => r.result.matches.map((m) => ({ host: r.host, session: m.session, root: m.root, claudeBin: r.result.claudeBin })));
  if (hits.length === 1) return hits[0];
  const down = found.filter((r) => !r.ok && r.code === 'unreachable').map((r) => r.host);
  const downNote = down.length ? ` (not reachable: ${down.join(', ')})` : '';
  if (hits.length > 1) {
    const lines = hits.map((t) => `  ${t.host}  ${t.root.account}  ${t.session.name || '(unnamed)'}  ${sid(t.session)}  ${t.session.kind}${t.session.running ? '' : ', stopped'}`);
    throw new AgentsError(`"${query}" matches ${hits.length} sessions; pick one with --host or --account, or give the id${downNote}:\n${lines.join('\n')}`, 'ambiguous');
  }
  const failed = found.find((r) => !r.ok && r.code !== 'unreachable');
  if (failed) throw fail(failed, failed.host === deps.here ? null : failed.host);
  if (chosen && down.length) throw fail(found[0], chosen);
  const looked = found.filter((r) => r.ok).map((r) => r.host);
  throw new AgentsError(`no session "${query}"${opts.account ? ` on the ${opts.account} account` : ''} on ${looked.join(', ') || 'any host'}${downNote}`, 'not-found');
}

/** Run an operation on the host a session is on, naming the session exactly; throws what it answers with when it fails. */
async function onTarget(t, req, deps) {
  const res = await fleet.run(t.host, { query: t.session.id || t.session.sessionId, account: t.root.account, ...req }, deps);
  if (!res.ok) throw fail(res, t.host === deps.here ? null : t.host);
  return { host: t.host, hostFlag: fleet.hostFlag(t.host, deps), ...res.result };
}

function interactive(deps) {
  return deps.tty !== undefined ? deps.tty : Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/**
 * The program and arguments that run `claude` on an account of a host, for a terminal; `dir` is
 * the folder on another host. `env` sets the account's folder; Windows has none, so there
 * lib/run.js does it.
 */
function claudeArgv(where, root, bin, args, deps, dir = null) {
  if (where === deps.here && deps.platform === 'win32') return [process.execPath, path.join(__dirname, 'lib', 'run.js'), root.plain ? '-' : root.dir, bin, ...args];
  const env = root.plain ? ['env', '-u', 'CLAUDE_CONFIG_DIR'] : ['env', `CLAUDE_CONFIG_DIR=${root.dir}`];
  const words = [...env, bin, ...args];
  if (where === deps.here) return words;
  return [fleet.sshProgram(deps.platform), '-t', fleet.sshAlias(deps.hosts, where), `cd ${dir ? host.shq(dir) : '~'} && ${words.map(host.shq).join(' ')}`];
}

// --- commands ------------------------------------------------------------------------------

async function cmdView(parsed, deps) {
  const target = fleet.pickHost(parsed.opts, deps) || deps.here;
  if (!interactive(deps)) throw new AgentsError('agent view needs a terminal; use `agents ls`', 'refused');
  const req = { op: 'viewPlan', account: parsed.opts.account };
  if (target === deps.here) req.cwd = deps.cwd;
  const res = await fleet.run(target, req, deps);
  if (!res.ok) throw fail(res, target === deps.here ? null : target);
  const { dir, root, claudeBin, remoteControl } = res.result;
  const [bin, ...args] = claudeArgv(target, root, claudeBin, ['agents', ...(remoteControl ? ['--settings', RC_SETTINGS] : [])], deps, dir);
  return deps.spawn(bin, args, target === deps.here ? { cwd: dir } : {});
}

/** What ls and watch ask each host for. */
function listRequest(opts) {
  return { op: 'list', lastMessage: Boolean(opts.lastMessage), subagents: Boolean(opts.subagents) };
}

function onAccount(res, account) {
  if (!res.ok || !account) return res;
  const mine = (x) => x.account === account;
  return { ...res, result: { ...res.result, sessions: res.result.sessions.filter(mine), errors: res.result.errors.filter(mine) } };
}

/** `ls`: every session on every host, the possibly unfinished ones first, done ones hidden unless --all. */
async function cmdList(parsed, deps) {
  const { opts } = parsed;
  const chosen = fleet.pickHost(opts, deps);
  const names = chosen ? [chosen] : fleet.hostOrder(deps);
  const hosts = (await fleet.fanOut(names, listRequest(opts), deps)).map((h) => onAccount(h, opts.account));
  // A host among several is only noted; when the one host asked about cannot list, that is the answer.
  if (hosts.length === 1 && !hosts[0].ok && hosts[0].code !== 'unreachable') throw fail(hosts[0], names[0] === deps.here ? null : names[0]);
  const sessions = hosts.filter((h) => h.ok).flatMap((h) => h.result.sessions.map((s) => ({ host: h.host, ...s })));
  const now = (deps.now || Date.now)();
  const arranged = view.arrange(sessions, { all: Boolean(opts.all), unfinished: Boolean(opts.unfinished) });
  emit(opts, opts.unfinished ? view.unfinishedView(hosts, arranged, now) : view.listView(hosts, arranged, now), json.listJson(deps.here, hosts, arranged, now));
  return 0;
}

/** `watch`: a JSON line for every change, until the reader goes away or the process is stopped. */
async function cmdWatch(parsed, deps) {
  const { opts } = parsed;
  const seconds = opts.interval === undefined ? undefined : Number(opts.interval);
  if (seconds !== undefined && !(seconds >= 1)) throw new UsageError('--interval takes a number of seconds, 1 or more');
  const chosen = fleet.pickHost(opts, deps);
  const req = listRequest(opts);
  if (!deps.wait) {
    process.stdout.on('error', (e) => {
      if (e.code === 'EPIPE') process.exit(0);
      throw e;
    });
  }
  await watcher.watch({
    here: deps.here, names: chosen ? [chosen] : fleet.hostOrder(deps), seconds, now: deps.now, print: (line) => out(line),
    list: async (name) => onAccount(await fleet.run(name, req, deps), opts.account),
    wait: deps.wait || ((ms) => new Promise((r) => { setTimeout(() => r(true), ms); })),
  });
  return 0;
}

/** Where a new session or a trust question goes: the host, and the folder as that host should read it. */
function placeRequest(opts, deps) {
  if (opts.project !== undefined && opts.path !== undefined) throw new UsageError('give --project or --path, not both');
  const target = fleet.pickHost(opts, deps) || deps.here;
  const req = { account: opts.account };
  if (opts.project !== undefined) req.project = String(opts.project);
  if (opts.path !== undefined) {
    req.path = String(opts.path);
    // The caller's shell turned ~ into this machine's home; on another host it means that host's.
    const home = (deps.hostDeps && deps.hostDeps.home) || os.homedir();
    if (target !== deps.here && (req.path === home || req.path.startsWith(`${home}${path.sep}`))) req.path = `~${req.path.slice(home.length).split(path.sep).join('/')}`;
  }
  if (target === deps.here) req.cwd = deps.cwd;
  return { target, req };
}

/**
 * The first prompt of a session started `--from` another: it points at the earlier session's
 * handoff, with the caller's own words first when given. Refused when there is neither.
 */
function fromPrompt(src, handoff, text) {
  const who = `${src.session.name || 'the earlier session'} (${src.session.id})`;
  if (!handoff && !text) throw new AgentsError(`${who} on ${src.host} has no handoff; park it with one (agents park --handoff PATH), or give a prompt`, 'refused');
  if (!handoff) return text;
  if (!text) return `Read the handoff at ${handoff}, written by the earlier session ${who} when it was parked, and carry on from where it left off.`;
  return `${text}\n\nThe handoff from the earlier session ${who} is at ${handoff}; read it first.`;
}

async function cmdNew(parsed, deps) {
  const { opts, positional, after } = parsed;
  if (positional.length && after.length) throw new UsageError('give the prompt once: as the bare words, or after -- when it starts with a dash');
  if (opts.remoteControl && opts.noRemoteControl) throw new UsageError('give --remote-control or --no-remote-control, not both');
  const text = after.length ? after.join(' ') : positional.join(' ');
  let place;
  let from = null;
  if (opts.from !== undefined) {
    if (opts.project !== undefined || opts.path !== undefined) throw new UsageError('--from starts in the earlier session\'s folder; give no --project or --path');
    const src = await findTarget(String(opts.from), opts, deps);
    if (src.session.kind !== 'background') throw new AgentsError(`${src.session.name || src.session.sessionId} is not a background session; --from takes a parked one`, 'refused');
    if (!src.session.cwd) throw new AgentsError(`${src.session.name || src.session.id} has no folder on record`, 'refused');
    const mark = src.session.sleep && src.session.sleep.mark;
    from = { id: src.session.id, name: src.session.name, handoff: (mark && mark.handoff) || null };
    place = { target: src.host, req: { account: src.root.account, path: src.session.cwd, prompt: fromPrompt(src, from.handoff, text) } };
  } else {
    place = placeRequest(opts, deps);
    place.req.prompt = text || undefined;
  }
  const { target, req } = place;
  Object.assign(req, { op: 'start', name: opts.name, worktree: opts.worktree, model: opts.model, effort: opts.effort });
  if (opts.remoteControl || opts.noRemoteControl) req.remoteControl = Boolean(opts.remoteControl);
  const res = await fleet.run(target, req, deps);
  if (!res.ok) throw fail(res, target === deps.here ? null : target);
  const r = { host: target, hostFlag: fleet.hostFlag(target, deps), from, ...res.result };
  if (from) r.notes = [...r.notes, `from ${from.name || from.id} (${from.id})${from.handoff ? `, handoff ${from.handoff}` : ''}`];
  emit(opts, view.startView(r), json.newJson(r));
  return 0;
}

/**
 * `trust`: open Claude Code in a folder it does not trust yet, so the person at this terminal
 * can answer its trust question. Never answers it, and never writes the trust itself.
 */
async function cmdTrust(parsed, deps) {
  const { opts } = parsed;
  const { target, req } = placeRequest(opts, deps);
  const ask = async () => {
    const res = await fleet.run(target, { op: 'trustPlan', ...req }, deps);
    if (!res.ok) throw fail(res, target === deps.here ? null : target);
    return res.result;
  };
  const plan = await ask();
  const where = `${plan.dir} on the ${plan.account} account`;
  const argv = plan.trusted ? null : claudeArgv(target, plan.root, plan.claudeBin, [], deps, plan.dir);
  if (plan.trusted || opts.print || opts.json) {
    const line = plan.trusted ? `${where} is already trusted` : host.commandLine(argv, deps.platform);
    // Windows PowerShell has no &&.
    const cd = deps.platform === 'win32' ? `Set-Location -LiteralPath ${host.quote(plan.dir, deps.platform)};` : `cd ${host.shq(plan.dir)} &&`;
    emit(opts, target === deps.here && !plan.trusted ? `${cd} ${line}` : line, json.answer({ host: target, dir: plan.dir, account: plan.account, trusted: plan.trusted, argv }));
    return 0;
  }
  if (!interactive(deps)) throw new AgentsError('trust needs a person at a terminal; --print gives the command to run in one', 'refused');
  out(`Claude Code will ask whether you trust ${where}. Answer it, then leave with /exit.\n`);
  await deps.spawn(argv[0], argv.slice(1), target === deps.here ? { cwd: plan.dir } : {});
  if (!(await ask()).trusted) throw new AgentsError(`${where} is still not trusted`, 'untrusted');
  out(`${where} is trusted now\n`);
  return 0;
}

/** Read one line from the terminal. */
function defaultAsk(question) {
  const readline = require('node:readline');
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

/** Every background session on every host, numbered, and the one the person picks; null when they pick none. */
async function pickSession(parsed, deps) {
  const chosen = fleet.pickHost(parsed.opts, deps);
  const hosts = (await fleet.fanOut(chosen ? [chosen] : fleet.hostOrder(deps), { op: 'list' }, deps)).map((h) => onAccount(h, parsed.opts.account));
  if (hosts.length === 1 && !hosts[0].ok) throw fail(hosts[0], hosts[0].host === deps.here ? null : hosts[0].host);
  const rows = hosts.filter((h) => h.ok).flatMap((h) => h.result.sessions.filter((s) => s.kind === 'background')
    .map((s) => ({ host: h.host, session: s, root: h.result.roots.find((r) => r.account === s.account), claudeBin: h.result.claudeBin, home: h.result.home })));
  const down = hosts.filter((h) => !h.ok).map((h) => `${h.host}: ${h.code === 'unreachable' ? 'unreachable' : 'failed'} (${h.error})`);
  out(`${[rows.length ? view.pickView(rows) : 'no background sessions', ...(down.length ? ['', ...down] : [])].join('\n')}\n`);
  if (!rows.length) return null;
  const text = String(await (deps.ask || defaultAsk)(`open which (1-${rows.length}, Enter for none): `)).trim();
  if (!text) return null;
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > rows.length) throw new UsageError(`"${text}" is not a number from 1 to ${rows.length}`);
  return rows[n - 1];
}

/**
 * `open`: attach to a background session in this terminal. `--print` (and `--json`) give the
 * program and arguments instead, for another program to run in a terminal of its own.
 */
async function cmdOpen(parsed, deps) {
  const { opts } = parsed;
  const query = parsed.positional[0];
  const print = Boolean(opts.print || opts.json);
  if (!query && print) throw new UsageError('agents open <name|id> --print');
  if (!print && !interactive(deps)) throw new AgentsError(`open needs a terminal; ${query ? `agents open ${host.quote(query, deps.platform)} --print gives the command to run in one` : 'see agents ls'}`, 'refused');
  const t = query ? await findTarget(query, opts, deps) : await pickSession(parsed, deps);
  if (!t) {
    out('nothing opened\n');
    return 0;
  }
  const s = t.session;
  if (s.kind !== 'background') throw new AgentsError(`refused: ${s.name || s.sessionId} on ${t.host} is already open in a terminal; only background sessions can be attached to`, 'refused');
  const argv = claudeArgv(t.host, t.root, t.claudeBin, ['attach', s.id], deps);
  if (print) {
    emit(opts, host.commandLine(argv, deps.platform), json.answer({ host: t.host, session: json.sessionOf(t.host, s), argv }));
    return 0;
  }
  // Opening a parked or done session wakes it, so its mark stops counting.
  if (!s.running && s.sleep && s.sleep.mark && !s.sleep.mark.wokenAt) await fleet.run(t.host, { op: 'markWoken', account: t.root.account, id: s.id }, deps);
  return deps.spawn(argv[0], argv.slice(1));
}

async function cmdStop(parsed, deps) {
  const t = await findTarget(parsed.positional[0], parsed.opts, deps);
  const r = await onTarget(t, { op: 'stop' }, deps);
  const s = r.session;
  emit(parsed.opts, r.stopped ? `stopped ${s.name || '(unnamed)'} (${s.id}) on ${t.host}; its conversation is kept: agents open ${r.hostFlag ? `${r.hostFlag} ` : ''}${s.id} restarts it` : `${s.name || s.id} on ${t.host}: ${r.note}`, json.stopJson(r));
  return 0;
}

/** A session name as part of a file name: lower case, words joined by dashes, at most 40 characters. */
function kebab(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}

/**
 * `park` and `done`: put a mark on a background session, then stop it. `--self` is the session
 * running the command, found by the CLAUDE_CODE_SESSION_ID Claude Code sets in it; a session
 * stopping itself is stopped a few seconds later, once its reply has finished. Naming a session
 * that turns out to be the caller does the same. `--dry-run` shows the session and a place for
 * a handoff, and does nothing.
 */
async function cmdMark(parsed, deps, mark) {
  const { opts } = parsed;
  const verb = mark === 'parked' ? 'park' : 'done';
  const env = deps.env || process.env;
  const selfId = env.CLAUDE_CODE_SESSION_ID || null;
  if (mark === 'done' && opts.handoff !== undefined) throw new UsageError('--handoff belongs to agents park');
  let t;
  if (opts.self) {
    if (!selfId) throw new AgentsError('--self works only inside a Claude Code session, which sets CLAUDE_CODE_SESSION_ID', 'refused');
    if (parsed.positional.length) throw new UsageError(`agents ${verb} <name|id>, or --self; not both`);
    if (fleet.pickHost(opts, deps)) throw new UsageError('--self is this session, on this host; it takes no host');
    t = await findTarget(selfId, { account: opts.account }, { ...deps, hosts: [] });
  } else {
    if (!parsed.positional[0]) throw new UsageError(`agents ${verb} <name|id> [--note ...]${mark === 'parked' ? ' [--handoff <path>]' : ''}, or --self inside a session`);
    t = await findTarget(parsed.positional[0], opts, deps);
  }
  const self = Boolean(selfId) && t.host === deps.here && t.session.sessionId === selfId;
  if (opts.dryRun) {
    const h = host.context(deps.hostDeps);
    const day = new Date(h.now()).toISOString().slice(0, 10);
    const handoffPath = mark === 'parked' && t.host === deps.here ? path.join(h.stateDir, 'handoffs', `${day}-${kebab(t.session.name) || t.session.id}.md`) : null;
    emit(opts, view.markPlanView({ host: t.host, account: t.root.account, session: t.session, self, mark, handoffPath }), json.answer({ dryRun: true, host: t.host, session: json.sessionOf(t.host, t.session), self, mark, handoffPath }));
    return 0;
  }
  let handoff = opts.handoff;
  // A relative handoff path is the caller's, which is only meaningful on this host.
  if (handoff !== undefined && t.host === deps.here && !path.isAbsolute(String(handoff)) && !String(handoff).startsWith('~')) handoff = path.resolve(deps.cwd, String(handoff));
  const r = { ...(await onTarget(t, { op: 'mark', mark, note: opts.note, handoff, self }, deps)), self };
  emit(opts, view.markView(r), json.markJson(r));
  return 0;
}

async function cmdWake(parsed, deps) {
  const t = await findTarget(parsed.positional[0], parsed.opts, deps);
  const r = await onTarget(t, { op: 'wake' }, deps);
  emit(parsed.opts, view.wakeView(r), json.wakeJson(r));
  return 0;
}

function wholeNumber(v, flag) {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`${flag} takes a whole number`);
  return n;
}

async function cmdPeek(parsed, deps) {
  const lines = wholeNumber(parsed.opts.lines, '--lines');
  if (lines === 0) throw new UsageError('--lines takes a positive number');
  const t = await findTarget(parsed.positional[0], parsed.opts, deps);
  const r = await onTarget(t, { op: 'peek', lines }, deps);
  emit(parsed.opts, view.peekView(r, { full: parsed.opts.full }), json.peekJson(r));
  return 0;
}

/** The message to send: the words after the session, or stdin when that is a lone `-`. */
function messageText(parsed, deps) {
  const words = [...parsed.positional.slice(1), ...parsed.after];
  if (words.length === 1 && words[0] === '-') return typeof deps.stdin === 'string' ? deps.stdin : fs.readFileSync(0, 'utf8');
  return words.join(' ');
}

/**
 * `send`: a message to any running session, on any account and host, that its receiver takes as
 * a message from another session (see lib/send.js). Inside a session it comes from that
 * session, with its socket as the reply address when the receiver is on the same host; from
 * anywhere else it says it cannot be answered. `--verify` waits a few seconds for it to show up
 * in the receiver's transcript.
 */
async function cmdSend(parsed, deps) {
  const { opts } = parsed;
  if (!parsed.positional[0]) throw new UsageError('agents send <name|id> <message...> (or - to read it from stdin)');
  const body = messageText(parsed, deps);
  if (!body.trim()) throw new UsageError('the message is empty; give it after the session, or - to read it from stdin');
  const t = await findTarget(parsed.positional[0], opts, deps);
  const s = t.session;
  if (!s.running) {
    const wake = `agents wake ${[fleet.hostFlag(t.host, deps), s.id].filter(Boolean).join(' ')}`;
    throw new AgentsError(`refused: ${s.name || s.id} (${t.root.account} account) on ${t.host} is asleep, so nothing is listening; wake it with ${wake} (or agents open), then send again`, 'refused');
  }
  const sender = send.senderIdentity(host.context(deps.hostDeps), deps.here);
  const msg = send.build({ sender, target: { host: t.host, account: t.root.account }, body });
  const req = { op: 'send', frame: msg.frame, verify: Boolean(opts.verify) };
  if (sender.kind === 'session' && sender.host === t.host) req.selfSocket = sender.socket;
  const res = await onTarget(t, req, deps);
  const notes = [];
  if (msg.native) notes.push(`Claude's own SendMessage tool reaches it too (to: "${s.name || s.sessionId}"): same account and host`);
  if (res.receiverMode === 'bypassPermissions' && msg.fromMode !== 'bypass') notes.push('it runs in bypass mode, so Claude Code holds this message until someone approves it there');
  const r = { ...res, msgId: msg.msgId, fromName: msg.fromName, from: msg.from, fromMode: msg.fromMode, replyHint: msg.hint, notes };
  emit(opts, view.sendView(r), json.sendJson(r));
  return 0;
}

async function cmdSummary(parsed, deps) {
  const prompts = wholeNumber(parsed.opts.prompts, '--prompts');
  const t = await findTarget(parsed.positional[0], parsed.opts, deps);
  const r = await onTarget(t, { op: 'summary', prompts }, deps);
  emit(parsed.opts, view.summaryView(r, { full: parsed.opts.full }), json.summaryJson(r));
  return 0;
}

async function cmdSearch(parsed, deps) {
  const [name, ...words] = parsed.positional;
  const all = [...words, ...parsed.after];
  if (!name || !all.length) throw new UsageError('agents search <name|id> <words...>');
  const limit = wholeNumber(parsed.opts.limit, '--limit');
  if (limit === 0) throw new UsageError('--limit takes a positive number');
  const offset = wholeNumber(parsed.opts.offset, '--offset');
  const t = await findTarget(name, parsed.opts, deps);
  const r = await onTarget(t, { op: 'search', words: all, limit, offset, tools: Boolean(parsed.opts.tools) }, deps);
  emit(parsed.opts, view.searchView(r), json.searchJson(r));
  return 0;
}

async function cmdRead(parsed, deps) {
  const name = parsed.positional[0];
  const turns = parsed.opts.turns !== undefined ? parsed.opts.turns : parsed.positional[1];
  if (!name || turns === undefined) throw new UsageError('agents read <name|id> --turns A-B (or one turn, or A- to the end)');
  const t = await findTarget(name, parsed.opts, deps);
  const r = await onTarget(t, { op: 'read', turns: String(turns), tools: Boolean(parsed.opts.tools) }, deps);
  emit(parsed.opts, view.readView(r), json.readJson(r));
  return 0;
}

async function cmdService(parsed, deps) {
  const verb = parsed.positional[0] || 'status';
  if (fleet.pickHost(parsed.opts, deps)) throw new UsageError('agents service works on this host only; run it on the other one');
  const h = host.context(deps.hostDeps);
  const dryRun = Boolean(parsed.opts.dryRun);
  let r;
  if (verb === 'install') r = service.install(h, { script: __filename, dryRun });
  else if (verb === 'uninstall') r = service.uninstall(h, { dryRun });
  else if (verb === 'status') r = service.status(h);
  else throw new UsageError(`unknown service command "${verb}"; agents service install | uninstall | status`);
  emit(parsed.opts, view.serviceView(r), json.answer(r));
  return 0;
}

async function cmdSnapshot(parsed, deps) {
  const r = host.handle({ op: 'snapshot' }, deps.hostDeps);
  for (const l of r.lifecycle) if (l.error) process.stderr.write(`agents: supervisor log not recorded${l.account ? ` for the ${l.account} account` : ''}: ${l.error}\n`);
  for (const e of r.autoDone.errors) process.stderr.write(`agents: auto-done failed on the ${e.account} account: ${e.error}\n`);
  const n = r.autoDone.marked.length;
  const marked = n ? `; marked ${n} session${n === 1 ? '' : 's'} done (asleep over ${r.autoDone.afterDays} days)` : '';
  emit(parsed.opts, `${r.saved ? `saved ${r.count} running background session${r.count === 1 ? '' : 's'} to ${r.file}` : `not saved: ${r.reason}`}${marked}`, json.answer(r));
  return 0;
}

/**
 * Wait, up to a limit, until claude.ai resolves: at boot the network may come up after the
 * user manager, and a session respawned before it may never connect its Remote Control.
 * Carries on when the time is up.
 */
async function waitForNetwork(deps, limitMs = NETWORK_WAIT_MS) {
  const lookup = deps.lookup || ((name) => dns.promises.lookup(name));
  const until = Date.now() + limitMs;
  for (;;) {
    try {
      await lookup('claude.ai');
      return true;
    } catch {
      if (Date.now() >= until) return false;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

async function cmdBoot(parsed, deps) {
  if (!parsed.opts.dryRun) await waitForNetwork(deps);
  const r = host.handle({ op: 'boot', dryRun: Boolean(parsed.opts.dryRun) }, deps.hostDeps);
  emit(parsed.opts, view.bootView(r), json.answer(r));
  return r.plan.some((p) => p.result && p.result.startsWith('failed')) ? 1 : 0;
}

function cmdVersion(parsed) {
  emit(parsed.opts, version, json.answer({ version, minimumClaudeCode: host.MIN_CLAUDE }));
  return 0;
}

const COMMANDS = {
  ls: cmdList, list: cmdList, watch: cmdWatch, new: cmdNew, trust: cmdTrust, open: cmdOpen, attach: cmdOpen, stop: cmdStop, peek: cmdPeek,
  summary: cmdSummary, search: cmdSearch, read: cmdRead, send: cmdSend, wake: cmdWake,
  park: (parsed, deps) => cmdMark(parsed, deps, 'parked'), done: (parsed, deps) => cmdMark(parsed, deps, 'done'),
  service: cmdService, snapshot: cmdSnapshot, boot: cmdBoot, version: cmdVersion,
};

/** Run a program on this terminal and wait for it. */
function defaultSpawn(bin, args, opts = {}) {
  // On Windows Ctrl+C reaches every program on the terminal; this one has to outlive the one it runs.
  if (process.platform === 'win32') process.on('SIGINT', () => {});
  const r = cp.spawnSync(bin, args, { stdio: 'inherit', cwd: opts.cwd });
  if (r.error) throw new AgentsError(`could not run ${bin}: ${r.error.message}`);
  return r.status === null ? 1 : r.status;
}

/**
 * Run one command line.
 * @param {string[]} argv
 * @param {{ here?: string, ssh?: Function, hostDeps?: object, spawn?: Function, cwd?: string, tty?: boolean, ask?: Function, env?: object, now?: Function, stdin?: string, wait?: Function, lookup?: Function }} [deps] what tests replace; `hostDeps` goes to lib/host.js
 * @returns {Promise<number>} the exit status
 * @throws {Error} with the `exit` status and `code` of what went wrong
 */
async function main(argv, deps = {}) {
  try {
    return await dispatch(argv, deps);
  } catch (e) {
    if (!e.exit) e.exit = EXIT[e.code] || 1;
    throw e;
  }
}

async function dispatch(argv, deps) {
  // Help and the version answer whatever the config file holds.
  const end = argv.indexOf('--');
  const flags = end < 0 ? argv : argv.slice(0, end);
  if (argv[0] === 'help' || flags.includes('--help') || flags.includes('-h')) {
    out(`${HELP}\n`);
    return 0;
  }
  if (argv[0] === 'version' || flags.includes('--version') || flags.includes('-v')) return cmdVersion({ opts: { json: flags.includes('--json') } });
  const { config, platform } = host.context(deps.hostDeps);
  const parsed = parse(argv, { hostFlags: config.hosts.map((h) => h.flag).filter(Boolean) });
  const d = { spawn: defaultSpawn, cwd: process.cwd(), ...deps, platform, hosts: config.hosts, here: deps.here || fleet.thisHost(config.hosts) };
  if (!parsed.cmd) return cmdView(parsed, d);
  if (!Object.hasOwn(COMMANDS, parsed.cmd)) throw new UsageError(`unknown command "${parsed.cmd}"; run agents help`);
  return COMMANDS[parsed.cmd](parsed, d);
}

/** Send what the commands print somewhere else (tests); null puts it back. */
function setOutput(fn) {
  out = fn || ((s) => process.stdout.write(s));
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (e) => {
      process.stderr.write(`agents: ${e.message}\n`);
      if (process.argv.includes('--json')) out(`${JSON.stringify(json.failure(e))}\n`);
      process.exitCode = e.exit;
    },
  );
}

module.exports = { main, setOutput, HELP };
