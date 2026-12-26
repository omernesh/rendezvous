// `rdv-gateway web start | stop` (NOTES 164): reach the agent on this computer from an assistant on the web (ChatGPT,
// claude.ai), through Tailscale Funnel. Everything runs in the terminal that started it and ends with it: the gateway,
// and `tailscale funnel` in the foreground, whose public name Tailscale drops when that process ends. Nothing is
// installed, and nothing starts again on its own.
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

/** What a running `web start` leaves in the home: `web stop` removes it, and the running one ends when it is gone. */
interface WebState {
  id: string;
  url: string;
  publicPort: number;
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
    return typeof s.id === 'string' && Number.isInteger(s.publicPort) ? s : undefined;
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

/** Tailscale's command: on the PATH, or where its Mac and Windows apps keep it. */
function findTailscale(): string[] {
  const places = ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale', 'C:\\Program Files\\Tailscale\\tailscale.exe'];
  for (const p of places) {
    if (p !== 'tailscale' && !existsSync(p)) continue;
    const r = spawnSync(p, ['version'], { stdio: 'ignore', timeout: 10_000, windowsHide: true });
    if (r.status === 0) return [p];
  }
  throw new WebError('this needs Tailscale (free): install it from https://tailscale.com/download, sign in, and run this again');
}

/** This computer's name on the internet, from `tailscale status`. */
function tailscaleName(cmd: string[]): string {
  const r = spawnSync(cmd[0], [...cmd.slice(1), 'status', '--json'], { encoding: 'utf8', timeout: 20_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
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
  if (had && (await listening(had.publicPort))) throw new WebError(`already on, at ${had.url}. End it with: rdv-gateway web stop`);
  const cmd = o.tailscale ?? findTailscale();
  const url = `https://${tailscaleName(cmd)}${funnelPort === 443 ? '' : `:${funnelPort}`}`;

  const gateway = new Gateway({ port: 0, ...o.gateway, home: o.home, publicUrl: url, publicPort: 0, clientIpHeader: 'x-forwarded-for' });
  let funnel: ChildProcess | undefined;
  let over: Promise<void> | undefined;
  let watch: NodeJS.Timeout | undefined;
  let tell!: (why: string) => void;
  const ended = new Promise<string>((r) => (tell = r));
  const state: WebState = { id: randomUUID(), url, publicPort: 0 };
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
      await gateway.close().catch(() => {});
      if (readState(o.home)?.id === state.id) rmSync(join(o.home.dir, WEB_FILE), { force: true });
      tell(why);
    })());

  try {
    await gateway.start();
    state.publicPort = gateway.publicPort!;
    writeAtomic(join(o.home.dir, WEB_FILE), JSON.stringify(state), 0o600);
    funnel = spawn(cmd[0], [...cmd.slice(1), 'funnel', `--https=${funnelPort}`, `http://127.0.0.1:${state.publicPort}`], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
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
    if (readState(o.home)?.id !== state.id) void stop('ended by "rdv-gateway web stop"');
  }, WATCH_MS);
  return { url, gateway, ended, stop };
}

/** End a running `web start` on this home, from any terminal. False: none was running. */
export async function stopWeb(home: Home): Promise<boolean> {
  const s = readState(home);
  if (!s) return false;
  rmSync(join(home.dir, WEB_FILE), { force: true });
  if (!(await listening(s.publicPort))) return false;
  for (const until = Date.now() + STOP_WAIT_MS; Date.now() < until; ) {
    await new Promise((r) => setTimeout(r, 200));
    if (!(await listening(s.publicPort))) return true;
  }
  throw new WebError('it did not end yet: close the terminal window it runs in');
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

Good to know: the connection is encrypted up to this computer, and Tailscale
passes it on without the key. But the name ends in Tailscale's domain (ts.net).
Whoever runs that domain could get a certificate for the name and read along;
that would leave a trace in the public certificate logs. The web assistant's
company also sees what you and your agent write there, as in any chat with it.
`;
