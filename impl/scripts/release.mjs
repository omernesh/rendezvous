// Makes the ready-made files the installers download, and pins them there (NOTES 131).
//
//   npm run release        build, write impl/release/, and pin its version and SHA-256 sums in site/install.sh and install.ps1
//                          It also writes rendezvous.mcpb, the Claude Desktop extension (mcpb.mjs), and the npm package
//                          and MCP registry entry (npm.mjs).
//
// The sums are served by the project's site and the files by GitHub, so changing what people install takes both.
// Publishing is by hand (CONTRIBUTING.md, "Releasing"): the files must be on GitHub before the site carries their sums.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bundle, impl, licenses } from './bundle.mjs';
import { mcpb } from './mcpb.mjs';
import { BUTTON_PAGES, NPM_LIVE, npmFiles, packPackage, pinButtons, registryEntry, writePackage } from './npm.mjs';

const FILES = ['rdv.mjs', 'rdv-mcp.mjs', 'THIRD-PARTY-LICENSES.txt'];
const INSTALLERS = [
  { name: 'install.sh', keys: ['RELEASE', 'SHA_RDV', 'SHA_RDV_MCP', 'SHA_LICENSES'], line: (k) => new RegExp(`^(${k}=)'([^']*)'$`, 'm') },
  { name: 'install.ps1', keys: ['$Release', '$ShaRdv', '$ShaRdvMcp', '$ShaLicenses'], line: (k) => new RegExp(`^(  \\${k} = )'([^']*)'(?=\\r?$)`, 'm') },
];

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** The release's files, by name. */
export async function releaseFiles() {
  // The server is the very file the Claude Code plugin carries.
  const server = await bundle('packages/mcp/dist/src/bin.js', 'bundle-plugin.mjs');
  const cli = await bundle('packages/cli/dist/src/bin.js', 'release.mjs');
  return { 'rdv.mjs': cli.text, 'rdv-mcp.mjs': server.text, 'THIRD-PARTY-LICENSES.txt': licenses('rdv.mjs and rdv-mcp.mjs', [...cli.packages, ...server.packages]) };
}

/** An installer's text with `version` and the sums of `files` pinned in it. */
export function pin(name, text, version, files) {
  const { keys, line } = INSTALLERS.find((i) => i.name === name);
  const values = [version, ...FILES.map((f) => sha256(files[f]))];
  const old = keys.map((k) => {
    const m = line(k).exec(text);
    if (!m) throw new Error(`${name} has no line for ${k}`);
    return m[2];
  });
  if (old[0] === version && old.some((v, i) => v !== values[i])) {
    throw new Error(`${name} already pins ${version} with other files. A release never changes: raise the version first`);
  }
  return keys.reduce((t, k, i) => t.replace(line(k), (_, start) => `${start}'${values[i]}'`), text);
}

/** The site's page with the extension's sum next to its download button. */
export function pinSum(page, version, sum) {
  const place = /(<!-- mcpb-sha256 -->)[^]*?(<!-- \/mcpb-sha256 -->)/;
  if (!place.test(page)) throw new Error('site/index.html has no place for the extension\'s sum');
  return page.replace(place, `$1<p class="fine">Version ${version}, SHA-256 <code class="sum">${sum}</code></p>$2`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { VERSION } = await import('@rendezvous/core');
  const files = await releaseFiles();
  const pinned = INSTALLERS.map(({ name }) => {
    const path = join(impl, '..', 'site', name);
    return { path, text: pin(name, readFileSync(path, 'utf8'), VERSION, files) };
  });
  const out = join(impl, 'release');
  mkdirSync(out, { recursive: true });
  for (const name of FILES) {
    writeFileSync(join(out, name), files[name]);
    console.log(`${sha256(files[name])}  ${name} (${Math.round(files[name].length / 1024)} KB)`);
  }
  const extension = mcpb(VERSION, files);
  writeFileSync(join(out, 'rendezvous.mcpb'), extension);
  console.log(`${sha256(extension)}  rendezvous.mcpb (${Math.round(extension.length / 1024)} KB)`);
  const index = join(impl, '..', 'site', 'index.html');
  writeFileSync(index, pinSum(readFileSync(index, 'utf8'), VERSION, sha256(extension)));
  for (const [name, then] of Object.entries(BUTTON_PAGES)) {
    const path = join(impl, '..', 'site', name);
    writeFileSync(path, pinButtons(readFileSync(path, 'utf8'), VERSION, NPM_LIVE, then));
  }
  writePackage(join(out, 'npm'), npmFiles(VERSION, files));
  const pkg = packPackage(join(out, 'npm'), out);
  console.log(`${sha256(readFileSync(join(out, pkg)))}  ${pkg}`);
  writeFileSync(join(out, 'server.json'), registryEntry(VERSION, sha256(extension)));
  console.log(`${pkg} and server.json: the npm package and its registry entry (docs/listings.md)${NPM_LIVE ? '. The site\'s Add buttons need it on npm first' : '; the site shows no Add buttons (NPM_LIVE in npm.mjs)'}`);
  for (const { path, text } of pinned) writeFileSync(path, text);
  console.log(`\nWrote impl/release/ and pinned ${VERSION} in site/install.sh, site/install.ps1 and the pages with buttons.`);
  console.log('Next: CONTRIBUTING.md, "Releasing". The site must not be deployed before the files are on GitHub.');
}
