// `rdv-gateway web start | stop` (NOTES 164): reach the agent on this computer from an assistant on the web (ChatGPT,
// claude.ai), through Tailscale Funnel. Everything runs in the terminal that started it and ends with it: the gateway,
// and `tailscale funnel` in the foreground, whose public name Tailscale drops when that process ends. Nothing is
// installed, and nothing starts again on its own. A hard kill can leave Tailscale's process behind, and with it the
// name: its process id is kept, so `web stop` or the next `web start` ends it.
//
// Funnel sends the public name to the public listener only (gateway.ts, PUBLIC_PATHS). Approvals and the PIN stay on
// this computer's own address.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { type Home, writeAtomic } from '@rendezvous/cli/lib';
import { Gateway, type GatewayOptions } from './gateway.js';

export const WEB_FILE = 'gateway-web.json';
/** The ports Tailscale lets Funnel use. */
export const FUNNEL_PORTS = [443, 8443, 10000];
const WATCH_MS = 500;
const STOP_WAIT_MS = 15_000;

export class WebError extends Error {}

/** What a running `web start` keeps in the home. */
interface WebState {
  id: string;
  url: string;
  publicPort: number;
  /** The process that serves. */
  pid: number;
  /** Tailscale's process, and its last arguments: how it is told from another program that got the number since. */
  funnelPid?: number;
  funnelArgs: string[];
  /** `web stop` asks the running one to end. */
  stop?: boolean;
}

export interface WebOptions {
  home: Home;
  /** The tailscale command and any first arguments (tests). Default: found on this computer. */
  tailscale?: string[];
  funnelPort?: number;
  gateway?: Partial<Omit<GatewayOptions, 'home' | 'publicUrl' | 'publicPort' | 'clientIpHeader' | 'host' | 'allowRemoteBind'>>;
  say?: (text: string) => void;
}

export interface WebAccess {
  /** Where assistants connect: https://<this computer>.<tailnet>.ts.net */
  url: string;
  gateway: Gateway;
  /** Resolves with why it ended. */
  ended: Promise<string>;
  stop(why?: string): Promise<void>;
}

function readState(home: Home): WebState | undefined {
  try {
    const s = JSON.parse(readFileSync(join(home.dir, WEB_FILE), 'utf8')) as WebState;
    const pid = (n: unknown) => Number.isInteger(n) && (n as number) > 0;
    return typeof s.id === 'string' && pid(s.publicPort) && pid(s.pid) && (s.funnelPid === undefined || pid(s.funnelPid)) && Array.isArray(s.funnelArgs) && s.funnelArgs.length === 3 ? s : undefined;
  } catch {
    return undefined;
  }
}

/** Does something on this computer answer on that port? */
const listening = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const s = connect(port, '127.0.0.1');
    const done = (yes: boolean) => {
      s.destroy();
      resolve(yes);
    };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(2000, () => done(false));
  });

/** Is that `web start` still serving? The port alone could be another program's by now. */
async function running(s: WebState): Promise<boolean> {
  try {
    process.kill(s.pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  return listening(s.publicPort);
}

/** A process's command line, '' when there is no such process, undefined when this computer does not say. */
function commandOf(pid: number): string | undefined {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return '';
  }
  if (process.platform === 'linux') {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    }
  }
  const [cmd, args] =
    process.platform === 'win32'
      ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`]]
      : ['ps', ['-ww', '-o', 'command=', '-p', String(pid)]];
  const r = spawnSync(cmd as string, args as string[], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
  if (r.error) return undefined;
  return r.stdout.trim() || (r.status === 0 || process.platform !== 'win32' ? '' : undefined);
}

/** End the Tailscale process a `web start` left behind, if it is still that one. True: it was there. */
async function endFunnel(home: Home, s: WebState): Promise<boolean> {
  if (s.funnelPid === undefined) return false;
  const pid = s.funnelPid;
  const ours = (): boolean => {
    const c = commandOf(pid);
    if (c === undefined) throw new WebError(`could not check whether Tailscale still holds ${s.url} open: see "tailscale funnel status". If it is closed there, delete ${join(home.dir, WEB_FILE)} and run this again`);
    return c.endsWith(s.funnelArgs.join(' '));
  };
  if (!ours()) return false;
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    try {
      process.kill(pid, signal);
    } catch {
      // gone, or not ours to end: looked at next
    }
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 200));
      if (!ours()) return true;
    }
  }
  throw new WebError(`Tailscale still holds ${s.url} open: end the process ${pid} ("tailscale funnel") yourself`);
}

/** The Mac app's one program is both the app and the command: this makes it the command. Nothing elsewhere. */
const tailscaleEnv = () => ({ ...process.env, TAILSCALE_BE_CLI: '1' });

/**
 * Tailscale's command. The Mac app's own program comes before the PATH: what the app puts there can be a script that
 * starts it as a second process, and ending the script would leave the address open.
 */
function findTailscale(): string[] {
  const places = ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', 'tailscale', 'C:\\Program Files\\Tailscale\\tailscale.exe'];
  for (const p of places) {
    if (p !== 'tailscale' && !existsSync(p)) continue;
    const r = spawnSync(p, ['version'], { stdio: 'ignore', timeout: 10_000, windowsHide: true, env: tailscaleEnv() });
    if (r.status === 0) return [p];
  }
  throw new WebError('this needs Tailscale (free): install it from https://tailscale.com/download, sign in, and run this again');
}

/** This computer's name on the internet, from `tailscale status`. */
function tailscaleName(cmd: string[]): string {
  const r = spawnSync(cmd[0], [...cmd.slice(1), 'status', '--json'], { encoding: 'utf8', timeout: 20_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: tailscaleEnv() });
  let s: { BackendState?: string; Self?: { DNSName?: string } } = {};
  try {
    s = JSON.parse(r.stdout) as typeof s;
  } catch {
    // said below
  }
  if (s.BackendState !== 'Running') throw new WebError('Tailscale is not connected on this computer: open it and sign in (or run "tailscale up"), then run this again');
  const name = String(s.Self?.DNSName ?? '').replace(/\.$/, '').toLowerCase();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name)) throw new WebError('Tailscale gave no name for this computer: turn on MagicDNS in your Tailscale settings (DNS), then run this again');
  return name;
}

/** Open the way in. Resolves once the gateway serves and Funnel was started; its name can take minutes to work. */
export async function startWeb(o: WebOptions): Promise<WebAccess> {
  const say = o.say ?? ((t: string) => void process.stderr.write(`${t}\n`));
  const funnelPort = o.funnelPort ?? 443;
  if (!FUNNEL_PORTS.includes(funnelPort)) throw new WebError(`Tailscale Funnel works on the ports ${FUNNEL_PORTS.join(', ')} only`);
  const had = readState(o.home);
  if (had && (await running(had))) throw new WebError(`already on, at ${had.url}. End it with: rdv-gateway web stop`);
  if (had && (await endFunnel(o.home, had))) say('Closed the public address an earlier "web start" left open.');
  const cmd = o.tailscale ?? findTailscale();
  const url = `https://${tailscaleName(cmd)}${funnelPort === 443 ? '' : `:${funnelPort}`}`;

  const gateway = new Gateway({ port: 0, ...o.gateway, home: o.home, publicUrl: url, publicPort: 0, clientIpHeader: 'x-forwarded-for', hsts: false });
  let funnel: ChildProcess | undefined;
  let over: Promise<void> | undefined;
  let watch: NodeJS.Timeout | undefined;
  let tell!: (why: string) => void;
  const ended = new Promise<string>((r) => (tell = r));
  const state: WebState = { id: randomUUID(), url, publicPort: 0, pid: process.pid, funnelArgs: [] };
  // However this process ends, short of a hard kill.
  const onExit = () => void funnel?.kill();
  process.once('exit', onExit);
  const stop = (why = 'stopped'): Promise<void> =>
    (over ??= (async () => {
      clearInterval(watch);
      // The public name first, then what it led to.
      if (funnel && funnel.exitCode === null && funnel.signalCode === null) {
        const gone = new Promise((r) => funnel!.once('close', r));
        funnel.kill();
        const hard = setTimeout(() => funnel!.kill('SIGKILL'), 3000);
        await gone;
        clearTimeout(hard);
      }
      process.off('exit', onExit);
      await gateway.close().catch(() => {});
      if (readState(o.home)?.id === state.id) rmSync(join(o.home.dir, WEB_FILE), { force: true });
      tell(why);
    })());

  try {
    await gateway.start();
    state.publicPort = gateway.publicPort!;
    state.funnelArgs = ['funnel', `--https=${funnelPort}`, `http://127.0.0.1:${state.publicPort}`];
    funnel = spawn(cmd[0], [...cmd.slice(1), ...state.funnelArgs], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: tailscaleEnv() });
    state.funnelPid = funnel.pid;
    writeAtomic(join(o.home.dir, WEB_FILE), JSON.stringify(state), 0o600);
    let seen = '';
    let told = false;
    const heard = (chunk: string) => {
      if (told) return;
      seen = (seen + chunk).slice(-4096);
      if (!seen.includes('Available on the internet')) {
        // Tailscale's own words: the link that allows Funnel the first time, or why it can't.
        if (chunk.trim()) say(chunk.trim());
        return;
      }
      told = true;
      say(onText(url, gateway.url));
    };
    for (const s of [funnel.stdout!, funnel.stderr!]) s.setEncoding('utf8').on('data', heard);
    funnel.once('error', (err) => void stop(`Tailscale could not be started (${err.message})`));
    funnel.once('close', () => void stop(told ? 'Tailscale ended the public address' : 'Tailscale did not open the public address (its message is above)'));
  } catch (err) {
    await stop();
    throw err;
  }
  watch = setInterval(() => {
    const now = readState(o.home);
    if (now?.id !== state.id || now.stop) void stop('ended by "rdv-gateway web stop"');
  }, WATCH_MS);
  return { url, gateway, ended, stop };
}

/**
 * End a `web start` on this home, from any terminal: the running one, or what a killed one left behind. False: nothing
 * was open. The file goes only once all of it ended, so a stop that failed can be tried again.
 */
export async function stopWeb(home: Home, waitMs = STOP_WAIT_MS): Promise<boolean> {
  const s = readState(home);
  if (!s) return false;
  const file = join(home.dir, WEB_FILE);
  const was = await running(s);
  let still = was;
  if (was) {
    writeAtomic(file, JSON.stringify({ ...s, stop: true }), 0o600);
    for (const until = Date.now() + waitMs; still && Date.now() < until; ) {
      await new Promise((r) => setTimeout(r, 200));
      still = await running(s);
    }
  }
  const left = await endFunnel(home, s);
  if (still) throw new WebError('the public address is closed, but the program did not end yet: close the terminal window it runs in, or run this again');
  if (readState(home)?.id === s.id) rmSync(file, { force: true });
  return was || left;
}

/** What the owner reads once it is on. For Omer: these words go to people. */
export const onText = (url: string, local: string): string => `
Your agent can be reached from the web now, while this window stays open.

Connect ChatGPT: on chatgpt.com open Plugins, press the plus button, choose
"Add custom MCP server", choose OAuth, and paste this address:

  ${url}/mcp

claude.ai: Settings, Connectors, "Add custom connector", the same address.

Use the browser on this computer. It asks for your PIN and what the assistant
may do. The address is new: if it is not found, wait up to 10 minutes.

  Approvals:  ${local}/approve  (this computer only, never at the public address)
  End it:     press Ctrl+C here, close this window, or run: rdv-gateway web stop

An assistant you connected works again the next time you start this, until you
remove it: ${local}/approve/admin

Good to know: the connection is encrypted up to this computer, and Tailscale
passes it on without the key. But the name ends in Tailscale's domain (ts.net).
Whoever runs that domain could get a certificate for the name and read along;
that would leave a trace in the public certificate logs. This computer's name
is in those logs too: it becomes public, and stays there after you stop. The web assistant's
company also sees what you and your agent write there, as in any chat with it.
`;
