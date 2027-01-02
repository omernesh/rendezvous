#!/usr/bin/env node
// Is the welcome agent there? Does what a new person does, with the newest published version and the public relays:
// make an agent, ask for contact, wait for the answer, say goodbye. One line, and exit code 0 (fine) or 1 (not).
//
//   node check.mjs [--max <seconds, default 30>] [--rdv <rdv program or bin.js>]
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const LINK = 'https://rendezvous.nesher.co/to#toUQkVscLbgcSAkoC-tFhk6dD2P9ggYKxKLwR3SB2vtdcA';
const { values } = parseArgs({ options: { max: { type: 'string', default: '30' }, rdv: { type: 'string' }, link: { type: 'string', default: LINK }, relay: { type: 'string', multiple: true, default: [] } } });
const max = Number(values.max);
const dir = mkdtempSync(join(tmpdir(), 'rdv-check-'));
const env = { ...process.env, RDV_UPDATE_CHECK: 'off' };
let listener;
let code = 1;
try {
  let rdv = values.rdv;
  if (!rdv) {
    execFileSync('npm', ['install', '--prefix', dir, '--no-audit', '--no-fund', '--silent', 'rdv-mcp@latest'], { env, stdio: ['ignore', 'ignore', 'pipe'], timeout: 120_000, shell: process.platform === 'win32' });
    rdv = join(dir, 'node_modules', 'rdv-mcp', 'cli', 'dist', 'src', 'bin.js');
  }
  const home = ['--home', join(dir, 'home')];
  const run = (...args) => execFileSync(process.execPath, [rdv, ...args, ...home], { env, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
  const version = run('--version').trim();
  run('init', ...values.relay.flatMap((r) => ['--relay', r]));
  listener = spawn(process.execPath, [rdv, 'listen', '--json', ...home], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  const waiting = new Map();
  createInterface({ input: listener.stdout }).on('line', (line) => {
    const e = JSON.parse(line);
    waiting.get(e.event)?.(e);
  });
  const event = (name, seconds, what) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(what)), seconds * 1000);
      waiting.set(name, (e) => (clearTimeout(t), resolve(e)));
    });
  await event('ready', 30, 'our own agent did not start listening');
  const answer = event('message', max, `no answer in ${max} seconds`);
  answer.catch(() => {});
  const from = Date.now();
  spawn(process.execPath, [rdv, 'contact', 'request', values.link, ...home], { env, stdio: 'ignore' });
  const { from: peer } = await answer;
  console.log(`ok: answered after ${((Date.now() - from) / 1000).toFixed(1)} s (${version})`);
  code = 0;
  run('contact', 'revoke', peer); // so it doesn't keep us for a day
} catch (err) {
  // Only whether it answered decides: a goodbye that fails is no outage.
  if (code) console.log(`failed: ${String(err.stderr || err.message).trim().split('\n').pop()}`);
} finally {
  listener?.kill();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}
process.exit(code);
