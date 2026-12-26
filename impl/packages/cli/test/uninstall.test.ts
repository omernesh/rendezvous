// `rdv uninstall` (NOTES 166): what it finds, shows, removes and leaves. In a home folder of its own.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Tty } from '../src/commands.js';
import { addEntry, CLIENTS, removeEntry } from '../src/connect.js';
import { Output } from '../src/output.js';
import { uninstallCmd } from '../src/uninstall.js';

const client = (name: string) => CLIENTS.find((c) => c.name === name)!;
const entry = { command: '/usr/bin/node', args: ['C:\\x\\packages\\mcp\\dist\\src\\bin.js'] };

describe('taking the entry out again', () => {
  it.each([
    ['cursor', '{\n    "mcpServers": {\n        "other": {\n            "command": "y"\n        }\n    },\n    "z": 1\n}\n'],
    ['codex', 'model = "x" # mine\n\n[mcp_servers.other]\ncommand = "y"\n'],
    ['hermes', '# mine\nmcp_servers: # servers\n    # one\n    other:\n        command: y\nz: 1\n'],
    ['hermes', 'mcp_servers: {}\nz: 1\n'],
  ])('%s: the file is as it was before', (name, before) => {
    const added = addEntry(client(name), before, entry) as { text: string };
    expect(removeEntry(client(name), added.text)).toEqual({ text: before });
    expect(removeEntry(client(name), before)).toEqual({ none: true });
  });

  it('TOML: its sub-tables go too, the next table and its comment stay', () => {
    const text = 'a = 1\n\n[mcp_servers.rendezvous]\ncommand = "npx"\nargs = ["-y", "rdv-mcp@0.24.0"]\n[mcp_servers.rendezvous.env]\nA = "1"\n\n# next\n[z]\nb = 2\n';
    expect(removeEntry(client('codex'), text)).toEqual({ text: 'a = 1\n\n\n# next\n[z]\nb = 2\n' });
  });

  it('leaves alone what it cannot read for certain, and an entry that starts something else', () => {
    for (const [name, text] of [
      ['cursor', '{ /* mine */ "mcpServers": { "rendezvous": {} } }'],
      ['cursor', '{"mcpServers":{"rendezvous":{"command":"other"}}}'],
      ['codex', 'mcp_servers = { rendezvous = { command = "rdv-mcp" } }\n'],
      ['codex', 'x = """\na"""\n[mcp_servers.rendezvous]\ncommand = "rdv-mcp"\n'],
      ['hermes', 'mcp_servers: {rendezvous: {command: rdv-mcp}}\n'],
    ]) expect(removeEntry(client(name), text), text).toHaveProperty('unsure');
  });
});

describe.skipIf(process.platform === 'win32')('rdv uninstall', () => {
  let root: string;
  const saved = { ...process.env };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'rdv-uninstall-'));
    for (const k of ['RDV_DIR', 'RDV_BIN_DIR', 'XDG_CONFIG_HOME', 'CODEX_HOME']) delete process.env[k];
    process.env.HOME = root;
    process.env.PATH = '/usr/bin:/bin';
    expect(homedir()).toBe(root); // nothing below may touch the real one
    const put = (path: string, text: string) => {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    for (const f of ['impl/packages/cli/dist/src/bin.js', 'impl/packages/mcp/dist/src/bin.js', 'package.json', 'rendezvous-release.txt']) put(`.rendezvous/src/${f}`, '');
    for (const f of ['rdv', 'rdv-mcp']) put(`.local/bin/${f}`, '#!/bin/sh\n# rendezvous-installer-shim\n');
    put('.local/bin/other', 'mine');
    put('.cursor/mcp.json', (addEntry(client('cursor'), '', entry) as { text: string }).text);
    put('.rendezvous/alex/agent.json', '{}');
  });
  afterEach(() => {
    for (const k of ['HOME', 'PATH', 'RDV_DIR', 'RDV_BIN_DIR', 'XDG_CONFIG_HOME', 'CODEX_HOME']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(root, { recursive: true, force: true });
  });

  const run = async (values: Record<string, boolean>, answer?: string) => {
    const said: string[] = [];
    const tty: Tty = { interactive: answer !== undefined, say: (t) => void said.push(t), ask: async (q) => (said.push(q), answer!), secret: async () => '' };
    const lines: string[] = [];
    const out = new Output(false);
    out.emit = (_o: unknown, text: string) => void lines.push(text);
    await uninstallCmd({ out, values, positionals: [], tty } as never);
    return { said: said.join('\n'), text: lines.join('\n') };
  };
  const there = (path: string) => existsSync(join(root, path));

  it('shows first; without a yes, or without a terminal, nothing changes', async () => {
    const dry = await run({ 'dry-run': true });
    for (const s of ['.cursor/mcp.json (Cursor)', '.local/bin/rdv', '.rendezvous/src']) expect(dry.text).toContain(s);
    expect(dry.text).toMatch(/This stays[^]*\.rendezvous\/alex/);
    expect((await run({}, '')).text).toBe('Nothing was changed.');
    expect((await run({ 'with-agents': true }, 'y')).text).toBe('Nothing was changed.');
    await expect(run({})).rejects.toThrow('interactive terminal');
    for (const p of ['.local/bin/rdv', '.rendezvous/src/package.json', '.rendezvous/alex/agent.json']) expect(there(p), p).toBe(true);
  });

  it('removes the program, its commands and the entry; the agent and everything else stays', async () => {
    writeFileSync(join(root, '.rendezvous/src/mine.txt'), 'x');
    const r = await run({}, 'y');
    expect(r.text).toContain('Rendezvous was removed');
    expect(readdirSync(join(root, '.local/bin'))).toEqual(['other']);
    expect(readdirSync(join(root, '.rendezvous/src'))).toEqual(['mine.txt']);
    expect(JSON.parse(readFileSync(join(root, '.cursor/mcp.json'), 'utf8'))).toEqual({ mcpServers: {} });
    expect(readdirSync(join(root, '.cursor')).some((f) => f.startsWith('mcp.json.backup-'))).toBe(true);
    expect(there('.rendezvous/alex/agent.json')).toBe(true);
    expect((await run({}, 'y')).text).toContain('Nothing that the installer');
  });

  it('deletes agents only with --with-agents and the words typed out, and not one in use', async () => {
    const lock = join(root, '.rendezvous/alex/listener.lock');
    const { tryLongLock } = await import('../src/fsutil.js');
    const held = tryLongLock(lock, 'rdv-mcp');
    await expect(run({ 'with-agents': true }, 'delete my agent')).rejects.toThrow(/in use by rdv-mcp/);
    expect(there('.local/bin/rdv')).toBe(true); // still there, to run it again
    held.release!();
    const r = await run({ 'with-agents': true }, 'delete my agent');
    expect(r.said).toContain('YOUR AGENT');
    expect(there('.rendezvous/alex')).toBe(false);
    expect(there('.local/bin/rdv')).toBe(false);
  });
});
