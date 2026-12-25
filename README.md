# session-herd

`agents`, one command for your Claude Code background sessions: see what each one is doing or
waiting for, start new ones, read and message them, put them aside and pick them up again. Every
command also prints JSON, so other programs can build on it.

```
$ agents ls
NAME            ID        STATUS                       KIND         FOLDER
payments        1c9e04ab  asleep 3h, waiting for you   background   ~/code/shop
fix-flaky-test  77b0d2f1  asleep 1d, says finished     background   ~/code/shop
docs-rewrite    e2a4c610  busy, working                background   ~/code/docs

2 possibly unfinished, listed first: agents wake <name> wakes one; agents park or agents done marks it
```

This is an independent project. It is not affiliated with, endorsed by or supported by Anthropic.
Claude and Claude Code are Anthropic's; this command drives the `claude` program you installed,
with your own login, and contains none of it.

## Install

You need Node 20 or later, and Claude Code 2.1.299 or later, signed in. Linux, macOS, or Windows 10
1809 or later (see [Windows](#windows) for what has been tried there).

```bash
npm install -g github:christiandesantis/session-herd
```

or, which also works when npm's global folder belongs to root (it then installs into `~/.local`):

```bash
curl -fsSL https://raw.githubusercontent.com/christiandesantis/session-herd/main/install.sh | sh
```

On Windows, in PowerShell (this one does not need git):

```powershell
irm https://raw.githubusercontent.com/christiandesantis/session-herd/main/install.ps1 | iex
```

Run any of them again to update. `npm uninstall -g session-herd` removes it; if you installed the
systemd units, run `agents service uninstall` first.

To let Claude Code use the command itself, copy the skill:

```bash
mkdir -p ~/.claude/skills
cp -r "$(npm root -g)/session-herd/skills/background-sessions" ~/.claude/skills/
```

After the install script chose `~/.local`, the first part is `~/.local/lib/node_modules`. In
PowerShell:

```powershell
New-Item -ItemType Directory -Force "$HOME\.claude\skills" | Out-Null
Copy-Item -Recurse -Force "$(npm root -g)\session-herd\skills\background-sessions" "$HOME\.claude\skills"
```

## Quick start

There is nothing to configure.

```bash
cd ~/code/shop
agents new "Find out why the checkout test is flaky and fix it" --name flaky
agents ls                      # what every session is doing
agents summary flaky           # what it did, needs, and last said
agents send flaky "the staging database is back"
agents open flaky              # carry on yourself; Ctrl+Z leaves it running
agents done flaky              # stop it and take it off the list
```

The first session in a folder is refused until you have trusted that folder: run `agents trust`
there and answer Claude Code's question.

## Commands

A session is named by its name, part of its name, or its id. A name that means two sessions is
refused with both listed.

| Command | What it does |
|---|---|
| `agents` | Opens Claude Code's own agent view |
| `agents ls` | Every session, on every account and host. Sleeping ones that may have work left come first; ones marked done show with `--all`. `--unfinished` lists only the first kind |
| `agents watch` | One JSON line for each change, until you stop it. See [Following changes](#following-changes) |
| `agents new [prompt]` | Starts a background session in this folder. `--path DIR` or `--project NAME` starts it elsewhere; also `--name`, `--worktree`, `--model`, `--effort`, `--remote-control`. A prompt that starts with a dash goes after `--` |
| `agents new --from NAME [prompt]` | A fresh session in the folder of a parked one, told to read its handoff first |
| `agents trust` | Opens Claude Code in a folder it does not trust yet, so you can answer its question. Takes `--path` or `--project`. It never answers for you |
| `agents open [name]` | Attaches in this terminal, waking a sleeping session. Without a name you pick from a list. `--print` prints the command instead |
| `agents summary NAME` | State, what it needs, what it was asked, your last prompts (`--prompts N`), running subagents, last message. `--full` cuts nothing |
| `agents search NAME words...` | The turns that hold every word, newest first. `--limit`, `--offset`, `--tools` to search tool calls too |
| `agents read NAME --turns A-B` | Those turns, as text. `12`, `10-14` or `40-`. `--tools` adds tool calls and results |
| `agents peek NAME` | State, last message and the tail of its screen. `--lines N`, `--full` |
| `agents send NAME message...` | Messages a running session. `-` reads the message from stdin; `--verify` waits up to 10 seconds for it to show up in the conversation |
| `agents stop NAME` | Stops a session. Its conversation is kept |
| `agents park NAME` | Marks it as having work left for later, and stops it. `--note TEXT`, `--handoff FILE` |
| `agents done NAME` | Marks it done and stops it |
| `agents wake NAME` | Restarts a sleeping session without attaching |
| `agents service install` | Brings sessions back after a reboot (Linux with systemd). Also `uninstall` and `status` |
| `agents snapshot`, `agents boot` | What that service runs |
| `agents version`, `agents help` | |

Every command takes `--json`, `--account NAME` and `--host NAME`. `park`, `done` and
`service install` take `--dry-run`. Inside a session, `park` and `done` take `--self`: the session
stops itself once its reply has finished.

A **turn** is a message that came into the conversation from outside (your prompt, another
session's message, a notification, a slash command) and everything up to the next one. Turns count
from 1.

### Why sessions sleep

Claude Code ends the process of a background session that has been idle for an hour or more. The
conversation is kept, but the list does not say whether the work was finished. `agents ls` does,
as far as Claude Code's own log tells: `says finished`, `waiting for you`, `stuck`, `interrupted`,
`stopped by hand`. Such a session stays at the top until you wake it, park it or mark it done.

### Messages

`agents send` arrives marked as coming from another session, never as your own words, and the
receiving session decides what to do with it. It may hold the message for approval, for one when it
runs with permission prompts bypassed. To speak as yourself, `agents open` the session.

### After a reboot

```bash
agents service install
```

writes three systemd user units: a timer that records every 5 minutes which sessions run, and a
service that restarts, at the next boot, the ones the reboot stopped. Sessions you stopped, parked
or marked done stay as they are. Without `loginctl enable-linger` your user services start when you
log in rather than at boot; the command tells you. Run it again after moving Node or this package.

On macOS and Windows `agents service install` is refused. Have your own scheduler run `agents boot`
at login and `agents snapshot` every 5 minutes.

## Configuration

Optional, and everything in it is off by default. The file is
`~/.config/session-herd/config.json`, on Windows `%APPDATA%\session-herd\config.json` (or under
`XDG_CONFIG_HOME`, or wherever `AGENTS_CONFIG` points). Write Windows paths with `/`, or with each
`\` doubled.

```json
{
  "remoteControl": true,
  "projectsRoot": "~/code",
  "accounts": [
    { "name": "work", "configDir": "~/.claude-work", "folders": ["~/client"] }
  ],
  "hosts": [
    { "name": "devbox", "ssh": "me@devbox.example", "flag": "d" }
  ],
  "autoDoneAfterDays": 30
}
```

| Key | Default | What it does |
|---|---|---|
| `remoteControl` | `false` | Starts every session with Claude Code's Remote Control, so you can reach it from the Claude apps. It needs a claude.ai subscription login. `new --no-remote-control` leaves it out once |
| `projectsRoot` | your home folder | Where `--project NAME` looks: a git checkout `NAME` in it, or a folder `NAME` one level further down |
| `accounts` | none | More Claude Code config folders, each signed in to its own account (`CLAUDE_CONFIG_DIR=~/.claude-work claude auth login`). Sessions in an account's `folders` start on it; `--account` overrides that. Your usual one is `default` |
| `hosts` | none | Other machines, over ssh. `ssh` is the destination (default: the name), `flag` a letter so `-d` means `--host devbox`, `hostnames` what the machine calls itself when that is not its name |
| `autoDoneAfterDays` | off | `agents snapshot` marks sessions done that have slept this many days, never a parked one |

Another host needs Linux or macOS, Node, a signed-in Claude Code, and ssh that logs in without a
password prompt. It does not need this package, and it reads its own config file for its accounts.
Commands ask every host at once; one that does not answer is listed as unreachable and fails
nothing. A Windows machine can ask other hosts, but cannot be one of them.

Environment: `AGENTS_CONFIG`, `AGENTS_STATE_DIR` (default `~/.local/state/session-herd`, on Windows
`%LOCALAPPDATA%\session-herd`), `AGENTS_CLAUDE_BIN` (the `claude` to run), `AGENTS_HOST` (this
machine's name).

## JSON output

With `--json` a command prints one object on one line. This is an interface you can build on:
`schema` is 1, and within a schema keys are only added. Ignore keys you do not know. A key that is
removed, renamed or given another meaning raises the number.

```json
{ "schema": 1, "ok": true }
{ "schema": 1, "ok": false, "error": "refused: ...", "code": "untrusted", "exit": 4 }
```

| Exit | `code` | Meaning |
|---|---|---|
| 0 | | it worked |
| 1 | `failed` | it did not |
| 2 | `usage`, `ambiguous`, `config` | the command line, a name that means several sessions, or the config file |
| 3 | `unreachable` | the host did not answer |
| 4 | `refused`, `untrusted` | not allowed; `untrusted` is a folder a person has to trust first, with `agents trust` |
| 5 | `not-found` | no such session, folder or project |
| 6 | `claude-missing`, `claude-old`, `claude-login` | Claude Code is not installed, too old, or not signed in |

### A session

| Key | |
|---|---|
| `host`, `account` | where it is |
| `id` | the short id commands take; null for a session open in a terminal |
| `sessionId`, `name` | the conversation's id, and its name |
| `kind` | `background` or `interactive` (open in a terminal) |
| `activity` | `working`, `waiting` (it needs a person), `idle` or `asleep` (no process) |
| `needs` | what it needs from a person, in words, or null |
| `running`, `pid` | whether it has a process, and which |
| `status`, `state`, `waitingFor` | as `claude agents --json` reports them |
| `cwd`, `startedAt` | its folder, and when it started, in Unix milliseconds |
| `rc`, `link` | whether Remote Control is connected, and its claude.ai address |
| `job` | null, or `state`, `tempo`, `detail` (its one-line status), `needs`, `suggestedReply`, `intent` (what it was asked), `updatedAt`, `result` |
| `class` | `running`, `parked`, `done`, `asleep-says-finished`, `asleep-waiting-for-you`, `asleep-stuck`, `interrupted`, `stopped-by-hand` or `asleep-other`; null for an interactive one |
| `sleep` | null unless asleep: `claim` (the class in words), `since`, `cause`, `state`, `needs`, and `mark`: null, or `mark` (`parked` or `done`), `at`, `handoff`, `note`, `wokenAt`, `auto` |
| `heldElsewhere` | its background process has ended, but the conversation is open in a terminal |
| `lastMessage` | null unless asked for: `at`, `text` (at most 1000 characters), `truncated` |
| `subagents` | null unless asked for: a list of `id`, `parent`, `parentKind` (`session` or `subagent`), `type`, `description`, `model`, `state` (`running` or `finished`), `startedAt`, `updatedAt` |

Times are ISO 8601 except `startedAt` of a session.

### What each command prints

After `schema` and `ok`. "About" is `host`, `hostFlag` (what to add to a command to reach that
host) and `session`.

| Command | Keys |
|---|---|
| `ls` | `at`, `here`, `hosts` (`host`, `reachable`, `error`, `roots`, `errors`), `sessions`, `unfinished`, `hiddenDone`. `--last-message` and `--subagents` fill those keys of each session, subagents only for running ones |
| `new` | about, `id`, `name`, `sessionId`, `dir`, `account`, `link`, `from` (null, or `id`, `name`, `handoff`), `notes` |
| `summary` | about, `name`, `title`, `job`, `intent`, `intentFrom`, `turns`, `prompts` (`turn`, `at`, `text`), `lastMessage` (`turn`, `at`, `text`, whole), `subagents`, `transcript` |
| `read` | about, `from`, `to`, `total`, `turns` (`turn`, `from`, `at`, `prompt`, `items`). An item has a `type`: `text` (with `at`), `output`, `meta` or `result` (with `error`), each with `text`; or `tool` with `name` and `input` |
| `search` | about, `words`, `total`, `offset`, `limit`, `next`, `turns`, `matches` (`turn`, `from`, `at`, `part`, `snippet`) |
| `peek` | about, `detail`, `result`, `lastMessage` (text), `screen`, `where` |
| `send` | about, `account`, `msgId`, `fromName`, `from`, `fromMode`, `replyHint`, `seen` (true or false with `--verify`, else null), `notes` |
| `stop` | about, `stopped`, `note` |
| `park`, `done` | about, `self`, `mark`, `stopped`, `stopsLater`, `note` |
| `wake` | about, `woken`, `note`, `link`, `oldLink`, `sameLink`, `sessionId`, `sameSession`, `notes` |
| `open` | `host`, `session`, `argv` |
| `trust` | `host`, `dir`, `account`, `trusted`, `argv` (null when it is trusted already) |
| `version` | `version`, `minimumClaudeCode` |

`stop`, `park`, `done` and `wake` give the session as it is afterwards. `service`, `snapshot`,
`boot` and `--dry-run` also print JSON, but their keys are not part of the interface.

### Following changes

`agents watch` keeps running and prints one object per line:

```json
{"schema":1,"at":"2026-11-30T20:00:00.000Z","event":"added","session":{}}
{"schema":1,"at":"2026-11-30T20:00:00.100Z","event":"ready"}
{"schema":1,"at":"2026-11-30T20:00:04.100Z","event":"changed","session":{}}
{"schema":1,"at":"2026-11-30T20:01:10.100Z","event":"removed","session":{}}
{"schema":1,"at":"2026-11-30T20:02:00.100Z","event":"host","host":"devbox","reachable":false,"error":"..."}
```

Every session comes first as `added`, then `ready` once each host has answered, then only what
changes. `session` is the whole session, as above. A host that stops answering keeps its sessions
and gives one `host` line. `--last-message` and `--subagents` add those, and count as changes. It
looks every 2 seconds here and every 10 on other hosts, or every `--interval` seconds. It sees
states, not every step in between: a turn shorter than the interval can pass unseen.

### Attaching from another program

A background session is attached to by running a program in a terminal you provide, such as a
pseudo-terminal behind xterm.js. `agents open NAME --json` gives it as `argv`, on this host or over
ssh; run it with those arguments as they are. Attaching wakes a sleeping session. Closing the
terminal, or Ctrl+Z in it, leaves the session running. `agents trust --json` gives `argv` in the
same way; run it in `dir`. On Windows it starts with Node and a small script of this
package, which sets the account and runs `claude.exe`; it is all full paths, so no shell is needed.

## Windows

Every command works as described above, but for these:

- `agents service install` is refused, with the code `refused`.
- A Windows machine cannot be one of the `hosts`.
- From another program, run `node` with the path of `agents.js`, which is in `session-herd` in the
  folder `npm root -g` prints, and not `agents.cmd`: that one goes through `cmd.exe`, which reads
  `%`, `&` and quotes in a prompt as its own. Typed at a prompt, `cmd` and Windows PowerShell 5.1
  can lose double quotes inside an argument.
- When PowerShell says that running scripts is disabled, type `agents.cmd`, or allow them with
  `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.
- `--print` gives a line for PowerShell. Paths can be written with `\` or `/`, in any case.
- Claude Code is found on `PATH`, or where its installer, npm or WinGet puts it. A `claude.cmd` that
  is not npm's, pnpm's or yarn's is refused, because running it through `cmd.exe` would let a prompt
  be read as commands: set `AGENTS_CLAUDE_BIN` to `claude.exe`.

There was no Windows computer to develop this on. What has been tried:

| | |
|---|---|
| In CI, on Windows Server 2025, with the real Claude Code 2.1.358 from npm and from its installer, and a stand-in for its API | not signed in, `ls`, `new`, `summary`, `search`, `read`, `peek`, `send` from a terminal and from inside a session, `stop`, `park`, `done`, `done --self`, `wake`, `snapshot`, `boot` after every process was killed, a second account from the config file, and the `argv` of `open` and `trust` in a pseudo-terminal |
| In CI, with a fake Claude Code, on Node 20, 22 and 24 | the test suite, `watch`, `open --print` in PowerShell, state files another program holds open |
| In CI | `install.ps1`, in Windows PowerShell 5.1 and in PowerShell 7 |
| Never | a signed-in account, a real answer from Claude, Remote Control, `agents` and `agents open` typed at a keyboard, ssh from Windows to another host, a restart of Windows, Windows 10 and 11, Windows on Arm |

## Limitations

- It follows Claude Code, whose background sessions are a research preview. Some details come from
  files Claude Code does not document as an interface; [DESIGN.md](DESIGN.md) lists them. If one
  changes, that detail goes missing until this is updated.
- It was developed and used on Linux. macOS is covered only by the test suite in GitHub Actions, and
  Windows as [described above](#windows). WSL 2 should behave as Linux, but has not been tried.
- It cannot answer a permission prompt, a trust question or a login for you. Attach for that.
- A session open in a terminal can be listed, read and messaged, but not stopped or attached to.
- `watch` compares lists; Claude Code offers no event stream to subscribe to.
- Subagents are listed with their parent, type and state, but not what they need or last said. One
  started by an old Claude Code version that ended without a record can show as running until its
  session restarts.
- Which session started another background session is not recorded by Claude Code, so a session has
  no parent, only subagents do.
- `peek` shows a rough tail of the screen, not a picture of it.
- Bringing sessions back after a reboot is tested piece by piece, not through a reboot of this
  version.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). MIT licence.
