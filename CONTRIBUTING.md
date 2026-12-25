# Contributing

Issues and pull requests are welcome.

## Working on it

There is nothing to install or build: the command uses Node's own modules only, and that should
stay so.

```bash
node agents.js help     # run it from the checkout
npm test                # the whole suite, about a second
node --test test/json.test.js
```

The tests replace `claude`, `ssh`, `systemctl` and the home folder, so they never touch your own
sessions. Keep it that way: build on `test/helpers.js`, which makes a temporary home for each
test. One test reads the installed Claude Code binary, to check that the message format
`agents send` writes is still the one it parses, and is skipped where there is none.

## What to keep in mind

- `lib/host.js` runs on other machines from stdin, so it may use nothing but Node's own modules.
- The JSON output is an interface. Adding a key is fine: add it to the README and to
  `test/json.test.js`. Removing or renaming one, or changing what it means, raises `schema`.
- `agents` never accepts a trust question, a permission prompt or a login for the person, and
  never passes a message off as the person's own words. Changes that would do so are not merged.
- Check a new use of the `claude` command against its current documentation, and raise
  `MIN_CLAUDE` in `lib/host.js` when it needs a newer version.
- Comments say why, not what. Exported functions have a JSDoc block.
- Never put real transcripts, session ids, host names or account names in a test.

Commit messages use the conventional prefixes (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
