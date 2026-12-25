'use strict';

/**
 * The JSON that `--json` and `agents watch` print: a documented interface other programs build
 * on (README, "JSON output"). Every key is picked here by name, so nothing the modules hand
 * each other becomes part of it by accident. Within one SCHEMA keys are only ever added;
 * removing one, renaming one or changing what it means takes a new number. test/json.test.js
 * pins every shape.
 */

const SCHEMA = 1;
const PREVIEW_MAX = 1000; // characters of a last message that ls and watch carry

const JOB = ['state', 'tempo', 'detail', 'needs', 'suggestedReply', 'intent', 'updatedAt', 'result'];
const SLEEP = ['claim', 'since', 'cause', 'state', 'needs'];
const MARK = ['mark', 'at', 'handoff', 'note', 'wokenAt'];

/** The named keys of an object, null where it has none; null for no object. */
function pick(o, keys) {
  return o ? Object.fromEntries(keys.map((k) => [k, o[k] === undefined ? null : o[k]])) : null;
}

/**
 * What a session is doing, in one word: `asleep` without a process, `waiting` when it needs a
 * person, `working` in a turn or between steps of work it drives itself, else `idle`.
 * @returns {'working'|'waiting'|'idle'|'asleep'}
 */
function activityOf(s) {
  if (!s.running) return 'asleep';
  if (s.status === 'waiting') return 'waiting';
  if (s.status === 'busy') return 'working';
  if (s.state === 'blocked') return 'waiting';
  return s.state === 'working' ? 'working' : 'idle';
}

function subagentOf(a, sessionId) {
  return {
    id: a.id, parent: a.parent || sessionId, parentKind: a.parent ? 'subagent' : 'session', type: a.type, description: a.description, model: a.model,
    state: a.running ? 'running' : 'finished', startedAt: a.startedAt, updatedAt: a.updatedAt,
  };
}

function markOf(m) {
  return m ? { ...pick(m, MARK), auto: m.auto === true } : null;
}

/**
 * A session as every command prints it. `lastMessage` and `subagents` are null where the
 * command did not look for them.
 * @param {string} host the name of the host it is on
 * @param {object} s a row from lib/host.js
 */
function sessionOf(host, s) {
  const text = s.lastMessage && s.lastMessage.text;
  return {
    host,
    ...pick(s, ['account', 'id', 'sessionId', 'name', 'kind']),
    activity: activityOf(s),
    ...pick(s, ['running', 'pid', 'status', 'state', 'waitingFor', 'needs', 'cwd', 'startedAt']),
    rc: Boolean(s.rc),
    link: s.link || null,
    class: s.class || null,
    heldElsewhere: Boolean(s.heldElsewhere),
    job: pick(s.job, JOB),
    sleep: s.sleep ? { ...pick(s.sleep, SLEEP), mark: markOf(s.sleep.mark) } : null,
    lastMessage: text ? { at: s.lastMessage.at, text: text.slice(0, PREVIEW_MAX), truncated: text.length > PREVIEW_MAX } : null,
    subagents: s.subagents ? s.subagents.map((a) => subagentOf(a, s.sessionId)) : null,
  };
}

/** A successful answer. */
function answer(body) {
  return { schema: SCHEMA, ok: true, ...body };
}

/** A failed one. */
function failure(e) {
  return { schema: SCHEMA, ok: false, error: e.message, code: e.code || 'failed', exit: e.exit || 1 };
}

/** An answer about one session: where it is, the session itself, and the command's own keys. */
function about(r, body) {
  return answer({ host: r.host, hostFlag: r.hostFlag || '', session: sessionOf(r.host, r.session), ...body });
}

function listJson(here, hosts, arranged, now) {
  return answer({
    at: new Date(now).toISOString(),
    here,
    hosts: hosts.map((h) => ({
      host: h.host,
      reachable: h.ok || h.code !== 'unreachable',
      error: h.ok ? null : h.error,
      roots: h.ok ? h.result.roots.map((r) => pick(r, ['account', 'dir'])) : [],
      errors: h.ok ? (h.result.errors || []).map((e) => pick(e, ['account', 'error'])) : [],
    })),
    sessions: arranged.rows.map((s) => sessionOf(s.host, s)),
    unfinished: arranged.unfinished,
    hiddenDone: arranged.hiddenDone,
  });
}

function summaryJson(r) {
  return about(r, {
    ...pick(r, ['name', 'title']),
    job: pick(r.job, JOB),
    ...pick(r, ['intent', 'intentFrom', 'turns']),
    prompts: r.prompts.map((p) => pick(p, ['turn', 'at', 'text'])),
    lastMessage: pick(r.lastMessage, ['turn', 'at', 'text']),
    subagents: (r.subagents || []).map((a) => subagentOf(a, r.session.sessionId)),
    transcript: r.transcript || null,
  });
}

function searchJson(r) {
  return about(r, { ...pick(r, ['words', 'total', 'offset', 'limit', 'next', 'turns']), matches: r.matches.map((m) => pick(m, ['turn', 'from', 'at', 'part', 'snippet'])) });
}

/** Each item keeps the keys of its type: text and `at` for a reply, name and input for a tool call, error and text for its result. */
function readJson(r) {
  return about(r, { ...pick(r, ['from', 'to', 'total']), turns: r.turns.map((t) => ({ ...pick(t, ['turn', 'from', 'at', 'prompt']), items: t.items })) });
}

function peekJson(r) {
  return about(r, { ...pick(r, ['detail', 'result']), lastMessage: r.lastMessage ? r.lastMessage.text : null, ...pick(r, ['screen', 'where']) });
}

function newJson(r) {
  return about(r, { ...pick(r, ['id', 'name', 'sessionId', 'dir', 'account', 'link']), from: pick(r.from, ['id', 'name', 'handoff']), notes: r.notes || [] });
}

function sendJson(r) {
  return about(r, { account: r.session.account, ...pick(r, ['msgId', 'fromName', 'from', 'fromMode', 'replyHint', 'seen']), notes: r.notes || [] });
}

function stopJson(r) {
  return about(r, pick(r, ['stopped', 'note']));
}

function markJson(r) {
  return about(r, { self: Boolean(r.self), mark: markOf(r.mark), stopped: r.stopped, stopsLater: Boolean(r.stopsLater), note: r.note || null });
}

function wakeJson(r) {
  return about(r, { ...pick(r, ['woken', 'note', 'link', 'oldLink', 'sameLink', 'sessionId', 'sameSession']), notes: r.notes || [] });
}

module.exports = { SCHEMA, PREVIEW_MAX, activityOf, sessionOf, answer, failure, listJson, summaryJson, searchJson, readJson, peekJson, newJson, sendJson, stopJson, markJson, wakeJson };
