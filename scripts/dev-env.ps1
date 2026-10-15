# Prepends the bundled Node/pnpm runtime to PATH for this shell, then runs the
# given pnpm command. DSH's bundled Node is the only Node on this machine, and
# pnpm's dependency postinstall scripts need `node` resolvable by name.
#
# Usage (from the repository root):
#   . .\scripts\dev-env.ps1
#   pnpm install
$nodeBin = "C:\Users\jafskf\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin"
$env:PATH = "$nodeBin;$env:PATH"
Write-Host "node -> $((Get-Command node).Source)" -ForegroundColor DarkGray
