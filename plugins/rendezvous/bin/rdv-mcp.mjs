#!/usr/bin/env node
// Starts the rdv-mcp server.
//
// The plugin carries the server as one file (server/rdv-mcp.mjs), so nothing
// else has to be installed. If the Rendezvous installer built one in
// ~/.rendezvous/src (or $RDV_DIR), that one runs instead: it is the same code
// as the user's `rdv` command and background listener, which share its home.
// The launcher runs under `node` and loads the server in-process. Arguments
// and the environment pass through unchanged: the server resolves its home
// the same way `rdv` does (--home, $RDV_HOME, ~/.rendezvous/$RDV_PROFILE or
// ~/.rendezvous/default).
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

if (Number(process.versions.node.split('.')[0]) < 20) {
  process.stderr.write(
    `[rdv-mcp] Rendezvous needs Node.js 20 or newer (this is ${process.versions.node}).\n` +
      '[rdv-mcp] Install the current LTS from https://nodejs.org, then close Claude Code and its terminal and open both again.\n',
  );
  process.exit(1);
}

const dir = process.env.RDV_DIR ? resolve(process.env.RDV_DIR) : join(homedir(), '.rendezvous', 'src');
const built = join(dir, 'impl', 'packages', 'mcp', 'dist', 'src', 'bin.js');
const bundled = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'rdv-mcp.mjs');

// An RDV_DIR that holds no build is a mistake to report, not a reason to run other code than the user named.
if (!existsSync(built) && process.env.RDV_DIR) {
  process.stderr.write(
    `[rdv-mcp] RDV_DIR is set, but Rendezvous is not installed there (no ${built}).\n` +
      '[rdv-mcp] Unset RDV_DIR to use the server that comes with the plugin, or install it there:\n' +
      '[rdv-mcp]   macOS / Linux: curl -fsSL https://rendezvous.nesher.co/install.sh | sh\n' +
      '[rdv-mcp]   Windows:       irm https://rendezvous.nesher.co/install.ps1 | iex\n' +
      '[rdv-mcp] Then run /reload-plugins (or restart Claude Code).\n',
  );
  process.exit(1);
}

// Not top-level await: an old Node must get as far as the version message above.
import(pathToFileURL(existsSync(built) ? built : bundled).href).catch((err) => {
  process.stderr.write(`[rdv-mcp] the server did not start: ${(err && err.stack) || err}\n`);
  process.exit(1);
});
