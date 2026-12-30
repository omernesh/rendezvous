// Dev only: how many agents does one rdv-gateway carry? (Linux: it reads /proc.)
//
//   npm run build && node packages/gateway/bench/hosted.mjs --agents 50 [--relays 4] [--contacts 4] [--idle 15] [--down 5] [--sessions 1] [--out result.json]
//   node packages/gateway/bench/hosted.mjs --table a.json b.json …      the table of earlier results
//
// Invented agents in a temporary folder, on relays this script starts on 127.0.0.1 (never a public one), served by the
// real `rdv-gateway serve` in a process of its own. The gateway keeps at most MAX_TOKENS tokens; more agents than that
// get theirs written straight into the test gateway's file, which is not something a real gateway offers.
// What it cannot tell: how public relays treat many connections from one address, TLS, and a slow network.
import { fork, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Agent } from '@rendezvous/core';
import { Home, initHome } from '@rendezvous/cli/lib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { GatewayStore } from '../dist/src/index.js';

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    agents: { type: 'string', default: '10' },
    relays: { type: 'string', default: '4' },
    contacts: { type: 'string', default: '4' },
    idle: { type: 'string', default: '15' },
    down: { type: 'string', default: '5' },
    sessions: { type: 'string', default: '1' },
    out: { type: 'string' },
    table: { type: 'boolean', default: false },
    keep: { type: 'boolean', default: false },
    profile: { type: 'string' }, // a folder: the gateway writes a CPU profile there (node --cpu-prof)
  },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r1 = (x) => (x === null || x === undefined ? null : Math.round(x * 10) / 10);
const pct = (xs, p) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] : null);
const stats = (xs) => ({ n: xs.length, p50: r1(pct(xs, 0.5)), p95: r1(pct(xs, 0.95)), max: r1(pct(xs, 1)) });
const note = (s) => process.stderr.write(`[bench] ${s}\n`);

if (o.table) {
  printTable(positionals.map((f) => JSON.parse(readFileSync(f, 'utf8'))));
  process.exit(0);
}
if (process.platform !== 'linux') {
  note('Linux only (it reads /proc): run it in a container or on a Linux machine');
  process.exit(2);
}

const N = Number(o.agents);
const R = Number(o.relays);
const DOWN = Number(o.down);
const name = (i) => `bench-${String(i).padStart(4, '0')}`;

// --- /proc ---------------------------------------------------------------------------
const TICK = 100; // USER_HZ
const mem = (pid) => {
  const s = readFileSync(`/proc/${pid}/status`, 'utf8');
  const kb = (k) => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(s)[1]) / 1024;
  return { rss: kb('VmRSS'), peak: kb('VmHWM') };
};
const cpuS = (pid) => {
  const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
  return (Number(f[11]) + Number(f[12])) / TICK;
};
const fds = (pid) => readdirSync(`/proc/${pid}/fd`).length;
async function cpuOver(pid, ms) {
  const c = cpuS(pid);
  const t = performance.now();
  await sleep(ms);
  return ((cpuS(pid) - c) / ((performance.now() - t) / 1000)) * 100;
}
/** The established sockets to a port, from either address family. */
const socketsTo = (port) => {
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  return ['tcp', 'tcp6'].flatMap((f) => readFileSync(`/proc/net/${f}`, 'utf8').split('\n')).filter((l) => new RegExp(`^\\s*\\d+: \\S+ \\S+:${hex} 01 `).test(l)).length;
};

// --- setup ---------------------------------------------------------------------------
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

let asks = 0;
async function startRelays(ports) {
  const child = fork(fileURLToPath(new URL('relay.mjs', import.meta.url)), [ports.join(',')], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  await new Promise((resolve, reject) => {
    child.once('message', resolve);
    child.once('exit', (c) => reject(new Error(`the relays stopped (${c})`)));
  });
  child.setMaxListeners(100);
  return {
    child,
    stats: () =>
      new Promise((resolve) => {
        const id = ++asks;
        const on = (m) => {
          if (m.id !== id) return;
          child.off('message', on);
          resolve(m.relays);
        };
        child.on('message', on);
        child.send({ id, op: 'stats' });
      }),
    kill: () =>
      new Promise((resolve) => {
        child.once('exit', resolve);
        child.kill('SIGKILL');
      }),
  };
}

/** Two agents become contacts in memory, as if their owners had approved: nothing here uses a relay. */
async function introduce(a, b, hub) {
  const [x, y] = [a, b].map((home) => {
    const agent = Agent.fromJSON(home.readAgentState(), () => ({
      async sendEnvelope(e) {
        await hub.get(e.to)?.(JSON.parse(JSON.stringify(e)));
      },
      onEnvelopes(me, h) {
        hub.set(me, h);
        return () => hub.delete(me);
      },
      async publishTopic() {},
      onTopics: () => () => {},
      fetchTopic: async () => [],
      close() {},
    }));
    agent.receiptTiming = { ackDelayMs: 0, ackMinIntervalMs: 0, ackJitterMs: 0 };
    agent.on('dropped', (why) => note(`dropped: ${why}`));
    agent.on('error', (err) => note(String(err)));
    agent.start({ deliveryTimer: false });
    return agent;
  });
  const asked = new Promise((resolve) => y.once('request', resolve));
  await x.requestContact(y.card, 'bench');
  await y.grant((await asked).request.id, { tier: 'friend' });
  for (let i = 0; i < 3; i++) {
    for (const g of [x, y]) {
      await g.idle();
      await g.deliveryTick();
    }
  }
  if (!x.book.contact(y.id) || !y.book.contact(x.id)) throw new Error('two bench agents did not become contacts');
  a.writeAgentState(x.toJSON());
  b.writeAgentState(y.toJSON());
  x.stop();
  y.stop();
}

const dir = mkdtempSync(join(tmpdir(), 'rdv-bench-'));
const log = join(dir, 'gateway.log');
let relays;
let gw;
const probes = { on: false, ms: [] };
async function main() {
  const t0 = performance.now();
  const ports = [];
  for (let i = 0; i < R; i++) ports.push(await freePort());
  const urls = ports.map((p) => `ws://127.0.0.1:${p}`);
  const root = new Home(dir);
  const agents = [];
  for (let i = 0; i < N; i++) {
    const home = new Home(join(dir, 'agents', name(i)));
    const { id } = await initHome(home, { profile: name(i), relays: urls });
    agents.push({ i, home, id, token: `rdvg_${randomBytes(32).toString('base64url')}`, contacts: 0 });
  }
  // A ring: agent i knows the next K/2 (and so the K/2 before it). Agent i always knows i+1, its delivery partner.
  const hub = new Map();
  const met = new Set();
  for (let d = 1; d <= Math.max(1, Math.floor(Number(o.contacts) / 2)); d++) {
    for (let i = 0; i < N; i++) {
      const j = (i + d) % N;
      const pair = `${Math.min(i, j)}-${Math.max(i, j)}`;
      if (j === i || met.has(pair)) continue;
      met.add(pair);
      await introduce(agents[i].home, agents[j].home, hub);
      agents[i].contacts++;
      agents[j].contacts++;
    }
  }
  const store = new GatewayStore(root);
  await store.setPin(randomBytes(9).toString('base64url'));
  await store.update((d) => {
    for (const a of agents) {
      const id = `tok_bench${a.i}`;
      d.tokens[id] = { id, name: name(a.i), hash: createHash('sha256').update(a.token).digest('hex'), scopes: ['read', 'send'], created: new Date().toISOString(), agent: name(a.i), agentId: a.id };
    }
  });
  note(`${N} agents made in ${Math.round((performance.now() - t0) / 1000)} s`);

  relays = await startRelays(ports);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const out = openSync(log, 'a');
  const started = performance.now();
  gw = spawn(process.execPath, [...(o.profile ? ['--cpu-prof', `--cpu-prof-dir=${o.profile}`] : []), fileURLToPath(new URL('../dist/src/bin.js', import.meta.url)), 'serve', '--home', dir, '--port', String(port)], {
    stdio: ['ignore', out, out],
    env: { ...process.env, RDV_UPDATE_CHECK: 'off' }, // no request leaves this machine
  });
  const pid = gw.pid;
  const alive = () => {
    if (gw.exitCode !== null || gw.signalCode) throw new Error(`the gateway stopped (${gw.exitCode ?? gw.signalCode}): ${readFileSync(log, 'utf8').slice(-1500)}`);
  };
  const until = async (what, ms, fn) => {
    const t = performance.now();
    for (;;) {
      alive();
      if (await fn()) return performance.now() - t;
      if (performance.now() - t > ms) throw new Error(`timed out: ${what}`);
      await sleep(50);
    }
  };
  await until('the gateway answers', 600_000, () => fetch(`${base}/healthz`).then((r) => r.ok, () => false));
  const httpMs = performance.now() - started;
  const listening = async () => (await relays.stats()).every((r) => r.agents >= N);
  await until('every agent listens on every relay', 600_000, listening);
  const readyMs = performance.now() - started;
  await sleep(3000);
  const startCpu = cpuS(pid);
  const afterStart = mem(pid);

  // --- idle
  const idleCpu = await cpuOver(pid, Number(o.idle) * 1000);
  const idle = mem(pid);
  const sockets = { per_relay: ports.map(socketsTo), open_files: fds(pid) };

  // --- calls: how long the one event loop makes everybody wait is probed all the time from here on
  probes.on = true;
  const probing = (async () => {
    while (probes.on) {
      const t = performance.now();
      await fetch(`${base}/healthz`).then((r) => r.text(), () => {});
      probes.ms.push(performance.now() - t);
      await sleep(50);
    }
  })();
  const rest = async (a, tool, args = {}) => {
    const t = performance.now();
    const r = await fetch(`${base}/api/v1/tools/${tool}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${a.token}` }, body: JSON.stringify(args) });
    const body = await r.json();
    if (r.status !== 200) throw new Error(`${tool}: ${r.status} ${JSON.stringify(body).slice(0, 300)}`);
    return { ms: performance.now() - t, result: body.result };
  };
  const sample = Array.from({ length: Math.min(N, 20) }, (_, k) => agents[Math.floor((k * N) / Math.min(N, 20))]);
  const open = async (a) => {
    const c = new Client({ name: 'bench', version: '0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${a.token}` } } }));
    return c;
  };
  const beforeSessions = mem(pid).rss;
  const clients = [];
  const openMs = [];
  const wantSessions = o.sessions === '0' ? 0 : N; // one assistant per agent; the gateway refuses more than its cap
  let refused = 0;
  for (const a of agents.slice(0, wantSessions)) {
    const t = performance.now();
    try {
      const c = await open(a);
      openMs.push(performance.now() - t);
      clients.push({ a, c });
    } catch {
      refused++;
    }
  }
  const sessionsMb = clients.length ? (mem(pid).rss - beforeSessions) / clients.length : null;
  const call = async (c, tool, args = {}) => {
    const t = performance.now();
    const r = await c.callTool({ name: tool, arguments: args });
    if (r.isError) throw new Error(`${tool}: ${JSON.stringify(r.content).slice(0, 300)}`);
    return performance.now() - t;
  };
  const calls = { status: [], inbox: [], send: [] };
  const rounds = Math.max(1, Math.ceil(20 / Math.max(1, Math.min(20, clients.length))));
  for (let k = 0; k < rounds; k++) {
    for (const { a, c } of clients.slice(0, 20)) {
      calls.status.push(await call(c, 'rdv_status'));
      calls.inbox.push(await call(c, 'rdv_inbox', { since: 0 }));
      if (N > 1) calls.send.push(await call(c, 'rdv_send', { agent_id: agents[(a.i + 1) % N].id, payload: { type: 'note', text: `call ${k}` } }));
    }
  }
  // Everybody at once: each agent asks for its status in the same moment.
  const allAtOnce = (await Promise.all(agents.map((a) => rest(a, 'rdv_status')))).map((x) => x.ms);

  // --- delivery A to B
  const receive = async (a, text, ms = 600_000) => {
    const end = performance.now() + ms;
    let since = 0;
    for (;;) {
      const { result } = await rest(a, 'rdv_inbox', { since, wait_seconds: 5 });
      if (JSON.stringify(result.events).includes(text)) return performance.now();
      since = result.next_cursor;
      if (performance.now() > end) throw new Error(`not delivered: ${text}`);
    }
  };
  const deliver = async (a, text) => {
    const b = agents[(a.i + 1) % N];
    const got = receive(b, text);
    const t = performance.now();
    await rest(a, 'rdv_send', { agent_id: b.id, payload: { type: 'note', text } });
    return (await got) - t;
  };
  const one = [];
  let burst = null;
  if (N > 1) {
    for (const a of sample) one.push(await deliver(a, `one-${a.i}-end`));
    const c = cpuS(pid);
    const t = performance.now();
    const done = await Promise.allSettled(agents.map((a) => deliver(a, `all-${a.i}-end`)));
    const ms = done.filter((d) => d.status === 'fulfilled').map((d) => d.value);
    for (const d of done.filter((x) => x.status === 'rejected').slice(0, 3)) note(`a message in the burst failed: ${d.reason?.message}`);
    burst = { ...stats(ms), failed: N - ms.length, messages_per_second: r1(N / ((performance.now() - t) / 1000)), cpu_ms_per_message: r1(((cpuS(pid) - c) * 1000) / N) };
  }
  const normalWait = stats(probes.ms);
  await sleep(6000); // receipts go out

  // --- all relays gone, then back
  probes.ms = [];
  await relays.kill();
  await sleep(DOWN * 1000);
  const downCpuFrom = cpuS(pid);
  let during = null;
  if (N > 1) during = rest(agents[0], 'rdv_send', { agent_id: agents[1].id, payload: { type: 'note', text: 'sent-while-down-end' } }).then((x) => x.ms);
  await during?.catch(() => {});
  relays = await startRelays(ports);
  const backAt = performance.now();
  await until('every agent is back on every relay', 600_000, listening);
  const backMs = performance.now() - backAt;
  const arrived = N > 1 ? (await receive(agents[1], 'sent-while-down-end', 600_000)) - backAt : null;
  await sleep(2000);
  const reconnect = {
    down_s: DOWN,
    all_back_ms: r1(backMs),
    message_sent_while_down_arrived_ms: r1(arrived),
    cpu_s: r1(cpuS(pid) - downCpuFrom),
    connections_in_busiest_second: Math.max(...(await relays.stats()).map((r) => r.busiest_second)),
    others_wait_ms: stats(probes.ms),
  };
  probes.on = false;
  await probing;
  const end = mem(pid);
  for (const { c } of clients) await c.close().catch(() => {});
  return {
    at: new Date().toISOString(),
    machine: { cpu: cpus()[0]?.model, cpus: cpus().length, memory_mb: Math.round(totalmem() / 2 ** 20), node: process.version },
    agents: N,
    relays: R,
    contacts_per_agent: Math.max(...agents.map((a) => a.contacts)),
    start: { answers_ms: r1(httpMs), all_listening_ms: r1(readyMs), cpu_s: r1(startCpu) },
    memory_mb: { after_start: r1(afterStart.rss), idle: r1(idle.rss), per_session: r1(sessionsMb), end: r1(end.rss), peak: r1(end.peak) },
    idle_cpu_percent: Math.round(idleCpu * 100) / 100,
    sockets,
    sessions: { opened: clients.length, refused, open_ms: stats(openMs) },
    call_ms: { status: stats(calls.status), inbox: stats(calls.inbox), send: stats(calls.send), status_all_at_once: stats(allAtOnce) },
    delivery_ms: { one_at_a_time: stats(one), all_at_once: burst },
    others_wait_ms: normalWait,
    reconnect,
    log_errors: readFileSync(log, 'utf8').split('\n').filter((l) => /error/i.test(l)).length,
  };
}

function printTable(rs) {
  const rows = [
    ['agents', (r) => r.agents],
    ['memory idle, MB', (r) => r.memory_mb.idle],
    ['memory peak, MB', (r) => r.memory_mb.peak],
    ['per open MCP session, MB', (r) => r.memory_mb.per_session],
    ['start: all listening, s', (r) => r1(r.start.all_listening_ms / 1000)],
    ['idle CPU, % of one core', (r) => r.idle_cpu_percent],
    ['sockets per relay', (r) => r.sockets.per_relay[0]],
    ['open files', (r) => r.sockets.open_files],
    ['MCP sessions opened / refused', (r) => `${r.sessions.opened} / ${r.sessions.refused}`],
    ['status, ms (p50 / p95)', (r) => `${r.call_ms.status.p50} / ${r.call_ms.status.p95}`],
    ['inbox, ms', (r) => `${r.call_ms.inbox.p50} / ${r.call_ms.inbox.p95}`],
    ['send, ms', (r) => `${r.call_ms.send.p50} / ${r.call_ms.send.p95}`],
    ['status, all at once, ms (p50 / max)', (r) => `${r.call_ms.status_all_at_once.p50} / ${r.call_ms.status_all_at_once.max}`],
    ['delivery A to B, ms', (r) => `${r.delivery_ms.one_at_a_time.p50} / ${r.delivery_ms.one_at_a_time.p95}`],
    ['delivery, all at once, ms', (r) => (r.delivery_ms.all_at_once ? `${r.delivery_ms.all_at_once.p50} / ${r.delivery_ms.all_at_once.max}` : '-')],
    ['CPU per message, ms', (r) => r.delivery_ms.all_at_once?.cpu_ms_per_message ?? '-'],
    ['relays back: all listening, s', (r) => r1(r.reconnect.all_back_ms / 1000)],
    ['longest wait of others then, ms', (r) => r.reconnect.others_wait_ms.max],
  ];
  for (const [label, f] of rows) process.stdout.write(`${label.padEnd(38)}${rs.map((r) => String(f(r) ?? '-').padStart(16)).join('')}\n`);
}

let code = 0;
try {
  const r = await main();
  if (o.out) writeFileSync(o.out, `${JSON.stringify(r, null, 2)}\n`);
  else process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
  printTable([r]);
} catch (err) {
  note(`failed: ${err.stack}`);
  code = 1;
} finally {
  probes.on = false;
  if (o.profile && gw?.exitCode === null) {
    const gone = new Promise((r) => gw.once('exit', r));
    gw.kill('SIGTERM'); // the profile is written on a clean exit
    await Promise.race([gone, sleep(20_000)]);
  }
  gw?.kill('SIGKILL');
  relays?.child.kill('SIGKILL');
  if (o.keep) note(`kept ${dir}`);
  else rmSync(dir, { recursive: true, force: true });
}
process.exit(code);
