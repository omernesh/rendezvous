// `rdv uninstall` (issue #176, NOTES 166): takes the program off this computer. It first shows everything it would
// remove, and what stays; the owner's agents (keys, contacts) stay unless they ask for that too and type it out.
import { existsSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Ctx, processTty } from './commands.js';
import { CLIENTS, type Client, type Places, removeEntry, startsOurs, writeWithBackup } from './connect.js';
import { CliError, Home, PROFILE_RE } from './home.js';
import { NPM_PACKAGE, npmCopy } from './npmcopy.js';
import { clean } from './output.js';
import { longLockHolder, tryLongLock } from './fsutil.js';
import { defaultServiceEnv, homeService, registeredListeners, removeService, serviceRole, type ServiceRunner, serviceStatus, spawnRunner } from './service.js';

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

/** Two spellings of one path on Windows are the same. */
const key = (path: string, p: Places): string => (p.platform === 'win32' ? path.toLowerCase() : path);
const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};
const within = (dir: string, file: string, p: Places): boolean => key(real(file), p).startsWith(key(real(dir) + sep, p));

interface Plan {
  services: Home[];
  /** Listeners of another installation, which stay. */
  others: string[];
  apps: Array<{ client: Client; file: string }>;
  shims: string[];
  /** The installer's ready-made files. */
  program?: string;
  agents: Home[];
  /** Agents in folders of their own: never deleted here. */
  elsewhere: Home[];
  /** What this command leaves to the owner, each with how. */
  byHand: string[];
}

/** Entries that Claude Code and OpenClaw keep themselves: their own commands take them out. */
function ownCommands(p: Places): string[] {
  const out: string[] = [];
  const ours = (servers: unknown): boolean => !!servers && typeof servers === 'object' && Object.hasOwn(servers, 'rendezvous') && startsOurs(JSON.stringify((servers as Record<string, unknown>).rendezvous));
  try {
    const c = JSON.parse(readFileSync(join(p.env.CLAUDE_CONFIG_DIR || p.home, '.claude.json'), 'utf8')) as { mcpServers?: unknown; projects?: Record<string, { mcpServers?: unknown }> };
    if (ours(c.mcpServers)) out.push('Claude Code: claude mcp remove rendezvous --scope user');
    for (const [dir, project] of Object.entries(c.projects ?? {})) if (ours(project?.mcpServers)) out.push(`Claude Code, in the folder ${dir}: claude mcp remove rendezvous --scope local`);
  } catch {
    // no such file, or not one we can read
  }
  const claw = read(join(p.home, '.openclaw', 'openclaw.json'));
  if (claw && /["']?rendezvous["']?\s*:/.test(claw) && startsOurs(claw)) out.push('OpenClaw: openclaw mcp unset rendezvous');
  return out;
}

function lookAround(p: Places, run: ServiceRunner): Plan {
  const root = join(p.home, '.rendezvous');
  const byHand: string[] = ownCommands(p);

  let names: string[] = [];
  try {
    names = readdirSync(root).filter((n) => PROFILE_RE.test(n));
  } catch {
    // never used
  }
  const agents = names.map((n) => new Home(join(root, n))).filter((h) => h.initialized());
  const inside = new Set(agents.map((h) => key(h.dir, p)));
  const elsewhere: Home[] = [];
  const note = (dir: string) => {
    const h = new Home(resolve(dir));
    if (h.initialized() && !inside.has(key(h.dir, p)) && !elsewhere.some((e) => key(e.dir, p) === key(h.dir, p))) elsewhere.push(h);
  };
  if (p.env.RDV_HOME) note(p.env.RDV_HOME);
  // Where the installer put the program: its default, the folder it was told, or the one this copy runs from.
  const own = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
  const dirs = [...new Set([p.env.RDV_DIR ? resolve(p.env.RDV_DIR) : join(root, 'src'), own])];
  const program = dirs.find((d) => existsSync(join(d, READY)) && !existsSync(join(d, '.git')));
  const clone = join(root, 'src');
  if (existsSync(join(clone, '.git'))) byHand.push(`The source code in ${clone}: a git clone, which may hold your own changes. Delete the folder yourself.`);

  // A listener goes only with the program it starts: one of another installation keeps working, and its agent reachable.
  const services: Home[] = [];
  const others: string[] = [];
  try {
    const env = defaultServiceEnv();
    const goes = (file: string | null): boolean => file !== null && ((program !== undefined && within(program, file, p)) || (npmCopy() === 'npm' && key(real(file), p) === key(real(env.bin), p)));
    for (const l of registeredListeners(env, run)) {
      if (l.unsure) {
        byHand.push(`The background listener ${l.name}, if it is yours (Windows did not say): schtasks /Delete /TN ${l.name} /F`);
        continue;
      }
      note(l.home);
      if (!goes(l.program)) {
        others.push(`the background listener ${l.name}: ${l.program === null ? 'its program could not be read' : `it starts another copy of Rendezvous (${l.program})`}`);
        continue;
      }
      const h = [...agents, ...elsewhere].find((a) => key(a.dir, p) === key(resolve(l.home), p));
      try {
        const s = h && serviceStatus(h, h.readConfig().profile, env, run);
        if (h && s?.name === l.name && s.installed && s.ours) {
          services.push(h);
          continue;
        }
      } catch {
        // a home that can't be read
      }
      const how = env.platform === 'win32' ? `schtasks /Delete /TN ${l.name} /F` : env.platform === 'darwin' ? `launchctl bootout gui/${env.uid}/${l.name}; rm ~/Library/LaunchAgents/${l.name}.plist` : `systemctl --user disable --now ${l.name}; rm ~/.config/systemd/user/${l.name}.service`;
      byHand.push(`The background listener ${l.name}, whose agent in ${l.home} can't be read: ${how}`);
    }
  } catch {
    // no service manager here
  }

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
    byHand.push('The Claude Code plugin: first "claude plugin uninstall rendezvous@rendezvous", then "claude plugin marketplace remove rendezvous"');
  }
  if (npmCopy() === 'npm') byHand.push(`This copy came with npm: npm uninstall -g ${NPM_PACKAGE}`);
  return { services, others, apps, shims, program, agents, elsewhere, byHand };
}

export async function uninstallCmd({ out, values, tty }: Ctx, run: ServiceRunner = spawnRunner): Promise<void> {
  if (values.home !== undefined || values.profile !== undefined) throw new CliError('rdv uninstall takes the whole program off this computer, so it takes no --home or --profile. To keep the program and only stop one agent: rdv service remove', 2);
  const p: Places = { platform: process.platform, home: homedir(), env: process.env };
  const plan = lookAround(p, run);
  const withAgents = values['with-agents'] === true;
  const remove = [
    ...plan.services.map((h) => `the background listener of ${h.dir}`),
    ...plan.apps.map((a) => `the entry "rendezvous" in ${a.file} (${a.client.title}); a copy of the file is kept`),
    ...plan.shims.map((f) => `the command ${f}`),
    ...(plan.program ? [`the program in ${plan.program}`] : []),
    ...(withAgents ? plan.agents.map((h) => `YOUR AGENT in ${h.dir}: its key, contacts, messages and the files people sent you`) : []),
  ];
  const keep = [...(withAgents ? [] : plan.agents), ...plan.elsewhere].map((h) => h.dir);
  const lines = (title: string, items: string[]) => (items.length ? [title, ...items.map((i) => `  - ${clean(i)}`), ''] : []);
  const shown = [
    ...(remove.length ? lines('This will be removed:', remove) : ['Nothing that the installer or "rdv connect" made was found.', '']),
    ...lines('This stays (your agents: keys and contacts, for when you come back):', [...keep, 'any other agent that you keep in a folder of your own']),
    ...lines('This stays too:', plan.others),
    ...lines('This is left to you:', [...plan.byHand, 'Claude Desktop, if you added the extension there: Settings, Extensions, Rendezvous, Remove.']),
  ].join('\n').trimEnd();
  const view = { remove, keep, keep_listeners: plan.others, by_hand: plan.byHand };
  if (values['dry-run'] === true || remove.length === 0) {
    out.emit({ event: 'uninstall', changed: false, ...view }, `${shown}\n\nNothing was changed.`);
    return;
  }

  const term = tty ?? processTty();
  if (!term.interactive) throw new CliError('uninstalling needs an interactive terminal: run it yourself. "rdv uninstall --dry-run" only shows what it would remove');
  // Said before anything is removed: a listener or app that still uses an agent keeps its folder.
  const inUse = (h: Home): string | undefined => {
    const by = longLockHolder(h.listenerLockPath);
    // Only our own background listener is stopped below. That one is installed says nothing about who holds the agent now.
    if (!by || (plan.services.includes(h) && by.role === serviceRole(homeService(h).name))) return undefined;
    const how = by.role?.startsWith('rdv listen') ? 'Stop it (Ctrl-C in its terminal)' : by.role?.startsWith('rdv service') ? `Stop it: rdv service remove --home "${h.dir}"` : 'Close your AI app';
    return `${h.dir}: in use by ${by.role ?? 'another process'} (pid ${by.pid}${by.here ? '' : ` on ${by.host}`}). ${how}`;
  };
  if (withAgents) {
    const busy = plan.agents.flatMap((h) => inUse(h) ?? []);
    if (busy.length) throw new CliError(`${lines('An agent that would be deleted is in use:', busy).join('\n')}Then run this again. Nothing was changed.`);
  }
  term.say(`${shown}\n`);
  const nothing = () => out.emit({ event: 'uninstall', changed: false, ...view }, 'Nothing was changed.');
  if (withAgents && plan.agents.length) {
    term.say('A deleted agent cannot come back: nobody has a copy of its key, and your contacts are not told. "rdv backup" makes a copy of its key and contacts, "rdv contact revoke" says goodbye.');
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
  for (const h of plan.services) attempt(h.dir, () => void removeService(h, homeService(h), run));
  for (const { client, file } of plan.apps) {
    attempt(file, () => {
      const r = removeEntry(client, readFileSync(file, 'utf8')); // read again: the owner had time to change it
      if ('text' in r) writeWithBackup(file, r.text, new Date());
    });
  }
  if (withAgents) {
    // A listener that was just stopped may need a moment to be gone.
    for (const end = Date.now() + 5_000; Date.now() < end && plan.services.some((h) => longLockHolder(h.listenerLockPath)?.role?.startsWith('rdv service')); ) await new Promise((r) => setTimeout(r, 100));
    for (const h of plan.agents) {
      attempt(h.dir, () => {
        const lock = tryLongLock(h.listenerLockPath, 'rdv uninstall');
        if (lock.owner !== undefined) throw new Error(`in use by ${lock.owner}. ${lock.owner.startsWith('rdv listen') ? 'Stop it (Ctrl-C in its terminal)' : 'Close your AI app'} and run this again`);
        lock.release();
        rmSync(h.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); // Windows may hold a file a little longer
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
  // A listener in a terminal runs on from memory: nothing here stops it, and it can't be started again.
  const running = keep.map((dir) => longLockHolder(new Home(dir).listenerLockPath)).find((h) => h?.here && h.role?.startsWith('rdv listen'));
  if (failed.length) throw new CliError(`not everything was removed:\n${failed.map((f) => `  - ${clean(f)}`).join('\n')}\nRun "rdv uninstall" again after fixing it.`);
  out.emit(
    { event: 'uninstall', changed: true, ...view },
    `Rendezvous was removed from this computer.${plan.apps.length ? ' Restart the apps named above.' : ''}${running ? '\n"rdv listen" still runs in a terminal: stop it there with Ctrl-C.' : ''}${keep.length ? '\nYour agents stay where they were; install again and they are back.' : ''}`,
  );
}
