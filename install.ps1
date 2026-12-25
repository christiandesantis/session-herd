# Install the agents command from GitHub with npm, for Windows. Run it again to update.
#   SESSION_HERD_REPO  the GitHub repository, as owner/name
#   SESSION_HERD_REF   a tag, branch or commit (default: the main branch)
& {
    $ErrorActionPreference = 'Stop'
    $repo = if ($env:SESSION_HERD_REPO) { $env:SESSION_HERD_REPO } else { 'christiandesantis/session-herd' }
    $ref = if ($env:SESSION_HERD_REF) { $env:SESSION_HERD_REF } else { 'main' }

    # throw, not exit: this runs inside the caller's own shell.
    foreach ($name in 'node', 'npm') {
        if (-not (Get-Command $name -ErrorAction SilentlyContinue)) { throw "session-herd: $name is needed, version 20 of Node or later: https://nodejs.org" }
    }
    $version = node --version
    if ([int]($version -replace '^v(\d+).*', '$1') -lt 20) { throw "session-herd: Node 20 or later is needed, this is $version" }

    # npm.cmd, because npm.ps1 needs an execution policy that allows scripts. The archive, because
    # npm needs git for a github: address.
    npm.cmd install --global "https://github.com/$repo/archive/$ref.tar.gz"
    if ($LASTEXITCODE -ne 0) { throw 'session-herd: npm could not install it' }

    $prefix = npm.cmd prefix --global
    Write-Host "installed $(& "$prefix\agents.cmd" version) as $prefix\agents.cmd"
    if (($env:Path -split ';').TrimEnd('\') -notcontains $prefix.TrimEnd('\')) { Write-Host "add $prefix to your PATH to run it as agents" }
    if (-not (Get-Command claude -ErrorAction SilentlyContinue)) { Write-Host 'Claude Code is not on your PATH yet: https://code.claude.com/docs/en/setup' }
}
