// The npm package (issue #173, NOTES 136): packed by npm and started by npx, as an AI app does it. No network: the package has no dependencies.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { npmCopy } from '@rendezvous/cli/lib';
import { VERSION } from '@rendezvous/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error a plain script without types
import { addLinks, BUTTON_PAGES, NPM_LIVE, npmFiles, packPackage, pinButtons, registryEntry, writePackage } from '../../../scripts/npm.mjs';
// @ts-expect-error a plain script without types
import { releaseFiles } from '../../../scripts/release.mjs';

const win = process.platform === 'win32';
let root: string;
let tgz: string;
let contents: Record<string, string>;
let env: Record<string, string>;
const npm = (args: string[], cwd: string) => spawnSync('npm', args, { cwd, env, encoding: 'utf8', shell: win });
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'rdv-npm-'));
  const user = join(root, 'user');
  mkdirSync(join(user, '.cursor'), { recursive: true });
  env = { ...(process.env as Record<string, string>), HOME: user, USERPROFILE: user, APPDATA: join(user, 'AppData'), npm_config_cache: join(root, 'cache'), npm_config_update_notifier: 'false', RDV_UPDATE_CHECK: 'off' };
  delete env.RDV_HOME;
  contents = npmFiles(VERSION, await releaseFiles());
  writePackage(join(root, 'npm'), contents);
  const r = npm(['pack', '--json'], join(root, 'npm'));
  expect(r.status, r.stderr).toBe(0);
  const [packed] = JSON.parse(r.stdout) as Array<{ filename: string; files: Array<{ path: string }> }>;
  expect(packed.files.map((f) => f.path).sort()).toEqual(Object.keys(contents).sort());
  tgz = join(root, 'npm', packed.filename);
}, 120_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('the npm package', () => {
  it('has no dependencies and no scripts, and is what the registry entry names', () => {
    const m = JSON.parse(contents['package.json']);
    expect(m).toMatchObject({ name: 'rdv-mcp', version: VERSION });
    expect(['dependencies', 'optionalDependencies', 'peerDependencies', 'scripts'].filter((k) => k in m)).toEqual([]);
    const e = JSON.parse(registryEntry(VERSION, 'a'.repeat(64)));
    expect(e.name).toBe(m.mcpName);
    expect(e.description.length).toBeLessThanOrEqual(100);
    expect(e.packages[0]).toMatchObject({ identifier: m.name, version: m.version });
    expect(e.packages[1].identifier).toContain(`/v${VERSION}/`);
    expect(contents['README.md']).not.toContain('{version}');
  });

  it('the entry behind the buttons starts the server through npx', async () => {
    // Stands in for registry.npmjs.org, so this is the very command the buttons and entries hold.
    const data = readFileSync(tgz);
    const registry = createServer((req, res) => {
      if (req.method === 'POST') return void res.end('{}'); // npm's audit
      if (req.url?.endsWith('.tgz')) return void res.end(data);
      const dist = { tarball: `${base}/rdv-mcp/-/rdv-mcp-${VERSION}.tgz`, integrity: `sha512-${createHash('sha512').update(data).digest('base64')}` };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ name: 'rdv-mcp', 'dist-tags': { latest: VERSION }, versions: { [VERSION]: { ...JSON.parse(contents['package.json']), dist } } }));
    });
    await new Promise<void>((done) => registry.listen(0, '127.0.0.1', done));
    const base = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
    const server = JSON.parse(Buffer.from(new URL(addLinks(VERSION).cursor).searchParams.get('config')!, 'base64').toString());
    const client = new Client({ name: 'test', version: '1' });
    try {
      await client.connect(new StdioClientTransport({ ...server, env: { ...env, npm_config_registry: base, no_proxy: '127.0.0.1', NO_PROXY: '127.0.0.1' }, cwd: root, stderr: 'ignore' }));
      expect(client.getServerVersion()).toMatchObject({ name: 'rendezvous', version: VERSION });
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(20);
      // Directories refuse a tool without these.
      for (const t of tools) {
        expect(t.annotations?.title, t.name).toBeTruthy();
        expect(t.annotations?.destructiveHint, t.name).toBe(!t.annotations?.readOnlyHint);
      }
    } finally {
      await client.close();
      await new Promise((done) => registry.close(done));
    }
  }, 60_000);

  it('rdv connect through npx writes an npx entry with the exact version, never a path in npm\'s cache', () => {
    const r = spawnSync('npx', ['-y', '-p', tgz, 'rdv', 'connect', 'cursor'], { cwd: root, env, encoding: 'utf8', shell: win });
    expect(r.status, r.stderr).toBe(0);
    const entry = JSON.parse(readFileSync(join(root, 'user', '.cursor', 'mcp.json'), 'utf8')).mcpServers.rendezvous;
    const run = ['npx', '-y', `rdv-mcp@${VERSION}`];
    expect([entry.command, ...entry.args]).toEqual(win ? ['cmd', '/c', ...run] : run);
    const s = spawnSync('npx', ['-y', '-p', tgz, 'rdv', 'service', 'install', '--dry-run'], { cwd: root, env, encoding: 'utf8', shell: win });
    expect(s.status).not.toBe(0);
    expect(s.stdout + s.stderr).toContain('npm install -g rdv-mcp');
  }, 60_000);

  it('the release holds the same file that npm packs, and packs it the same twice', () => {
    const [a, b] = ['a', 'b'].map((d) => {
      writePackage(join(root, d, 'npm'), contents);
      const name = packPackage(join(root, d, 'npm'), join(root, d));
      expect(name).toBe(`rdv-mcp-${VERSION}.tgz`);
      return readFileSync(join(root, d, name));
    });
    expect(a.equals(b)).toBe(true);
    expect(a.equals(readFileSync(tgz))).toBe(true);
  }, 60_000);

  it('the release holds nothing of the machine that built it', () => {
    for (const [name, text] of Object.entries(contents)) expect(text.includes(process.cwd()) || text.includes(tmpdir() + '/'), name).toBe(false);
  });

  it('knows its own copy', () => {
    expect(npmCopy('/home/alex/.npm/_npx/1a2b/node_modules/rdv-mcp/mcp/dist/src/bin.js')).toBe('npx');
    expect(npmCopy('C:\\Users\\alex\\AppData\\Local\\npm-cache\\_npx\\1a2b\\node_modules\\rdv-mcp\\cli\\dist\\src\\bin.js')).toBe('npx');
    expect(npmCopy('/usr/local/lib/node_modules/rdv-mcp/mcp/dist/src/bin.js')).toBe('npm');
    expect(npmCopy('/home/alex/.rendezvous/src/impl/packages/mcp/dist/src/bin.js')).toBeUndefined();
  });
});

describe('the Add buttons', () => {
  const page = 'x<!-- add-cursor --><!-- /add-cursor -->y<!-- add-vscode --><!-- /add-vscode -->z';
  it('hold an exact version, and stay away until the package is on npm', () => {
    const links = addLinks('1.2.3');
    const server = { command: 'npx', args: ['-y', 'rdv-mcp@1.2.3'] };
    expect(JSON.parse(Buffer.from(new URL(links.cursor).searchParams.get('config')!, 'base64').toString())).toEqual(server);
    // Windows: npx is npx.cmd there, which Cursor may not start by itself.
    expect(JSON.parse(Buffer.from(new URL(links.cursorWindows).searchParams.get('config')!, 'base64').toString())).toEqual({ command: 'cmd', args: ['/c', 'npx', '-y', 'rdv-mcp@1.2.3'] });
    expect(JSON.parse(decodeURIComponent(links.vscode.slice(links.vscode.indexOf('?') + 1)))).toEqual({ name: 'rendezvous', type: 'stdio', ...server });
    const on = pinButtons(page, '1.2.3', true);
    expect(on).toContain(`href="${links.cursor}"`);
    expect(on).toContain(`data-windows-href="${links.cursorWindows}"`);
    expect(on).toContain(`href="${links.vscode}"`);
    expect(pinButtons(on, '1.2.3', false)).toBe(page);
    expect(() => pinButtons('no place', '1.2.3', true)).toThrow('Cursor');
  });

  it('stand wherever a page offers Cursor or VS Code, all for this release', () => {
    for (const [name, then] of Object.entries(BUTTON_PAGES)) {
      const html = readFileSync(join(import.meta.dirname, '..', '..', '..', '..', 'site', name), 'utf8');
      expect(pinButtons(html, VERSION, NPM_LIVE, then) === html, `${name}: run npm run release`).toBe(true);
      expect(html.split(' href="cursor:').length - 1, name).toBe(name === 'index.html' ? 2 : 1);
      expect(html.split(' href="vscode:').length - 1, name).toBe(name === 'index.html' ? 2 : 1);
    }
  });

  it('fill in every place on a page', () => {
    const on = pinButtons(page + page, '1.2.3', true, 'give it the sentence');
    expect(on.split(addLinks('1.2.3').cursor).length - 1).toBe(2);
    expect(on).toContain('Then give it the sentence.');
    expect(on).toContain('Then, in Copilot chat in Agent mode, give it the sentence.');
    expect(pinButtons(on, '1.2.3', false)).toBe(page + page);
  });
});
