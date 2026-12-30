// Dev only: what one gateway process per agent costs, to compare with hosted.mjs (many agents in one). Linux.
//
//   node packages/gateway/bench/processes.mjs --processes 10 [--relays 4] [--node "--max-semi-space-size=1"] [--out result.json]
//
// Each process serves one invented agent on relays of this script. PSS counts memory the processes share only once.
import { fork, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Home, initHome } from '@rendezvous/cli/lib';
import { GatewayStore } from '../dist/src/index.js';

const { values: o } = parseArgs({
  options: { processes: { type: 'string', default: '10' }, relays: { type: 'string', default: '4' }, node: { type: 'string', default: '' }, idle: { type: 'string', default: '15' }, out: { type: 'string' } },
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r1 = (x) => Math.round(x * 10) / 10;
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const smaps = (pid, key) => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))[1]) / 1024;
const cpuS = (pid) => {
  const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
  return (Number(f[11]) + Number(f[12])) / 100;
};

const P = Number(o.processes);
const dir = mkdtempSync(join(tmpdir(), 'rdv-bench-p-'));
const ports = [];
for (let i = 0; i < Number(o.relays); i++) ports.push(await freePort());
const relays = fork(fileURLToPath(new URL('relay.mjs', import.meta.url)), [ports.join(',')]);
await new Promise((r) => relays.once('message', r));
const gws = [];
let code = 0;
try {
  const startMs = [];
  for (let i = 0; i < P; i++) {
    const home = new Home(join(dir, String(i)));
    await initHome(home, { profile: `bench-${i}`, relays: ports.map((p) => `ws://127.0.0.1:${p}`) });
    await new GatewayStore(home).setPin(randomBytes(9).toString('base64url'));
    const port = await freePort();
    const t = performance.now();
    const gw = spawn(process.execPath, [...o.node.split(' ').filter(Boolean), fileURLToPath(new URL('../dist/src/bin.js', import.meta.url)), 'serve', '--home', home.dir, '--port', String(port)], {
      stdio: 'ignore',
      env: { ...process.env, RDV_UPDATE_CHECK: 'off' },
    });
    gws.push(gw);
    while (!(await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.ok, () => false))) {
      if (gw.exitCode !== null || performance.now() - t > 60_000) throw new Error(`gateway ${i} did not start`);
      await sleep(20);
    }
    startMs.push(performance.now() - t);
  }
  await sleep(5000);
  const sum = (f) => gws.reduce((n, g) => n + f(g.pid), 0);
  const c = sum(cpuS);
  await sleep(Number(o.idle) * 1000);
  const r = {
    processes: P,
    node: o.node,
    pss_mb_each: r1(sum((p) => smaps(p, 'Pss')) / P),
    rss_mb_each: r1(sum((p) => smaps(p, 'Rss')) / P),
    idle_cpu_percent_all: r1(((sum(cpuS) - c) / Number(o.idle)) * 100),
    start_ms_median: r1(startMs.sort((a, b) => a - b)[Math.floor(P / 2)]),
  };
  if (o.out) writeFileSync(o.out, `${JSON.stringify(r, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(r)}\n`);
} catch (err) {
  process.stderr.write(`failed: ${err.message}\n`);
  code = 1;
} finally {
  for (const g of gws) g.kill('SIGKILL');
  relays.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
}
process.exit(code);
