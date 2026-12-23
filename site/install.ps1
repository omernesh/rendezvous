# Rendezvous installer for Windows (PowerShell 5.1 and 7+).
#
#   irm https://rendezvous.nesher.co/install.ps1 | iex
#
# Clones (or updates) the reference implementation into ~\.rendezvous\src,
# builds it with npm, and writes `rdv` and `rdv-mcp` shims into npm's global
# prefix (user-writable, already on PATH with a standard Node install). No
# administrator rights needed. Safe to run again: it pulls and rebuilds.
#
# Overrides (environment variables):
#   RDV_REPO     git URL or local path to clone   (default: https://github.com/omernesh/rendezvous)
#   RDV_DIR      where the clone lives            (default: ~\.rendezvous\src)
#   RDV_BIN_DIR  where the shims go               (default: `npm prefix -g`)
#
# Note: rdv keeps profiles in ~\.rendezvous\<profile>, so don't name a profile "src".

& {
  Set-StrictMode -Version 2.0
  $ErrorActionPreference = 'Stop'
  $Marker = 'rendezvous-installer-shim'

  # Thrown only: PowerShell prints it, so printing it here too would show it twice.
  function Fail([string]$msg) { throw "rendezvous install: error: $msg" }
  function Step([string]$msg) { Write-Host "==> $msg" -ForegroundColor Cyan }

  # Run a native command and stop on a non-zero exit code
  # ($ErrorActionPreference does not cover native commands in PowerShell 5.1).
  function Run([string]$exe, [string[]]$argv) {
    $real = Tool $exe
    if ($real) { $exe = $real }
    & $exe @argv
    if ($LASTEXITCODE -ne 0) { Fail "'$exe $($argv -join ' ')' exited with code $LASTEXITCODE" }
  }
  # Resolve a tool to its real executable. Windows PowerShell 5.1 under a Restricted execution policy refuses
  # npm.ps1 (a bare `npm` finds it first, with a misleading message), so ask for npm.cmd / git.exe by name.
  function Tool([string]$name) {
    $file = switch ($name) { 'npm' { 'npm.cmd' } 'git' { 'git.exe' } 'node' { 'node.exe' } default { $name } }
    $c = Get-Command $file -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $c) { $c = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 }
    if ($c) { return $c.Source }
    return $null
  }
  function Need([string]$name) {
    if (Tool $name) { return }
    if ($name -eq 'git') {
      Fail 'git is required but was not found on PATH. Install it with: winget install --id Git.Git -e (or from https://git-scm.com/download/win), open a new terminal, then run this installer again'
    }
    if ($name -eq 'node' -or $name -eq 'npm') {
      Fail "$name is required but was not found on PATH. Install Node.js 20 or newer with: winget install OpenJS.NodeJS.LTS (or from https://nodejs.org), open a new terminal, then run this installer again"
    }
    Fail "$name is required but was not found on PATH"
  }
  # The text of a .cmd file that runs $js with node. cmd reads the file in the console's code page, which has no letters
  # for most languages (issue #174), so a path with other than plain ASCII letters is never written as is: under the
  # user's profile it starts with %USERPROFILE%, which cmd expands correctly; elsewhere the file switches the code
  # page to UTF-8 before the path is read, and back afterwards. A % in a path is written %%.
  function CmdShim([string]$js) {
    $other = '[^\x20-\x7e]'
    $path = $js.Replace('%', '%%')
    $utf8 = $js -match $other
    $base = "$env:USERPROFILE".TrimEnd('\')
    if ($utf8 -and $base -and $js.StartsWith("$base\", [StringComparison]::OrdinalIgnoreCase)) {
      $rest = $js.Substring($base.Length)
      if ($rest -notmatch $other) { $path = '%USERPROFILE%' + $rest.Replace('%', '%%'); $utf8 = $false }
    }
    $lines = @('@echo off', "rem $Marker")
    if ($utf8) {
      $lines += 'setlocal', 'set "RDV_CP="', 'for /f "tokens=2 delims=:." %%c in (''chcp'') do set "RDV_CP=%%c"', 'chcp 65001 >nul'
      $lines += "node `"$path`" %*", 'set "RDV_EXIT=%ERRORLEVEL%"', 'if defined RDV_CP chcp %RDV_CP% >nul', 'exit /b %RDV_EXIT%'
    } else {
      $lines += "node `"$path`" %*"
    }
    return ($lines -join "`r`n") + "`r`n"
  }
  # The same for Git Bash and MSYS shells, which read UTF-8. Single quotes: nothing in the path is expanded.
  function ShShim([string]$js) {
    return "#!/bin/sh`n# $Marker`nexec node '$($js.Replace('\', '/').Replace("'", "'\''"))' `"`$@`"`n"
  }

  # A repo URL in one spelling: no trailing slash or ".git", lowercase scheme and host (the path keeps its case).
  function NormRepo([string]$u) {
    $u = $u.Trim()
    while ($u -match '(/|\.git)$') { $u = $u -replace '(/|\.git)$', '' }
    if ($u -match '^([A-Za-z][A-Za-z0-9+.-]*)://([^/]*)(.*)$') { $u = $Matches[1].ToLower() + '://' + $Matches[2].ToLower() + $Matches[3] }
    return $u
  }

  # --- prerequisites -------------------------------------------------------
  Need 'git'; Need 'node'; Need 'npm'
  $Node = Tool 'node'; $Npm = Tool 'npm'; $Git = Tool 'git'
  $nodeVersion = (& $Node -p 'process.versions.node')
  if ($LASTEXITCODE -ne 0 -or -not $nodeVersion) { Fail 'could not read the Node.js version' }
  $nodeMajor = [int]($nodeVersion.Trim().Split('.')[0])
  if ($nodeMajor -lt 20) { Fail "Node.js 20 or newer is required (found v$nodeVersion). Get it from https://nodejs.org" }

  $Repo = if ($env:RDV_REPO) { $env:RDV_REPO } else { 'https://github.com/omernesh/rendezvous' }
  $Dir  = if ($env:RDV_DIR)  { $env:RDV_DIR }  else { Join-Path $HOME '.rendezvous\src' }
  if ($env:RDV_BIN_DIR) {
    $BinDir = $env:RDV_BIN_DIR
  } else {
    # npm answers in UTF-8. Read in the console's own encoding, a user name with accents or in Hebrew would name another folder.
    $enc = [Console]::OutputEncoding
    try {
      try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }
      $BinDir = (& $Npm prefix -g)
    } finally {
      try { [Console]::OutputEncoding = $enc } catch { }
    }
    if ($LASTEXITCODE -ne 0 -or -not $BinDir) { Fail "could not read npm's global prefix (npm prefix -g)" }
    $BinDir = $BinDir.Trim()
  }
  Step "node v$nodeVersion, $(& $Git --version), npm $(& $Npm --version)"

  # --- clone or update ------------------------------------------------------
  if (Test-Path -LiteralPath (Join-Path $Dir '.git')) {
    $origin = (& $Git -C $Dir remote get-url origin)
    if ($LASTEXITCODE -ne 0) { Fail "$Dir is a git clone without an 'origin' remote" }
    if ((NormRepo "$origin") -ne (NormRepo $Repo) -and $origin.Trim() -ne $Repo) {
      Fail "$Dir is a clone of '$($origin.Trim())', not '$Repo'. Move it away or set RDV_DIR"
    }
    Step "Updating $Dir"
    Run 'git' @('-C', $Dir, 'pull', '--ff-only')
  } elseif (Test-Path -LiteralPath $Dir) {
    Fail "$Dir exists but is not a git clone. Move it away or set RDV_DIR"
  } else {
    Step "Cloning $Repo into $Dir"
    $parent = Split-Path -Parent $Dir
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent | Out-Null }
    Run 'git' @('clone', $Repo, $Dir)
  }

  # --- build ----------------------------------------------------------------
  $Impl = Join-Path $Dir 'impl'
  if (-not (Test-Path -LiteralPath (Join-Path $Impl 'package.json'))) { Fail "$Impl\package.json not found; is $Repo the Rendezvous repo?" }
  Push-Location $Impl
  try {
    Step 'npm ci'
    Run 'npm' @('ci', '--no-audit', '--no-fund')
    Step 'npm run build'
    Run 'npm' @('run', 'build')
  } finally {
    Pop-Location
  }

  $Targets = [ordered]@{
    'rdv'     = Join-Path $Impl 'packages\cli\dist\src\bin.js'
    'rdv-mcp' = Join-Path $Impl 'packages\mcp\dist\src\bin.js'
  }
  foreach ($t in $Targets.Values) {
    if (-not (Test-Path -LiteralPath $t)) { Fail "build finished but $t is missing" }
  }

  # --- shims ----------------------------------------------------------------
  if (-not (Test-Path -LiteralPath $BinDir)) { New-Item -ItemType Directory -Path $BinDir | Out-Null }
  foreach ($name in $Targets.Keys) {
    $js = $Targets[$name]
    $shims = @{
      "$name.cmd" = CmdShim $js
      "$name"     = ShShim $js
    }
    foreach ($file in $shims.Keys) {
      $path = Join-Path $BinDir $file
      if ((Test-Path -LiteralPath $path) -and -not (Select-String -LiteralPath $path -SimpleMatch $Marker -Quiet)) {
        Fail "$path already exists and was not written by this installer. Remove it or set RDV_BIN_DIR"
      }
      [System.IO.File]::WriteAllText($path, $shims[$file], (New-Object System.Text.UTF8Encoding($false)))
    }
  }
  Step "Wrote rdv and rdv-mcp shims to $BinDir"

  # Smoke test through the shim, not the build output. "Continue": under "Stop", Windows PowerShell 5.1 takes any
  # line on stderr, such as a warning from Node, for a failure. The exit code decides.
  $ErrorActionPreference = 'Continue'
  $out = (& (Join-Path $BinDir 'rdv.cmd') --help 2>&1 | Out-String)
  $ErrorActionPreference = 'Stop'
  if ($LASTEXITCODE -ne 0) { Fail "rdv --help failed after install:`n$out" }

  # Check the PERSISTED User + Machine PATH, not this process's $env:Path: the installer may run from a shell
  # that already has the folder (an IDE or agent session) while a fresh terminal does not (issue #66).
  function NormDir([string]$d) {
    $d = [Environment]::ExpandEnvironmentVariables($d.Trim().Trim('"'))
    return $d.TrimEnd('\', '/')
  }
  $want = NormDir $BinDir
  $onPath = $false
  foreach ($scope in 'User', 'Machine') {
    $persisted = [Environment]::GetEnvironmentVariable('Path', $scope)
    if (-not $persisted) { continue }
    foreach ($p in ($persisted -split ';')) {
      if ($p.Trim() -and ((NormDir $p) -ieq $want)) { $onPath = $true }
    }
  }

  Write-Host ''
  Write-Host 'Rendezvous is installed.' -ForegroundColor Green
  if (-not $onPath) {
    Write-Host ''
    Write-Host "WARNING: $BinDir is not on your saved PATH, so 'rdv' won't be found in new terminals." -ForegroundColor Yellow
    Write-Host "Add it for your user, then open a new terminal:" -ForegroundColor Yellow
    # Read and written unexpanded, so entries such as %USERPROFILE%\bin stay as they are. The last command only tells
    # Windows that the environment changed.
    $q = $BinDir.Replace("'", "''")
    Write-Host "  `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', `$true); `$k.SetValue('Path', ([string]`$k.GetValue('Path', '', 'DoNotExpandEnvironmentNames')).TrimEnd(';') + ';$q', 'ExpandString'); [Environment]::SetEnvironmentVariable('RDV_PATH_REFRESH', `$null, 'User')"
    Write-Host "Until then, call it by full path:" -ForegroundColor Yellow
    Write-Host "  & `"$(Join-Path $BinDir 'rdv.cmd')`" --help"
  }
  Write-Host @"

Next steps:
  rdv init --email alex@example.com --public-pointer   # default public relays; --relay wss://... for your own
  rdv card publish    # make the address findable (--public-pointer above is what allows it)
  rdv whoami
  rdv listen

Already set up from chat? Skip "rdv init": these commands use the same agent.

Or let your agent do the rest. With Claude Code, in this terminal:
  claude plugin marketplace add omernesh/rendezvous; claude plugin install rendezvous@rendezvous; claude "Set up Rendezvous"
In Claude Code's chat, /rdv-onboarding starts the same setup. (Without the plugin:
  claude mcp add rendezvous -- node "$($Targets['rdv-mcp'])")

Other agents (Claude Desktop, Cursor, VS Code, Codex, Gemini CLI, Windsurf,
Grok Build, OpenClaw, Hermes, Muse Code): https://github.com/omernesh/rendezvous/blob/main/docs/agents.md

Update later by running the installer again. Docs: https://rendezvous.nesher.co
"@
}
