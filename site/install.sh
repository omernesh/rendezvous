#!/bin/sh
# Rendezvous installer for macOS and Linux (POSIX sh).
#
#   curl -fsSL https://rendezvous.nesher.co/install.sh | sh
#   curl -fsSL https://rendezvous.nesher.co/install.sh | sh -s -- cursor    # and add it to that app (`rdv connect cursor`)
#
# Downloads the ready-made `rdv` and `rdv-mcp` of one release from GitHub into
# ~/.rendezvous/src, checks them against the SHA-256 sums below, and writes
# `rdv` and `rdv-mcp` shims into ~/.local/bin. Needs only Node.js 20 or newer.
# No sudo. Safe to run again: that is how you update.
#
# With RDV_FROM_SOURCE=1 or RDV_REPO, or when ~/.rendezvous/src is already a
# git clone, it clones (or pulls) the source and builds it with npm instead.
#
# Overrides (environment variables):
#   RDV_FROM_SOURCE  1: build from source (needs git and npm too)
#   RDV_REPO     git URL or local path to clone   (default: https://github.com/omernesh/rendezvous)
#   RDV_DIR      where the files or clone live    (default: ~/.rendezvous/src)
#   RDV_BIN_DIR  where the shims go               (default: ~/.local/bin)
#
# Note: rdv keeps profiles in ~/.rendezvous/<profile>, so don't name a profile "src".

# Everything runs from main(), called on the last line, so a download that is
# cut short executes nothing.

set -eu

MARKER='rendezvous-installer-shim'

# The release to download and the SHA-256 of its files. Written by impl/scripts/release.mjs, never by hand.
# Without a release here, the installer builds from source.
RELEASE='0.30.0'
SHA_RDV='b4d571d7a3020f0e847b9c06c1561fc3084adce0e17c05fbf4bbfe0177ba6a5e'
SHA_RDV_MCP='4659957080db16e351f76fff9542b9e5301391d233d29a3d734b57db8c5aec4d'
SHA_LICENSES='24d2c07f789bcb1ed409a9aeab37fc256bd68b35cab87b5b932c41ec5c7524cd'
RELEASE_URL='https://github.com/omernesh/rendezvous/releases/download'
# A folder holding this file was filled by this installer from a release.
READY_MARKER='rendezvous-release.txt'

die() {
  printf 'rendezvous install: error: %s\n' "$*" >&2
  exit 1
}

step() {
  printf '==> %s\n' "$*"
}

# How to get Node.js on this system. A package is named only where it is version 20 or newer: some systems ship an older one.
node_hint() {
  hint='Get Node.js 20 or newer from https://nodejs.org/en/download'
  system=$(uname -s 2>/dev/null) || system=''
  if [ "$system" = Darwin ]; then
    if command -v brew >/dev/null 2>&1; then hint='Install it with: brew install node'
    else
      # Node.js's own installer: its file name carries the version, so the line asks for it.
      hint='Paste this line; it downloads and opens the installer from nodejs.org:
  cd ~/Downloads && f=$(curl -fsSL https://nodejs.org/dist/latest-v26.x/SHASUMS256.txt | grep -o "node-v.*[.]pkg") && curl -fO "https://nodejs.org/dist/latest-v26.x/$f" && open "$f"
Click through it'
    fi
  elif command -v apt-get >/dev/null 2>&1; then
    major=$(LC_ALL=C apt-cache policy nodejs 2>/dev/null | sed -n 's/^ *Candidate: *\([0-9]*:\)\{0,1\}\([0-9][0-9]*\)\..*/\2/p')
    if [ "${major:-0}" -ge 20 ]; then hint='Install it with: sudo apt-get install nodejs'
    elif command -v snap >/dev/null 2>&1; then hint='Install it with: sudo snap install node --classic'
    else hint='Install it with: curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash - && sudo apt-get install -y nodejs'; fi
  elif [ -f /etc/fedora-release ]; then hint='Install it with: sudo dnf install nodejs'
  elif command -v pacman >/dev/null 2>&1; then hint='Install it with: sudo pacman -S nodejs'
  fi
  hint="$hint, then run this installer again"
  # Claude Desktop brings its own Node.js. No help to somebody who named another app.
  case "$system-$(printf '%s' "${APP:-}" | tr 'A-Z' 'a-z')" in
    Darwin- | Darwin-claude-desktop) hint="$hint. Claude Desktop needs no Node.js and no installer: https://rendezvous.nesher.co/#setup" ;;
  esac
}

need() {
  command -v "$1" >/dev/null 2>&1 && return 0
  case "$1" in
    git)
      case "$(uname -s 2>/dev/null)" in
        Darwin) hint='Install it with: xcode-select --install (or: brew install git)' ;;
        Linux)
          if command -v apt-get >/dev/null 2>&1; then hint='Install it with: sudo apt-get install git'
          elif command -v dnf >/dev/null 2>&1; then hint='Install it with: sudo dnf install git'
          elif command -v yum >/dev/null 2>&1; then hint='Install it with: sudo yum install git'
          elif command -v pacman >/dev/null 2>&1; then hint='Install it with: sudo pacman -S git'
          elif command -v zypper >/dev/null 2>&1; then hint='Install it with: sudo zypper install git'
          elif command -v apk >/dev/null 2>&1; then hint='Install it with: sudo apk add git'
          else hint='Install it from https://git-scm.com/downloads'; fi ;;
        *) hint='Install it from https://git-scm.com/downloads' ;;
      esac
      die "git is required but was not found on PATH. $hint, then run this installer again" ;;
    node) node_hint; die "Node.js is required but was not found on PATH. $hint" ;;
    npm) die "npm is required but was not found on PATH. Get Node.js 20 or newer, which brings it, from https://nodejs.org/en/download" ;;
    *) die "$1 is required but was not found on PATH" ;;
  esac
}

# Refuse paths that cannot be embedded safely in a double-quoted shim line.
check_path() {
  case "$1" in
    *'"'* | *'$'* | *'`'* | *'\'*) die "unsupported character in path: $1 (set $2 to a simpler path)" ;;
  esac
}

# A repo URL in one spelling: no trailing slash or ".git", and a lowercase scheme
# and host (the path keeps its case). Local paths only lose the trailing slash/".git".
norm_repo() {
  u=$1
  while :; do
    case "$u" in
      */) u=${u%/} ;;
      *.git) u=${u%.git} ;;
      *) break ;;
    esac
  done
  case "$u" in
    *://*)
      scheme=${u%%://*}
      rest=${u#*://}
      host=${rest%%/*}
      path=${rest#"$host"}
      scheme=$(printf '%s' "$scheme" | tr 'A-Z' 'a-z')
      host=$(printf '%s' "$host" | tr 'A-Z' 'a-z')
      u="$scheme://$host$path" ;;
  esac
  printf '%s' "$u"
}

# Is the existing clone's origin the repo we were asked for? Local paths are
# compared after resolving them, since git may store them in another spelling.
same_repo() {
  [ "$1" = "$2" ] && return 0
  [ "$(norm_repo "$1")" = "$(norm_repo "$2")" ] && return 0
  [ -d "$1" ] && [ -d "$2" ] || return 1
  a=$(git -C "$1" rev-parse --absolute-git-dir 2>/dev/null) || return 1
  b=$(git -C "$2" rev-parse --absolute-git-dir 2>/dev/null) || return 1
  [ "$a" = "$b" ]
}

# Download one file of the release and check it. Nothing is installed before every file has passed.
fetch_file() {
  url="$RELEASE_URL/v$RELEASE/$1"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 -o "$WORK/$1" "$url" || die "could not download $url. Nothing was changed; try again later"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$WORK/$1" "$url" || die "could not download $url. Nothing was changed; try again later"
  else
    die 'curl or wget is required but neither was found on PATH'
  fi
  sum=$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$WORK/$1") || die "could not read the downloaded $1"
  [ "$sum" = "$2" ] || die "$1 is not the file this installer expects (SHA-256 $sum, expected $2). Nothing was changed. The download may have been cut off or changed on the way: run the installer again. If it happens again, report it: https://github.com/omernesh/rendezvous/issues"
}

# Put a checked file in its place in one step, so a server starting meanwhile never reads half a file.
place() {
  mkdir -p "$(dirname "$2")" || die "cannot create $(dirname "$2")"
  cp "$WORK/$1" "$2.tmp.$$" || die "cannot write $2.tmp.$$"
  mv -f "$2.tmp.$$" "$2" || die "cannot write $2"
}

# The ready-made files go where a build from source puts them, so everything that names these paths (clients' settings,
# the background listener, the Claude Code plugin) works with either.
install_ready() {
  if [ -e "$DIR" ] && [ ! -f "$DIR/$READY_MARKER" ] && [ -n "$(ls -A "$DIR" 2>/dev/null || echo x)" ]; then
    die "$DIR exists but was not made by this installer. Move it away or set RDV_DIR"
  fi
  WORK=$(mktemp -d) || die 'cannot create a temporary folder'
  trap 'rm -rf "$WORK"' EXIT
  trap 'exit 1' HUP INT TERM
  step "Downloading Rendezvous $RELEASE"
  fetch_file rdv.mjs "$SHA_RDV"
  fetch_file rdv-mcp.mjs "$SHA_RDV_MCP"
  fetch_file THIRD-PARTY-LICENSES.txt "$SHA_LICENSES"
  step 'The files match their SHA-256 sums'
  mkdir -p "$DIR" || die "cannot create $DIR"
  printf 'Rendezvous %s, downloaded by the installer. Run the installer again to update.\n' "$RELEASE" >"$DIR/$READY_MARKER" || die "cannot write to $DIR"
  printf '{ "private": true, "type": "module" }\n' >"$DIR/package.json" || die "cannot write to $DIR"
  place THIRD-PARTY-LICENSES.txt "$DIR/THIRD-PARTY-LICENSES.txt"
  place rdv.mjs "$RDV_JS"
  place rdv-mcp.mjs "$MCP_JS"
}

# From ready-made files to a clone: git needs an empty folder. Only the files install_ready wrote are removed.
clear_ready() {
  [ -f "$DIR/$READY_MARKER" ] || return 0
  step "Replacing the ready-made files in $DIR with a clone"
  rm -f "$RDV_JS" "$MCP_JS" "$DIR/THIRD-PARTY-LICENSES.txt" "$DIR/package.json" "$DIR/$READY_MARKER"
  for d in impl/packages/cli/dist/src impl/packages/cli/dist impl/packages/cli impl/packages/mcp/dist/src impl/packages/mcp/dist impl/packages/mcp impl/packages impl .; do
    rmdir "$DIR/$d" 2>/dev/null || :
  done
  # "rmdir dir/." is refused by some systems.
  rmdir "$DIR" 2>/dev/null || :
}

write_shim() {
  name=$1
  target=$2
  path="$BIN_DIR/$name"
  if [ -e "$path" ] && ! grep -q "$MARKER" "$path" 2>/dev/null; then
    die "$path already exists and was not written by this installer. Remove it or set RDV_BIN_DIR"
  fi
  tmp="$path.tmp.$$"
  printf '#!/bin/sh\n# %s\nexec node "%s" "$@"\n' "$MARKER" "$target" >"$tmp" || die "cannot write $tmp"
  chmod 755 "$tmp" || die "cannot chmod $tmp"
  mv -f "$tmp" "$path" || die "cannot move $tmp to $path"
}

# Clone or update the source, and build it.
build_source() {
  if [ -d "$DIR/.git" ] || [ -f "$DIR/.git" ]; then
    origin=$(git -C "$DIR" remote get-url origin) || die "$DIR is a git clone without an 'origin' remote"
    same_repo "$origin" "$REPO" || die "$DIR is a clone of '$origin', not '$REPO'. Move it away or set RDV_DIR"
    step "Updating $DIR"
    git -C "$DIR" pull --ff-only || die "git pull failed in $DIR"
  elif [ -e "$DIR" ]; then
    die "$DIR exists but is not a git clone. Move it away or set RDV_DIR"
  else
    step "Cloning $REPO into $DIR"
    mkdir -p "$(dirname "$DIR")" || die "cannot create $(dirname "$DIR")"
    git clone "$REPO" "$DIR" || die "git clone $REPO failed"
  fi

  # --- build ----------------------------------------------------------------
  [ -f "$IMPL/package.json" ] || die "$IMPL/package.json not found; is $REPO the Rendezvous repo?"
  step 'npm ci'
  (cd "$IMPL" && npm ci --no-audit --no-fund) || die 'npm ci failed'
  step 'npm run build'
  (cd "$IMPL" && npm run build) || die 'npm run build failed'

  [ -f "$RDV_JS" ] || die "build finished but $RDV_JS is missing"
  [ -f "$MCP_JS" ] || die "build finished but $MCP_JS is missing"
}

main() {
  [ -n "${HOME:-}" ] || die 'HOME is not set'

  # The app to connect when the install is done. `rdv connect` knows the names; here only what can't be one is refused.
  APP=${1:-}
  [ $# -le 1 ] || die 'name one app, for example: cursor'
  case "$APP" in *[!A-Za-z-]* | -*) die "not an app's name: $APP" ;; esac

  REPO=${RDV_REPO:-https://github.com/omernesh/rendezvous}
  DIR=${RDV_DIR:-$HOME/.rendezvous/src}
  BIN_DIR=${RDV_BIN_DIR:-$HOME/.local/bin}
  check_path "$DIR" RDV_DIR
  check_path "$BIN_DIR" RDV_BIN_DIR

  IMPL="$DIR/impl"
  RDV_JS="$IMPL/packages/cli/dist/src/bin.js"
  MCP_JS="$IMPL/packages/mcp/dist/src/bin.js"

  # A clone from an earlier install stays a clone.
  ASKED_SOURCE=${RDV_REPO:-}
  case "$(printf '%s' "${RDV_FROM_SOURCE:-}" | tr 'A-Z' 'a-z')" in
    '' | 0 | no | off | false) ;;
    *) ASKED_SOURCE=1 ;;
  esac
  HAS_CLONE=
  if [ -e "$DIR/.git" ]; then HAS_CLONE=1; fi
  FROM_SOURCE=1
  if [ -n "$RELEASE" ] && [ -z "$ASKED_SOURCE$HAS_CLONE" ]; then FROM_SOURCE=; fi

  # --- prerequisites -------------------------------------------------------
  if [ -n "$FROM_SOURCE" ]; then need git; fi
  need node
  if [ -n "$FROM_SOURCE" ]; then need npm; fi
  node_version=$(node -p 'process.versions.node') || die 'could not read the Node.js version'
  node_major=${node_version%%.*}
  case "$node_major" in
    '' | *[!0-9]*) die "could not parse the Node.js version: $node_version" ;;
  esac
  [ "$node_major" -ge 20 ] || { node_hint; die "Node.js 20 or newer is required (found v$node_version). $hint"; }

  if [ -n "$FROM_SOURCE" ]; then
    step "node v$node_version, $(git --version), npm $(npm --version)"
    clear_ready
    build_source
  else
    step "node v$node_version"
    install_ready
  fi

  # --- shims ----------------------------------------------------------------
  mkdir -p "$BIN_DIR" || die "cannot create $BIN_DIR"
  write_shim rdv "$RDV_JS"
  write_shim rdv-mcp "$MCP_JS"
  step "Wrote rdv and rdv-mcp shims to $BIN_DIR"

  # An agent made before this run: this is an update.
  UPDATED=
  for f in "${RDV_HOME:-$HOME/.rendezvous/default}/agent.json" "$HOME"/.rendezvous/*/agent.json; do
    if [ -f "$f" ]; then UPDATED=1; fi
  done

  # Smoke test through the shim, not the build output.
  "$BIN_DIR/rdv" --help >/dev/null || die "rdv --help failed after install"

  printf '\nRendezvous is installed.\n'
  RDV=rdv; RDV_MCP=rdv-mcp
  case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *)
      # The commands below work at once, before the settings line is added.
      RDV="\"$BIN_DIR/rdv\""; RDV_MCP="\"$BIN_DIR/rdv-mcp\""
      if [ -n "$APP" ]; then
        printf '\nYour app does not need it, but to use `rdv` in a terminal too, %s must be on your PATH.\n' "$BIN_DIR" >&2
      else
        printf '\nWARNING: %s is not on your PATH, so `rdv` will not be found yet.\n' "$BIN_DIR" >&2
      fi
      printf 'Paste this line here to use it in this window, and add it to your shell profile (~/.profile, ~/.bashrc or ~/.zshrc) for new ones:\n' >&2
      printf '  export PATH="%s:$PATH"\n' "$BIN_DIR" >&2
      ;;
  esac
  if [ -n "$APP" ]; then
    printf '\n'
    "$BIN_DIR/rdv" connect "$APP" || die "Rendezvous is installed, but it was not added to \"$APP\" (the reason is above)"
    return 0
  fi
  GUIDE='https://github.com/omernesh/rendezvous/blob/main/docs/agents.md'
  # Versions before `rdv connect` get the guide alone.
  if APPS=$("$BIN_DIR/rdv" connect 2>/dev/null) && [ -n "$APPS" ]; then
    case "$APPS" in *'  rdv connect '*) APPS="${APPS%%  rdv connect *}  $RDV connect ${APPS#*  rdv connect }" ;; esac
    OTHERS="$APPS
Guide: $GUIDE"
  else
    OTHERS="Other agents (Claude Desktop, Cursor, VS Code, Codex, Gemini CLI, Windsurf,
Grok Build, OpenClaw, Hermes, Muse Code): $GUIDE"
  fi
  if [ -n "$UPDATED" ]; then
    cat <<EOF

You already have an agent here. It and its contacts are as they were: nothing to set up again.
Restart your AI app, and stop and start "rdv listen" if it runs: until then they use the version from before.
If you installed the background listener, this restarts it with the new version:
  $RDV service install

$OTHERS

Docs: https://rendezvous.nesher.co
EOF
  else
    cat <<EOF

Next steps, with your own email (--public-pointer makes it findable; the second line makes a link for a friend; add --relay wss://… for a relay of your own):
  $RDV init --email alex@example.com --public-pointer
  $RDV invite create --label John
  $RDV listen

Already set up from chat? Skip "rdv init": these commands use the same agent.

Or let your agent do the rest. With Claude Code, in this terminal:
  claude plugin marketplace add omernesh/rendezvous; claude plugin install rendezvous@rendezvous; claude "Set up Rendezvous"
In Claude Code's chat, /rdv-onboarding starts the same setup. (Without the plugin:
  claude mcp add rendezvous -- $RDV_MCP)

$OTHERS

Update later by running the installer again. Docs: https://rendezvous.nesher.co
EOF
  fi
  if [ -n "$RELEASE" ] && [ -n "$HAS_CLONE" ] && [ -z "$ASKED_SOURCE" ]; then
    printf '\nThis install builds from source. For the ready-made files, which need only Node.js, delete %s and run the installer again. Your agent is kept elsewhere.\n' "$DIR"
  fi
}

main "$@"
