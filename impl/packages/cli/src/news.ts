// What is new, in one line for the owner (issue #212, NOTES 153).
//
// `news.json` in the home (mode 600) holds what arrived and was not told yet,
// and the finished line. Whoever appends to `events.jsonl` keeps it, under
// `events.lock`. Two readers tell it: the Claude Code plugin's hook
// (plugins/rendezvous/hooks/news.mjs), which only prints `line`, and rdv-mcp,
// which puts it in a tool result. `news-told` holds the event number told
// last, so a piece of news is told once, whoever tells it.
//
// Only counts and the owner's own names for contacts: never a word or a name
// that another agent wrote. One exception: an agent named in a message
// (NOTES 184) is told by its fingerprint and an address in strict form.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isA2APayload } from '@rendezvous/a2a';
import { sendLimitWords } from './delivery.js';
import { acquireLock, writeAtomic } from './fsutil.js';
import type { Home } from './home.js';
import { fingerprint, topicForHint } from '@rendezvous/core';
import { clean } from './output.js';

/** Told unless config.json says `"news": false`. The one place the default is set. */
export const NEWS_DEFAULT = true;
/** Items kept while nobody tells them, and names in one sentence. */
const ITEMS_MAX = 500;
const NAMES_MAX = 3;
const NAME_CHARS = 40;
/** Sentences about found agents in one line. */
const FOUND_TOLD = 2;
/** A claim older than this was left behind: telling a line takes no time. */
const CLAIM_MS = 60_000;

const KINDS = ['accepted', 'contact', 'request', 'message', 'group', 'limit', 'held', 'relay', 'found'] as const;
type Kind = (typeof KINDS)[number];
export interface NewsItem {
  n: number;
  kind: Kind;
  peer?: string;
  /** The owner's name for the peer; absent when they gave none. */
  name?: string;
  /** `limit` only: "80 of 100 messages a day, 20 left; going over ends the contact". */
  used?: string;
  /** `found` only: the sentence about an agent named in a message. */
  said?: string;
}
interface NewsFile {
  v: 1;
  /** The last item's event number. */
  n: number;
  line: string;
  items: NewsItem[];
}
interface Logged {
  n: number;
  negotiated?: boolean;
  obj: { event: string } & Record<string, unknown>;
}

/** Whether what the assistant reads is looked through for agents (NOTES 184): on unless config.json says `"marks": false`. */
export function marksOn(home: Home): boolean {
  try {
    return home.readConfig().marks !== false;
  } catch {
    return false;
  }
}

export async function setMarks(home: Home, on: boolean): Promise<void> {
  await home.locked(async () => {
    const { marks: _, ...config } = home.readConfig();
    home.writeConfig(on ? config : { ...config, marks: false });
  });
}

export function newsOn(home: Home): boolean {
  try {
    return home.readConfig().news ?? NEWS_DEFAULT;
  } catch {
    return false;
  }
}

const limitUsed = (e: Record<string, unknown>): string => {
  const w = sendLimitWords({ sent: Number(e.sent), allowed: Number(e.allowed), per: e.per, assumed: e.assumed });
  return `${w.used}, ${w.means}`;
};

/** An address that holds nothing but an address; anything unusual is left out. */
const PLAIN_ADDRESS = /^(?:[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9][a-z0-9.-]{0,99}|\+\d{6,15})$/;

/** One sentence for an agent named in something the assistant read. What the card proves and what not is part of it. */
function foundSaid(e: Record<string, unknown>): string {
  const fp = fingerprint(String(e.agent));
  const a = String(e.address ?? '').toLowerCase();
  const address = PLAIN_ADDRESS.test(a) && topicForHint(a) !== null ? a : undefined;
  if (e.address_on_card === false) {
    return `An email${address ? ` from ${address}` : ''} names the agent ${fp}, but that agent's card doesn't have this address, so be careful. Ask it for contact anyway?`;
  }
  return address
    ? `The agent of ${address} is on Rendezvous (${fp}): a message you got names it, and its card has this address. That doesn't prove who wrote the message. Ask for contact?`
    : `A message you got names an agent on Rendezvous (${fp}). That doesn't prove who wrote the message. Ask it for contact?`;
}

/** The news in one event, if it is any. */
function kindOf({ obj: e, negotiated }: Logged): { kind: Kind; peer?: unknown; used?: string; said?: string } | undefined {
  switch (e.event) {
    case 'invite-redeemed':
      return { kind: 'accepted', peer: e.peer };
    case 'contact':
      return { kind: 'contact', peer: e.peer };
    case 'request':
    case 'candidate':
    case 'group-invite':
      return { kind: 'request' };
    case 'message':
      // A task's, a file's or a meeting's own events say what came of it.
      if (e.routed === 'tasks' || e.routed === 'files' || (negotiated && isA2APayload((e.payload ?? {}) as Record<string, unknown>))) return undefined;
      return { kind: 'message', peer: e.from };
    case 'task':
      if (e.kind === 'start-needed' || e.kind === 'notify') return { kind: 'request' };
      return e.kind === 'artifact' || e.kind === 'input-required' ? { kind: 'message', peer: e.peer } : undefined;
    case 'dinner':
      return e.kind === 'confirm-needed' ? { kind: 'request' } : undefined;
    case 'group-message':
      return { kind: 'group' };
    case 'send-limit':
      return { kind: 'limit', peer: e.peer, used: limitUsed(e) };
    case 'send-held':
      return { kind: 'held', peer: e.peer };
    case 'relay-replaced':
      return { kind: 'relay' };
    case 'agent-found':
      return { kind: 'found', said: foundSaid(e) };
    default:
      return undefined;
  }
}

/** "John", "John and Alex", "John, Alex, Sam and 2 others"; the ones without a name of ours come last, uncounted by name. */
function list(items: NewsItem[], one: string, many: (n: number) => string): string {
  const names = [...new Set(items.flatMap((i) => (i.name ? [i.name] : [])))];
  const unnamed = new Set(items.flatMap((i) => (i.name ? [] : [i.peer]))).size;
  const shown = names.slice(0, NAMES_MAX);
  const rest = names.length - shown.length + unnamed;
  const all = [...shown, ...(rest === 0 ? [] : shown.length ? [`${rest} other${rest === 1 ? '' : 's'}`] : [rest === 1 ? one : many(rest)])];
  return all.length === 1 ? all[0] : `${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}`;
}

/** The line for these items; empty for none. */
export function newsLine(items: NewsItem[]): string {
  const of = (k: Kind) => items.filter((i) => i.kind === k);
  const accepted = of('accepted');
  const known = new Set(accepted.map((i) => i.peer));
  const contacts = of('contact').filter((i) => !known.has(i.peer));
  const [requests, messages, group] = [of('request'), of('message'), of('group')];
  // The latest count for each contact.
  const limits = [...new Map(of('limit').map((i) => [i.peer, i])).values()];
  // Said once for each contact, however many wait.
  const held = [...new Map(of('held').map((i) => [i.peer, i])).values()];
  const people = (n: number) => `${n} people`;
  const count = (n: number, what: string) => `${n} new ${what}${n === 1 ? '' : 's'}`;
  const out = [
    ...(accepted.length ? [`${list(accepted, 'Someone', people)} accepted your invite.`] : []),
    ...(contacts.length ? [`You are now connected with ${list(contacts, 'someone new', people)}.`] : []),
    ...(requests.length ? [`${count(requests.length, 'request')} for you.`] : []),
    ...(messages.length ? [`${count(messages.length, 'message')} from ${list(messages, 'a contact without a name', (n) => `${n} contacts`)}.`] : []),
    ...(group.length ? [`${count(group.length, 'group message')}.`] : []),
    ...limits.map((i) => `You sent ${i.name ?? 'a contact without a name'} ${i.used ?? 'nearly all the messages they allow'}.`),
    ...(held.length ? [`What you wrote to ${list(held, 'a contact without a name', (n) => `${n} contacts`)} waits: one more message now would end the contact.`] : []),
    ...(of('relay').length ? ['A relay your agent used has been down for a day, so it now uses another one. Your contacts are told; you need to do nothing.'] : []),
  ];
  const found = of('found').flatMap((i) => i.said ?? []);
  if (found.length) out.push(...found.slice(0, FOUND_TOLD), ...(found.length > FOUND_TOLD ? [`Messages you got name ${found.length - FOUND_TOLD} more.`] : []));
  return out.length ? `Rendezvous: ${out.join(' ')}` : '';
}

const isItem = (i: Partial<NewsItem> | null): i is NewsItem =>
  typeof i === 'object' && i !== null && Number.isSafeInteger(i.n) && KINDS.includes(i.kind as Kind) && [i.peer, i.name, i.used, i.said].every((x) => x === undefined || typeof x === 'string');

/** The items waiting; a broken file or entry is none. */
function readNews(home: Home): NewsItem[] {
  try {
    const f = JSON.parse(readFileSync(home.newsPath, 'utf8')) as NewsFile;
    return f.v === 1 && Array.isArray(f.items) ? f.items.filter(isItem) : [];
  } catch {
    return [];
  }
}

function readTold(home: Home): number {
  try {
    const n = Number(readFileSync(home.newsToldPath, 'utf8'));
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function writeNews(home: Home, items: NewsItem[]): void {
  if (items.length === 0) return rmSync(home.newsPath, { force: true });
  const f: NewsFile = { v: 1, n: items[items.length - 1].n, line: newsLine(items), items };
  writeAtomic(home.newsPath, JSON.stringify(f) + '\n', 0o600);
}

/** Take in events just written to the log. Called under `events.lock`; never throws, since the events are on disk already. */
export function noteNews(home: Home, events: Logged[]): void {
  try {
    const found = events.flatMap((e) => {
      const k = kindOf(e);
      return k ? [{ e, ...k }] : [];
    });
    if (found.length === 0) return;
    if (!newsOn(home)) return rmSync(home.newsPath, { force: true });
    home.dropNewsClaims(CLAIM_MS);
    let told = readTold(home);
    if (told >= found[0].e.n) {
      // The log started over (`rdv init --force`): so do we.
      told = 0;
      rmSync(home.newsToldPath, { force: true });
      home.dropNewsClaims();
    }
    const contacts = found.some((f) => typeof f.peer === 'string') ? (home.readAgentState()?.book.contacts ?? {}) : {};
    const items = found.map(({ e, kind, peer, used, said }): NewsItem => {
      if (typeof peer !== 'string') return { n: e.n, kind, ...(said ? { said } : {}) };
      const label = Object.hasOwn(contacts, peer) ? contacts[peer].label : undefined;
      const name = label ? [...clean(label)] : [];
      return { n: e.n, kind, peer, ...(used ? { used } : {}), ...(name.length ? { name: name.length > NAME_CHARS ? `${name.slice(0, NAME_CHARS).join('')}…` : name.join('') } : {}) };
    });
    const before = readNews(home).filter((i) => i.n > told && i.n < items[0].n);
    writeNews(home, [...before, ...items].slice(-ITEMS_MAX));
  } catch {
    // A line less, never an event less.
  }
}

/** What was not told yet, as one line, and the event number to mark once it is. */
export function pendingNews(home: Home): { line: string; n: number } | undefined {
  if (!existsSync(home.newsPath) || !newsOn(home)) return undefined;
  const told = readTold(home);
  const items = readNews(home).filter((i) => i.n > told);
  return items.length ? { line: newsLine(items), n: items[items.length - 1].n } : undefined;
}

/**
 * Take the line up to event `n` for telling it: true for one caller only, also
 * when two ask at the same moment. The hook does the same with the same files.
 * The claim is a file per `n` that only one can create; whoever creates it
 * after the first one was done sees `news-told` when looking again.
 */
export function claimNews(home: Home, n: number): boolean {
  const claim = join(home.dir, `.news-told.${n}`);
  try {
    writeFileSync(claim, `${n}\n`, { mode: 0o600, flag: 'wx' });
  } catch {
    return false;
  }
  try {
    if (readTold(home) < n) {
      renameSync(claim, home.newsToldPath);
      return true;
    }
  } catch {
    // not noted, so not told: next time
  }
  try {
    rmSync(claim, { force: true });
  } catch {
    // Windows, while a scanner holds it: noteNews does it later. The tool that asked has done its work, so nothing may throw here.
  }
  return false;
}

/** The events from `from` to `to` were shown (`rdv_inbox`): they are no news any more, the others still are. Never throws. */
export async function dropNews(home: Home, from: number, to: number): Promise<void> {
  const shown = (i: NewsItem) => i.n >= from && i.n <= to;
  if (!readNews(home).some(shown)) return;
  let release: (() => void) | undefined;
  try {
    release = await acquireLock(home.eventsLockPath, { timeoutMs: 5_000 });
    const told = readTold(home);
    writeNews(home, readNews(home).filter((i) => i.n > told && !shown(i)));
  } catch {
    // told once more, then
  } finally {
    release?.();
  }
}
