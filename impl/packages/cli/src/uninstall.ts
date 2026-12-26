// `rdv uninstall` (issue #176, NOTES 166): takes the program off this computer. It first shows everything it would
// remove, and what stays; the owner's agents (keys, contacts) stay unless they ask for that too and type it out.
import { existsSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Ctx, processTty } from './commands.js';
import { CLIENTS, type Client, type Places, removeEntry, writeWithBackup } from './connect.js';
import { CliError, Home, PROFILE_RE } from './home.js';
import { NPM_PACKAGE, npmCopy } from './npmcopy.js';
import { clean } from './output.js';
import { tryLongLock } from './fsutil.js';
import { defaultServiceEnv, homeService, removeService, serviceStatus } from './service.js';

const SHIM_MARKER = 'rendezvous-installer-shim';
const READY = 'rendezvous-release.txt';
/** What the installers write into the program folder, and nothing else is deleted there. */
const FILES = ['impl/packages/cli/dist/src/bin.js', 'impl/packages/mcp/dist/src/bin.js', 'THIRD-PARTY-LICENSES.txt', 'package.json', READY];
const FOLDERS = ['cli/dist/src', 'cli/dist', 'cli', 'mcp/dist/src', 'mcp/dist', 'mcp', ''].map((d) => join('impl/packages', d)).concat('impl', '.');

const read = (path: string): string | undefined => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
};

interface Plan {
  services: Home[];
  apps: Array<{ client: Client; file: string }>;
  shims: string[];
  /** The installer's ready-made files. */
  program?: string;
  agents: Home[];
  /** What this command leaves to the owner, each with how. */
  byHand: string[];
}

function lookAround(p: Places): Plan {
  const root = join(p.home, '.rendezvous');
  const byHand: string[] = [];

  let names: string[] = [];
  try {
    names = readdirSync(root).filter((n) => PROFILE_RE.test(n));
  } catch {
    // never used
  }
  const agents = names.map((n) => new Home(join(root, n))).filter((h) => h.initialized());
  const services = agents.filter((h) => {
    try {
      const s = serviceStatus(h, h.readConfig().profile, defaultServiceEnv());
      return s.installed && s.ours;
    } catch {
      return false; // no service manager here, or a home that can't be read
    }
  });

  // Where the installer put the program: its default, the folder it was told, or the one this copy runs from.
  const own = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
  const dirs = [...new Set([p.env.RDV_DIR ? resolve(p.env.RDV_DIR) : join(root, 'src'), own])];
  const program = dirs.find((d) => existsSync(join(d, READY)) && !existsSync(join(d, '.git')));
  const clone = join(root, 'src');
  if (existsSync(join(clone, '.git'))) byHand.push(`The source code in ${clone}: a git clone, which may hold your own changes. Delete the folder yourself.`);

  const bins = [p.env.RDV_BIN_DIR, join(p.home, '.local', 'bin'), p.platform === 'win32' && p.env.APPDATA ? join(p.env.APPDATA, 'npm') : undefined, ...(p.env.PATH ?? p.env.Path ?? '').split(delimiter)];
  const shims = [...new Set(bins.filter((d): d is string => !!d).map((d) => resolve(d)))]
    .flatMap((d) => ['rdv', 'rdv-mcp', 'rdv.cmd', 'rdv-mcp.cmd'].map((f) => join(d, f)))
    .filter((f) => read(f)?.includes(SHIM_MARKER));

  const apps: Plan['apps'] = [];
  const seen = new Set<string>();
  for (const client of CLIENTS) {
    const file = client.file?.(p);
    const text = file ? read(file) : undefined;
    if (!file || text === undefined || seen.has(file)) continue;
    seen.add(file);
    const r = removeEntry(client, text);
    if ('text' in r) apps.push({ client, file });
    else if ('unsure' in r) byHand.push(`${client.title}: take the entry "rendezvous" out of ${file} (${r.unsure}).`);
  }
  if (read(join(p.home, '.claude', 'plugins', 'installed_plugins.json'))?.includes('rendezvous@rendezvous')) {
    byHand.push('The Claude Code plugin: claude plugin uninstall rendezvous@rendezvous; claude plugin marketplace remove rendezvous');
  }
  if (npmCopy() === 'npm') byHand.push(`This copy came with npm: npm uninstall -g ${NPM_PACKAGE}`);
  return { services, apps, shims, program, agents, byHand };
}

export async function uninstallCmd({ out, values, tty }: Ctx): Promise<void> {
  const p: Places = { platform: process.platform, home: homedir(), env: process.env };
  const plan = lookAround(p);
  const withAgents = values['with-agents'] === true;
  const remove = [
    ...plan.services.map((h) => `the background listener of ${h.dir}`),
    ...plan.apps.map((a) => `the entry "rendezvous" in ${a.file} (${a.client.title}); a copy of the file is kept`),
    ...plan.shims.map((f) => `the command ${f}`),
    ...(plan.program ? [`the program in ${plan.program}`] : []),
    ...(withAgents ? plan.agents.map((h) => `YOUR AGENT in ${h.dir}: its key, contacts and messages`) : []),
  ];
  const keep = withAgents ? [] : plan.agents.map((h) => h.dir);
  const lines = (title: string, items: string[]) => (items.length ? [title, ...items.map((i) => `  - ${clean(i)}`), ''] : []);
  const shown = [
    ...(remove.length ? lines('This will be removed:', remove) : ['Nothing that the installer or "rdv connect" made was found.', '']),
    ...lines('This stays (your agents: keys and contacts, for when you come back):', keep),
    ...lines('This is left to you:', [...plan.byHand, 'Claude Desktop, if you added the extension there: Settings, Extensions, Rendezvous, Remove.']),
  ].join('\n').trimEnd();
  const view = { remove, keep, by_hand: plan.byHand };
  if (values['dry-run'] === true || remove.length === 0) {
    out.emit({ event: 'uninstall', changed: false, ...view }, `${shown}\n\nNothing was changed.`);
    return;
  }

  const term = tty ?? processTty();
  if (!term.interactive) throw new CliError('uninstalling needs an interactive terminal: run it yourself. "rdv uninstall --dry-run" only shows what it would remove');
  term.say(`${shown}\n`);
  const nothing = () => out.emit({ event: 'uninstall', changed: false, ...view }, 'Nothing was changed.');
  if (withAgents && plan.agents.length) {
    term.say('A deleted agent cannot come back: nobody has a copy of its key, and your contacts are not told. "rdv backup" makes a copy, "rdv contact revoke" says goodbye.');
    if ((await term.ask('Type "delete my agent" to remove everything above: ')).trim().toLowerCase() !== 'delete my agent') return nothing();
  } else if (!/^y(es)?$/i.test((await term.ask('Remove these? [y/N] ')).trim())) return nothing();

  // The listener first: it would hold the agent's folder. The commands and the program last, so a failure before leaves a working rdv.
  const failed: string[] = [];
  const attempt = (what: string, fn: () => void) => {
    try {
      fn();
    } catch (err) {
      failed.push(`${what}: ${(err as Error).message}`);
    }
  };
  for (const h of plan.services) attempt(h.dir, () => void removeService(h, homeService(h)));
  for (const { client, file } of plan.apps) {
    attempt(file, () => {
      const r = removeEntry(client, readFileSync(file, 'utf8')); // read again: the owner had time to change it
      if ('text' in r) writeWithBackup(file, r.text, new Date());
    });
  }
  if (withAgents) {
    for (const h of plan.agents) {
      attempt(h.dir, () => {
        const lock = tryLongLock(h.listenerLockPath, 'rdv uninstall');
        if (lock.owner !== undefined) throw new Error(`in use by ${lock.owner}. Close your AI app and run this again`);
        lock.release();
        rmSync(h.dir, { recursive: true, force: true });
      });
    }
  }
  if (failed.length === 0) {
    for (const f of plan.shims) attempt(f, () => rmSync(f, { force: true }));
    if (plan.program) {
      const dir = realpathSync(plan.program);
      attempt(dir, () => {
        for (const f of FILES) rmSync(join(dir, f), { force: true });
        for (const d of FOLDERS) {
          try {
            rmdirSync(join(dir, d));
          } catch {
            // not empty: something else is in it, which stays
          }
        }
      });
    }
  }
  if (failed.length) throw new CliError(`not everything was removed:\n${failed.map((f) => `  - ${clean(f)}`).join('\n')}\nRun "rdv uninstall" again after fixing it.`);
  out.emit(
    { event: 'uninstall', changed: true, ...view },
    `Rendezvous was removed from this computer.${plan.apps.length ? ' Restart the apps named above.' : ''}${keep.length ? '\nYour agents stay where they were; install again and they are back.' : ''}`,
  );
}
