$ErrorActionPreference = 'Stop'
$src = Split-Path -Parent $MyInvocation.MyCommand.Path
$dest = Join-Path $env:USERPROFILE '.claude\skills\flag-judge'

if ((Resolve-Path $src).Path -ne $dest) {
  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  Copy-Item -Path (Join-Path $src '*') -Destination $dest -Recurse -Force
}

node (Join-Path $dest 'scripts\fj.mjs') install
node (Join-Path $dest 'scripts\fj.mjs') doctor
