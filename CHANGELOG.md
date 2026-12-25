# Changelog

Versions follow semantic versioning. The JSON output has its own number, `schema`: see "JSON
output" in the README for what may change without raising it.

## 0.2.0

- Windows: every command works but `service install`, which is refused. It is tested in CI only,
  there also with the real Claude Code but no account; the README says what has never been tried.
- `install.ps1` installs it from PowerShell.
- `agents wake` waits until a session has its conversation back before it says whether it is the
  same one.

## 0.1.0

First public version.

- List, start, open, read, search, message, stop, park, finish and wake Claude Code background
  sessions, on Linux and macOS.
- `agents watch` prints one JSON line for each change to a session.
- `agents trust` opens Claude Code's own trust question in your terminal.
- JSON output with `schema: 1` on every command.
- Optional extra Claude accounts, and other machines over ssh, in one config file.
- `agents service install` for systemd, to bring sessions back after a reboot.
