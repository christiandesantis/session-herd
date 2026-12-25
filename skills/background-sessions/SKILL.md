---
name: background-sessions
description: Start, list, read, message, park and stop Claude Code background sessions with the `agents` command. Use when work deserves its own long-lived session instead of a subagent, when asked what other sessions are doing or need, to read another session's conversation without loading all of it, or to hand work over between sessions.
---

# Background sessions with `agents`

A session started here is a real Claude Code background session. It outlives you, shows in
`claude agents`, and the user can open it and carry on.

**Session or subagent?** A subagent reports back to you and disappears. Start a session when the
work is long, needs its own follow-up, or is something the user will want to steer.

```bash
agents ls                                       # every session, possibly unfinished first
agents new "Read docs/spec.md and start on it" --name payments      # here; --path DIR elsewhere
agents summary payments                         # what it does, needs, was asked; last message
agents search payments deploy key               # turns that hold every word, newest first
agents read payments --turns 40-42              # just those turns
agents send payments "the key is in place"      # a message, marked as from another session
agents stop payments                            # its conversation is kept
agents wake payments                            # restart a sleeping one
```

`agents help` lists everything. Every command takes `--json`.

## Rules

- Stop, park, finish, wake or message only sessions you started or the user named.
- Never trust a folder for the user. When `new` is refused as untrusted, ask them to run the
  `agents trust` command it prints.
- `agents open` and `agents trust` need the user's own terminal. Give them the command.
- Put a long brief in a file and point the prompt at it. Give every session a `--name`: that is
  its address.
- Look with `summary` first, then `search` or `read` the turns you need. Do not read a whole
  conversation.
- For a session on your own account and machine, your SendMessage tool does what `agents send`
  does.

## Handing over

To leave work for later from inside a background session:

1. `agents park --self --dry-run` prints a suggested path for a handoff file.
2. Write the handoff there, or where the project keeps such notes: where the work got to (paths,
   branches, commits), what is next in order, what it needs from the user, and anything a newcomer
   would trip over. Write for someone who never saw this conversation.
3. `agents park --self --handoff <path> --note "<one line>"`. The session stops a few seconds
   after your reply has finished, so reply briefly and do no more work.

`agents new --from <name>` starts a fresh session from that handoff. When the work is finished
instead, use `agents done --self`.
