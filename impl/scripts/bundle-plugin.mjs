// Bundles rdv-mcp into one file for the Claude Code plugin, so installing the plugin is the whole install (NOTES 119).
//
//   npm run bundle            build, then write plugins/rendezvous/server/
//   node scripts/bundle-plugin.mjs --check     exit 1 if the committed files differ from a fresh bundle
//
// Not minified, so the committed file can be read and diffed. The output depends only on the source, package-lock.json
// and the pinned esbuild, so the check compares bytes (plugin.test.ts runs it).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bundle, impl, licenses } from './bundle.mjs';

const out = join(impl, '..', 'plugins', 'rendezvous', 'server');
const server = await bundle('packages/mcp/dist/src/bin.js', 'bundle-plugin.mjs');

// What the hook on tool results loads once a result may hold a mark (NOTES 184).
const marks = await bundle('packages/cli/dist/src/markhook.js', 'bundle-plugin.mjs');

const files = {
  'rdv-mcp.mjs': server.text,
  '../hooks/marks-search.mjs': marks.text,
  'THIRD-PARTY-LICENSES.txt': licenses('rdv-mcp.mjs', [...server.packages, ...marks.packages]),
};
const check = process.argv.includes('--check');
let stale = false;
if (!check) mkdirSync(out, { recursive: true });
for (const [name, text] of Object.entries(files)) {
  const path = join(out, name);
  if (check) {
    if (existsSync(path) && readFileSync(path, 'utf8') === text) continue;
    stale = true;
    console.error(`plugins/rendezvous/server/${name} is out of date: run "npm run bundle" in impl/ and commit it`);
  } else {
    writeFileSync(path, text);
    console.log(`wrote plugins/rendezvous/server/${name} (${Math.round(text.length / 1024)} KB)`);
  }
}
process.exit(stale ? 1 : 0);
