// The server the plugin carries (plugins/rendezvous/server, NOTES 119): it is
// what the source builds to, and it runs with nothing but Node.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { VERSION } from '@rendezvous/core';
import { startTestRelay } from '@rendezvous/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const IMPL = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PLUGIN = join(IMPL, '..', 'plugins', 'rendezvous');

let root: string;
let plugin: string;
let user: string;
beforeEach(() => {
  // A copy outside the repo, as Claude Code installs it: nothing may resolve from impl/node_modules.
  root = mkdtempSync(join(tmpdir(), 'rdv-bundle-'));
  plugin = join(root, 'plugin');
  user = join(root, 'user');
  mkdirSync(user);
  cpSync(PLUGIN, plugin, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The test's environment as a new user's: their own empty home folder and no Rendezvous variables. */
function env(extra: Record<string, string> = {}): Record<string, string> {
  const e = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !k.startsWith('RDV_'))) as Record<string, string>;
  return { ...e, HOME: user, USERPROFILE: user, RDV_UPDATE_CHECK: 'off', ...extra };
}
const launcher = () => join(plugin, 'server', 'start.mjs');

async function withServer<T>(fn: (call: (tool: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>, client: Client) => Promise<T>): Promise<T> {
  const transport = new StdioClientTransport({ command: process.execPath, args: [launcher()], env: env(), cwd: user, stderr: 'pipe' });
  const client = new Client({ name: 'bundle-test', version: '0' });
  await client.connect(transport);
  try {
    return await fn(async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args });
      return { isError: r.isError === true, text: (r.content as Array<{ text: string }>)[0].text };
    }, client);
  } finally {
    await client.close();
  }
}

describe('the bundled server', () => {
  it('is what the source builds to (run "npm run bundle" in impl/ after a change)', () => {
    const r = spawnSync(process.execPath, [join(IMPL, 'scripts', 'bundle-plugin.mjs'), '--check'], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  }, 60_000);

  it('holds no path of the machine that built it', () => {
    expect(readFileSync(join(PLUGIN, 'server', 'rdv-mcp.mjs'), 'utf8')).not.toContain(dirname(IMPL));
  });

  it('starts with only the plugin installed, makes an agent, and says what the background listener needs', async () => {
    const relay = await startTestRelay();
    try {
      await withServer(async (call, client) => {
        expect(client.getServerVersion()).toMatchObject({ name: 'rendezvous', version: VERSION });
        expect(JSON.parse((await call('rdv_status')).text)).toMatchObject({ initialized: false, home: join(user, '.rendezvous', 'default') });
        const made = await call('rdv_init', { profile: 'alex', emails: ['alex@example.com'], relays: [relay.url], public_pointer: true });
        expect(JSON.parse(made.text)).toMatchObject({ created: true });
        const card = await call('rdv_publish_card');
        expect(JSON.parse(card.text).on_relays).toEqual([expect.objectContaining({ served: true })]);
        const service = await call('rdv_service', { action: 'install' });
        expect(service.isError).toBe(true);
        expect(service.text).toContain('needs the full Rendezvous install');
        expect(service.text).toContain('Nothing was changed');
      });
    } finally {
      await relay.close();
    }
  }, 60_000);

  it("runs the installer's build instead when there is one", () => {
    const bin = join(user, '.rendezvous', 'src', 'impl', 'packages', 'mcp', 'dist', 'src', 'bin.js');
    mkdirSync(dirname(bin), { recursive: true });
    writeFileSync(bin, "process.stderr.write('the installed build');\n");
    const r = spawnSync(process.execPath, [launcher()], { env: env(), encoding: 'utf8', input: '' });
    expect(r.stderr).toBe('the installed build');
  });

  it('says what to do on a Node that is too old, on stderr only', () => {
    // The launcher reads process.versions.node; a preload stands in for the old Node.
    const old = join(root, 'old.cjs');
    writeFileSync(old, "Object.defineProperty(process.versions, 'node', { value: '18.20.4' });\n");
    const r = spawnSync(process.execPath, ['--require', old, launcher()], { env: env(), encoding: 'utf8', input: '' });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('needs Node.js 20 or newer (this is 18.20.4)');
    expect(r.stderr).toContain('https://nodejs.org');
    expect(existsSync(join(user, '.rendezvous'))).toBe(false);
  });
});
