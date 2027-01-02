# Rendezvous installer for Windows (PowerShell 5.1 and 7+).
#
#   irm https://rendezvous.nesher.co/install.ps1 | iex
#   $env:RDV_CONNECT='cursor'; irm https://rendezvous.nesher.co/install.ps1 | iex    # and add it to that app (rdv connect cursor)
#
# Downloads the ready-made `rdv` and `rdv-mcp` of one release from GitHub into
# ~\.rendezvous\src, checks them against the SHA-256 sums below, and writes
# `rdv` and `rdv-mcp` shims into npm's global prefix (user-writable, already on
# PATH with a standard Node install). Needs only Node.js 20 or newer. No
# administrator rights needed. Safe to run again: that is how you update.
#
# With RDV_FROM_SOURCE=1 or RDV_REPO, or when ~\.rendezvous\src is already a
# git clone, it clones (or pulls) the source and builds it with npm instead.
#
# Overrides (environment variables):
#   RDV_CONNECT      an app to connect when the install is done; used once, then cleared
#   RDV_FROM_SOURCE  1: build from source (needs git and npm too)
#   RDV_REPO     git URL or local path to clone   (default: https://github.com/omernesh/rendezvous)
#   RDV_DIR      where the files or clone live    (default: ~\.rendezvous\src)
#   RDV_BIN_DIR  where the shims go               (default: `npm prefix -g`)
#
# Note: rdv keeps profiles in ~\.rendezvous\<profile>, so don't name a profile "src".

& {
  Set-StrictMode -Version 2.0
  $ErrorActionPreference = 'Stop'
  $Marker = 'rendezvous-installer-shim'

  # The app to connect when the install is done. Cleared at once, so the next run in this window (an update) doesn't repeat it.
  # `rdv connect` knows the names; here only what can't be one is refused.
  $App = "$env:RDV_CONNECT"
  $env:RDV_CONNECT = $null
  if ($App -and $App -notmatch '\A[A-Za-z][A-Za-z-]*\z') { throw "rendezvous install: error: not an app's name: $App" }

  # The release to download and the SHA-256 of its files. Written by impl/scripts/release.mjs, never by hand.
  # Without a release here, the installer builds from source.
  $Release = '0.38.0'
  $ShaRdv = '2d18d5e648dcc46a591150145fc036329eea447116ca3856962ade31c9d50230'
  $ShaRdvMcp = 'dcee2030b52c4f030fc28a5741e97648f5eebf4bd34cabfd6730b3aaa2414c54'
  $ShaLicenses = '24d2c07f789bcb1ed409a9aeab37fc256bd68b35cab87b5b932c41ec5c7524cd'
  $ReleaseUrl = 'https://github.com/omernesh/rendezvous/releases/download'
  # A folder holding this file was filled by this installer from a release.
  $ReadyMarker = 'rendezvous-release.txt'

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
  # Claude Desktop brings its own Node.js. No help to somebody who named another app.
  $NoNode = if (-not $App -or $App -eq 'claude-desktop') { '. Claude Desktop needs no Node.js and no installer: https://rendezvous.nesher.co/#setup' } else { '' }
  $GetNode = "Install Node.js 20 or newer with: winget install OpenJS.NodeJS.LTS (or from https://nodejs.org), open a new terminal, then run this installer again$NoNode"
  function Need([string]$name) {
    if (Tool $name) { return }
    if ($name -eq 'git') {
      Fail 'git is required but was not found on PATH. Install it with: winget install --id Git.Git -e (or from https://git-scm.com/download/win), open a new terminal, then run this installer again'
    }
    if ($name -eq 'node' -or $name -eq 'npm') {
      Fail "$name is required but was not found on PATH. $GetNode"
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
      # Leaves the batch file first: `rdv uninstall` deletes it, and cmd would end with an error looking for its next
      # line. Node's exit code stays (NOTES 166). `exit /b` here would lose that again.
      $lines += "(goto) 2>nul & node `"$path`" %*"
    }
    return ($lines -join "`r`n") + "`r`n"
  }
  # The same for Git Bash and MSYS shells, which read UTF-8. Single quotes: nothing in the path is expanded.
  function ShShim([string]$js) {
    return "#!/bin/sh`n# $Marker`nexec node '$($js.Replace('\', '/').Replace("'", "'\''"))' `"`$@`"`n"
  }

  # Download one file of the release and check it. Nothing is installed before every file has passed.
  function FetchFile([string]$name, [string]$want) {
    $url = "$ReleaseUrl/v$Release/$name"
    # Windows PowerShell 5.1 may not offer TLS 1.2, which GitHub requires.
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $web = New-Object System.Net.WebClient
    try {
      [byte[]]$bytes = $web.DownloadData($url)
      $length = "$($web.ResponseHeaders['Content-Length'])"
    } catch { Fail "could not download $url ($($_.Exception.Message)). Nothing was changed; try again later" } finally { $web.Dispose() }
    # Windows PowerShell 5.1 returns a download that was cut off as if it were whole.
    if ($length -match '^\d+$' -and [long]$length -ne $bytes.Length) {
      Fail "the download of $name was cut off ($($bytes.Length) of $length bytes). Nothing was changed; run the installer again"
    }
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { $sum = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() } finally { $sha.Dispose() }
    if ($sum -ne $want) {
      Fail "$name is not the file this installer expects (SHA-256 $sum, expected $want). Nothing was changed. The download may have been cut off or changed on the way: run the installer again. If it happens again, report it: https://github.com/omernesh/rendezvous/issues"
    }
    return ,$bytes
  }
  # Put a checked file in its place in one step, so a server starting meanwhile never reads half a file.
  function Place([byte[]]$bytes, [string]$path) {
    [System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($path)) | Out-Null
    $tmp = "$path.tmp.$PID"
    [System.IO.File]::WriteAllBytes($tmp, $bytes)
    Move-Item -LiteralPath $tmp -Destination $path -Force
  }

  # A repo URL in one spelling: no trailing slash or ".git", lowercase scheme and host (the path keeps its case).
  function NormRepo([string]$u) {
    $u = $u.Trim()
    while ($u -match '(/|\.git)$') { $u = $u -replace '(/|\.git)$', '' }
    if ($u -match '^([A-Za-z][A-Za-z0-9+.-]*)://([^/]*)(.*)$') { $u = $Matches[1].ToLower() + '://' + $Matches[2].ToLower() + $Matches[3] }
    return $u
  }

  $Repo = if ($env:RDV_REPO) { $env:RDV_REPO } else { 'https://github.com/omernesh/rendezvous' }
  $Dir  = if ($env:RDV_DIR)  { $env:RDV_DIR }  else { Join-Path $HOME '.rendezvous\src' }
  # .NET resolves a relative path from its own folder, not from PowerShell's.
  $Dir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Dir)
  $Impl = Join-Path $Dir 'impl'
  $Targets = [ordered]@{
    'rdv'     = Join-Path $Impl 'packages\cli\dist\src\bin.js'
    'rdv-mcp' = Join-Path $Impl 'packages\mcp\dist\src\bin.js'
  }
  $ReadyFile = Join-Path $Dir $ReadyMarker
  # A clone from an earlier install stays a clone.
  $AskedSource = ("$env:RDV_FROM_SOURCE".Trim() -notmatch '^(0|no|off|false)?$') -or $env:RDV_REPO
  $HasClone = Test-Path -LiteralPath (Join-Path $Dir '.git')
  $FromSource = -not $Release -or $AskedSource -or $HasClone

  # --- prerequisites -------------------------------------------------------
  if ($FromSource) { Need 'git' }
  Need 'node'
  # npm builds the source, and names the folder for the commands unless RDV_BIN_DIR does.
  if ($FromSource -or -not $env:RDV_BIN_DIR) { Need 'npm' }
  $Node = Tool 'node'; $Npm = Tool 'npm'; $Git = Tool 'git'
  $nodeVersion = (& $Node -p 'process.versions.node')
  if ($LASTEXITCODE -ne 0 -or -not $nodeVersion) { Fail 'could not read the Node.js version' }
  $nodeMajor = [int]($nodeVersion.Trim().Split('.')[0])
  if ($nodeMajor -lt 20) { Fail "Node.js 20 or newer is required (found v$nodeVersion). $GetNode" }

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

  if (-not $FromSource) {
    # --- ready-made files ---------------------------------------------------
    # They go where a build from source puts them, so everything that names these paths (clients' settings, the
    # background listener, the Claude Code plugin) works with either.
    Step "node v$nodeVersion"
    if ((Test-Path -LiteralPath $Dir) -and -not (Test-Path -LiteralPath $ReadyFile) -and
        ((Test-Path -LiteralPath $Dir -PathType Leaf) -or (Get-ChildItem -LiteralPath $Dir -Force | Select-Object -First 1))) {
      Fail "$Dir exists but was not made by this installer. Move it away or set RDV_DIR"
    }
    Step "Downloading Rendezvous $Release"
    $rdvBytes = FetchFile 'rdv.mjs' $ShaRdv
    $mcpBytes = FetchFile 'rdv-mcp.mjs' $ShaRdvMcp
    $licenseBytes = FetchFile 'THIRD-PARTY-LICENSES.txt' $ShaLicenses
    Step 'The files match their SHA-256 sums'
    [System.IO.Directory]::CreateDirectory($Dir) | Out-Null
    [System.IO.File]::WriteAllText($ReadyFile, "Rendezvous $Release, downloaded by the installer. Run the installer again to update.`n")
    [System.IO.File]::WriteAllText((Join-Path $Dir 'package.json'), "{ `"private`": true, `"type`": `"module`" }`n")
    Place $licenseBytes (Join-Path $Dir 'THIRD-PARTY-LICENSES.txt')
    Place $rdvBytes $Targets['rdv']
    Place $mcpBytes $Targets['rdv-mcp']
  } else {
  # --- clone or update ------------------------------------------------------
  Step "node v$nodeVersion, $(& $Git --version), npm $(& $Npm --version)"
  if (Test-Path -LiteralPath $ReadyFile) {
    # From ready-made files to a clone: git needs an empty folder. Only the files written above are removed.
    Step "Replacing the ready-made files in $Dir with a clone"
    foreach ($f in @($Targets.Values) + (Join-Path $Dir 'THIRD-PARTY-LICENSES.txt') + (Join-Path $Dir 'package.json') + $ReadyFile) {
      if (Test-Path -LiteralPath $f) { Remove-Item -LiteralPath $f -Force }
    }
    foreach ($d in 'impl\packages\cli\dist\src', 'impl\packages\cli\dist', 'impl\packages\cli', 'impl\packages\mcp\dist\src', 'impl\packages\mcp\dist', 'impl\packages\mcp', 'impl\packages', 'impl', '') {
      # Directory.Delete refuses a folder that still holds something.
      try { [System.IO.Directory]::Delete($(if ($d) { Join-Path $Dir $d } else { $Dir })) } catch { }
    }
  }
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

  # Run with "irm ... | iex", this is the person's own window: `rdv` works in it at once, also for the commands that
  # `rdv init` prints. Nothing is saved. Run as a file, it may be a process of its own, so nothing is promised.
  $here = -not $onPath -and -not $PSCommandPath
  if ($here -and -not @("$env:Path" -split [IO.Path]::PathSeparator | Where-Object { $_.Trim() -and ((NormDir $_) -ieq $want) })) {
    $env:Path = "$env:Path".TrimEnd([IO.Path]::PathSeparator) + [IO.Path]::PathSeparator + $BinDir
  }

  Write-Host ''
  Write-Host 'Rendezvous is installed.' -ForegroundColor Green
  if (-not $onPath) {
    Write-Host ''
    if ($App) {
      Write-Host "Your app does not need it, but to use 'rdv' in a terminal too, $BinDir must be on your saved PATH." -ForegroundColor Yellow
    } else {
      Write-Host "WARNING: $BinDir is not on your saved PATH, so 'rdv' won't be found in new terminals." -ForegroundColor Yellow
    }
    Write-Host "Add it for your user, then open a new terminal:" -ForegroundColor Yellow
    # Read and written unexpanded, so entries such as %USERPROFILE%\bin stay as they are. The last command only tells
    # Windows that the environment changed.
    $q = $BinDir.Replace("'", "''")
    Write-Host "  `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', `$true); `$k.SetValue('Path', ([string]`$k.GetValue('Path', '', 'DoNotExpandEnvironmentNames')).TrimEnd(';') + ';$q', 'ExpandString'); [Environment]::SetEnvironmentVariable('RDV_PATH_REFRESH', `$null, 'User')"
    Write-Host $(if ($here) { "In this window 'rdv' works already. In another one, until then, call it by full path:" } else { 'Until then, call it by full path:' }) -ForegroundColor Yellow
    Write-Host "  & `"$(Join-Path $BinDir 'rdv.cmd')`" --help"
  }
  if ($App) {
    Write-Host ''
    # Through node, not the shim: the output then reaches this window as the program wrote it.
    $ErrorActionPreference = 'Continue'
    & (Tool 'node') $Targets['rdv'] connect $App | Out-Host
    $ErrorActionPreference = 'Stop'
    if ($LASTEXITCODE -ne 0) { Fail "Rendezvous is installed, but it was not added to `"$App`" (the reason is above)" }
    return
  }
  $guide = 'https://github.com/omernesh/rendezvous/blob/main/docs/agents.md'
  # These work at once, also before the saved PATH is changed.
  $rdv = if ($onPath -or $here) { 'rdv' } else { "& `"$(Join-Path $BinDir 'rdv.cmd')`"" }
  # Versions before "rdv connect" get the guide alone.
  $ErrorActionPreference = 'Continue'
  $apps = (& (Join-Path $BinDir 'rdv.cmd') connect 2>$null | Out-String).Trim()
  $ErrorActionPreference = 'Stop'
  $listed = $LASTEXITCODE -eq 0 -and $apps
  $global:LASTEXITCODE = 0   # an older rdv answered 2; the install worked
  if ($listed) {
    $others = "$($apps.Replace('  rdv connect ', "  $rdv connect "))`nGuide: $guide"
  } else {
    $others = "Other agents (Claude Desktop, Cursor, VS Code, Codex, Gemini CLI, Windsurf,`nGrok Build, OpenClaw, Hermes, Muse Code): $guide"
  }
  # An agent made before this run: this is an update.
  $agentHome = if ($env:RDV_HOME) { $env:RDV_HOME } else { Join-Path $HOME '.rendezvous\default' }
  $updated = (Test-Path -LiteralPath (Join-Path $agentHome 'agent.json')) -or (Test-Path -Path (Join-Path $HOME '.rendezvous\*\agent.json'))
  if ($updated) {
    Write-Host @"

You already have an agent here. It and its contacts are as they were: nothing to set up again.
Restart your AI app, and stop and start "rdv listen" if it runs: until then they use the version from before.
If you installed the background listener, this restarts it with the new version:
  $rdv service install

$others

Docs: https://rendezvous.nesher.co
"@
  } else {
    Write-Host @"

Next steps, with your own email (--public-pointer makes it findable; the second line makes a link for a friend; add --relay wss://... for a relay of your own):
  $rdv init --email alex@example.com --public-pointer
  $rdv invite create --label John
  $rdv listen

Already set up from chat? Skip "rdv init": these commands use the same agent.

Or let your agent do the rest. With Claude Code, in this terminal:
  claude plugin marketplace add omernesh/rendezvous; claude plugin install rendezvous@rendezvous; claude "Set up Rendezvous"
In Claude Code's chat, /rdv-onboarding starts the same setup. (Without the plugin:
  claude mcp add rendezvous -- node "$($Targets['rdv-mcp'])")

$others

Update later by running the installer again. Docs: https://rendezvous.nesher.co
"@
  }
  if ($Release -and $HasClone -and -not $AskedSource) {
    Write-Host "`nThis install builds from source. For the ready-made files, which need only Node.js, delete $Dir and run the installer again. Your agent is kept elsewhere."
  }
}
