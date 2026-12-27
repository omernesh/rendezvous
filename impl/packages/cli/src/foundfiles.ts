// The files between the plugins' hook, which finds an agent named in what the
// assistant reads, and rdv-mcp, which looks it up (NOTES 184):
//
//   found/new/<key>.json   found, waits for rdv-mcp: { id, from? }
//   found/<key>.json       looked up, so never again: { id, at, card, retry? }
//
// <key> is the agent ID without "rdv1:". No text of any message is kept. Only
// `dir`, the home's folder, is known here: the hook is bundled without the
// rest of the CLI.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Found {
  id: string;
  from?: string;
}
export interface Looked {
  id: string;
  at: number;
  /** What came of it: the card was fetched, the relays had none, or there was no need to look (a contact, a blocked agent). */
  card: 'found' | 'none' | 'known';
}

/** Waiting at the same time, and looked up in 24 hours: a flood of made-up marks costs no more than this. */
export const WAITING_MAX = 50;
export const LOOKUPS_PER_DAY = 20;
const DAY = 24 * 60 * 60_000;

const ID_RE = /^rdv1:[a-z2-7]{52}$/;
const dirOf = (dir: string) => join(dir, 'found');
const newDir = (dir: string) => join(dirOf(dir), 'new');
const nameOf = (id: string) => `${id.slice(5)}.json`;

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    if (statSync(path).size > 4096) return undefined;
    const v = JSON.parse(readFileSync(path, 'utf8'));
    return typeof v === 'object' && v !== null ? v : undefined;
  } catch {
    return undefined;
  }
}

/** What is known of this agent. Undefined: look. An agent without a card is looked for again after a day, when it is seen again. */
export function looked(dir: string, id: string, now = Date.now()): Looked | undefined {
  if (!ID_RE.test(id)) return undefined;
  const v = readJson(join(dirOf(dir), nameOf(id)));
  if (!v || v.id !== id || typeof v.at !== 'number' || !['found', 'none', 'known'].includes(v.card as string)) return undefined;
  if (v.card !== 'found' && now - v.at > DAY) return undefined;
  return v as unknown as Looked;
}

/** Leave a found agent for rdv-mcp. False when it waits already, or too many do. */
export function leave(dir: string, f: Found): boolean {
  if (!ID_RE.test(f.id)) return false;
  mkdirSync(newDir(dir), { recursive: true, mode: 0o700 });
  if (readdirSync(newDir(dir)).length >= WAITING_MAX) return false;
  try {
    writeFileSync(join(newDir(dir), nameOf(f.id)), JSON.stringify(f) + '\n', { mode: 0o600, flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

/** Take everything that waits: each goes to one caller only. */
export function take(dir: string): Found[] {
  if (!existsSync(newDir(dir))) return [];
  const out: Found[] = [];
  for (const name of readdirSync(newDir(dir))) {
    if (!name.endsWith('.json')) continue;
    const path = join(newDir(dir), name);
    const mine = `${path}.${process.pid}`;
    try {
      renameSync(path, mine);
    } catch {
      continue; // another server was faster
    }
    const v = readJson(mine);
    rmSync(mine, { force: true });
    if (typeof v?.id === 'string' && ID_RE.test(v.id) && nameOf(v.id) === name) out.push({ id: v.id, ...(typeof v.from === 'string' ? { from: v.from } : {}) });
  }
  return out;
}

export function settle(dir: string, l: Looked): void {
  mkdirSync(dirOf(dir), { recursive: true, mode: 0o700 });
  const path = join(dirOf(dir), nameOf(l.id));
  const tmp = `${path}.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(l) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

/** Whether another one may be looked up now. */
export function mayLook(dir: string, now = Date.now()): boolean {
  if (!existsSync(dirOf(dir))) return true;
  let n = 0;
  for (const name of readdirSync(dirOf(dir))) {
    if (!name.endsWith('.json')) continue;
    const v = readJson(join(dirOf(dir), name));
    if (v && v.card !== 'known' && typeof v.at === 'number' && now - v.at < DAY && ++n >= LOOKUPS_PER_DAY) return false;
  }
  return true;
}

export function dropFound(dir: string): void {
  rmSync(dirOf(dir), { recursive: true, force: true });
}
