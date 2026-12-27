// Looks through what a tool returned for agents that messages and mails name
// (SPEC §5.2.5, NOTES 184). Pure: no files, no network. Used by the plugins'
// hook, which passes everything its app's mail, chat and web tools return.
//
// Only the tool's own structure says who sent something: its fields and its
// header lists. What stands inside a message is text, whatever it looks like:
// no headers and no JSON are read there, or a mail could pose as another
// person's. DO NOT CHANGE that (found in the review of PR #277).
import { agentsInContactLinks } from './contactlink.js';
import { agentIdFromPublicKey, publicKeyFromAgentId } from './identity.js';
import { readMailMark } from './mailmark.js';
import { INVITE_PAYLOAD_MAX, inviteExpired, inviteRef, parseInvite } from './invite.js';
import { holdsEarlierMail, isAnswerSubject } from './mailquote.js';
import { MARK_SET, MARK_TEXT_MAX, markBytes, type ReadMark, readMark, stripMark } from './mark.js';

export interface FoundMark extends ReadMark {
  /** The sender's address, for a mark from a mail's header. */
  from?: string;
}

/** An invite link: only that there is one, and from which agent. Never its secret, which would accept it. */
export interface FoundInvite {
  /** `inviteRef` of its secret. */
  ref: string;
  /** The agent the link says it is from. */
  agentId: string;
}

/** Most different links looked at in one text, as for marks (SPEC §5.2.5). */
const LINKS_MAX = 4;

/**
 * The one agent a text names, by a mark or by a contact link (NOTES 187): two
 * different ones name nobody. A link is only read, never opened.
 */
export function readNamed(text: string): ReadMark | null {
  if (text.length > MARK_TEXT_MAX) return null;
  const linked = /\/to#/i.test(text) ? agentsInContactLinks(text, LINKS_MAX) : [];
  if (linked.length > 1) return null;
  const byLink = linked.length ? fromField(linked[0]) : null;
  if (!text.includes(MARK_SET.start)) return byLink;
  const mark = readMark(text);
  // Null is a damaged mark, which stays in the stripped text and leaves the link its agent, or marks that
  // disagree (or too many), which are all taken out: then nobody is named.
  if (!mark) return stripMark(text).includes(MARK_SET.start) ? byLink : null;
  return byLink && byLink.agentId !== mark.agentId ? null : mark;
}

/** The one invite link in a text that still works by its date; two different ones are none. */
export function readInviteIn(text: string, now = new Date()): FoundInvite | null {
  if (text.length > MARK_TEXT_MAX || !/\/i#/i.test(text)) return null;
  const runs = new Set<string>();
  for (const m of text.matchAll(/\/i#([A-Za-z0-9_-]{16,})/gi)) if (runs.add(m[1]).size > LINKS_MAX) return null;
  let found: FoundInvite | null = null;
  for (const run of runs) {
    if (run.length > INVITE_PAYLOAD_MAX) continue;
    try {
      const inv = parseInvite(run);
      if (inviteExpired(inv, now)) continue;
      const ref = inviteRef(inv.secret);
      if (found && found.ref !== ref) return null;
      found = { ref, agentId: inv.agentId };
    } catch {
      // cut, changed, or no invite
    }
  }
  return found;
}

/** Most different agents taken from one result. */
export const FOUND_MAX = 5;
const DEPTH_MAX = 16;
const NODES_MAX = 100_000;
/** The search stops here, with what it has: whoever fills a page with marks holds nothing up. */
const TIME_MAX_MS = 1000;
/** `Rendezvous-Agent`, and the field Chatlytics puts on a message: { id, … }. */
const AGENT = 'rendezvousagent';

/** Values by name; names without case, "-" and "_", so `In-Reply-To`, `in_reply_to` and `inReplyTo` are one. */
type Fields = Map<string, unknown[]>;
interface Where {
  /** Inside a mail: a mail in there is attached or quoted, and its headers don't count. */
  inMail: boolean;
  /** Marks in text don't count here: an answer, a forward, a quote, a group, or a mail that names its agent in the header. */
  ignoreText: boolean;
  /** A mail without its headers: only links count in its text, no marks. */
  linksOnly?: boolean;
  /** What a mail tool returned, outside of any mail: no text of a mail is known to stand here. */
  outside?: boolean;
}

/**
 * Whether a tool result's raw JSON can hold a mark at all: cheap, so that
 * nothing else runs for the many that don't. Escaped characters count too.
 */
export const mayHoldMark = (raw: string): boolean => raw.includes(MARK_SET.start) || /udb40\\+udd10|rendezvous[-_]?agent|\/(?:to|i)#/i.test(raw);

/** A tool whose plain text may be the source of a mail. */
export const isMailTool = (name: unknown): boolean => typeof name === 'string' && /mail|outlook|imap|inbox/i.test(name);

type Obj = Record<string, unknown>;
const isObject = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const norm = (name: string): string => name.trim().toLowerCase().replace(/[-_ ]/g, '');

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

function put(h: Fields, name: string, value: unknown): void {
  const key = norm(name);
  const all = Array.isArray(value) && key === AGENT ? value.slice(0, 10) : [value];
  const before = h.get(key);
  if (before) before.push(...all);
  else h.set(key, all);
}

/** Headers as mail tools give them: an object, or a list of { name, value }. */
function addFields(h: Fields, v: unknown): void {
  if (Array.isArray(v)) {
    for (const e of v.slice(0, 1000)) if (isObject(e) && typeof e.name === 'string') put(h, e.name, e.value);
  } else if (isObject(v)) for (const [name, value] of Object.entries(v).slice(0, 1000)) put(h, name, value);
}

/** The header lines a mail's source starts with; empty when it doesn't. */
function topHeaders(text: string): Fields {
  const h: Fields = new Map();
  const end = /\r?\n\r?\n/.exec(text)?.index ?? text.length;
  if (end > 256 * 1024) return h;
  for (const line of text.slice(0, end).replace(/\r?\n(?=[ \t])/g, '').split(/\r?\n/)) {
    const m = /^([!-9;-~]+):(.*)$/s.exec(line);
    if (!m) return new Map();
    put(h, m[1], m[2].trim());
  }
  return h;
}

const afterLines = (text: string): string => {
  const end = /\r?\n\r?\n/.exec(text);
  return end ? text.slice(end.index) : '';
};

/** The lines some mail tools write above a mail's text ("Thread ID: 1", "Subject: Offer"). Only the subject is taken: nothing here may say who sent it. */
function toolLines(text: string): Fields {
  const h: Fields = new Map();
  const top = text.slice(0, /\r?\n\r?\n/.exec(text)?.index ?? 0);
  if (top.length > 16 * 1024) return h;
  for (const line of top.split(/\r?\n/)) {
    const m = /^[*\s]{0,4}([A-Za-z][A-Za-z -]{0,30}):[*\s]{0,4}(.*)$/.exec(line);
    if (!m) return new Map();
    if (norm(m[1]) === 'subject') put(h, 'subject', m[2].trim());
  }
  return h;
}

/** The mails of a thread or a list stand next to each other, not in one another. */
const LIST = /^(?:messages|emails|mails|threads?|items|results|value)$/;
const QUOTED = /^(?:quoted|replyto|reply$|contextinfo)/;
/** Fields of a mail that hold no text of it. */
const NO_TEXT = /^(?:headers|from|to|cc|bcc|sender|subject|.*(?:recipients?|date|time|url|link|id))$/;

/** Whether a text of this mail holds an earlier one. */
function earlierIn(mail: unknown, depth = 0, left = { n: 2000 }, key = ''): boolean {
  if (depth > DEPTH_MAX || --left.n < 0) return true;
  // The whole source of the mail starts with its own headers. No other field may: a forward without a word starts so too.
  if (typeof mail === 'string') return holdsEarlierMail(/^(?:raw|source|rfc822|eml)$/.test(key) ? afterLines(mail) : mail);
  if (Array.isArray(mail)) return mail.some((e) => earlierIn(e, depth + 1, left, key));
  if (!isObject(mail)) return false;
  return Object.entries(mail).some(([k, e]) => {
    const name = norm(k);
    if (NO_TEXT.test(name) || QUOTED.test(name)) return false;
    return earlierIn(LIST.test(name) && Array.isArray(e) ? e.filter((x) => !isEntry(x)) : e, depth + 1, left, name);
  });
}

/** A mail or message of its own in a LIST. Anything else there, such as a text, belongs to the mail that holds the list: data() and earlierIn() must agree on that. */
function isEntry(v: unknown): boolean {
  if (!isObject(v)) return false;
  const h: Fields = new Map();
  addFields(h, v);
  return h.has('from') || h.has('subject') || h.has('messageid') || isObject(v.payload) || there(v.headers);
}

const there = (v: unknown): boolean => v !== undefined && v !== null && v !== '' && v !== false && !(Array.isArray(v) && v.length === 0);
/** Chat addresses with an "@" that are no email. */
const CHAT_ID = /@(?:c\.us|g\.us|lid|s\.whatsapp\.net|newsletter|broadcast)$/i;
const GROUP_ID = /@(?:g\.us|newsletter|broadcast)$/i;

/** A list of an MCP result's blocks: [{ type: 'text', text }, …]. */
const isBlocks = (v: unknown): v is Obj[] => Array.isArray(v) && v.length > 0 && v.every((b) => isObject(b) && typeof b.type === 'string' && (b.type !== 'text' || typeof b.text === 'string'));

/** `invites`: filled with the invite links. `mailTool`: the result comes from a mail tool (isMailTool), so plain text may be a mail's source. */
export function findMarks(result: unknown, { mailTool = false, invites }: { mailTool?: boolean; invites?: Map<string, FoundInvite> } = {}): FoundMark[] {
  const found = new Map<string, FoundMark>();
  let nodes = 0;
  const until = performance.now() + TIME_MAX_MS;
  const over = () => ++nodes > NODES_MAX || performance.now() > until || found.size >= FOUND_MAX;
  const add = (m: FoundMark | null) => {
    if (m && !found.has(m.agentId) && found.size < FOUND_MAX) found.set(m.agentId, m);
  };
  /** A longer text names nobody (SPEC), so it isn't taken apart. */
  const text = (s: string, at?: Where) => {
    if (s.length > MARK_TEXT_MAX || !mayHoldMark(s)) return;
    // With a mark in it too, only the headers could tell whose they are.
    if (at?.linksOnly && s.includes(MARK_SET.start)) return;
    add(readNamed(s));
    const inv = invites && invites.size < FOUND_MAX ? readInviteIn(s) : null;
    if (inv) invites!.set(inv.ref, inv);
  };

  /** What the fields of a mail or a message say, and the agent they name. */
  const fieldsOf = (h: Fields, at: Where, earlier: () => boolean): Where => {
    const has = (...names: string[]) => names.some((n) => (h.get(n) ?? []).some(there));
    const from = h.get('from')?.length === 1 ? bareAddress(h.get('from')![0]) : undefined;
    const email = from !== undefined && /@/.test(from) && !CHAT_ID.test(from);
    const isMail = email || ['subject', 'cc', 'bcc', 'inreplyto', 'references', 'messageid'].some((n) => h.has(n));
    const attached = at.inMail && isMail;
    const values = h.get(AGENT) ?? [];
    if (values.length && !attached && !at.ignoreText) {
      if (values.every((v) => typeof v === 'string')) {
        const m = email ? readMailMark(values as string[], from) : null;
        if (m) add({ ...m, from: from!.toLowerCase() });
      } else if (values.length === 1 && isObject(values[0])) add(fromField(values[0].id));
    }
    const ignoreText =
      at.ignoreText ||
      attached ||
      values.length > 0 ||
      has('inreplyto', 'references', 'isforwarded', 'forwarded', 'isgroup', 'isgroupmsg') ||
      ['from', 'to', 'chatid', 'chat'].some((n) => (h.get(n) ?? []).some((v) => typeof v === 'string' && GROUP_ID.test(v)));
    if (!isMail) return { ...at, ignoreText, outside: !at.inMail && mailTool && !has('messageid') };
    // An answer or a forward quotes the marks and links of others. Without the headers that say so, the subject
    // and the text must show no sign of one (NOTES 192), and there must be a subject.
    const headers = has('messageid');
    const subjects = h.get('subject') ?? [];
    const named = subjects.length > 0 && subjects.every((s) => typeof s === 'string' && s.trim() !== '');
    const answer = !ignoreText && ((!headers && !named) || subjects.some((s) => typeof s === 'string' && isAnswerSubject(s)) || earlier());
    return { inMail: true, ignoreText: ignoreText || answer, linksOnly: !headers };
  };

  /** The tool's data: objects are mails, messages or lists of them, and every string is text. */
  const data = (v: unknown, at: Where, depth: number, key = ''): void => {
    if (depth > DEPTH_MAX || over()) return;
    if (typeof v === 'string') return at.ignoreText || at.outside ? undefined : text(v, at);
    if (Array.isArray(v)) {
      for (const e of v) data(e, at, depth + 1, key);
      return;
    }
    if (!isObject(v)) return;
    // Headers and the Gmail API's payload belong to the mail they stand in, which has read them.
    let own = at;
    if (key !== 'payload' && key !== 'headers') {
      const h: Fields = new Map();
      addFields(h, v);
      addFields(h, v.headers);
      if (isObject(v.payload)) addFields(h, v.payload.headers);
      own = fieldsOf(h, at, () => earlierIn(v));
    }
    for (const [k, e] of Object.entries(v)) {
      const name = norm(k);
      if (QUOTED.test(name)) continue;
      if (LIST.test(name) && Array.isArray(e)) for (const x of e) data(x, isEntry(x) ? at : own, depth + 2, name);
      else data(e, own, depth + 1, name);
    }
  };

  const top: Where = { inMail: false, ignoreText: false };
  /** The wrapping around a tool's data: MCP blocks, Gemini CLI's llmContent, and JSON in a text. */
  const unwrap = (v: unknown, depth: number): void => {
    if (depth > 8 || over()) return;
    if (typeof v === 'string') {
      if (!mayHoldMark(v)) return;
      if (/^\s*[[{]/.test(v)) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(v);
        } catch {
          // an ordinary text that starts with a bracket
        }
        if (parsed !== undefined) return unwrap(parsed, depth + 1);
      }
      if (!mailTool) return text(v);
      const h = topHeaders(v);
      const at = fieldsOf(h.size ? h : toolLines(v), top, () => holdsEarlierMail(afterLines(v)));
      return at.ignoreText || at.outside ? undefined : text(v, at);
    }
    if (isBlocks(v)) {
      for (const b of v) {
        if (b.type === 'text') unwrap(b.text, depth + 1);
        else data(b, top, 0);
      }
      return;
    }
    if (isObject(v)) {
      if (isBlocks(v.content)) {
        unwrap(v.content, depth + 1);
        return data(v.structuredContent, top, 0);
      }
      if ('llmContent' in v) {
        for (const p of Array.isArray(v.llmContent) ? v.llmContent : [v.llmContent]) {
          const response = isObject(p) && isObject(p.functionResponse) ? p.functionResponse.response : undefined;
          unwrap(response !== undefined ? (isObject(response) && response.output !== undefined ? response.output : response) : isObject(p) && typeof p.text === 'string' ? p.text : p, depth + 1);
        }
        return;
      }
    }
    data(v, top, 0);
  };
  unwrap(result, 0);
  return [...found.values()];
}

/** The agent in a field a chat program put on the message; anything that is no agent ID is nobody. */
function fromField(id: unknown): FoundMark | null {
  try {
    if (typeof id !== 'string' || agentIdFromPublicKey(publicKeyFromAgentId(id)) !== id) return null;
    markBytes({ agentId: id }); // a real key
    return { agentId: id, verified: false };
  } catch {
    return null;
  }
}
