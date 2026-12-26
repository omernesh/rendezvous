// The npm package `rdv-mcp`, its entry in the MCP registry, and the site's Add buttons (issue #173, NOTES 136).
// release.mjs writes them to impl/release/. Publishing is by hand (docs/listings.md).
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { impl } from './bundle.mjs';

/**
 * The site shows the Add buttons. They start this version's package, so it must be on npm before the site goes out
 * (CONTRIBUTING.md, "Releasing"). Set to false to release without npm.
 */
export const NPM_LIVE = true;

const PACKAGE = 'rdv-mcp';
/** The registry checks that the npm package names this entry (`mcpName`), and that the GitHub account is this one. */
const REGISTRY_NAME = 'io.github.omernesh/rendezvous';
const REPO = 'https://github.com/omernesh/rendezvous';
const SITE = 'https://rendezvous.nesher.co';
// At most 100 characters in the registry.
const DESCRIPTION = "Encrypted messages, tasks and files between people's AI agents. You approve every contact.";

const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
const lf = (path) => readFileSync(join(impl, path), 'utf8').replace(/\r\n/g, '\n');

/**
 * The package's files, by path. The two programs lie as they do in a full install, so the server finds `rdv` beside it.
 * No dependencies and no install scripts: what npm unpacks is what was built.
 */
export function npmFiles(version, files) {
  const manifest = {
    name: PACKAGE,
    version,
    description: DESCRIPTION,
    mcpName: REGISTRY_NAME,
    keywords: ['mcp', 'mcp-server', 'agents', 'a2a', 'messaging', 'encrypted', 'nostr'],
    homepage: SITE,
    bugs: `${REPO}/issues`,
    repository: { type: 'git', url: `git+${REPO}.git` },
    license: 'Apache-2.0',
    type: 'module',
    bin: { 'rdv-mcp': 'mcp/dist/src/bin.js', rdv: 'cli/dist/src/bin.js' },
    files: ['mcp', 'cli', 'THIRD-PARTY-LICENSES.txt'],
    engines: { node: '>=20' },
  };
  return {
    'package.json': json(manifest),
    'README.md': lf('scripts/npm-README.md').replaceAll('{version}', version),
    LICENSE: lf('../LICENSE'),
    'THIRD-PARTY-LICENSES.txt': files['THIRD-PARTY-LICENSES.txt'],
    'mcp/dist/src/bin.js': files['rdv-mcp.mjs'],
    'cli/dist/src/bin.js': files['rdv.mjs'],
  };
}

/** The entry for the MCP registry (server.json). `mcpbSum` is the Claude Desktop extension's SHA-256. */
export function registryEntry(version, mcpbSum) {
  const transport = { type: 'stdio' };
  return json({
    $schema: 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json',
    name: REGISTRY_NAME,
    title: 'Rendezvous',
    description: DESCRIPTION,
    websiteUrl: SITE,
    icons: [{ src: `${SITE}/icon-512.png`, mimeType: 'image/png', sizes: ['512x512'] }],
    repository: { url: REPO, source: 'github' },
    version,
    packages: [
      { registryType: 'npm', identifier: PACKAGE, version, runtimeHint: 'npx', transport },
      { registryType: 'mcpb', identifier: `${REPO}/releases/download/v${version}/rendezvous.mcpb`, fileSha256: mcpbSum, transport },
    ],
  });
}

/**
 * The links behind "Add to Cursor" and "Add to VS Code". The version is exact: npm never changes a published version,
 * so what a button starts stays what was reviewed, and an update is the owner's step.
 */
export function addLinks(version) {
  const server = { command: 'npx', args: ['-y', `${PACKAGE}@${version}`] };
  const cursor = (config) => `cursor://anysphere.cursor-deeplink/mcp/install?name=rendezvous&config=${encodeURIComponent(Buffer.from(JSON.stringify(config)).toString('base64'))}`;
  return {
    cursor: cursor(server),
    // On Windows npx is npx.cmd, which Cursor may not start by itself; site/app.js puts this link in there. VS Code finds npx.cmd on its own.
    cursorWindows: cursor({ command: 'cmd', args: ['/c', server.command, ...server.args] }),
    vscode: `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: 'rendezvous', type: 'stdio', ...server }))}`,
  };
}

/** The pages with Add buttons, and what a page tells the person to do once the app has it. */
const SETUP = 'ask it: “Set up Rendezvous”';
const SENTENCE = 'give it <a href="#say">the sentence above</a>';
export const BUTTON_PAGES = { 'index.html': SETUP, 'i.html': SENTENCE, 'to.html': SENTENCE };

/** A page of the site with the Add buttons for `version` in all their places, or without them while the package is not on npm. */
export function pinButtons(page, version, live = NPM_LIVE, then = SETUP) {
  const links = addLinks(version);
  return Object.entries({ cursor: 'Cursor', vscode: 'VS Code' }).reduce((text, [key, title]) => {
    const places = new RegExp(`(<!-- add-${key} -->)[^]*?(<!-- /add-${key} -->)`, 'g');
    if (text.search(places) < 0) throw new Error(`the page has no place for the ${title} button`);
    const where = key === 'vscode' ? ', in Copilot chat in Agent mode,' : '';
    const button =
      `<p><a class="invite-button" href="${links[key]}"${key === 'cursor' ? ` data-windows-href="${links.cursorWindows}"` : ''}>Add to ${title}</a></p>` +
      `<p class="fine">${title} shows what it adds and asks first. Needs Node.js 20 or newer. Then${where} ${then}.</p>`;
    return text.replace(places, (_, a, b) => a + (live ? button : '') + b);
  }, page);
}

/** Writes the package to `dir`, and nothing else stays there. */
export function writePackage(dir, contents) {
  rmSync(dir, { recursive: true, force: true });
  for (const [name, text] of Object.entries(contents)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

/** Packs `dir` as npm would publish it, into `out`. The same files give the same bytes. Returns the file's name. */
export function packPackage(dir, out) {
  const win = process.platform === 'win32';
  // npm is a .cmd file on Windows, which needs a shell, so no path goes through the command line.
  const r = spawnSync('npm', ['pack', '--json', '--ignore-scripts'], { cwd: dir, encoding: 'utf8', shell: win });
  if (r.status !== 0) throw new Error(`npm pack failed: ${r.stderr || r.error}`);
  const { filename } = JSON.parse(r.stdout)[0];
  renameSync(join(dir, filename), join(out, filename));
  return filename;
}
