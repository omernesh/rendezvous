// The Claude Desktop extension (NOTES 133): unpacked and started the way its manifest says, it is a working server.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { VERSION } from '@rendezvous/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UpdateCheck, updateCheckFromEnv } from '../src/updates.js';
// @ts-expect-error a plain script without types
import { crc32 as crc32Script, mcpb as mcpbScript } from '../../../scripts/mcpb.mjs';
// @ts-expect-error a plain script without types
import { pinSum as pinSumScript, releaseFiles } from '../../../scripts/release.mjs';

const pinSum = pinSumScript as (page: string, version: string, sum: string) => string;
const mcpb = mcpbScript as (version: string, files: Record<string, string>) => Buffer;
const crc32 = crc32Script as (data: Buffer) => number;
let files: Record<string, string>;
let root: string;
beforeAll(async () => {
  files = await releaseFiles();
  root = mkdtempSync(join(tmpdir(), 'rdv ext-'));
}, 60_000);
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Read a zip by its central directory, as unzippers do, checking every sum. */
function unzip(z: Buffer): Record<string, Buffer> {
  const end = z.length - 22;
  expect(z.toString('latin1', end, end + 4)).toBe('PK\x05\x06');
  const out: Record<string, Buffer> = {};
  let p = z.readUInt32LE(end + 16);
  for (let i = 0; i < z.readUInt16LE(end + 10); i++) {
    expect(z.toString('latin1', p, p + 4)).toBe('PK\x01\x02');
    const [sum, size, n, at] = [z.readUInt32LE(p + 16), z.readUInt32LE(p + 24), z.readUInt16LE(p + 28), z.readUInt32LE(p + 42)];
    const name = z.toString('utf8', p + 46, p + 46 + n);
    const data = z.subarray(at + 30 + n, at + 30 + n + size);
    expect(z.toString('utf8', at + 30, at + 30 + n)).toBe(name);
    expect(crc32(data), name).toBe(sum);
    out[name] = data;
    p += 46 + n;
  }
  expect(p).toBe(end);
  return out;
}

describe('the Claude Desktop extension', () => {
  it('starts as its manifest says, with no terminal, and carries the plugin\'s own server', async () => {
    const z = mcpb(VERSION, files);
    expect(mcpb(VERSION, files).equals(z)).toBe(true);
    const all = unzip(z);
    expect(Object.keys(all).sort()).toEqual(['LICENSE', 'THIRD-PARTY-LICENSES.txt', 'icon.png', 'manifest.json', 'server/rdv-mcp.mjs']);
    expect(all['server/rdv-mcp.mjs'].toString()).toBe(files['rdv-mcp.mjs']);
    const ext = join(root, 'ext');
    for (const [name, data] of Object.entries(all)) {
      mkdirSync(dirname(join(ext, name)), { recursive: true });
      writeFileSync(join(ext, name), data);
    }
    const m = JSON.parse(readFileSync(join(ext, 'manifest.json'), 'utf8'));
    expect(m).toMatchObject({ manifest_version: '0.3', name: 'rendezvous', version: VERSION });
    expect(all[m.server.entry_point]).toBeDefined();
    const { command, args, env } = m.server.mcp_config as { command: string; args: string[]; env: Record<string, string> };
    expect(command).toBe('node');
    const base = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !k.startsWith('RDV_'))) as Record<string, string>;
    const client = new Client({ name: 'claude-ai', version: '1' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: args.map((a) => a.replaceAll('${__dirname}', ext)),
        env: { ...base, HOME: root, USERPROFILE: root, RDV_UPDATE_CHECK: 'off', ...env },
        stderr: 'ignore',
      }),
    );
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toContain('rdv_init');
      expect((await client.callTool({ name: 'rdv_status', arguments: {} })).isError).not.toBe(true);
    } finally {
      await client.close();
    }
  }, 60_000);

  it('its zip checksum is the standard one', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });

  it('the site names the sum of the pinned release, or none', () => {
    const page = 'x<!-- mcpb-sha256 --><!-- /mcpb-sha256 -->y';
    const once = pinSum(page, '1.2.3', 'ab'.repeat(32));
    expect(once).toContain('1.2.3');
    expect(once).toContain('ab'.repeat(32));
    expect(pinSum(once, '1.2.4', 'cd'.repeat(32))).not.toContain('abab');
    expect(() => pinSum('no place for it', '1.2.3', 'ab')).toThrow();
    expect(readFileSync(new URL('../../../../site/index.html', import.meta.url), 'utf8')).toMatch(/<!-- mcpb-sha256 -->.*<!-- \/mcpb-sha256 -->/s);
  });

  it('an update notice says to download the extension again', async () => {
    const home = { dir: mkdtempSync(join(root, 'home-')), initialized: () => true };
    const u = new UpdateCheck(home, { ...updateCheckFromEnv({}, 'extension')!, current: '0.1.0', fetch: async () => new Response('{"version":"0.2.0"}') });
    await u.check();
    expect(u.notice()?.note).toContain('download the new extension');
  });
});
