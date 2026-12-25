# Design

What the command is built on, and which parts of that are Claude Code's documented interface. The
behaviour below was measured on Linux with Claude Code 2.1.332 to 2.1.358, and on Windows with
2.1.358.

## Shape

- `agents.js` parses the command line, picks hosts and prints.
- `lib/host.js` does everything on one host. It uses Node's own modules and no other file, so
  `lib/fleet.js` runs it on another host by piping it to `node -` over ssh, with the request as
  one base64 argument. The other host needs Node and Claude Code, not this package, and reads its
  own config file.
- `lib/json.js` picks every key of the JSON output by name. `lib/view.js` is the text output.
- `lib/run.js` starts `claude` on an account in the terminal it is given, on Windows only.
- `lib/watch.js` compares one list with the next. `lib/send.js` builds messages.
  `lib/service.js` writes the systemd units.

## What it relies on

| What | Used for | Documented |
|---|---|---|
| `claude --bg`, `attach`, `logs`, `stop`, `respawn` | everything that acts | yes |
| `claude agents --json --all` | the list, each session's state | yes |
| `claude --version`, `claude auth status` | the checks before anything else | yes |
| `CLAUDE_CONFIG_DIR` | extra accounts, each with its own sessions | yes |
| `CLAUDE_CODE_SESSION_ID` | `park --self` and `done --self` | yes |
| the inbox socket and its `CLAUDE_CODE_MESSAGING_SOCKET` | `send` | the socket is, the line written to it is not |
| `sessions/<pid>.<hash>.key` | `send` on Windows | that there is a key is, the file is not |
| `sessions/<pid>.json` | the socket path, Remote Control link and job of a running session | no |
| `jobs/<id>/state.json` | detail, needs, suggested reply | the file is, its keys are not a stable interface |
| `daemon.log` | why a session went to sleep | the file is, its lines are not |
| `projects/**/<session>.jsonl` and `subagents/` | summary, search, read, last message, subagents | the place is, the format is not |
| `projects[...].hasTrustDialogAccepted` in `.claude.json` | a clear refusal before starting in an untrusted folder; only ever read | no |

An undocumented part that is missing or changed costs the detail it gives, not the command: a
session with no log line shows as asleep with `no record`, for example.

The oldest version accepted is 2.1.299:

| Since | What |
|---|---|
| 2.1.169 | `claude agents --json --all` with `id` and `state` |
| 2.1.224 | sessions can message each other |
| 2.1.281 | `claude --bg` checks trust first, and fails clearly without a terminal |
| 2.1.299 | `--bg` is read as the flag only before a bare `--`, so a prompt can never be taken for it |

## Asleep, and why

Claude Code ends the process of a background session that has been idle and unattached for an
hour or more; the conversation stays. It does this whether or not the work is finished, so the
list alone does not say which sleeping sessions still matter. The supervisor's log does:

| What ended it | In `daemon.log` | Class |
|---|---|---|
| put to sleep after finishing | `bg retire <id>: settled` with state `done` | `asleep-says-finished` |
| put to sleep on a question | `bg retire <id>: idle-prompt`, or state `blocked` | `asleep-waiting-for-you` |
| put to sleep mid-work, long idle | `bg retire <id>: abandoned-stale` | `asleep-stuck` |
| the supervisor shut down (a reboot) | `shutting down (cause=...)`, then `bg settled <id> (killed)` | `interrupted` |
| the supervisor died with it | nothing after `bg claimed <id>` | `interrupted` |
| `claude stop` | `bg settled <id> (killed)` with no shutdown before it | `stopped-by-hand` |
| anything else, or a log that no longer reaches back | | `asleep-other` |

`agents snapshot` keeps each session's last event in the state folder, so the answer outlives the
log. `park` and `done` marks are files there too, one per session; nothing is written into Claude
Code's own folder. A mark stops counting when the session starts again.

## After a reboot

`agents boot` respawns the sessions the last snapshot saw running, and any the dead supervisor
still had on its roster, except those stopped by hand, parked, done, removed or put to sleep. It
decides for all of them before the first respawn, because a respawn starts a supervisor. Under
systemd each respawn runs in a scope of its own: the supervisor it starts would otherwise be
killed with the unit. It waits up to 90 seconds for the network. `snapshot` leaves the list alone
until `boot` has run since the machine started.

`claude respawn --all` is no substitute: it restarts the sessions that are running.

## Messages

`agents send` writes one JSON line to the inbox socket the receiver's registry entry names: a user
message whose text is wrapped in `<cross-session-message ...>`, as Claude's own SendMessage tool
writes it. The receiver treats it as another session's message, with less authority than its
user's words, and applies its own `crossSessionInbound` setting. Inside a session, the sender's
name, socket and permission class are that session's; from a terminal or another program there is
no reply address, and the message says so.

There is no way to make a message count as the person's own words, on purpose: any program on the
machine could use it to pose as them.

On Windows the socket is a named pipe, which any user of the machine can connect to. Claude Code
therefore drops a connection whose first line is not `{"type":"auth","token":"..."}` with a key only
its own user can read. There are two such keys. The one for other sessions is in
`sessions/<pid>.<sha256 of the pipe name in lower case>.key`, as `peerToken`, and is the one used
here: a session that bypasses permission prompts still holds the message for a person. The other is
the session's own `CLAUDE_CODE_MESSAGING_TOKEN`; a message sent with it counts as coming from the
session itself and is not held, so `agents` never uses it.

`test/send-format.test.js` looks for the parser in the installed Claude Code and fails when it is
gone.

## Windows

- A process is a live session when its pid is and `tasklist` gives its program as `claude.exe`.
- Node refuses to run a `.cmd`, and running one through `cmd.exe` would need every prompt escaped
  for it, which cannot always be done. The shim npm, pnpm and yarn write names one `.exe`; that is
  read from it and run directly.
- `tasklist`, `ssh` and `claude` are run by their full paths, because Windows looks for a bare name
  in the current folder first.
- Claude Code writes trusted folders with `/`, and the case of a path means nothing.
- Replacing a file fails while another program has it open, so that is tried again for up to two
  seconds.
- `ci/real-claude.js` runs the real Claude Code in CI, with `ci/stand-in-api.js` as the Anthropic
  API and a made-up token, so there is no account and no credential.
