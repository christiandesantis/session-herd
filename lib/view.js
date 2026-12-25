'use strict';

/** Plain-text output of `agents`: tables and short reports, no colour and no symbols. */

const { UNFINISHED } = require('./host');

const LINGER_NOTE = 'note: your user services start at login, not at boot; to start them at boot run: loginctl enable-linger';

function short(p, home) {
  if (!p) return '';
  return home && (p === home || p.startsWith(`${home}/`) || p.startsWith(`${home}\\`)) ? `~${p.slice(home.length)}` : p;
}

/** A length of time in one unit: minutes under an hour, hours under two days, then days. */
function ago(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  if (m < 60) return `${m}m`;
  if (m < 48 * 60) return `${Math.floor(m / 60)}h`;
  return `${Math.floor(m / 1440)}d`;
}

/** How long a sleeping session has slept, or null when that is not known. */
function slept(s, now) {
  const since = s.sleep && s.sleep.since ? Date.parse(s.sleep.since) : NaN;
  return Number.isFinite(since) ? ago(now - since) : null;
}

/**
 * One status word: what a running session is doing, or, for a background one that is not
 * running, its class: how long it has slept and its own claim, or its mark.
 */
function statusText(s, now = Date.now()) {
  if (s.kind === 'background' && !s.running && s.heldElsewhere) return 'open elsewhere (same conversation)';
  if (s.kind === 'background' && !s.running && s.sleep) {
    const d = slept(s, now);
    if (s.class === 'parked' || s.class === 'done') return `${s.class}${s.sleep.mark && s.sleep.mark.auto ? ' (auto)' : ''}${d ? ` ${d} ago` : ''}`;
    return `asleep${d ? ` ${d}` : ''}, ${s.sleep.claim}`;
  }
  if (s.kind === 'background' && !s.running) return s.state === 'stopped' ? 'stopped' : `stopped (${s.state || 'unknown'})`;
  if (s.status === 'waiting' && s.waitingFor) return `waiting: ${s.waitingFor}`;
  const parts = [s.status, s.kind === 'background' && s.state && s.state !== s.status ? s.state : null].filter(Boolean);
  return parts.join(', ') || '-';
}

function table(rows, headers) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const fmt = (r) => r.map((c, i) => (i === r.length - 1 ? String(c) : String(c).padEnd(widths[i]))).join('  ').replace(/\s+$/, '');
  return [fmt(headers), ...rows.map(fmt)].join('\n');
}

/**
 * The order `ls` shows: the possibly unfinished sessions first (every class of a sleeping
 * background session but parked and done), the most recently asleep first, then the rest as
 * listed. Done sessions are left out unless `all`; with `unfinished` only the first part.
 * @param {object[]} sessions rows with their host
 * @returns {{ rows: object[], unfinished: number, hiddenDone: number }}
 */
function arrange(sessions, { all = false, unfinished = false } = {}) {
  const since = (s) => (s.sleep && Date.parse(s.sleep.since)) || 0;
  const open = sessions.filter((s) => UNFINISHED.has(s.class)).sort((a, b) => since(b) - since(a));
  if (unfinished) return { rows: open, unfinished: open.length, hiddenDone: 0 };
  const rest = sessions.filter((s) => !UNFINISHED.has(s.class) && (all || s.class !== 'done'));
  return { rows: [...open, ...rest], unfinished: open.length, hiddenDone: all ? 0 : sessions.filter((s) => s.class === 'done').length };
}

/** A line per host that did not answer, or answered with a root that failed. */
function hostNotes(hosts) {
  const notes = [];
  for (const h of hosts) {
    if (!h.ok) notes.push(`${h.host}: ${h.code === 'unreachable' ? 'unreachable' : 'failed'} (${h.error})`);
    else for (const e of h.result.errors || []) notes.push(`${h.host}: ${e.account} account: ${e.error}`);
  }
  return notes;
}

/** A table whose HOST and ACCOUNT columns, the first two, show only when there is more than one to tell apart. */
function sessionTable(hosts, rows, headers) {
  const accounts = new Set(hosts.filter((h) => h.ok).flatMap((h) => h.result.roots.map((r) => r.account)));
  const keep = [hosts.length > 1, accounts.size > 1];
  const shown = (r) => r.filter((_, i) => i > 1 || keep[i]);
  return table(rows.map(shown), shown(headers));
}

/**
 * The merged `ls` table: one row per session in the order arrange gives, then what is hidden
 * and a line per host that did not answer.
 * @param {{ host: string, ok: boolean, error?: string, result?: object }[]} hosts
 * @param {{ rows: object[], unfinished: number, hiddenDone: number }} arranged
 */
function listView(hosts, arranged, now = Date.now()) {
  const home = Object.fromEntries(hosts.filter((h) => h.ok).map((h) => [h.host, h.result.home]));
  const rows = arranged.rows.map((s) => [s.host, s.account, s.name || '(unnamed)', s.id || (s.sessionId || '').slice(0, 8), statusText(s, now), s.kind, short(s.cwd, home[s.host])]);
  const lines = [rows.length ? sessionTable(hosts, rows, ['HOST', 'ACCOUNT', 'NAME', 'ID', 'STATUS', 'KIND', 'FOLDER']) : 'no sessions'];
  const tail = [];
  if (arranged.unfinished) tail.push(`${arranged.unfinished} possibly unfinished, listed first: agents wake <name> wakes one; agents park or agents done marks it`);
  if (arranged.hiddenDone) tail.push(`${arranged.hiddenDone} marked done, hidden; --all shows them`);
  const notes = hostNotes(hosts);
  if (tail.length) lines.push('', ...tail);
  if (notes.length) lines.push('', ...notes);
  return lines.join('\n');
}

/** `ls --unfinished`: only the possibly unfinished sessions, with how long each has slept and its claim. */
function unfinishedView(hosts, arranged, now = Date.now()) {
  const home = Object.fromEntries(hosts.filter((h) => h.ok).map((h) => [h.host, h.result.home]));
  const rows = arranged.rows.map((s) => [s.host, s.account, s.name || '(unnamed)', s.id, slept(s, now) || '?', s.sleep.claim, short(s.cwd, home[s.host])]);
  const lines = [rows.length ? sessionTable(hosts, rows, ['HOST', 'ACCOUNT', 'NAME', 'ID', 'ASLEEP', 'CLAIM', 'FOLDER']) : 'no possibly unfinished sessions'];
  const notes = hostNotes(hosts);
  if (notes.length) lines.push('', ...notes);
  return lines.join('\n');
}

/** What `agents park` or `agents done` did. */
function markView(r) {
  const s = r.session;
  const m = r.mark;
  const flag = r.hostFlag ? `${r.hostFlag} ` : '';
  const lines = [`${m.mark === 'parked' ? 'parked' : 'done'}    ${s.name || '(unnamed)'} (${s.id}) on ${r.host}, ${m.account} account`];
  if (m.handoff) lines.push(`handoff  ${m.handoff}`);
  if (m.note) lines.push(`note     ${m.note}`);
  if (r.stopsLater) lines.push('stop     in a few seconds, once this reply has finished');
  else if (r.stopped) lines.push('stop     stopped; its conversation is kept');
  else lines.push(`stop     ${r.note || 'not stopped'}`);
  lines.push(`wake     agents wake ${flag}${s.id}, or agents open ${flag}${s.id}`);
  if (m.mark === 'parked' && m.handoff) lines.push(`carry on agents new --from ${flag}${s.id} starts a fresh session from the handoff`);
  return lines.join('\n');
}

/** What `agents park --dry-run` or `agents done --dry-run` would do, and where a handoff could go. */
function markPlanView(r) {
  const s = r.session;
  return [
    `${s.name || '(unnamed)'} (${s.id}) on ${r.host}, ${r.account} account${r.self ? ', this session' : ''}`,
    `folder   ${s.cwd || ''}`,
    ...(r.handoffPath ? [`handoff  ${r.handoffPath}  (suggested; any path works)`] : []),
    `would    mark it ${r.mark} and stop it${r.self ? ' once this reply has finished' : ''}`,
    '(dry run: nothing done)',
  ].join('\n');
}

/** What `agents wake` did, and whether the link stayed the same. */
function wakeView(r) {
  const s = r.session;
  const lines = [`${r.woken ? 'woken' : 'running'}    ${s.name || '(unnamed)'} (${s.id}) on ${r.host}, ${r.root.account} account${r.woken ? '' : `: ${r.note}`}`];
  if (r.link || r.oldLink) lines.push(`remote   ${r.link || 'not connected yet'}${r.link && r.oldLink ? (r.sameLink ? ' (same link)' : ` (was ${r.oldLink})`) : ''}`);
  lines.push(`open     agents open ${r.hostFlag ? `${r.hostFlag} ` : ''}${s.id}`);
  for (const n of r.notes || []) lines.push(`note     ${n}`);
  return lines.join('\n');
}

function startView(r) {
  const s = r.session;
  const lines = [`started  ${s.name}  (id ${s.id}) on ${r.host}, ${s.account} account`, `folder   ${s.cwd}`];
  if (s.link || r.remoteControl) lines.push(`remote   ${s.link || 'not connected yet'}`);
  lines.push(`open     agents open ${r.hostFlag ? `${r.hostFlag} ` : ''}${s.id}`);
  for (const n of r.notes || []) lines.push(`note     ${n}`);
  return lines.join('\n');
}

function peekView(r, { full = false } = {}) {
  const s = r.session;
  const msg = r.lastMessage && cut(r.lastMessage.text, 1500, full);
  const lines = [
    `${s.name || '(unnamed)'}  ${s.id || s.sessionId}  on ${r.host}, ${s.account} account`,
    `status   ${statusText(s)}${s.kind === 'interactive' ? ' (interactive)' : ''}`,
    `folder   ${s.cwd || ''}`,
    ...(s.link ? [`remote   ${s.link}`] : []),
  ];
  if (r.detail) lines.push(`needs    ${r.detail}`);
  if (r.result) lines.push(`result   ${r.result}`);
  if (msg) lines.push('', 'last message:', msg);
  if (r.screen) lines.push('', 'screen:', r.screen);
  lines.push('', `the conversation: agents summary, search or read ${s.id || s.sessionId}`);
  return lines.join('\n');
}

/** The numbered list `open` picks from: the `ls` columns with a number in front. */
function pickView(rows) {
  const body = rows.map((t, i) => {
    const s = t.session;
    return [String(i + 1), t.host, s.account, s.name || '(unnamed)', s.id || (s.sessionId || '').slice(0, 8), statusText(s), s.kind, short(s.cwd, t.home)];
  });
  return table(body, ['#', 'HOST', 'ACCOUNT', 'NAME', 'ID', 'STATUS', 'KIND', 'FOLDER']);
}

function cut(text, max, full) {
  if (!text) return text;
  return !full && text.length > max ? `${text.slice(0, max)} [cut at ${max} characters; --full for all]` : text;
}

function when(iso) {
  return iso ? String(iso).replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, ' UTC') : '';
}

function indent(text, pad = '  ') {
  return String(text).split('\n').map((l) => (l ? pad + l : l)).join('\n');
}

function summaryView(r, { full = false } = {}) {
  const s = r.session;
  const j = r.job;
  const flag = r.hostFlag ? `${r.hostFlag} ` : '';
  const ref = s.id || s.sessionId;
  const lines = [`${r.name || '(unnamed)'}  ${ref}  on ${r.host}, ${s.account} account`];
  if (r.title && r.title !== r.name) lines.push(`title    ${r.title}`);
  lines.push(`status   ${statusText(s)}${s.kind === 'interactive' ? ' (interactive)' : ''}`);
  if (j) {
    lines.push(`job      ${[j.state, j.tempo && j.tempo !== j.state ? `tempo ${j.tempo}` : null].filter(Boolean).join(', ') || '-'}${j.updatedAt ? `, updated ${when(j.updatedAt)}` : ''}`);
    if (j.detail) lines.push(`detail   ${cut(j.detail, 300, full)}`);
    if (j.needs && j.needs !== j.detail) lines.push(`needs    ${cut(j.needs, 300, full)}`);
    if (j.suggestedReply) lines.push(`reply    ${cut(j.suggestedReply, 300, full)} (suggested)`);
    if (j.result) lines.push(`result   ${cut(j.result, 300, full)}`);
  }
  if (r.intent) lines.push(`asked    ${cut(r.intent.replace(/\s+/g, ' '), 300, full)}${r.intentFrom === 'transcript' ? ' (first prompt)' : ''}`);
  lines.push(`folder   ${s.cwd || ''}`);
  if (!r.transcript) {
    lines.push('', 'no transcript on this host');
    return lines.join('\n');
  }
  const last = r.turns ? `; agents read ${flag}${ref} --turns ${r.turns > 1 ? `${r.turns - 1}-` : ''}${r.turns}` : '';
  lines.push(`turns    ${r.turns}${last}`);
  if (r.prompts.length) {
    lines.push('', 'last prompts:');
    for (const p of r.prompts) lines.push(`  turn ${p.turn}, ${when(p.at)}:`, indent(cut(p.text, 500, full), '    '));
  }
  if (r.subagents && r.subagents.some((a) => a.running)) {
    lines.push('', 'running subagents:');
    for (const a of r.subagents.filter((x) => x.running)) lines.push(`  ${a.type || 'agent'}: ${a.description || a.id}${a.parent ? ` (started by subagent ${a.parent})` : ''}`);
  }
  if (r.lastMessage) lines.push('', `last message (turn ${r.lastMessage.turn}, ${when(r.lastMessage.at)}):`, indent(cut(r.lastMessage.text, 1500, full)));
  return lines.join('\n');
}

function searchView(r) {
  const s = r.session;
  const ref = s.id || s.sessionId;
  const head = `${s.name || '(unnamed)'}  ${ref}  on ${r.host}: ${r.total} of ${r.turns} turns hold ${r.words.map((w) => `"${w}"`).join(' and ')}`;
  if (!r.total) return head;
  const lines = [`${head}; newest first, ${r.offset + 1}-${r.offset + r.matches.length} shown`];
  for (const m of r.matches) lines.push('', `turn ${m.turn} (${m.from}, ${when(m.at)}), in the ${m.part}:`, `  ${m.snippet}`);
  const flag = r.hostFlag ? `${r.hostFlag} ` : '';
  lines.push('', `read one: agents read ${flag}${ref} --turns ${r.matches[0].turn}${r.next !== null ? `; more: --offset ${r.next}` : ''}`);
  return lines.join('\n');
}

function readView(r) {
  const s = r.session;
  const lines = [`${s.name || '(unnamed)'}  ${s.id || s.sessionId}  on ${r.host}: turns ${r.from}-${r.to} of ${r.total}`];
  for (const t of r.turns) {
    lines.push('', `=== turn ${t.turn} (${t.from}, ${when(t.at)})`);
    if (t.prompt) lines.push(indent(t.prompt));
    for (const i of t.items) {
      if (i.type === 'text') lines.push('', '--- assistant', indent(i.text));
      else if (i.type === 'output') lines.push('', '--- output', indent(i.text));
      else if (i.type === 'meta') lines.push('', '--- meta', indent(i.text));
      else if (i.type === 'tool') lines.push('', `--- tool ${i.name}: ${i.input}`);
      else if (i.type === 'result') lines.push(`--- ${i.error ? 'error' : 'result'}`, indent(i.text));
    }
  }
  return lines.join('\n');
}

function bootView(r) {
  if (!r.plan.length) return r.dryRun ? 'nothing to respawn' : 'nothing to respawn (logged)';
  return r.plan.map((p) => `${p.account}  ${p.id}  ${p.name || ''}  ${p.result}`).join('\n');
}

/** One line for a sent message, then its notes. */
function sendView(r) {
  const s = r.session;
  const seen = r.seen === true ? '; seen in its conversation' : r.seen === false ? '; not in its conversation yet (it waits for the turn under way to end, or for approval)' : '';
  const lines = [`delivered to ${s.name || '(unnamed)'} (${s.id || (s.sessionId || '').slice(0, 8)}), ${s.account} account on ${r.host}, msg_id ${r.msgId}${seen}`];
  for (const n of r.notes || []) lines.push(`note: ${n}`);
  return lines.join('\n');
}

/** What `agents service` did, would do, or found. */
function serviceView(r) {
  if (r.action === 'status') {
    const lines = r.units.map((u) => `${u.name.padEnd(30)} ${u.installed ? (u.enabled ? 'on' : 'installed, but not enabled') : 'not installed'}`);
    lines.push(`last snapshot ${r.lastSnapshot ? when(r.lastSnapshot) : 'none yet'}`);
    if (r.linger === false && r.units.some((u) => u.installed)) lines.push(LINGER_NOTE);
    return lines.join('\n');
  }
  if (r.action === 'uninstall') return r.removed.length ? `${r.dryRun ? 'would remove' : 'removed'} ${r.removed.join(', ')} from ${r.dir}` : `nothing installed in ${r.dir}`;
  if (r.dryRun) return `${Object.entries(r.files).map(([name, text]) => `# ${r.dir}/${name}\n${text}`).join('\n')}\n(dry run: nothing written)`;
  const lines = [`installed ${Object.keys(r.files).join(', ')} in ${r.dir}`, 'running sessions are recorded every 5 minutes, and the ones a reboot stops come back at the next boot'];
  if (r.linger === false) lines.push(LINGER_NOTE);
  return lines.join('\n');
}

module.exports = { sendView, arrange, unfinishedView, markView, markPlanView, wakeView, ago, listView, startView, peekView, pickView, summaryView, searchView, readView, bootView, serviceView, statusText };
