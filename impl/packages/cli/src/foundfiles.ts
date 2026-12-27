// The files between the plugins' hook, which finds an agent named in what the
// assistant reads, and rdv-mcp, which looks it up (NOTES 184):
//
//   found/new/<key>.json   found, waits for rdv-mcp: { id, from? }
//   found/<key>.json       looked up, so never again: { id, at, card, retry? }
//   found/invite-<ref>.json, also in new/: the same for an invite link, by the
//                          hash of its secret (inviteRef), never the link
//   found/asked            when the owner was last asked about one (ms)
//
// Kept for KEEP_DAYS, then deleted (clearFound in news.ts); all of it with
// `rdv marks off`. <key> is the agent ID without "rdv1:". No text of any message is kept. Only
// `dir`, the home's folder, is known here: the hook is bundled without the
// rest of the CLI.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Found {
  id: string;
  from?: string;
  /** An invite link that says it is from `id`: only this hash of its secret. */
  invite?: string;
}
export interface Looked {
  id: string;
  invite?: string;
  at: number;
  /** What came of it: the card was fetched, the relays had none, or there was no need to look (a contact, a blocked agent). */
  card: 'found' | 'none' | 'known';
}

/** Waiting at the same time, and looked up in 24 hours: a flood of made-up marks costs no more than this. */
export const WAITING_MAX = 50;
export const LOOKUPS_PER_DAY = 20;
export const DAY = 24 * 60 * 60_000;
export const KEEP_DAYS = 30;

const ID_RE = /^rdv1:[a-z2-7]{52}$/;
const dirOf = (dir: string) => join(dir, 'found');
const newDir = (dir: string) => join(dirOf(dir), 'new');
const REF_RE = /^[0-9a-f]{16}$/;
const nameOf = (f: { id: string; invite?: string }) => (f.invite === undefined ? `${f.id.slice(5)}.json` : `invite-${f.invite}.json`);
const isFound = (f: { id?: unknown; invite?: unknown }): boolean => typeof f.id === 'string' && ID_RE.test(f.id) && (f.invite === undefined || (typeof f.invite === 'string' && REF_RE.test(f.invite)));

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
  const v = readJson(join(dirOf(dir), nameOf({ id })));
  if (!v || v.id !== id || typeof v.at !== 'number' || !['found', 'none', 'known'].includes(v.card as string)) return undefined;
  if (v.card !== 'found' && now - v.at > DAY) return undefined;
  return v as unknown as Looked;
}

/** Whether this invite link was told, or needed no telling. */
export const seenInvite = (dir: string, ref: string): boolean => REF_RE.test(ref) && readJson(join(dirOf(dir), nameOf({ id: '', invite: ref })))?.invite === ref;

/** Leave a found agent or invite link for rdv-mcp. False when it waits already, or too many do. */
export function leave(dir: string, f: Found): boolean {
  if (!isFound(f)) return false;
  mkdirSync(newDir(dir), { recursive: true, mode: 0o700 });
  if (readdirSync(newDir(dir)).length >= WAITING_MAX) return false;
  try {
    writeFileSync(join(newDir(dir), nameOf(f)), JSON.stringify(f) + '\n', { mode: 0o600, flag: 'wx' });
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
    if (!v || !isFound(v)) continue;
    const f = v as unknown as Found;
    if (nameOf(f) === name) out.push({ id: f.id, ...(typeof f.from === 'string' ? { from: f.from } : {}), ...(f.invite === undefined ? {} : { invite: f.invite }) });
  }
  return out;
}

export function settle(dir: string, l: Looked): void {
  mkdirSync(dirOf(dir), { recursive: true, mode: 0o700 });
  const path = join(dirOf(dir), nameOf(l));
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

/** Whether the owner may be asked about a found agent now: once in 24 hours. A clock set back doesn't silence it. */
export function mayAsk(dir: string, now = Date.now()): boolean {
  try {
    const at = Number(readFileSync(join(dirOf(dir), 'asked'), 'utf8'));
    return !(at <= now && now - at < DAY);
  } catch {
    return true;
  }
}

/** The hook (news.mjs) writes the same file. */
export function noteAsked(dir: string, now = Date.now()): void {
  mkdirSync(dirOf(dir), { recursive: true, mode: 0o700 });
  writeFileSync(join(dirOf(dir), 'asked'), `${now}\n`, { mode: 0o600 });
}

/** Delete what is older than KEEP_DAYS; the agents whose fetched card goes with it. */
export function dropOldFound(dir: string, now = Date.now()): string[] {
  const out: string[] = [];
  for (const d of [dirOf(dir), newDir(dir)]) {
    if (!existsSync(d)) continue;
    for (const name of readdirSync(d)) {
      const path = join(d, name);
      try {
        const s = statSync(path);
        if (!s.isFile() || name === 'asked') continue;
        const v = readJson(path);
        if (now - (typeof v?.at === 'number' ? v.at : s.mtimeMs) < KEEP_DAYS * DAY) continue;
        if (v?.card === 'found' && typeof v.id === 'string') out.push(v.id);
        rmSync(path, { force: true });
      } catch {
        // gone already, or held by a scanner: next time
      }
    }
  }
  return out;
}

/** Every agent whose card was fetched because something named it. */
export function foundIds(dir: string): string[] {
  if (!existsSync(dirOf(dir))) return [];
  return readdirSync(dirOf(dir)).flatMap((name) => {
    const v = name.endsWith('.json') ? readJson(join(dirOf(dir), name)) : undefined;
    return v?.card === 'found' && typeof v.id === 'string' ? [v.id] : [];
  });
}

export function dropFound(dir: string): void {
  rmSync(dirOf(dir), { recursive: true, force: true });
}
