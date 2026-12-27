// `rdv connect [client]` (issue #171, NOTES 135): registers rdv-mcp with an AI
// app, by adding one entry to its config file. The file is the owner's: an
// entry that is there stays as it is, a file we can't read for certain is
// left alone (the entry is printed instead), and a copy is made first.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from '@rendezvous/core';
import type { Ctx } from './commands.js';
import { writeAtomic } from './fsutil.js';
import { CliError } from './home.js';
import { isNewer } from './news.js';
import { NPM_PACKAGE, npmCopy } from './npmcopy.js';

/** How a client starts the server. */
export interface ServerEntry {
  command: string;
  args: string[];
}

export interface Places {
  platform: NodeJS.Platform;
  home: string;
  env: Record<string, string | undefined>;
}

export interface Client {
  name: string;
  title: string;
  /** Its config file, and the folder that shows it is installed. Absent: `how` says what to run instead. */
  file?: (p: Places) => string;
  dir?: (p: Places) => string;
  format?: 'json' | 'toml' | 'yaml';
  /** The object or table that holds the servers. */
  key?: string;
  /** Fields VS Code and Muse Code want beside ours. */
  extra?: { entry?: object; root?: object };
  after?: string;
  /** Something to add about the file that was chosen. */
  note?: (p: Places) => string | undefined;
  how?: string;
}

const under = (...parts: string[]) => (p: Places) => join(p.home, ...parts);
/** Where an app keeps its settings: %APPDATA%, ~/Library/Application Support, or $XDG_CONFIG_HOME. */
function appData(p: Places, mac = true): string {
  if (p.platform === 'win32') return p.env.APPDATA || join(p.home, 'AppData', 'Roaming');
  if (p.platform === 'darwin' && mac) return join(p.home, 'Library', 'Application Support');
  return p.env.XDG_CONFIG_HOME || join(p.home, '.config');
}

/**
 * Claude Desktop's folder. Its Windows installer makes a packaged app (MSIX), which keeps a private copy of its
 * settings and reads that first: an entry in %APPDATA% would do nothing.
 */
function claudeDir(p: Places): string {
  const usual = join(appData(p), 'Claude');
  if (p.platform !== 'win32') return usual;
  const packages = join(p.env.LOCALAPPDATA || join(p.home, 'AppData', 'Local'), 'Packages');
  try {
    const own = readdirSync(packages)
      .filter((d) => /^Claude_/i.test(d))
      .map((d) => join(packages, d, 'LocalCache', 'Roaming', 'Claude'))
      .find((d) => existsSync(d));
    return own ?? usual;
  } catch {
    return usual;
  }
}
/** Said when both of its folders hold a config, so the owner knows which one counts. */
function claudeNote(p: Places): string | undefined {
  const other = join(appData(p), 'Claude', CLAUDE_CONFIG);
  return claudeDir(p) !== dirname(other) && existsSync(other) ? `Claude Desktop also has ${other}, but this version of the app reads the file above, so that one was not changed.` : undefined;
}
const CLAUDE_CONFIG = 'claude_desktop_config.json';

/** The places are those in docs/agents.md, with the source for each. */
export const CLIENTS: readonly Client[] = [
  {
    name: 'claude-code',
    title: 'Claude Code',
    dir: under('.claude'),
    how: 'claude plugin marketplace add omernesh/rendezvous; claude plugin install rendezvous@rendezvous; claude "Set up Rendezvous"',
  },
  { name: 'claude-desktop', title: 'Claude Desktop', file: (p) => join(claudeDir(p), CLAUDE_CONFIG), note: claudeNote, format: 'json', key: 'mcpServers', after: 'Quit Claude Desktop completely and open it again. If you installed the Rendezvous extension there, keep only one of the two.' },
  { name: 'cursor', title: 'Cursor', file: under('.cursor', 'mcp.json'), format: 'json', key: 'mcpServers', after: 'Restart Cursor.' },
  { name: 'vscode', title: 'VS Code', file: (p) => join(appData(p), 'Code', 'User', 'mcp.json'), format: 'json', key: 'servers', extra: { entry: { type: 'stdio' } }, after: 'Restart VS Code, then use Copilot chat in Agent mode.' },
  { name: 'codex', title: 'Codex CLI', file: (p) => join(p.env.CODEX_HOME || join(p.home, '.codex'), 'config.toml'), format: 'toml', key: 'mcp_servers', after: 'Start a new Codex session. The ChatGPT desktop app reads the same file: restart it to use Rendezvous there.' },
  // Its app, IDE and CLI share this file. Before Gemini CLI, whose ~/.gemini exists wherever this one does.
  { name: 'antigravity', title: 'Antigravity', file: under('.gemini', 'config', 'mcp_config.json'), format: 'json', key: 'mcpServers', after: 'Restart Antigravity, or start a new session of its CLI.' },
  { name: 'gemini', title: 'Gemini CLI', file: under('.gemini', 'settings.json'), format: 'json', key: 'mcpServers', after: 'Start a new Gemini CLI session.' },
  { name: 'windsurf', title: 'Windsurf', file: (p) => join(appData(p, false), 'devin', 'mcp_config.json'), format: 'json', key: 'mcpServers', after: 'Refresh the MCP list in Cascade.' },
  { name: 'grok', title: 'Grok Build', file: under('.grok', 'config.toml'), format: 'toml', key: 'mcp_servers', after: 'Start a new Grok session.' },
  { name: 'hermes', title: 'Hermes Agent', file: under('.hermes', 'config.yaml'), format: 'yaml', key: 'mcp_servers', after: 'Type /reload-mcp in a Hermes session.' },
  { name: 'muse', title: 'Muse Code', file: (p) => join(appData(p, false), 'muse', 'settings.json'), format: 'json', key: 'mcpServers', extra: { root: { schema_version: 1 } }, after: 'Start a new Muse Code session.' },
  { name: 'openclaw', title: 'OpenClaw', dir: under('.openclaw') },
];

/** Other names people type. The ChatGPT desktop app reads Codex's file (OpenAI's MCP docs, NOTES 161). */
const ALSO: Readonly<Record<string, { client: string; title: string; after: string; note: string }>> = {
  chatgpt: {
    client: 'codex',
    title: 'the ChatGPT desktop app (it shares this file with Codex)',
    after: 'Restart the ChatGPT desktop app.',
    note: "ChatGPT on the web or on a phone doesn't read this file. It reaches your agent through a gateway: https://rendezvous.nesher.co/docs/gateway-deploy",
  },
};

const NAME = 'rendezvous';
const folderOf = (c: Client, p: Places) => (c.dir ? c.dir(p) : dirname(c.file!(p)));

export type Added = { text: string } | { already: true } | { unsure: string };

/** Printable ASCII and letters: what every one of the formats takes in a JSON string. */
const q = (s: string) => JSON.stringify(s);

/** `text` (the file as it is, '' for none) with our entry added. */
export function addEntry(client: Client, text: string, entry: ServerEntry): Added {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = text.slice(bom.length);
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lines = (l: string[]) => l.join(eol);
  const key = client.key!;

  if (client.format === 'json') {
    let root: unknown;
    try {
      root = body.trim() === '' ? { ...client.extra?.root } : JSON.parse(body);
    } catch {
      return { unsure: 'it is not plain JSON (it may have comments)' };
    }
    const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
    if (!isObject(root)) return { unsure: 'it does not hold a JSON object' };
    const servers = Object.hasOwn(root, key) ? root[key] : {};
    if (!isObject(servers)) return { unsure: `its "${key}" is not an object` };
    if (Object.hasOwn(servers, NAME)) return { already: true };
    root[key] = { ...servers, [NAME]: { ...client.extra?.entry, command: entry.command, args: entry.args } };
    const indent = /^\{\s*?\r?\n([ \t]+)"/.exec(body)?.[1] ?? 2;
    return { text: bom + JSON.stringify(root, null, indent).replace(/\n/g, eol) + eol };
  }

  if (client.format === 'toml') {
    const k = `(?:${key}|"${key}"|'${key}')`;
    const n = `(?:${NAME}|"${NAME}"|'${NAME}')`;
    if (new RegExp(`^[ \\t]*\\[[ \\t]*${k}[ \\t]*\\.[ \\t]*${n}[ \\t]*[.\\]]`, 'm').test(body)) return { already: true };
    // A table can always be added at the end, unless the servers are written as a value, or a string is still open there.
    if (new RegExp(`^[ \\t]*${k}[ \\t]*[.=]`, 'm').test(body)) return { unsure: `its ${key} is written in a form this command does not change` };
    if (['"""', "'''"].some((m) => body.split(m).length % 2 === 0)) return { unsure: 'it has a multi-line text that does not end' };
    const head = body.trimEnd();
    return { text: bom + (head ? head + eol + eol : '') + lines([`[${key}.${NAME}]`, `command = ${q(entry.command)}`, `args = [${entry.args.map(q).join(', ')}]`, '']) };
  }

  const block = (pad: string) => [`${pad}${NAME}:`, `${pad}${pad}command: ${q(entry.command)}`, `${pad}${pad}args: [${entry.args.map(q).join(', ')}]`];
  const rows = body.split(/\r?\n/);
  if (rows.some((r, i) => i > 0 && /^(---|\.\.\.)(\s|$)/.test(r) && rows.slice(0, i).some((x) => x.trim() && !x.startsWith('#')))) return { unsure: 'it holds more than one YAML document' };
  if (rows.some((r) => r.startsWith('\t')) || /^\s*[{[]/.test(body)) return { unsure: 'it is written in a form this command does not change' };
  const at = rows.findIndex((r) => new RegExp(`^["']?${key}["']?\\s*:`).test(r));
  if (at < 0) {
    const head = body.trimEnd();
    return { text: bom + (head ? head + eol : '') + lines([`${key}:`, ...block('  '), '']) };
  }
  const value = rows[at].slice(rows[at].indexOf(':') + 1).replace(/\s#.*$/, '').trim();
  if (value === '{}') return { text: bom + lines([...rows.slice(0, at), `${key}:`, ...block('  '), ...rows.slice(at + 1)]) };
  if (value !== '' && !value.startsWith('#')) return { unsure: `its ${key} is written in a form this command does not change` };
  let end = at + 1;
  while (end < rows.length && (/^\s/.test(rows[end]) || rows[end] === '' || rows[end].startsWith('#'))) end++;
  const children = rows.slice(at + 1, end).filter((r) => r.trim() && !r.trim().startsWith('#'));
  const pad = /^ */.exec(children[0] ?? '  ')![0];
  if (children.length && (pad === '' || /^\s*-/.test(children[0]))) return { unsure: `its ${key} is not a map` };
  if (children.some((r) => new RegExp(`^${pad}["']?${NAME}["']?\\s*:`).test(r))) return { already: true };
  return { text: bom + lines([...rows.slice(0, at + 1), ...block(pad), ...rows.slice(at + 1)]) };
}

export type Removed = { text: string } | { none: true } | { unsure: string };

/** Does this entry start our server: the installed file, or the npm package? */
export const startsOurs = (entry: string): boolean => /\bpackages[\\/]+mcp[\\/]+dist[\\/]+src[\\/]+bin\.js|\brdv-mcp\b/.test(entry);
const NOT_OURS = 'it starts another program';

/** `text` without our entry (`rdv uninstall`): the rest stays as it is, and what can't be read for certain is left alone. */
export function removeEntry(client: Client, text: string): Removed {
  if (!text.includes(NAME)) return { none: true };
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = text.slice(bom.length);
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const key = client.key!;

  if (client.format === 'json') {
    let root: Record<string, unknown>;
    try {
      root = JSON.parse(body) as Record<string, unknown>;
    } catch {
      return { unsure: 'the file is not plain JSON' };
    }
    const servers = root && typeof root === 'object' && Object.hasOwn(root, key) ? (root[key] as Record<string, unknown>) : undefined;
    if (!servers || typeof servers !== 'object' || !Object.hasOwn(servers, NAME)) return { none: true };
    if (!startsOurs(JSON.stringify(servers[NAME]))) return { unsure: NOT_OURS };
    delete servers[NAME];
    const indent = /^\{\s*?\r?\n([ \t]+)"/.exec(body)?.[1] ?? 2;
    return { text: bom + JSON.stringify(root, null, indent).replace(/\n/g, eol) + eol };
  }

  const rows = body.split(/\r?\n/);
  let from: number;
  let to: number;
  if (client.format === 'toml') {
    const n = `(?:${NAME}|"${NAME}"|'${NAME}')`;
    const k = `(?:${key}|"${key}"|'${key}')`;
    const ours = new RegExp(`^[ \\t]*\\[[ \\t]*${k}[ \\t]*\\.[ \\t]*${n}[ \\t]*[.\\]]`);
    from = rows.findIndex((r) => ours.test(r));
    if (from < 0) return new RegExp(`${k}[^\\n]*${n}|^[ \\t]*${n}[ \\t]*=`, 'm').test(body) ? { unsure: 'it is written in a form this command does not change' } : { none: true };
    if (/"""|'''/.test(body)) return { unsure: 'the file has multi-line texts' };
    to = from + 1;
    while (to < rows.length && (!/^[ \t]*\[/.test(rows[to]) || ours.test(rows[to]))) to++;
    if (rows.slice(to).some((r) => ours.test(r))) return { unsure: 'it is in more than one place' };
    // What stands before the next table belongs to that one: its comments, and the blank line.
    while (to < rows.length && to > from + 1 && /^[ \t]*(#.*)?$/.test(rows[to - 1])) to--;
    if (to === rows.length || rows.slice(to).every((r) => r.trim() === '')) while (from > 0 && rows[from - 1].trim() === '') from--;
  } else {
    const at = rows.findIndex((r) => new RegExp(`^["']?${key}["']?\\s*:\\s*(#.*)?$`).test(r));
    const name = new RegExp(`^( +)["']?${NAME}["']?\\s*:\\s*(#.*)?$`);
    from = at < 0 ? -1 : rows.findIndex((r, i) => i > at && name.test(r));
    if (from < 0 || rows.slice(at + 1, from).some((r) => /^[^\s#]/.test(r))) return new RegExp(`${NAME}["']?\\s*:`).test(body) ? { unsure: 'it is written in a form this command does not change' } : { none: true };
    const depth = name.exec(rows[from])![1].length;
    const deeper = (r: string) => /^ */.exec(r)![0].length > depth;
    to = from + 1;
    while (to < rows.length && (rows[to].trim() === '' || deeper(rows[to]))) to++;
    while (to > from + 1 && rows[to - 1].trim() === '') to--;
    // A map left empty would read as nothing, which not every app takes.
    const rest = [...rows.slice(at + 1, from), ...rows.slice(to)];
    const next = rest.findIndex((r) => /^[^\s#]/.test(r));
    if (!(next < 0 ? rest : rest.slice(0, next)).some((r) => r.trim() && !r.trim().startsWith('#'))) rows[at] = rows[at].replace(':', ': {}');
  }
  if (!startsOurs(rows.slice(from, to).join('\n'))) return { unsure: NOT_OURS };
  const left = [...rows.slice(0, from), ...rows.slice(to)].join(eol);
  return { text: bom + (left && !left.endsWith(eol) ? left + eol : left) };
}

/** `text` with the version in our npx entry raised to `version`; undefined when there is nothing to raise, or more than one place it could be. */
export function raiseEntry(client: Client, text: string, version: string): { text: string; from: string } | undefined {
  const pin = new RegExp(`\\b${NPM_PACKAGE}@(\\d+\\.\\d+\\.\\d+)(?![\\w.+-])`, 'g');
  const all = [...text.matchAll(pin)];
  if (all.length !== 1 || !isNewer(version, all[0][1])) return undefined;
  // Inside our entry: without the entry it is gone.
  const without = removeEntry(client, text);
  if (!('text' in without) || without.text.includes(all[0][0])) return undefined;
  return { text: text.slice(0, all[0].index) + `${NPM_PACKAGE}@${version}` + text.slice(all[0].index + all[0][0].length), from: all[0][1] };
}

/** What to paste by hand: our entry as it stands in a new file. */
export function snippet(client: Client, entry: ServerEntry): string {
  const r = addEntry(client, '', entry);
  return 'text' in r ? r.text.trimEnd() : '';
}

/**
 * Full paths, because an app started from the dock or the start menu does not see the terminal's PATH. Node as the
 * PATH names it: Homebrew's real path carries a version and is gone after an upgrade.
 */
export function serverEntry(p: Places, args: string[], server = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'mcp', 'dist', 'src', 'bin.js'), node = process.execPath): ServerEntry {
  // Run through npx, this copy may be gone tomorrow, so the entry runs npx too, for exactly this version.
  if (npmCopy(server) === 'npx') {
    const npx = ['npx', '-y', `${NPM_PACKAGE}@${VERSION}`, ...args];
    // On Windows npx is a .cmd file, which not every app can start.
    return p.platform === 'win32' ? { command: 'cmd', args: ['/c', ...npx] } : { command: npx[0], args: npx.slice(1) };
  }
  if (!existsSync(server)) throw new CliError('rdv-mcp is not installed next to this rdv. Run the installer again: https://rendezvous.nesher.co/#install');
  const real = realpathSync(node);
  const exe = p.platform === 'win32' ? 'node.exe' : 'node';
  const found = (p.env.PATH ?? p.env.Path ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map((d) => resolve(d, exe))
    .find((f) => {
      try {
        return realpathSync(f) === real;
      } catch {
        return false;
      }
    });
  return { command: found ?? node, args: [resolve(server), ...args] };
}

type State = 'connected' | 'found' | 'not found';
function stateOf(c: Client, p: Places, entry: ServerEntry): State {
  if (!existsSync(folderOf(c, p))) return 'not found';
  if (!c.file) return 'found';
  try {
    return 'already' in addEntry(c, readFileSync(c.file(p), 'utf8'), entry) ? 'connected' : 'found';
  } catch {
    return 'found';
  }
}

/** Copy, then write: the copy keeps the file's permissions, since these files can hold other servers' keys. */
export function writeWithBackup(file: string, text: string, now: Date): string | undefined {
  mkdirSync(dirname(file), { recursive: true });
  if (!existsSync(file)) {
    writeAtomic(file, text, 0o600);
    return undefined;
  }
  // A link (a dotfiles folder) stays one: what it points to is written.
  const real = realpathSync(file);
  const mode = statSync(real).mode & 0o777;
  const backup = `${real}.backup-${now.toISOString().replace(/\D/g, '').slice(0, 17)}`;
  writeFileSync(backup, readFileSync(real), { mode, flag: 'wx' });
  writeAtomic(real, text, mode);
  try {
    chmodSync(real, mode);
  } catch {
    // Windows: best effort.
  }
  return backup;
}

const pad = (s: string, n: number) => s + ' '.repeat(Math.max(1, n - s.length));

export async function connectCmd({ out, values, positionals }: Ctx): Promise<void> {
  const p: Places = { platform: process.platform, home: homedir(), env: process.env };
  // The agent they named is the one the app gets; otherwise the server's own default.
  const args = [
    ...(typeof values.home === 'string' ? ['--home', resolve(values.home)] : []),
    ...(typeof values.profile === 'string' ? ['--profile', values.profile] : []),
  ];
  const entry = serverEntry(p, args);

  const asked = positionals[0];
  if (asked === undefined) {
    const all = CLIENTS.map((c) => ({ client: c.name, title: c.title, state: stateOf(c, p, entry) }));
    const here = all.filter((c) => c.state !== 'not found');
    const next = here.find((c) => c.state === 'found') ?? all[1];
    out.emit(
      { event: 'clients', clients: all },
      [
        here.length ? 'Apps found on this computer:' : 'No app that this command knows was found on this computer.',
        ...here.map((c) => `  ${pad(c.client, 16)}${c.state === 'connected' ? 'connected' : 'not connected yet'}`),
        '',
        `To connect one:  rdv connect ${next.client}`,
        `Others it knows: ${all.filter((c) => c.state === 'not found').map((c) => c.client).join(', ') || 'none'}`,
      ].join('\n'),
    );
    return;
  }

  const also = Object.hasOwn(ALSO, asked.toLowerCase()) ? ALSO[asked.toLowerCase()] : undefined;
  const known = CLIENTS.find((c) => c.name === (also?.client ?? asked.toLowerCase()));
  const client = known && also ? { ...known, title: also.title, after: also.after, note: () => also.note } : known;
  if (!client) throw new CliError(`unknown app ${q(asked)}. This command knows: ${[...CLIENTS.map((c) => c.name), ...Object.keys(ALSO)].join(', ')}. For any other: https://rendezvous.nesher.co/docs/agents`, 2);
  if (!client.file) {
    const how = client.how ?? `openclaw mcp set ${NAME} '${JSON.stringify(entry)}'`;
    out.emit({ event: 'connect', client: client.name, changed: false, run: how }, `${client.title} has its own command for this. Run:\n  ${how}`);
    return;
  }

  const file = client.file(p);
  const note = client.note?.(p);
  const more = note ? { note } : {};
  const manual = `Add this yourself to ${file}:\n\n${snippet(client, entry)}`;
  let before = '';
  try {
    before = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new CliError(`${file} could not be read (${(err as NodeJS.ErrnoException).code}). Nothing was changed. ${manual}`);
  }
  const r = addEntry(client, before, entry);
  if ('already' in r) {
    // An entry of ours that npx starts holds a version: this one is raised, and nothing else in it (NOTES 190).
    const raised = raiseEntry(client, before, VERSION);
    if (raised) {
      const what = `Rendezvous in ${client.title} from ${raised.from} to ${VERSION}`;
      if (values['dry-run'] === true) {
        out.emit({ event: 'connect', client: client.name, file, changed: false, from: raised.from, to: VERSION, ...more }, `Would update ${what} in ${file}, and change nothing else in it.`);
        return;
      }
      const backup = writeWithBackup(file, raised.text, new Date());
      out.emit(
        { event: 'connect', client: client.name, file, changed: true, from: raised.from, to: VERSION, ...(backup ? { backup } : {}), ...more },
        [`Updated ${what}: ${file}`, `The file as it was: ${backup}`, ...(note ? [note] : []), '', `Now: ${client.after}`, 'Your agent and your contacts stay as they are.'].join('\n'),
      );
      return;
    }
    out.emit({ event: 'connect', client: client.name, file, changed: false, ...more }, `${client.title[0].toUpperCase()}${client.title.slice(1)} already has Rendezvous (${file}). Nothing was changed.\n${note ? `${note}\n` : ''}To write the entry again, take it out of that file first.`);
    return;
  }
  if ('unsure' in r) throw new CliError(`${file} was not changed: ${r.unsure}. ${manual}`);
  if (values['dry-run'] === true) {
    out.emit({ event: 'connect', client: client.name, file, changed: false, entry, ...more }, `Would add this to ${file}, and change nothing else in it:\n\n${snippet(client, entry)}${note ? `\n\n${note}` : ''}`);
    return;
  }
  const backup = writeWithBackup(file, r.text, new Date());
  out.emit(
    { event: 'connect', client: client.name, file, changed: true, ...(backup ? { backup } : {}), ...more },
    [`Added Rendezvous to ${client.title}: ${file}`, ...(backup ? [`The file as it was: ${backup}`] : []), ...(note ? [note] : []), '', `Now: ${client.after}`, 'Then ask it: "Set up Rendezvous"'].join('\n'),
  );
}
