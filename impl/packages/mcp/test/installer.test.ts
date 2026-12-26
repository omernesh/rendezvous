// The installers with a release pinned in them (NOTES 131): ready-made files, checked against their SHA-256, need only Node.
import { execFile, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { VERSION } from '@rendezvous/core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error a plain script without types
import { pin as pinScript, releaseFiles as releaseFilesScript } from '../../../scripts/release.mjs';

const pin = pinScript as (name: string, text: string, version: string, files: Record<string, string>) => string;
const releaseFiles = releaseFilesScript as () => Promise<Record<string, string>>;
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const read = (name: string) => readFileSync(join(REPO, 'site', name), 'utf8');
const WIN = process.platform === 'win32';
const NAME = WIN ? 'install.ps1' : 'install.sh';
/** The installer with no release in it, whatever the committed one pins. */
const unpinned = (name: string) => read(name).replace(/^( *\$?(?:RELEASE|SHA_\w+|Release|Sha\w+) ?= ?)'[^']*'/gm, "$1''");

let files: Record<string, string>;
let served: Record<string, string>;
let web: Server;
let base: string;
beforeAll(async () => {
  files = await releaseFiles();
  web = createServer((req, res) => {
    const body = served[req.url?.replace(`/v${VERSION}/`, '') ?? ''];
    res.writeHead(body === undefined ? 404 : 200).end(body);
  });
  await new Promise<void>((r) => web.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
}, 60_000);
afterAll(() => web.close());

let root: string;
let user: string;
let dir: string;
let bin: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rdv installer-')); // a space, as in many Windows user names
  user = join(root, 'user');
  dir = join(user, '.rendezvous', 'src');
  bin = join(user, 'bin');
  mkdirSync(user);
  served = { ...files };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const CLI = () => join(dir, 'impl', 'packages', 'cli', 'dist', 'src', 'bin.js');
const MCP = () => join(dir, 'impl', 'packages', 'mcp', 'dist', 'src', 'bin.js');

function env(extra: Record<string, string> = {}): Record<string, string> {
  const e = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !k.startsWith('RDV_') && !/^(https?|no|all)_proxy$/i.test(k))) as Record<string, string>;
  return { ...e, HOME: user, USERPROFILE: user, RDV_DIR: dir, RDV_BIN_DIR: bin, RDV_UPDATE_CHECK: 'off', ...extra };
}
/** A PATH with Node and the system's basic tools, but neither git nor npm. */
function pathWithoutGit(): string {
  const tools = join(root, 'tools');
  mkdirSync(tools, { recursive: true });
  for (const t of ['sh', 'curl', 'mktemp', 'mkdir', 'mv', 'cp', 'rm', 'rmdir', 'ls', 'cat', 'chmod', 'grep', 'dirname', 'uname', 'tr']) {
    // Through the full PATH, not a link: a tool there can be a wrapper that looks up the real one.
    writeFileSync(join(tools, t), `#!/bin/sh\nPATH='${process.env.PATH}' exec ${t} "$@"\n`, { mode: 0o755 });
  }
  if (!existsSync(join(tools, 'node'))) symlinkSync(process.execPath, join(tools, 'node'));
  return tools;
}
const run = (text: string, extra: Record<string, string> = {}, args: string[] = []) =>
  new Promise<{ code: number | null; out: string }>((resolve) => {
    const script = join(root, NAME);
    writeFileSync(script, text.replace('https://github.com/omernesh/rendezvous/releases/download', base));
    // On Windows Git and npm sit beside Node in folders the installer needs, so only the POSIX run proves they are not used.
    const e = WIN ? env(extra) : env({ PATH: pathWithoutGit(), ...extra });
    const p = WIN ? spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { env: e }) : spawn('/bin/sh', [script, ...args], { env: e });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out }));
  });
const pinned = () => pin(NAME, unpinned(NAME), VERSION, files);

describe('the installer with a release', () => {
  it('installs rdv and rdv-mcp with only Node, and both run', async () => {
    const r = await run(pinned());
    expect(r.out).toContain('Rendezvous is installed.');
    expect(r.code).toBe(0);
    const v = WIN ? spawnSync('cmd.exe', ['/d', '/c', join(bin, 'rdv.cmd'), '--version'], { env: env(), encoding: 'utf8' }) : spawnSync(join(bin, 'rdv'), ['--version'], { env: env(), encoding: 'utf8' });
    expect(v.stdout.trim()).toBe(VERSION);
    const made = spawnSync(process.execPath, [CLI(), 'init', '--email', 'alex@example.com', '--relay', 'wss://relay.example.com'], { env: env(), encoding: 'utf8' });
    expect(made.stderr).toBe('');
    expect(made.status).toBe(0);
    // Run again, it is an update: no first steps for somebody who has an agent (NOTES 174).
    expect(r.out).toContain('Next steps');
    const again = await run(pinned());
    expect(again.code).toBe(0);
    expect(again.out).toContain('You already have an agent here');
    expect(again.out).not.toContain('Next steps');

    // The plugin's launcher finds these files as it finds a build, and the server sees the same agent.
    const launcher = join(REPO, 'plugins', 'rendezvous', 'server', 'start.mjs');
    const transport = new StdioClientTransport({ command: process.execPath, args: [launcher], env: env(), cwd: user, stderr: 'pipe' });
    const client = new Client({ name: 'installer-test', version: '0' });
    await client.connect(transport);
    try {
      const call = async (name: string, args = {}) => ((await client.callTool({ name, arguments: args })).content as Array<{ text: string }>)[0].text;
      expect(await call('rdv_status')).toMatch(/"initialized": ?true/);
      // The listener is offered (this client shows no form, so it stops there), not refused as with the plugin alone.
      const service = await call('rdv_service', { action: 'install' });
      expect(service).not.toContain('needs the full Rendezvous install');
    } finally {
      await client.close();
    }
  }, 90_000);

  /** Name an app as the site's one line does. */
  const naming = (app: string) => run(pinned(), WIN ? { RDV_CONNECT: app } : {}, WIN ? [] : [app]);

  it('shows commands that work at once, before PATH is changed (issue #248)', async () => {
    const r = await run(pinned());
    const line = r.out.split('\n').find((l) => / whoami\s*$/.test(l))!.trim();
    expect(line).toContain(bin);
    // The list of apps below it, too.
    expect(r.out).toContain(`To connect one:  ${line.replace(/ whoami$/, '')} connect `);
    if (WIN) {
      // The site's line runs it through iex, in the window itself: there `rdv` works at once, and nothing is saved (NOTES 174).
      const script = join(root, NAME);
      const own = `iex (Get-Content -Raw -Encoding UTF8 '${script}'); rdv --version; [Environment]::GetEnvironmentVariable('Path', 'User')`;
      const p = await promisify(execFile)('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', own], { env: env(), encoding: 'utf8' });
      expect(p.stdout).toContain("In this window 'rdv' works already");
      expect(p.stdout).toMatch(/\n {2}rdv whoami\r?\n/);
      const after = p.stdout.split(/\r?\n/).slice(p.stdout.split(/\r?\n/).lastIndexOf(VERSION));
      expect(after[0]).toBe(VERSION);
      expect(after.join('\n')).not.toContain(bin);
      return;
    }
    // The line to paste makes `rdv` work in this window.
    const paste = r.out.split('\n').find((l) => l.includes('export PATH='))!;
    expect(spawnSync('sh', ['-c', `${paste}\nrdv --version`], { env: env(), encoding: 'utf8' }).stdout.trim()).toBe(VERSION);
    expect(spawnSync('sh', ['-c', line], { env: env(), encoding: 'utf8' }).stderr).toContain('rdv init');
    const there = await run(pinned(), { PATH: `${bin}:${process.env.PATH}` });
    expect(there.out).toContain('\n  rdv whoami\n');
    expect(there.out).toContain('To connect one:  rdv connect ');
  }, 60_000);

  it.skipIf(WIN)('without Node.js, names the command for this system only where it brings 20 or newer', async () => {
    const tools = join(root, 'system');
    mkdirSync(tools);
    const tool = (name: string, body: string) => writeFileSync(join(tools, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    for (const t of ['sed', 'tr']) tool(t, `PATH='${process.env.PATH}' exec ${t} "$@"`);
    const said = (app: string[] = []) => spawnSync('/bin/sh', ['-s', '--', ...app], { input: read('install.sh'), env: { HOME: user, PATH: tools }, encoding: 'utf8' }).stderr;
    tool('uname', 'echo Darwin');
    expect(said()).toMatch(/latest-v26\.x[^]*&& open "\$f"\nClick through it, then run this installer again\. Claude Desktop needs no Node\.js/);
    expect(said(['codex'])).not.toContain('Claude Desktop');
    tool('brew', ':');
    expect(said(['codex'])).toContain('brew install node,');
    tool('uname', 'echo Linux');
    tool('apt-get', ':');
    tool('apt-cache', "printf 'nodejs:\\n  Installed: (none)\\n  Candidate: 1:20.19.2+dfsg-1\\n'");
    expect(said()).toContain('sudo apt-get install nodejs');
    tool('apt-cache', "printf 'nodejs:\\n  Candidate: 18.19.1+dfsg-6ubuntu5\\n'");
    expect(said()).toContain('setup_lts.x | sudo -E bash - && sudo apt-get install -y nodejs');
    tool('snap', ':');
    expect(said()).toContain('sudo snap install node --classic,');
    expect(said()).not.toContain('apt-get');
  });

  it('connects the app it is named, in the same run (issue #194)', async () => {
    const r = await naming('cursor');
    expect(r.code).toBe(0);
    expect(r.out).toContain('Added Rendezvous to Cursor');
    expect(r.out).toContain('Set up Rendezvous');
    expect(r.out).not.toContain('Next steps');
    const { rendezvous } = JSON.parse(readFileSync(join(user, '.cursor', 'mcp.json'), 'utf8')).mcpServers;
    // Full paths: the app needs neither PATH nor a new terminal.
    expect(existsSync(rendezvous.command)).toBe(true);
    expect(rendezvous.args[0]).toBe(MCP());
  }, 60_000);

  it('says so when the app could not be connected, and refuses what is no name before it installs', async () => {
    const r = await naming('nosuchapp');
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('unknown app');
    expect(r.out.replace(/\s+/g, ' ')).toContain('Rendezvous is installed, but it was not added to');
    expect(existsSync(CLI())).toBe(true);
    rmSync(dir, { recursive: true });
    const bad = await naming('cursor;id');
    expect(bad.code).not.toBe(0);
    expect(bad.out).toContain("not an app's name");
    expect(existsSync(dir)).toBe(false);
  }, 60_000);

  it('updates in place, and removes nothing of the agents beside it', async () => {
    expect((await run(pinned())).code).toBe(0);
    const agent = join(user, '.rendezvous', 'default', 'agent.json');
    mkdirSync(dirname(agent), { recursive: true });
    writeFileSync(agent, '{}');
    writeFileSync(CLI(), 'an older release');
    expect((await run(pinned())).code).toBe(0);
    expect(readFileSync(CLI(), 'utf8')).toBe(files['rdv.mjs']);
    expect(readFileSync(agent, 'utf8')).toBe('{}');
  }, 60_000);

  it('installs nothing when one file is not the expected one, or is missing', async () => {
    served['rdv-mcp.mjs'] += '// changed on the way\n';
    const bad = await run(pinned());
    expect(bad.code).not.toBe(0);
    expect(bad.out.replace(/\s+/g, ' ')).toContain('is not the file this installer expects');
    expect(bad.out.replace(/\s+/g, ' ')).toContain('may have been cut off');
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(bin)).toBe(false);
    delete served['rdv-mcp.mjs'];
    const missing = await run(pinned());
    expect(missing.code).not.toBe(0);
    expect(missing.out).toContain('could not download');
    expect(existsSync(dir)).toBe(false);
  }, 60_000);

  it('leaves a folder it did not make alone', async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'mine.txt'), 'x');
    const r = await run(pinned());
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('was not made by this installer');
    expect(existsSync(CLI())).toBe(false);
  }, 60_000);

  it.skipIf(WIN)('builds from source without a release, when asked to, and where a clone already is', async () => {
    const needsGit = 'git is required';
    expect((await run(unpinned(NAME))).out).toContain(needsGit);
    expect((await run(pinned(), { RDV_FROM_SOURCE: '1' })).out).toContain(needsGit);
    for (const off of ['0', 'false', 'No']) expect((await run(pinned(), { RDV_FROM_SOURCE: off })).code, off).toBe(0);
    rmSync(dir, { recursive: true, force: true });
    expect((await run(pinned(), { RDV_REPO: 'https://example.com/fork' })).out).toContain(needsGit);
    mkdirSync(join(dir, '.git'), { recursive: true });
    expect((await run(pinned())).out).toContain(needsGit);
  }, 60_000);

  it.skipIf(WIN)('replaces the ready-made files when a build from source is asked for', async () => {
    expect((await run(pinned())).code).toBe(0);
    const tools = pathWithoutGit();
    // Stand-ins: git answers with an empty clone, so the installer stops right after it.
    for (const t of ['git', 'npm']) {
      writeFileSync(join(tools, t), '#!/bin/sh\n[ "$1" = clone ] && { [ ! -e "$3" ] || exit 9; mkdir -p "$3/.git"; }\nexit 0\n');
      chmodSync(join(tools, t), 0o755);
    }
    const r = await run(pinned(), { RDV_FROM_SOURCE: '1' });
    expect(r.out).toContain('Replacing the ready-made files');
    expect(r.out).toContain('is https://github.com/omernesh/rendezvous the Rendezvous repo?');
    expect(existsSync(join(dir, '.git'))).toBe(true);
  }, 60_000);
});

describe('the pins', () => {
  it.each(['install.sh', 'install.ps1'])('%s holds a whole release or none', (name) => {
    const values = [...read(name).matchAll(/^ *\$?(?:RELEASE|SHA_\w+|Release|Sha\w+) ?= ?'([^']*)'\r?$/gm)].map((m) => m[1]);
    expect(values).toHaveLength(4);
    if (values.some(Boolean)) {
      expect(values[0]).toMatch(/^\d+\.\d+\.\d+$/);
      for (const v of values.slice(1)) expect(v).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('both installers pin the same release', () => {
    const values = (name: string) => [...read(name).matchAll(/^ *\$?(?:RELEASE|SHA_\w+|Release|Sha\w+) ?= ?'([^']*)'\r?$/gm)].map((m) => m[1]);
    expect(values('install.sh')).toEqual(values('install.ps1'));
  });

  it.each(['install.sh', 'install.ps1'])('%s refuses other files under the same version', (name) => {
    const text = pin(name, unpinned(name), '1.2.3', files);
    expect(pin(name, text, '1.2.3', files)).toBe(text);
    expect(() => pin(name, text, '1.2.3', { ...files, 'rdv.mjs': 'other' })).toThrow('raise the version');
    expect(pin(name, text, '1.2.4', { ...files, 'rdv.mjs': 'other' })).toContain("'1.2.4'");
  });

  it('the files hold no path of the machine that built them', () => {
    for (const [name, text] of Object.entries(files)) expect(text, name).not.toContain(join(REPO, 'impl'));
  });
});
