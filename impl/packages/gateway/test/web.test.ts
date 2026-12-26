// `rdv-gateway web start | stop` (NOTES 164) with a stand-in for Tailscale's command: what it is asked to open, that
// nothing opens when it can't, and that every way of ending closes both the name and the gateway.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Home, initHome } from '@rendezvous/cli/lib';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayStore, onText, startWeb, stopWeb, WEB_FILE, type WebAccess } from '../src/index.js';
import { BIN, PIN } from './helpers.js';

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
    expect((await fetch(`${w.gateway.url}/approve`)).status).toBe(200);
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

  it('a file left by one that was killed does not stop the next', async () => {
    const t = await setup();
    writeFileSync(join(t.home.dir, WEB_FILE), JSON.stringify({ id: 'x', url: 'https://old.example.ts.net', publicPort: 1 }));
    expect((await t.start()).url).toBe('https://laptop.example.ts.net');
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
