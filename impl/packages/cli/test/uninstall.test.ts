// `rdv uninstall` (NOTES 166): what it finds, shows, removes and leaves. In a home folder of its own.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Tty } from '../src/commands.js';
import { addEntry, CLIENTS, removeEntry } from '../src/connect.js';
import { Output } from '../src/output.js';
import type { ServiceRunner } from '../src/service.js';
import { listenerProgram, markedHome, registeredListeners, serviceDefinition } from '../src/service.js';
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

describe('rdv uninstall', () => {
  let root: string;
  /** Stands in for the OS's service manager: a test must never see, let alone remove, this computer's own listeners. */
  let registered: string[];
  const os: ServiceRunner = (argv) => {
    registered.push(argv.join(' '));
    return { code: 1, stdout: '', stderr: '' };
  };
  const saved = { ...process.env };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'rdv-uninstall-'));
    for (const k of ['RDV_DIR', 'RDV_BIN_DIR', 'RDV_HOME', 'XDG_CONFIG_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) delete process.env[k];
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    process.env.APPDATA = join(root, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = join(root, 'AppData', 'Local');
    process.env.PATH = join(root, 'nowhere');
    registered = [];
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
    for (const k of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PATH', 'RDV_DIR', 'RDV_BIN_DIR', 'RDV_HOME', 'XDG_CONFIG_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) {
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
    await uninstallCmd({ out, values, positionals: [], tty } as never, os);
    return { said: said.join('\n'), text: lines.join('\n') };
  };
  const there = (path: string) => existsSync(join(root, path));

  it('shows first; without a yes, or without a terminal, nothing changes', async () => {
    const dry = await run({ 'dry-run': true });
    for (const s of [`${join(root, '.cursor', 'mcp.json')} (Cursor)`, join(root, '.local', 'bin', 'rdv'), join(root, '.rendezvous', 'src')]) expect(dry.text).toContain(s);
    expect(dry.text.split('This stays')[1]).toContain(join(root, '.rendezvous', 'alex'));
    expect((await run({}, '')).text).toBe('Nothing was changed.');
    expect((await run({ 'with-agents': true }, 'y')).text).toBe('Nothing was changed.');
    await expect(run({})).rejects.toThrow('interactive terminal');
    for (const p of ['.local/bin/rdv', '.rendezvous/src/package.json', '.rendezvous/alex/agent.json']) expect(there(p), p).toBe(true);
  });

  it('removes the program, its commands and the entry; the agent and everything else stays', async () => {
    writeFileSync(join(root, '.rendezvous/src/mine.txt'), 'x');
    const r = await run({}, 'y');
    expect(r.text).toContain('Rendezvous was removed');
    expect(r.text).not.toContain('still runs');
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
    // Said before the question, with nothing removed: the app's entry is still there too.
    const before = readFileSync(join(root, '.cursor/mcp.json'), 'utf8');
    await expect(run({ 'with-agents': true }, 'no')).rejects.toThrow(/in use by rdv-mcp.*Close your AI app[^]*Nothing was changed\./);
    expect(readFileSync(join(root, '.cursor/mcp.json'), 'utf8')).toBe(before);
    held.release!();
    const own = tryLongLock(lock, 'rdv listen');
    await expect(run({ 'with-agents': true }, 'delete my agent')).rejects.toThrow(/in use by rdv listen.*Stop it \(Ctrl-C in its terminal\)/);
    own.release!();
    const r = await run({ 'with-agents': true }, 'delete my agent');
    expect(r.said).toMatch(/YOUR AGENT .* its key, contacts, messages and the files people sent you/);
    expect(there('.rendezvous/alex')).toBe(false);
    expect(there('.local/bin/rdv')).toBe(false);
  });

  it.runIf(process.platform === 'linux')('with a background listener installed: refuses while something else has the agent, else waits for it to stop and deletes', async () => {
    const dir = join(root, '.config', 'systemd', 'user');
    mkdirSync(dir, { recursive: true });
    const home = join(root, '.rendezvous', 'alex');
    writeFileSync(join(home, 'config.json'), JSON.stringify({ profile: 'alex', relays: [] }));
    const f = serviceDefinition(home, 'alex', { platform: 'linux', node: '/n', bin: join(root, '.rendezvous/src/impl/packages/cli/dist/src/bin.js'), userHome: root }).files[0];
    writeFileSync(f.path, f.content);
    const { tryLongLock } = await import('../src/fsutil.js');
    // Installed, but the AI app or a terminal has the agent: refused before the question, and the listener and the app's entry stay.
    const cursor = readFileSync(join(root, '.cursor/mcp.json'), 'utf8');
    for (const role of ['rdv-mcp', 'rdv listen']) {
      const other = tryLongLock(join(home, 'listener.lock'), role);
      await expect(run({ 'with-agents': true }, 'delete my agent')).rejects.toThrow(new RegExp(`in use by ${role} [^]*Nothing was changed\\.`));
      other.release!();
      expect([existsSync(f.path), there('.rendezvous/alex'), readFileSync(join(root, '.cursor/mcp.json'), 'utf8')]).toEqual([true, true, cursor]);
    }
    const lock = tryLongLock(join(home, 'listener.lock'), 'rdv service rdv-listen-alex');
    setTimeout(() => lock.release!(), 700); // still ending when the service manager has answered
    await run({ 'with-agents': true }, 'delete my agent');
    expect([existsSync(f.path), there('.rendezvous/alex')]).toEqual([false, false]);
  });

  it('says that a listener in a terminal runs on when the agent stays', async () => {
    const { tryLongLock } = await import('../src/fsutil.js');
    const own = tryLongLock(join(root, '.rendezvous/alex/listener.lock'), 'rdv listen');
    expect((await run({}, 'y')).text).toContain('"rdv listen" still runs in a terminal: stop it there with Ctrl-C.');
    own.release!();
  });

  it('names what other programs keep, and agents in folders of their own', async () => {
    const rdvMcp = { command: 'node', args: [join('x', 'packages', 'mcp', 'dist', 'src', 'bin.js')] };
    writeFileSync(join(root, '.claude.json'), JSON.stringify({ mcpServers: { rendezvous: rdvMcp }, projects: { '/work': { mcpServers: { rendezvous: rdvMcp } }, '/other': { mcpServers: { rendezvous: { command: 'x' } } } } }));
    mkdirSync(join(root, '.openclaw'));
    writeFileSync(join(root, '.openclaw', 'openclaw.json'), JSON.stringify({ mcp: { servers: { rendezvous: rdvMcp } } }));
    mkdirSync(join(root, 'mine'));
    writeFileSync(join(root, 'mine', 'agent.json'), '{}');
    process.env.RDV_HOME = join(root, 'mine');
    const { text } = await run({ 'dry-run': true, 'with-agents': true });
    expect(text).toContain('claude mcp remove rendezvous --scope user');
    expect(text).toContain('in the folder /work: claude mcp remove rendezvous --scope local');
    expect(text).not.toContain('/other');
    expect(text).toContain('OpenClaw: openclaw mcp unset rendezvous');
    const [removed, stays] = text.split('This stays');
    expect(removed).not.toContain(join(root, 'mine'));
    expect(stays).toContain(join(root, 'mine'));
    for (const bad of ['home', 'profile']) await expect(run({ [bad]: true, 'dry-run': true })).rejects.toThrow(`no --home or --profile`);
  });

  it('finds listeners by what the OS has registered, whatever folder their agent is in', () => {
    const unit = (home: string) => `# rdv-home: ${JSON.stringify(home)}\n[Unit]\n`;
    expect(markedHome(unit('/a b'))).toBe('/a b');
    const dir = join(root, '.config', 'systemd', 'user');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'rdv-listen-far.service'), unit('/far'));
    writeFileSync(join(dir, 'rdv-listen-odd.service'), '[Unit]\n');
    writeFileSync(join(dir, 'other.service'), unit('/x'));
    const base = { node: '/n', bin: '/b', userHome: root };
    expect(registeredListeners({ ...base, platform: 'linux' }, os)).toEqual([{ name: 'rdv-listen-far', home: '/far', program: null }]);
  });

  it('reads which rdv a listener starts, from what install writes on each system', () => {
    const posixEnv = { node: '/opt/n ode', bin: `/x/50% $a "q"\\b/bin.js`, userHome: '/u', uid: 501 };
    for (const platform of ['linux', 'darwin'] as const) {
      expect(listenerProgram(serviceDefinition('/far', 'alex', { ...posixEnv, platform }).files[0].content, platform), platform).toBe(posixEnv.bin);
    }
    const bin = 'C:\\Users\\Zoë A\\src\\bin.js';
    const d = serviceDefinition('C:\\far', 'alex', { platform: 'win32', node: 'C:\\n\\node.exe', bin, userHome: 'C:\\Users\\Zoë A', user: 'PC\\zoe' });
    expect(listenerProgram(d.files[0].content, 'win32')).toBe(bin);
    expect(listenerProgram('[Service]\nExecStart=/bin/true\n', 'linux')).toBeNull();
  });

  it('on Windows takes only this user\'s tasks, by name or SID', () => {
    const ids = (user: string, self = 'PC\\zoe') => {
      const win: ServiceRunner = (argv) => ({
        code: 0,
        stderr: '',
        stdout: argv[0].endsWith('whoami.exe') ? '"pc\\zoe","S-1-5-21-7"\r\n' : argv.includes('/XML') ? `<Task><Description>rdv-home: &quot;C:\\\\far&quot;</Description><UserId>${user}</UserId></Task>` : '"\\rdv-listen-far","N/A","Ready"\r\n"\\Other","N/A","Ready"\r\n',
      });
      return registeredListeners({ platform: 'win32', node: 'n', bin: 'b', userHome: root, user: self }, win);
    };
    for (const me of ['PC\\Zoe', 'S-1-5-21-7']) expect(ids(me), me).toEqual([{ name: 'rdv-listen-far', home: 'C:\\far', program: null }]);
    for (const other of ['PC\\john', 'S-1-5-21-77', 'zoe']) expect(ids(other), other).toEqual([]);
    // No USERDOMAIN: a name can't be compared, so it is named as unsure; a SID still can.
    expect(ids('PC\\Zoe', 'zoe')).toEqual([{ name: 'rdv-listen-far', home: 'C:\\far', program: null, unsure: true }]);
    expect(ids('S-1-5-21-7', 'zoe')).toEqual([{ name: 'rdv-listen-far', home: 'C:\\far', program: null }]);
    for (const other of ['S-1-5-21-77', 'PC\\john', 'PC\\azoe']) expect(ids(other, 'zoe'), other).toEqual([]);
  });

  // The definitions are files only here; what differs elsewhere is covered above.
  it.runIf(process.platform === 'linux')('removes a listener only with the program it starts', async () => {
    const dir = join(root, '.config', 'systemd', 'user');
    mkdirSync(dir, { recursive: true });
    const unit = (profile: string, bin: string) => {
      const home = join(root, 'far', profile);
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, 'agent.json'), '{}');
      writeFileSync(join(home, 'config.json'), JSON.stringify({ profile, relays: [] }));
      const f = serviceDefinition(home, profile, { platform: 'linux', node: '/n', bin, userHome: root }).files[0];
      writeFileSync(f.path, f.content);
      return f.path;
    };
    const mine = unit('one', join(root, '.rendezvous/src/impl/packages/cli/dist/src/bin.js'));
    const clone = join(root, 'clone/impl/packages/cli/dist/src/bin.js');
    const theirs = unit('two', clone);
    writeFileSync(join(dir, 'rdv-listen-gone.service'), `# rdv-home: ${JSON.stringify(join(root, 'far', 'gone'))}\n[Unit]\n`);
    const r = await run({}, 'y');
    expect(r.said).toContain('rdv-listen-gone: its program could not be read');
    expect(r.said).toContain(`the background listener of ${join(root, 'far', 'one')}`);
    expect(r.said.split('This stays too')[1]).toContain(`rdv-listen-two: it starts another copy of Rendezvous (${clone})`);
    expect([existsSync(mine), existsSync(theirs)]).toEqual([false, true]);
    expect(registered.some((c) => c.includes('disable') && c.includes('two'))).toBe(false);
  });
});
