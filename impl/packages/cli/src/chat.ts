// The chat history (NOTES 128): what our agent and a contact's agent said to
// each other, both ways, in words, so the owner can read along (`rdv chat`,
// the gateway's /approve/chat page).
//
// `chat.jsonl` in the home, mode 600, one ChatEntry per line, written under
// the home lock. It is a reading copy, never an input: no engine, gate or tool
// result reads it. What goes in is the words only: a file is its name and
// size, never its key, address or bytes; protocol traffic (cards, grants,
// receipts, resends) is left out. It stays on this machine: no backup, webhook
// or relay carries it. It is off until the owner turns it on, since it is new
// plaintext on disk, and the owner can clear it.
//
// A contact's side is peer text. It is recorded as it arrived, before any
// engine judged it, so nothing here assumes a valid payload; `says` is always
// a sentence of ours, and every piece of peer text sits in `words`.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { type Agent, type AgentState, type Envelope, fingerprint, GROUP_MSG_TYPE, type GroupDelivery, type Payload, TRANSFER_TYPE } from '@rendezvous/core';
import { writeAtomic } from './fsutil.js';
import { CliError, type Home, parseJsonLines } from './home.js';
import { clean } from './output.js';

/** Kept per conversation when the file is compacted, so one talkative contact cannot push out the others. */
export const CHAT_KEPT_EACH = 300;
/** Kept in all when the file is compacted; it is compacted at twice this. */
export const CHAT_KEPT = 1000;
/** Characters kept of one entry's words, all pieces together, and pieces per entry. */
export const CHAT_TEXT_MAX = 4000;
const PIECES_MAX = 8;

export type ChatTopic = 'message' | 'meeting' | 'task' | 'file';

export interface ChatEntry {
  /** A hash of the whole signature (its start alone is the nonce, which a peer can repeat): the same message seen twice (a crash between two writes, a group's fan-out) shows once. */
  id: string;
  ts: string;
  /** `out`: our agent said it. */
  dir: 'in' | 'out';
  /** The other agent: who wrote it, or who it went to. Absent on what we said to a whole group. */
  peer?: string;
  /** Said in this group. */
  group?: string;
  topic: ChatTopic;
  /** What it was, in our words ("Proposed a meeting"). Absent on a plain message: the words are all of it. */
  says?: string;
  /** The words themselves (for `in`: peer text), cleaned and cut to CHAT_TEXT_MAX in all. */
  words?: string[];
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);

function text(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = clean(typeof v === 'string' ? v : JSON.stringify(v), true).trim();
  if (!s) return undefined;
  return s.length > CHAT_TEXT_MAX ? `${s.slice(0, CHAT_TEXT_MAX)}… (cut)` : s;
}

const SLOT_RE = /^(\d{4})-(\d\d)-(\d\d)T(\d\d:\d\d)(?::\d\d(?:\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Tue 5 Jan 2027, 18:00 to 20:00 (UTC+02:00)", in the slot's own offset, as both sides wrote it. */
function slotText(s: unknown): string | undefined {
  if (!isObj(s)) return undefined;
  const a = SLOT_RE.exec(String(s.start));
  const b = SLOT_RE.exec(String(s.end));
  if (!a || !b) return text(s);
  const day = (m: RegExpExecArray) => `${DAYS[new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay()]} ${+m[3]} ${MONTHS[+m[2] - 1] ?? '?'} ${m[1]}`;
  const zone = a[5] === 'Z' ? 'UTC' : `UTC${a[5]}`;
  return day(a) === day(b) && a[5] === b[5] ? `${day(a)}, ${a[4]} to ${b[4]} (${zone})` : `${day(a)}, ${a[4]} (${zone}) to ${day(b)}, ${b[4]} (${b[5] === 'Z' ? 'UTC' : `UTC${b[5]}`})`;
}

function placeText(p: unknown): string | undefined {
  if (!isObj(p)) return undefined;
  const parts = [p.name, p.area].filter((x) => typeof x === 'string' && x);
  return parts.length ? text(`Place: ${parts.join(', ')}`) : undefined;
}

const EXT = 'https://rendezvous.nesher.co/ext/';
const capabilityText = (u: unknown) => (typeof u === 'string' ? text(`Kind: ${u.startsWith(EXT) ? u.slice(EXT.length) : u}`) : undefined);

/** A file by name and size only: its metadata can hold the key that opens it, its `uri` who stores it. */
function fileText(p: Record<string, unknown>): string {
  const f = isObj(p.file) ? p.file : {};
  const name = typeof f.name === 'string' ? f.name : 'no name';
  const meta = isObj(p.metadata) ? Object.values(p.metadata).find((m) => isObj(m) && typeof m.size === 'number') : undefined;
  const size = isObj(meta) ? (meta.size as number) : typeof f.bytes === 'string' ? Math.floor((f.bytes.length * 3) / 4) : undefined;
  return text(`File: ${name}${size !== undefined && Number.isSafeInteger(size) && size >= 0 ? ` (${size.toLocaleString('en-US')} bytes)` : ''}`)!;
}

/** The parts of a message or an artifact: its text, its data and its files, in order. `verbs`: data parts already said in `says`. */
function partsText(parts: unknown, verbs = false): string[] {
  return list(parts).flatMap((p) => {
    if (!isObj(p)) return [];
    if (p.kind === 'text') return text(p.text) ?? [];
    if (p.kind === 'file') return fileText(p);
    if (p.kind === 'data' && !(verbs && isObj(p.data) && typeof p.data.rdv === 'string')) return text(p.data) ?? [];
    return [];
  });
}

const VERBS: Record<string, [ChatTopic, string]> = {
  'meeting/propose': ['meeting', 'Proposed a meeting'],
  'meeting/counter': ['meeting', 'Proposed other times'],
  'meeting/accept': ['meeting', 'Accepted a time'],
  'meeting/confirm': ['meeting', 'Confirmed the meeting'],
  'meeting/decline': ['meeting', 'Declined the meeting'],
  'meeting/cancel': ['meeting', 'Called off the meeting'],
  'task/request': ['task', 'Asked for something'],
  'task/input': ['task', 'Sent more information'],
  'task/claim': ['task', 'Offered to do a task'],
  'task/assign': ['task', 'Gave a task to a member'],
  'task/release': ['task', 'Gave a task back'],
  'rdv/cancel': ['task', 'Canceled the request'],
};

const STATES: Record<string, string> = {
  submitted: 'Received the request; its owner has to approve it',
  working: 'Started working on it',
  'input-required': 'Needs more information',
  'auth-required': 'Needs its owner to sign in somewhere',
  completed: 'Finished',
  canceled: 'Canceled',
  rejected: 'Declined',
  failed: 'Could not finish it',
};

const TRANSFER: Record<string, string> = {
  propose: 'Asked for a direct file transfer',
  accept: 'Accepted the direct file transfer',
  done: 'Got the file',
  abort: 'Stopped the direct file transfer',
};

/** What a payload says, in words; undefined for what is not talk. Total: any JSON a peer can send gives an answer. */
export function describePayload(payload: unknown): Pick<ChatEntry, 'topic' | 'says' | 'words'> | undefined {
  if (!isObj(payload) || typeof payload.type !== 'string') return undefined;
  const make = (topic: ChatTopic, says: string | undefined, words: Array<string | undefined>) => {
    let room = CHAT_TEXT_MAX;
    const kept: string[] = [];
    for (const w of words) {
      if (w === undefined || kept.length === PIECES_MAX || room <= 0) continue;
      kept.push(w.length > room ? `${w.slice(0, room)}… (cut)` : w);
      room -= w.length;
    }
    return { topic, ...(says ? { says } : {}), ...(kept.length ? { words: kept } : {}) };
  };
  switch (payload.type) {
    case 'note':
      return make('message', undefined, [text(payload.text)]);
    case 'a2a/message': {
      const m = isObj(payload.message) ? payload.message : {};
      const part = list(m.parts).find((p) => isObj(p) && p.kind === 'data' && isObj(p.data) && typeof p.data.rdv === 'string');
      const d = isObj(part) ? (part.data as Record<string, unknown>) : {};
      const [topic, says] = (Object.hasOwn(VERBS, String(d.rdv)) ? VERBS[String(d.rdv)] : undefined) ?? ['message', undefined];
      return make(topic, says, [
        capabilityText(d.capability),
        ...list(d.slots).map(slotText),
        slotText(d.slot),
        placeText(d.place),
        text(d.reason),
        text(d.input),
        ...partsText(m.parts, true),
      ]);
    }
    case 'a2a/task-update': {
      const s = isObj(payload.update) && isObj(payload.update.status) ? payload.update.status : {};
      const state = String(s.state);
      return make('task', Object.hasOwn(STATES, state) ? STATES[state] : 'Sent a status update', partsText(isObj(s.message) ? s.message.parts : undefined));
    }
    case 'a2a/artifact-update': {
      const a = isObj(payload.update) && isObj(payload.update.artifact) ? payload.update.artifact : {};
      return make('task', 'Sent an answer', [text(a.name), text(a.description), ...partsText(a.parts)]);
    }
    case TRANSFER_TYPE: {
      const step = String(payload.step);
      return Object.hasOwn(TRANSFER, step) ? make('file', TRANSFER[step], [text(payload.reason)]) : undefined;
    }
    default:
      return undefined;
  }
}

const entryId = (sig: unknown) => createHash('sha256').update(String(sig)).digest('hex').slice(0, 32);

/** Is the history on? Only once the owner turned it on (`rdv chat on`, or the switch on the gateway's page). */
export function chatOn(home: Home): boolean {
  try {
    return home.readConfig().chat_history === true;
  } catch {
    return false;
  }
}

/**
 * Record this agent's talk, both ways, while it is loaded (always under the
 * home lock). A lost line must never stop a message: every failure is
 * swallowed, and shows as a gap in what the owner reads.
 */
export function recordChat(home: Home, agent: Agent): void {
  if (!chatOn(home)) return;
  const seen = new Set<string>();
  const add = (e: Omit<ChatEntry, 'topic' | 'says' | 'words' | 'ts'>, payload: unknown) => {
    try {
      const d = seen.has(e.id) ? undefined : describePayload(payload);
      if (!d) return;
      seen.add(e.id);
      appendChat(home, { ...e, ts: new Date().toISOString(), ...d });
    } catch {
      // see above
    }
  };
  agent.on('sent', (peer: string, payload: Payload, env: Envelope) => {
    if (payload.type !== GROUP_MSG_TYPE) return add({ id: entryId(env.sig), dir: 'out', peer }, payload);
    // One line for a group message, however many members it goes to; one meant for a single member names them.
    const { msg, body } = payload as unknown as { msg: { group: string; sig: string; to: '*' | string[] }; body: unknown };
    const only = Array.isArray(msg.to) && msg.to.length === 1 ? msg.to[0] : undefined;
    add({ id: entryId(msg.sig), dir: 'out', ...(only ? { peer: only } : {}), group: msg.group }, body);
  });
  agent.on('message', (peer: string, payload: Payload, env: Envelope) => add({ id: entryId(env.sig), dir: 'in', peer }, payload));
  agent.on('group-message', (d: GroupDelivery) => add({ id: entryId((d.msg as { sig?: unknown }).sig), dir: 'in', peer: d.from, group: d.group }, d.body));
}

const conversationOf = (e: Pick<ChatEntry, 'group' | 'peer'>) => (e.group ? `g-${e.group}` : `c-${e.peer}`);

function appendChat(home: Home, entry: ChatEntry): void {
  const raw = existsSync(home.chatPath) ? readFileSync(home.chatPath, 'utf8') : '';
  if (raw.split('\n').length > 2 * CHAT_KEPT) {
    const count = new Map<string, number>();
    const kept = [...readEntries(raw), entry].reverse().filter((e) => {
      const n = (count.get(conversationOf(e)) ?? 0) + 1;
      count.set(conversationOf(e), n);
      return n <= CHAT_KEPT_EACH;
    });
    writeAtomic(home.chatPath, kept.slice(0, CHAT_KEPT).reverse().map((e) => JSON.stringify(e) + '\n').join(''), 0o600);
    return;
  }
  // A crash can leave a torn last line: start on a fresh one so ours stays readable.
  appendFileSync(home.chatPath, (raw && !raw.endsWith('\n') ? '\n' : '') + JSON.stringify(entry) + '\n', { mode: 0o600 });
}

function readEntries(raw: string): ChatEntry[] {
  const seen = new Set<string>();
  return parseJsonLines<ChatEntry>(raw).filter((e) => {
    if (!isObj(e) || typeof e.id !== 'string' || typeof e.ts !== 'string' || (e.dir !== 'in' && e.dir !== 'out') || (!e.peer && !e.group) || seen.has(e.id)) return false;
    seen.add(e.id);
    return true;
  });
}

/** Everything kept, oldest first. */
export function readChat(home: Home): ChatEntry[] {
  return existsSync(home.chatPath) ? readEntries(readFileSync(home.chatPath, 'utf8')) : [];
}

/** Size and mtime of the file, to skip re-reading it when nothing changed. */
export function chatStamp(home: Home): string {
  try {
    const s = statSync(home.chatPath);
    return `${s.size}:${s.mtimeMs}`;
  } catch {
    return 'none';
  }
}

/** Delete the history (the messages already sent, and the contacts' copies, are not touched). */
export async function clearChat(home: Home): Promise<void> {
  await home.locked(async () => rmSync(home.chatPath, { force: true }));
}

/** The owner's switch. Turning it off deletes nothing. */
export async function setChat(home: Home, on: boolean): Promise<void> {
  await home.locked(async () => {
    const { chat_history: _was, ...config } = home.readConfig();
    home.writeConfig(on ? { ...config, chat_history: true } : config);
  });
}

export interface Conversation {
  /** `c-<agent id>` or `g-<group id>`. */
  key: string;
  /** What the owner calls them: the contact's label, the group's name, else the fingerprint. */
  name: string;
  /** A group's name is its admin's choice, not the owner's. */
  group: boolean;
  entries: ChatEntry[];
}

/** Names for display, from the owner's own labels; an agent we have no label for is its fingerprint. */
export function chatNames(home: Home): { contact(peer: string): string; group(id: string): string } {
  let state: AgentState | undefined;
  try {
    state = home.readAgentState();
  } catch {
    // fingerprints then
  }
  const own = <T>(o: Record<string, T> | undefined, k: string): T | undefined => (o && Object.hasOwn(o, k) ? o[k] : undefined);
  return {
    contact: (peer) => {
      const label = own(state?.book.contacts, peer)?.label;
      if (label) return clean(label);
      try {
        return fingerprint(peer);
      } catch {
        return clean(peer);
      }
    },
    group: (id) => clean(own(state?.groups?.groups, id)?.state.name || `group ${id.slice(0, 8)}`),
  };
}

/** The history by conversation, the one with the newest message first. */
export function conversations(entries: ChatEntry[], names: ReturnType<typeof chatNames>): Conversation[] {
  const by = new Map<string, ChatEntry[]>();
  for (const e of entries) {
    const k = conversationOf(e);
    const l = by.get(k) ?? [];
    l.push(e);
    by.delete(k);
    by.set(k, l);
  }
  return [...by]
    .reverse()
    .map(([key, l]) => ({ key, name: key.startsWith('g-') ? names.group(key.slice(2)) : names.contact(key.slice(2)), group: key.startsWith('g-'), entries: l }));
}

/** The conversation the owner means: a label, a group's name, an agent or group ID. */
export function findConversation(all: Conversation[], who: string): Conversation {
  const want = who.trim().toLowerCase();
  const hits = all.filter((c) => c.name.toLowerCase() === want || c.key.slice(2) === who.trim());
  if (hits.length === 1) return hits[0];
  throw new CliError(
    hits.length ? `${hits.length} conversations are called "${clean(who)}": use the agent ID (rdv contact list)` : `no conversation with "${clean(who)}" is kept. "rdv chat" shows them all.`,
  );
}

/** Who says it, as shown over a message. */
export function speaker(e: ChatEntry, names: ReturnType<typeof chatNames>): string {
  if (e.dir === 'in') return `${names.contact(e.peer!)}'s agent`;
  return e.group && e.peer ? `Your agent, to ${names.contact(e.peer)} only` : 'Your agent';
}

/** One entry for a terminal: local time, who, where, then what. */
export function chatText(e: ChatEntry, names: ReturnType<typeof chatNames>, where: boolean): string {
  const t = new Date(e.ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  const when = Number.isNaN(t.getTime()) ? '?' : `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
  const place = !where ? '' : e.group ? ` in ${names.group(e.group)}` : e.dir === 'out' ? ` to ${names.contact(e.peer!)}` : '';
  const says = e.says ? [clean(e.says)] : [];
  const words = (e.words ?? []).flatMap((w) => clean(w, true).split('\n'));
  return [`${when}  ${speaker(e, names)}${place}`, ...[...says, ...words].map((l) => `    ${l}`)].join('\n');
}
