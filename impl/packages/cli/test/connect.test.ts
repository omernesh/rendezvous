// `rdv connect` (issue #171): one entry goes into an app's config, and nothing else in it changes. No network.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { VERSION } from '@rendezvous/core';
import { addEntry, CLIENTS, raiseEntry, serverEntry, snippet } from '../src/connect.js';

const RDV = fileURLToPath(new URL('../dist/src/bin.js', import.meta.url));
const SERVER = fileURLToPath(new URL('../../mcp/dist/src/bin.js', import.meta.url));
const posix = process.platform !== 'win32';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'rdv connect ')));
  dirs.push(d);
  return d;
};
const client = (name: string) => CLIENTS.find((c) => c.name === name)!;
const entry = { command: '/usr/bin/node', args: ['C:\\Users\\Zoë "Z"\\bin.js'] };
const text = (name: string, before: string) => {
  const r = addEntry(client(name), before, entry);
  if (!('text' in r)) throw new Error(JSON.stringify(r));
  return r.text;
};

/** The real command, with a home of its own. */
function rdv(home: string, ...args: string[]) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'), XDG_CONFIG_HOME: '', CODEX_HOME: '' };
  const r = spawnSync(process.execPath, [RDV, 'connect', ...args], { env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe('the entry in each format', () => {
  it('JSON: keeps the rest, the indent and the line ends', () => {
    const before = '{\r\n\t"theme": "dark",\r\n\t"mcpServers": {\r\n\t\t"other": { "command": "x", "env": { "KEY": "secret" } }\r\n\t},\r\n\t"z": [1, 2]\r\n}\r\n';
    const after = text('cursor', before);
    expect(after).toMatch(/^\{\r\n\t"theme"/);
    expect(after.replace(/\r\n/g, '')).not.toContain('\n');
    const was = JSON.parse(before);
    expect(JSON.parse(after)).toEqual({ ...was, mcpServers: { ...was.mcpServers, rendezvous: entry } });
    expect(addEntry(client('cursor'), after, entry)).toEqual({ already: true });
    // A byte order mark, as Notepad writes it.
    expect(text('cursor', `\uFEFF{}`)).toMatch(/^\uFEFF\{/);
  });

  it('JSON: each app\'s own shape in a new file', () => {
    expect(JSON.parse(text('claude-desktop', ''))).toEqual({ mcpServers: { rendezvous: entry } });
    expect(JSON.parse(text('vscode', '\n'))).toEqual({ servers: { rendezvous: { type: 'stdio', ...entry } } });
    expect(JSON.parse(text('muse', ''))).toEqual({ schema_version: 1, mcpServers: { rendezvous: entry } });
  });

  it('JSON: leaves alone what it can\'t read for certain', () => {
    for (const odd of ['{ // a comment\n }', '{"a":1,}', '[]', 'null', '{"mcpServers":[]}', '{"mcpServers":null}', '{']) {
      expect(addEntry(client('cursor'), odd, entry), odd).toHaveProperty('unsure');
    }
  });

  it('TOML: adds a table at the end and changes nothing before it', () => {
    const before = 'model = "x" # mine\n\n[mcp_servers.other]\ncommand = "y"\n\n[profiles.a]\nb = 1';
    const after = text('codex', before);
    expect(after.startsWith(`${before}\n\n[mcp_servers.rendezvous]\n`)).toBe(true);
    expect(text('codex', '')).toBe('[mcp_servers.rendezvous]\ncommand = "/usr/bin/node"\nargs = ["C:\\\\Users\\\\Zoë \\"Z\\"\\\\bin.js"]\n');
    for (const there of [after, '[ "mcp_servers" . \'rendezvous\' ]\n', '[mcp_servers.rendezvous.env]\nA = "1"\n']) expect(addEntry(client('codex'), there, entry), there).toEqual({ already: true });
    for (const odd of ['mcp_servers = { a = { command = "x" } }\n', 'mcp_servers.a.command = "x"\n', 'x = """\nnever ends\n']) expect(addEntry(client('codex'), odd, entry), odd).toHaveProperty('unsure');
    // A server whose name only starts like ours is another one.
    expect(text('codex', '[mcp_servers.rendezvous2]\ncommand = "x"\n')).toContain('[mcp_servers.rendezvous]');
  });

  it('YAML: adds to the map that is there, with its indent, or makes one', () => {
    const block = 'rendezvous:\n    command: "/usr/bin/node"\n';
    expect(text('hermes', 'model: x\n')).toContain(`model: x\nmcp_servers:\n  ${block}`);
    expect(text('hermes', 'mcp_servers: {}\nz: 1\n')).toMatch(/^mcp_servers:\n {2}rendezvous:\n[^]*\nz: 1\n$/);
    const before = '# mine\nmcp_servers: # servers\n\n    # one\n    other:\n        command: y\nz: 1\n';
    const after = text('hermes', before);
    expect(after).toBe(before.replace('# servers\n', `# servers\n    rendezvous:\n        command: "/usr/bin/node"\n        args: ["C:\\\\Users\\\\Zoë \\"Z\\"\\\\bin.js"]\n`));
    expect(addEntry(client('hermes'), after, entry)).toEqual({ already: true });
    for (const odd of ['mcp_servers: {a: {command: x}}\n', 'mcp_servers: *x\n', 'mcp_servers:\n  - a\n', 'a: 1\n---\nb: 2\n', '{a: 1}\n']) expect(addEntry(client('hermes'), odd, entry), odd).toHaveProperty('unsure');
  });

  it.runIf(posix)('is read by real TOML and YAML parsers as meant', () => {
    const py = (code: string, input: string) => {
      const r = spawnSync('python3', ['-c', code], { input, encoding: 'utf8' });
      return r.status === 0 ? JSON.parse(r.stdout) : null;
    };
    const toml = py('import sys,json,tomllib;print(json.dumps(tomllib.loads(sys.stdin.read())))', text('codex', 'a = 1\n[mcp_servers.other]\ncommand = "y"\n'));
    if (toml) expect(toml).toEqual({ a: 1, mcp_servers: { other: { command: 'y' }, rendezvous: entry } });
    const yaml = py('import sys,json,yaml;print(json.dumps(yaml.safe_load(sys.stdin.read())))', text('hermes', 'a: 1\nmcp_servers:\n  other:\n    command: y\nb: 2\n'));
    if (yaml) expect(yaml).toEqual({ a: 1, mcp_servers: { rendezvous: entry, other: { command: 'y' } }, b: 2 });
  });
});

describe('the paths in the entry', () => {
  it.runIf(posix)('names Node as the PATH does, not by a path that an upgrade removes', () => {
    const d = temp();
    mkdirSync(join(d, 'Cellar', '24.1.0'), { recursive: true });
    mkdirSync(join(d, 'bin'));
    const real = join(d, 'Cellar', '24.1.0', 'node');
    writeFileSync(real, '');
    symlinkSync(real, join(d, 'bin', 'node'));
    const at = (PATH: string) => serverEntry({ platform: 'linux', home: d, env: { PATH } }, ['--profile', 'alex'], SERVER, real);
    expect(at(`/nowhere:${join(d, 'bin')}`)).toEqual({ command: join(d, 'bin', 'node'), args: [SERVER, '--profile', 'alex'] });
    expect(at('/nowhere').command).toBe(real);
    expect(() => serverEntry({ platform: 'linux', home: d, env: {} }, [], join(d, 'none.js'))).toThrow('not installed next to');
  });
});

describe('Claude Desktop on Windows', () => {
  const at = (home: string) => {
    const p = { platform: 'win32' as const, home, env: { APPDATA: join(home, 'R'), LOCALAPPDATA: join(home, 'L') } };
    return { file: client('claude-desktop').file!(p), note: client('claude-desktop').note!(p) };
  };
  it('uses the packaged app\'s own folder when there is one, and says so when both have a config', () => {
    const home = temp();
    const usual = join(home, 'R', 'Claude');
    const own = join(home, 'L', 'Packages', 'Claude_abc123', 'LocalCache', 'Roaming', 'Claude');
    const config = 'claude_desktop_config.json';
    expect(at(home)).toEqual({ file: join(usual, config), note: undefined });
    // Another app's package, and one of Claude's that has no settings of its own yet.
    mkdirSync(join(home, 'L', 'Packages', 'Other_1', 'LocalCache', 'Roaming', 'Claude'), { recursive: true });
    mkdirSync(join(home, 'L', 'Packages', 'Claude_abc123'));
    expect(at(home).file).toBe(join(usual, config));
    mkdirSync(own, { recursive: true });
    expect(at(home)).toEqual({ file: join(own, config), note: undefined });
    mkdirSync(usual, { recursive: true });
    writeFileSync(join(usual, config), '{}');
    expect(at(home).file).toBe(join(own, config));
    expect(at(home).note).toContain(join(usual, config));
  });
});

describe('rdv connect', () => {
  it('lists the apps it finds, and what is connected', () => {
    const home = temp();
    expect(rdv(home).out).toContain('No app that this command knows');
    mkdirSync(join(home, '.cursor'));
    mkdirSync(join(home, '.codex'));
    expect(rdv(home, 'codex').code).toBe(0);
    const { out } = rdv(home);
    expect(out).toMatch(/cursor +not connected yet/);
    expect(out).toMatch(/codex +connected/);
    expect(out).toContain('rdv connect cursor');
    expect(readdirSync(join(home, '.cursor'))).toEqual([]);
  });

  it('knows ChatGPT: its desktop app reads the same file as Codex', () => {
    const home = temp();
    const first = rdv(home, 'ChatGPT');
    expect(first.code).toBe(0);
    expect(first.out).toContain('Restart the ChatGPT desktop app');
    expect(first.out).toContain('gateway');
    expect(readFileSync(join(home, '.codex', 'config.toml'), 'utf8')).toContain('[mcp_servers.rendezvous]');
    expect(rdv(home, 'codex').out).toContain('Codex CLI already has Rendezvous');
  });

  it('makes the file, starts a server that answers, and changes nothing the second time', () => {
    const home = temp();
    const file = join(home, '.cursor', 'mcp.json');
    const first = rdv(home, 'cursor', '--profile', 'alex');
    expect(first.code).toBe(0);
    expect(first.out).toContain('Restart Cursor');
    expect(first.out).not.toContain('as it was');
    const { command, args } = JSON.parse(readFileSync(file, 'utf8')).mcpServers.rendezvous;
    expect(args.slice(1)).toEqual(['--profile', 'alex']);
    const hello = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    // As an app does it: no shell, and none of the terminal's PATH.
    const said = execFileSync(command, args, { input: `${hello}\n`, env: { HOME: home, USERPROFILE: home, RDV_UPDATE_CHECK: 'off', SystemRoot: process.env.SystemRoot }, encoding: 'utf8', timeout: 60_000 });
    expect(JSON.parse(said.split('\n')[0]).result.serverInfo.name).toMatch(/rendezvous/i);

    const was = readFileSync(file, 'utf8');
    const again = rdv(home, 'cursor');
    expect(again.code).toBe(0);
    expect(again.out).toContain('already has Rendezvous');
    expect(readFileSync(file, 'utf8')).toBe(was);
    expect(readdirSync(dirname(file))).toEqual(['mcp.json']);
  });

  it('raises the version in an entry of ours that npx starts, and changes nothing else', () => {
    const npx = { command: 'npx', args: ['-y', 'rdv-mcp@0.27.0', '--profile', 'work'] };
    for (const name of ['cursor', 'codex', 'hermes', 'vscode']) {
      const c = client(name);
      const r = addEntry(c, '', npx);
      if (!('text' in r)) throw new Error(name);
      expect(raiseEntry(c, r.text, '0.32.0'), name).toEqual({ from: '0.27.0', text: r.text.replace('@0.27.0', '@0.32.0') });
      expect(raiseEntry(c, r.text, '0.27.0'), name).toBeUndefined();
      expect(raiseEntry(c, r.text, '0.26.9'), name).toBeUndefined();
    }
    const c = client('cursor');
    const servers = (o: object) => JSON.stringify({ mcpServers: o });
    // Another entry's version, one in two places, a tag, and an entry that starts something else.
    for (const t of [
      servers({ rendezvous: { command: '/usr/bin/node', args: ['/x/packages/mcp/dist/src/bin.js'] }, other: npx }),
      servers({ rendezvous: npx, other: npx }),
      servers({ rendezvous: { command: 'npx', args: ['-y', 'rdv-mcp@latest'] } }),
      servers({ rendezvous: { command: 'npx', args: ['-y', 'rdv-mcp@0.27.0-beta.1'] } }),
      servers({ rendezvous: { command: 'x' }, other: npx }),
    ]) expect(raiseEntry(c, t, '0.32.0'), t).toBeUndefined();

    const home = temp();
    const file = join(home, '.cursor', 'mcp.json');
    mkdirSync(dirname(file));
    const before = servers({ a: { command: 'b' }, rendezvous: npx });
    writeFileSync(file, before);
    expect(rdv(home, 'cursor', '--dry-run').out).toContain(`Would update Rendezvous in Cursor from 0.27.0 to ${VERSION}`);
    expect(readFileSync(file, 'utf8')).toBe(before);
    const r = JSON.parse(rdv(home, 'cursor', '--json').out);
    expect(r).toMatchObject({ changed: true, from: '0.27.0', to: VERSION });
    expect(readFileSync(file, 'utf8')).toBe(before.replace('0.27.0', VERSION));
    expect(readFileSync(r.backup, 'utf8')).toBe(before);
  });

  it('keeps a copy of the file, its permissions and a link to it', () => {
    const home = temp();
    mkdirSync(join(home, '.gemini'));
    mkdirSync(join(home, 'dotfiles'));
    const real = join(home, 'dotfiles', 'gemini.json');
    const before = '{"mcpServers":{"a":{"command":"b"}}}';
    writeFileSync(real, before, { mode: 0o640 });
    const link = join(home, '.gemini', 'settings.json');
    if (posix) symlinkSync(real, link);
    else writeFileSync(link, before);
    const { out } = rdv(home, 'gemini', '--json');
    const r = JSON.parse(out);
    expect(r).toMatchObject({ event: 'connect', client: 'gemini', changed: true });
    expect(readFileSync(r.backup, 'utf8')).toBe(before);
    expect(Object.keys(JSON.parse(readFileSync(link, 'utf8')).mcpServers)).toEqual(['a', 'rendezvous']);
    if (posix) {
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      for (const f of [real, r.backup]) expect(statSync(f).mode & 0o777).toBe(0o640);
    }
  });

  it('changes nothing on --dry-run or in a file it can\'t read, and shows what to paste', () => {
    const home = temp();
    const dry = rdv(home, 'cursor', '--dry-run');
    expect(dry.code).toBe(0);
    expect(dry.out).toContain('"rendezvous"');
    expect(existsSync(join(home, '.cursor'))).toBe(false);

    mkdirSync(join(home, '.cursor'));
    const file = join(home, '.cursor', 'mcp.json');
    writeFileSync(file, '{ // mine\n}');
    const r = rdv(home, 'cursor');
    expect(r.code).toBe(1);
    expect(r.err).toContain('was not changed');
    expect(r.err).toContain('"rendezvous"');
    expect(readFileSync(file, 'utf8')).toBe('{ // mine\n}');
    expect(readdirSync(join(home, '.cursor'))).toEqual(['mcp.json']);
  });

  it('gives the command for apps that have their own, and names the apps for a wrong one', () => {
    const home = temp();
    expect(rdv(home, 'claude-code').out).toContain('claude plugin install rendezvous@rendezvous');
    expect(rdv(home, 'openclaw').out).toContain("openclaw mcp set rendezvous '{");
    const wrong = rdv(home, 'notepad');
    expect(wrong.code).toBe(2);
    for (const c of CLIENTS) expect(wrong.err).toContain(c.name);
    expect(readdirSync(home)).toEqual([]);
  });

  it('knows every app of the guide, and the same files', () => {
    const guide = readFileSync(new URL('../../../../docs/agents.md', import.meta.url), 'utf8');
    for (const c of CLIENTS) {
      expect(guide, c.name).toContain(`## ${c.title}`);
      if (!c.file) continue;
      expect(snippet(c, entry)).toContain('rendezvous');
    }
  });
});
