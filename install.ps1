$ErrorActionPreference = 'Stop'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host 'flag-judge: Node.js 18+ is required (https://nodejs.org).' -ForegroundColor Red
  exit 1
}

$src = Split-Path -Parent $MyInvocation.MyCommand.Path
$claudeDir = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.claude' }
$dest = Join-Path $claudeDir 'skills\flag-judge'

if ((Resolve-Path $src).Path -ne $dest) {
  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  # Everything except .git and the README images.
  foreach ($item in 'SKILL.md', 'LICENSE', 'NOTICE', 'README.md', 'package.json', 'references', 'scripts', 'tests') {
    Copy-Item -Path (Join-Path $src $item) -Destination $dest -Recurse -Force
  }
}

$cli = Join-Path $dest 'scripts\fj.mjs'
node $cli install
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node $cli doctor
exit $LASTEXITCODE
