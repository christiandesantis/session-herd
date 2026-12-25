'use strict';

/**
 * `agents send`: the message a session receives, built the way Claude Code's own SendMessage
 * builds it, and who it says it came from. The sender side only: lib/host.js writes the frame
 * to the receiver's socket on the receiver's host. See DESIGN.md for the format.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const host = require('./host');

const NAME_MAX = 40; // the session-name part of from-name; the receiver's preview cuts long names

/**
 * A value the receiver's wrapper accepts as `from-name`: no `"`, `<`, `>` or line breaks, runs of
 * spaces as one, at most `max` characters. Never empty.
 * @param {string} s
 * @param {number} [max]
 */
function sanitizeName(s, max = NAME_MAX) {
  const clean = String(s || '').replace(/["<>]/g, '').replace(/\s+/g, ' ').trim();
  const cut = clean.length > max ? clean.slice(0, max).trim() : clean;
  return cut || 'unnamed';
}

/**
 * The permission class the receiver weighs a message by: `bypass` for a sender in
 * bypassPermissions mode, `prompting` for any other mode, null when the mode is unknown.
 */
function permissionClass(mode) {
  if (!mode) return null;
  return mode === 'bypassPermissions' ? 'bypass' : 'prompting';
}

/**
 * The `<cross-session-message>` wrapper, attributes in the order the receiver's parser expects
 * (from, from-name, from-mode); an attribute that is not given is left out.
 * @param {{ from?: string|null, fromName: string, fromMode?: string|null, body: string }} m
 */
function wrapper({ from, fromName, fromMode, body }) {
  const attrs = [
    from ? ` from="${from}"` : '',
    ` from-name="${sanitizeName(fromName, 80)}"`,
    fromMode ? ` from-mode="${fromMode}"` : '',
  ].join('');
  return `<cross-session-message${attrs}>\n${body}\n</cross-session-message>`;
}

/**
 * The frame written to the receiver's socket: the keys in the order SendMessage writes them,
 * `from` only when there is a reply address.
 */
function frame({ msgId, content, from }) {
  const f = { msgV: 1, msg_id: msgId, type: 'user', message: { role: 'user', content }, priority: 'next' };
  if (from) f.from = from;
  return f;
}

/**
 * Who is sending: the Claude Code session this runs inside (its registry entry names it, its
 * socket and its permission mode), or a terminal. Inside a session Claude Code sets CLAUDE_PID
 * and CLAUDE_CODE_MESSAGING_SOCKET, and CLAUDE_CONFIG_DIR for any account outside `~/.claude`.
 * @param {object} h a lib/host.js context
 * @param {string} hostName this host's name
 * @returns {{ kind: 'session', host: string, account: string, name: string, ref: string, socket: string, mode: string|null } | { kind: 'terminal', host: string, user: string }}
 */
function senderIdentity(h, hostName) {
  const env = h.env;
  const pid = Number(env.CLAUDE_PID);
  const terminal = { kind: 'terminal', host: hostName, user: env.USER || env.USERNAME || safeUser() };
  if (!Number.isInteger(pid) || pid <= 0 || !env.CLAUDE_CODE_MESSAGING_SOCKET) return terminal;
  const dir = env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(h.home, '.claude');
  const root = host.roots(h).find((r) => host.samePath(r.dir, dir));
  if (!root) return terminal;
  let reg = null;
  try {
    reg = JSON.parse(fs.readFileSync(path.join(root.dir, 'sessions', `${pid}.json`), 'utf8'));
  } catch {}
  if (!reg) return terminal;
  const socket = reg.messagingSocketPath || env.CLAUDE_CODE_MESSAGING_SOCKET;
  const s = { sessionId: reg.sessionId || null, cwd: reg.cwd || null };
  const mode = host.lastPermissionMode(host.transcriptFile(root, s, null));
  const ref = reg.name || reg.jobId || (reg.sessionId || '').slice(0, 8) || String(pid);
  return { kind: 'session', host: hostName, account: root.account, name: reg.name || ref, ref, socket, mode };
}

function safeUser() {
  try {
    return os.userInfo().username;
  } catch {
    return 'unknown';
  }
}

/**
 * The message for one receiver: the wrapper's attributes and any reply line, from who sends
 * it and where the receiver is. A session on the same host gives its socket as `from`, so a
 * plain SendMessage answers it; on another host that path means nothing, so the body ends with
 * the command that answers instead. A terminal has no address at all.
 * @param {{ sender: ReturnType<typeof senderIdentity>, target: { host: string, account: string }, body: string, msgId?: string }} m
 * @returns {{ frame: object, msgId: string, fromName: string, from: string|null, fromMode: string|null, hint: string|null, native: boolean }}
 */
function build({ sender, target, body, msgId = crypto.randomUUID() }) {
  const text = String(body).replace(/\s+$/, '');
  if (!text.trim()) throw new Error('the message is empty');
  const sameHost = sender.host === target.host;
  let from = null;
  let fromMode = null;
  let fromName;
  let hint = null;
  if (sender.kind === 'session') {
    fromName = `${sanitizeName(sender.name)} (${sender.account} account${sameHost ? '' : `, ${sender.host}`})`;
    fromMode = permissionClass(sender.mode);
    // The receiver's parser takes only these characters in a reply address.
    if (sameHost && /^[A-Za-z0-9%:_/.\\-]+$/.test(sender.socket || '')) from = `uds:${sender.socket}`;
    else hint = `Reply with: agents send ${host.shq(sender.ref)} --account ${sender.account} --host ${sender.host} "<your reply>"`;
  } else {
    fromName = `terminal (${sanitizeName(sender.user, 20)}@${sender.host})`;
    hint = 'Sent with agents send from a terminal, not from a session, so there is no address to reply to.';
  }
  const content = wrapper({ from, fromName: sanitizeName(fromName, 80), fromMode, body: hint ? `${text}\n\n${hint}` : text });
  const native = sender.kind === 'session' && sameHost && sender.account === target.account;
  return { frame: frame({ msgId, content, from }), msgId, fromName: sanitizeName(fromName, 80), from, fromMode, hint, native };
}

module.exports = { sanitizeName, permissionClass, wrapper, frame, senderIdentity, build, NAME_MAX };
