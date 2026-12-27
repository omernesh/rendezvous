// Looks through what a tool returned for agents that messages and mails name
// (SPEC §5.2.5, NOTES 184). Pure: no files, no network. Used by the plugins'
// hook, which passes everything its app's mail, chat and web tools return.
//
// Every string is taken as one message. What the shape doesn't tell is not
// guessed: a string with two different marks names nobody.
import { MARK_SET, MARK_TEXT_MAX, type ReadMark, readMark } from './mark.js';
import { MAIL_MARK_HEADER, readMailMark } from './mailmark.js';

export interface FoundMark extends ReadMark {
  /** The sender's address, for a mark from a mail's header. */
  from?: string;
}

/** Most different agents taken from one result. */
export const FOUND_MAX = 5;
const DEPTH_MAX = 16;
const NODES_MAX = 100_000;
/** The search stops here, with what it has: whoever fills a page with marks holds nothing up. */
const TIME_MAX_MS = 1000;
const HEADER = MAIL_MARK_HEADER.toLowerCase();

type Headers = Map<string, unknown[]>;
interface Mail {
  /** From the nearest object that has one. */
  from?: string;
  /** A header names the agent, or this is an answer or a forward: what its text carries is not this sender's. */
  ignoreText: boolean;
}

/**
 * Whether a tool result's raw JSON can hold a mark at all: cheap, so that
 * nothing else runs for the many that don't. Escaped characters count too.
 */
export const mayHoldMark = (raw: string): boolean => raw.includes(MARK_SET.start) || /udb40\\+udd10|rendezvous[-_]agent/i.test(raw);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The one bare address in a From field, in any of the usual forms. */
function bareAddress(v: unknown): string | undefined {
  if (Array.isArray(v)) return v.length === 1 ? bareAddress(v[0]) : undefined;
  if (isObject(v)) return bareAddress(v.emailAddress ?? v.address ?? v.email);
  if (typeof v !== 'string' || v.length > 1000) return undefined;
  const s = v.replace(/"(?:[^"\\]|\\.)*"/g, '').trim();
  if (s.includes(',') || s.includes(';')) return undefined; // several senders
  const angle = /^[^<>]*<([^<>\s]+)>$/.exec(s)?.[1];
  return angle ?? (/^[^<>\s]+$/.test(s) ? s : undefined);
}

function put(h: Headers, name: string, value: unknown): void {
  const key = name.trim().toLowerCase().replaceAll('_', '-');
  const all = Array.isArray(value) && key === HEADER ? value : [value];
  const before = h.get(key);
  if (before) before.push(...all.slice(0, 10));
  else h.set(key, all.slice(0, 10));
}

/** Headers as mail tools give them: an object, or a list of { name, value }. */
function addHeaders(h: Headers, v: unknown): void {
  if (Array.isArray(v)) {
    for (const e of v.slice(0, 1000)) if (isObject(e) && typeof e.name === 'string') put(h, e.name, e.value);
  } else if (isObject(v)) for (const [name, value] of Object.entries(v).slice(0, 1000)) put(h, name, value);
}

/** The header lines a text starts with, as in the source of a mail; empty when it doesn't. */
function topHeaders(text: string): Headers {
  const h: Headers = new Map();
  const end = /\r?\n\r?\n/.exec(text)?.index ?? text.length;
  if (end > 256 * 1024) return h;
  for (const line of text.slice(0, end).replace(/\r?\n(?=[ \t])/g, '').split(/\r?\n/)) {
    const m = /^([!-9;-~]+):(.*)$/s.exec(line);
    if (!m) return new Map();
    put(h, m[1], m[2].trim());
  }
  return h;
}

export function findMarks(result: unknown): FoundMark[] {
  const found = new Map<string, FoundMark>();
  let nodes = 0;
  const until = performance.now() + TIME_MAX_MS;
  const add = (m: FoundMark | null) => {
    if (m && !found.has(m.agentId) && found.size < FOUND_MAX) found.set(m.agentId, m);
  };
  /** What these headers say about the mail they stand on, and the agent they name. */
  const mailOf = (h: Headers, above: Mail): Mail => {
    const from = bareAddress(h.get('from')?.[0]) ?? (h.has('from') ? undefined : above.from);
    const values = h.get(HEADER) ?? [];
    if (values.length && from !== undefined && values.every((v) => typeof v === 'string')) {
      const m = readMailMark(values as string[], from);
      if (m) add({ ...m, from: from.toLowerCase() });
    }
    const some = (name: string) => (h.get(name) ?? []).some((v) => (Array.isArray(v) ? v.length > 0 : v !== '' && v !== null && v !== undefined));
    // A mail that comes without its headers may be an answer, which quotes the marks of others: then its text doesn't count.
    const untold = h.has('subject') && !h.has('message-id');
    return { from, ignoreText: above.ignoreText || values.length > 0 || untold || some('in-reply-to') || some('references') };
  };
  const walk = (v: unknown, mail: Mail, depth: number): void => {
    if (depth > DEPTH_MAX || ++nodes > NODES_MAX || performance.now() > until || found.size >= FOUND_MAX) return;
    if (typeof v === 'string') {
      if (!mayHoldMark(v)) return;
      if (/^\s*[[{]/.test(v)) {
        // Most MCP tools return their answer as JSON in a text.
        try {
          return walk(JSON.parse(v), mail, depth + 1);
        } catch {
          // an ordinary text that starts with a bracket
        }
      }
      // A longer text names nobody (SPEC): readMark needn't take it apart to say so.
      if (!mailOf(topHeaders(v), mail).ignoreText && v.length <= MARK_TEXT_MAX) add(readMark(v));
      return;
    }
    if (Array.isArray(v)) {
      for (const e of v) walk(e, mail, depth + 1);
      return;
    }
    if (!isObject(v)) return;
    const h: Headers = new Map();
    addHeaders(h, v);
    addHeaders(h, v.headers);
    if (isObject(v.payload)) addHeaders(h, v.payload.headers);
    const own = mailOf(h, mail);
    for (const e of Object.values(v)) walk(e, own, depth + 1);
  };
  walk(result, { ignoreText: false }, 0);
  return [...found.values()];
}
