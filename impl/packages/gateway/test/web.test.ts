// `rdv-gateway web start | stop` (NOTES 164) with a stand-in for Tailscale's command: what it is asked to open, that
// nothing opens when it can't, and that every way of ending closes both the name and the gateway.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Home, initHome } from '@rendezvous/cli/lib';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayStore, onText, startWeb, stopWeb, WEB_FILE, type WebAccess } from '../src/index.js';
import { BIN, PIN, rawRequest } from './helpers.js';

let root = '';
let on: WebAccess[] = [];

afterEach(async () => {
  for (const w of on) await w.stop();
  on = [];
  if (root) rmSync(root, { recursive: true, force: true });
});

/** A `tailscale` that answers `status --json` and stays in `funnel` until it is ended, as the real one does. */
async function setup(o: { state?: string; name?: string; funnel?: 'ok' | 'ask' | 'refuse' } = {}) {
  root = mkdtempSync(join(tmpdir(), 'rdv-gw-web-'));
  const home = new Home(join(root, 'alex'));
  await initHome(home, { profile: 'alex', relays: ['ws://127.0.0.1:9'], emails: ['alex@example.com'] });
  await new GatewayStore(home).setPin(PIN);
  const calls = join(root, 'calls.txt');
  const fake = join(root, 'tailscale.mjs');
  writeFileSync(
    fake,
    `import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, args.join(' ') + '\\n');
if (process.env.TAILSCALE_BE_CLI !== '1') { console.error('this would start the Mac app'); process.exit(9); }
if (args[0] === 'version') process.exit(0);
if (args[0] === 'status') { console.log(JSON.stringify({ BackendState: ${JSON.stringify(o.state ?? 'Running')}, Self: { DNSName: ${JSON.stringify(o.name ?? 'Laptop.example.ts.net.')} } })); process.exit(0); }
const mode = ${JSON.stringify(o.funnel ?? 'ok')};
if (mode === 'refuse') { console.error('error: foreground already exists under this port'); process.exit(1); }
if (mode === 'ask') console.log('Funnel is not enabled on your tailnet.\\nTo enable, visit:\\n\\n         https://login.tailscale.com/f/funnel?node=x\\n');
setTimeout(() => console.log('Available on the internet:\\n\\nhttps://laptop.example.ts.net/\\n|-- proxy http://127.0.0.1\\n'), mode === 'ask' ? 300 : 0);
setInterval(() => {}, 1000);
`,
  );
  const said: string[] = [];
  const start = async (funnelPort?: number) => {
    const w = await startWeb({ home, tailscale: [process.execPath, fake], funnelPort, say: (t) => said.push(t), gateway: { humanLog: () => {}, pollMs: 150, sweepMs: 3_600_000 } });
    on.push(w);
    return w;
  };
  return { home, start, said, fake, calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []) };
}

const until = async (ok: () => boolean, what: string) => {
  for (let i = 0; i < 200; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out: ${what}`);
};
const refused = (url: string) => fetch(url).then(() => false, () => true);

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    // A process nobody waited for keeps its number (a zombie, in a container): it holds nothing open.
    return process.platform !== 'linux' || readFileSync(`/proc/${pid}/cmdline`, 'utf8') !== '';
  } catch {
    return false;
  }
};

/** `web start` in a process of its own, to end it from outside. */
async function outside(t: { home: Home; fake: string }, then = '') {
  const web = new URL('../dist/src/web.js', import.meta.url).href;
  const lib = new URL('../../cli/dist/src/lib.js', import.meta.url).href;
  const code = `const { startWeb } = await import(${JSON.stringify(web)}); const { Home } = await import(${JSON.stringify(lib)});
await startWeb({ home: new Home(${JSON.stringify(t.home.dir)}), tailscale: [process.execPath, ${JSON.stringify(t.fake)}], say: () => {}, gateway: { humanLog: () => {} } });
console.log('up'); ${then}`;
  const p = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  const gone = new Promise((r) => p.once('exit', r));
  await new Promise((r) => p.stdout.once('data', r));
  const state = JSON.parse(readFileSync(join(t.home.dir, WEB_FILE), 'utf8')) as { funnelPid: number; publicPort: number };
  return { p, gone, ...state };
}

describe('web start and stop', () => {
  it('opens the name to the public port only, says how to connect and what can be read, and ends from another terminal', async () => {
    const t = await setup();
    const w = await t.start();
    expect(w.url).toBe('https://laptop.example.ts.net');
    const pub = w.gateway.publicPort!;
    await until(() => t.said.length > 0, 'the text');
    const funnels = t.calls().filter((c) => c.startsWith('funnel'));
    expect(funnels).toEqual([`funnel --https=443 http://127.0.0.1:${pub}`]);
    expect(new URL(w.gateway.url).port).not.toBe(String(pub));
    expect(t.said).toEqual([onText(w.url, w.gateway.url)]);
    expect(t.said[0]).toContain('https://laptop.example.ts.net/mcp');
    expect(t.said[0]).toMatch(/could get a certificate for the name and read along/);
    expect(t.said[0]).toMatch(/becomes public, and stays there after you stop/);
    expect(t.said[0]).toContain(`${w.gateway.url}/approve/admin`);
    expect((await fetch(`${w.gateway.url}/approve`)).status).toBe(200);
    // HSTS would hold for the owner's other services under this computer's name.
    const pubRes = await rawRequest(`http://127.0.0.1:${pub}`, '/healthz', { Host: 'laptop.example.ts.net' });
    expect(pubRes.status).toBe(200);
    expect(pubRes.headers['strict-transport-security']).toBeUndefined();
    // A second one on the same home would be a second name for one agent.
    await expect(t.start()).rejects.toThrow(/already on/);

    const own = w.gateway.url;
    expect(await stopWeb(t.home)).toBe(true);
    expect(await w.ended).toContain('web stop');
    expect(await refused(`${own}/healthz`)).toBe(true);
    expect(await refused(`http://127.0.0.1:${pub}/healthz`)).toBe(true);
    expect(existsSync(join(t.home.dir, WEB_FILE))).toBe(false);
    expect(await stopWeb(t.home)).toBe(false);
  });

  it("passes on Tailscale's link the first time, then the text once it is open", async () => {
    const t = await setup({ funnel: 'ask' });
    const w = await t.start(8443);
    expect(w.url).toBe('https://laptop.example.ts.net:8443');
    await until(() => t.said.some((x) => x.includes('Plugins')), 'the text');
    expect(t.said[0]).toContain('https://login.tailscale.com/f/funnel');
    expect(t.said[0]).not.toContain('can be reached');
    expect(t.calls().at(-1)).toContain('--https=8443');
  });

  it('closes everything when Tailscale refuses, or ends', async () => {
    const t = await setup({ funnel: 'refuse' });
    const w = await t.start();
    const own = w.gateway.url;
    expect(await w.ended).toContain('did not open');
    expect(t.said.join('\n')).toContain('foreground already exists');
    expect(t.said.join('\n')).not.toContain('can be reached');
    expect(await refused(`${own}/healthz`)).toBe(true);
    expect(existsSync(join(t.home.dir, WEB_FILE))).toBe(false);
  });

  it('opens nothing without a connected Tailscale, a name, or a port Funnel has', async () => {
    const off = await setup({ state: 'NeedsLogin' });
    await expect(off.start()).rejects.toThrow(/sign in/);
    await expect(off.start(8080)).rejects.toThrow(/443, 8443, 10000/);
    expect(off.calls().some((c) => c.startsWith('funnel'))).toBe(false);
    expect(existsSync(join(off.home.dir, WEB_FILE))).toBe(false);
    rmSync(root, { recursive: true, force: true });
    await expect((await setup({ name: '' })).start()).rejects.toThrow(/MagicDNS/);
  });

  // Not on Windows: Node ends its children there with the parent, so nothing is left behind.
  it.skipIf(process.platform === 'win32')('after a hard kill, stop closes the public address that was left, and so does the next start', { timeout: 60_000 }, async () => {
    const t = await setup();
    const kill = async () => {
      const w = await outside(t);
      w.p.kill('SIGKILL');
      await w.gone;
      expect(alive(w.funnelPid), 'Tailscale outlives a killed parent').toBe(true);
      return w.funnelPid;
    };
    let left = await kill();
    expect(await stopWeb(t.home)).toBe(true);
    expect(alive(left)).toBe(false);
    expect(existsSync(join(t.home.dir, WEB_FILE))).toBe(false);
    expect(await stopWeb(t.home)).toBe(false);

    left = await kill();
    expect((await t.start()).url).toBe('https://laptop.example.ts.net');
    expect(alive(left)).toBe(false);
  });

  it('a crash or an exit takes Tailscale along', { timeout: 30_000 }, async () => {
    const t = await setup();
    const w = await outside(t, 'setTimeout(() => process.exit(3), 300);');
    expect(await w.gone).toBe(3);
    await until(() => !alive(w.funnelPid), "Tailscale's end");
  });

  it("never ends another program that got the process number since, nor takes another's port for its own", async () => {
    const t = await setup();
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const dead = spawn(process.execPath, ['-e', '']);
    await new Promise((r) => dead.once('exit', r));
    const srv = createServer().listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    try {
      const port = (srv.address() as AddressInfo).port;
      const file = join(t.home.dir, WEB_FILE);
      writeFileSync(file, JSON.stringify({ id: 'x', url: 'https://old.example.ts.net', publicPort: port, pid: dead.pid, funnelPid: other.pid, funnelArgs: ['funnel', '--https=443', `http://127.0.0.1:${port}`] }));
      expect(await stopWeb(t.home)).toBe(false);
      expect(alive(other.pid!)).toBe(true);
      expect(existsSync(file)).toBe(false);
    } finally {
      other.kill();
      srv.close();
    }
  });

  it('a program that does not end keeps its file, and the public address is closed all the same', { timeout: 30_000 }, async () => {
    const t = await setup();
    // Busy for good: it still holds its port but never looks at the file.
    const w = await outside(t, 'setTimeout(() => { for (;;); }, 300);');
    await new Promise((r) => setTimeout(r, 600));
    await expect(stopWeb(t.home, 1000)).rejects.toThrow(/did not end yet/);
    expect(alive(w.funnelPid)).toBe(false);
    expect(existsSync(join(t.home.dir, WEB_FILE))).toBe(true);
    w.p.kill('SIGKILL');
    await w.gone;
    expect(await stopWeb(t.home)).toBe(false);
    expect(existsSync(join(t.home.dir, WEB_FILE))).toBe(false);
  });

  it('`web stop` needs no terminal of the owner, and says when nothing was on', async () => {
    const t = await setup();
    const p = spawn(process.execPath, [BIN, 'web', 'stop', '--home', t.home.dir], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (c) => (err += c));
    expect(await new Promise((r) => p.once('close', r))).toBe(0);
    expect(err).toContain('It was not on.');
  });
});
