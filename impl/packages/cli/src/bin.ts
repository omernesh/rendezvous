#!/usr/bin/env node
// First: stdout is our output (`--json` lines), so every console call goes to stderr, one safe line each (review of PR #120).
import '@rendezvous/core/safe-console';
import { main } from './main.js';

// The reader of our output left (`rdv --help | head -1`): the command finishes its work, and one that runs until it is
// stopped (`rdv listen`) stops as if by a signal.
for (const out of [process.stdout, process.stderr]) {
  out.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPIPE') throw err;
    if (out === process.stdout) process.emit('SIGTERM');
  });
}

const code = await main(process.argv.slice(2));
// Let piped stdout/stderr drain before exiting; open relay sockets would otherwise keep us alive.
await new Promise<void>((r) => process.stdout.write('', () => r()));
await new Promise<void>((r) => process.stderr.write('', () => r()));
process.exit(code);
