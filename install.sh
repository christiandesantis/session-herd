#!/bin/sh
# Install the agents command from GitHub with npm. Run it again to update.
#   SESSION_HERD_REPO  the GitHub repository, as owner/name
#   SESSION_HERD_REF   a tag, branch or commit (default: the main branch)
set -eu

repo="${SESSION_HERD_REPO:-christiandesantis/session-herd}"
ref="${SESSION_HERD_REF:-main}"

fail() {
  echo "session-herd: $1" >&2
  exit 1
}

command -v node >/dev/null 2>&1 || fail "Node 20 or later is needed: https://nodejs.org"
command -v npm >/dev/null 2>&1 || fail "npm is needed; it comes with Node"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || fail "Node 20 or later is needed, this is $(node --version)"

prefix="$(npm prefix --global)"
# npm's own folder often belongs to root; ~/.local needs no sudo.
if [ ! -w "$prefix/lib/node_modules" ] && [ ! -w "$prefix/lib" ]; then
  prefix="$HOME/.local"
fi

npm install --global --prefix "$prefix" "github:$repo#$ref"

echo "installed $("$prefix/bin/agents" version) as $prefix/bin/agents"
case ":$PATH:" in
  *":$prefix/bin:"*) ;;
  *) echo "add $prefix/bin to your PATH to run it as agents" ;;
esac
command -v claude >/dev/null 2>&1 || echo "Claude Code is not on your PATH yet: https://code.claude.com/docs/en/setup"
