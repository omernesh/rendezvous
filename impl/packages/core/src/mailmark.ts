// The mark in an email (SPEC §5.2.5, NOTES 181): a header instead of hidden
// characters. Like the mark in a chat it is only a hint, and reading it sends
// nothing. Nothing in Rendezvous calls this yet.
//
// The program that sends or receives the mail calls these, never a language
// model.
import { canonAddress } from './discovery.js';
import { agentIdFromPublicKey, publicKeyFromAgentId } from './identity.js';
import { markBytes, type Mark, type ReadMark } from './mark.js';

export const MAIL_MARK_HEADER = 'Rendezvous-Agent';

/** Far above any real one (254 for the address, 57 for the ID). */
const MAX = 500;
/** Addresses that can stand in the header plainly: no quotes, no spaces, no ";", ASCII only. */
const ADDRESS = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;

function plainAddress(text: string): string | null {
  try {
    const a = canonAddress({ type: 'email', value: text });
    return a.length <= 254 && ADDRESS.test(a) ? a : null;
  } catch {
    return null;
  }
}

/**
 * The header for a mail sent from this address, which must be the one in
 * `From`. The value is one line: a mail program may fold it at the spaces.
 */
export function mailMarkHeader(from: string, mark: Mark): { name: string; value: string } {
  const addr = plainAddress(from);
  if (!addr) throw new Error('this address can\'t stand in the header');
  markBytes(mark); // throws for a bad key or chat code
  const id = agentIdFromPublicKey(publicKeyFromAgentId(mark.agentId));
  return { name: MAIL_MARK_HEADER, value: `v=1; addr=${addr}; id=${id}${mark.chat === undefined ? '' : `; chat=${mark.chat}`}` };
}

/**
 * The agent a mail names, or null. `values` are the values of every
 * `Rendezvous-Agent` header at the top of the mail (names in any case), and
 * `from` the bare address in `From` as the mail program parsed it. A mail with
 * several addresses in `From` has no mark: don't ask.
 */
export function readMailMark(values: readonly string[], from: string): ReadMark | null {
  if (values.length !== 1 || values[0].length > MAX) return null;
  const line = values[0].replace(/\r?\n(?=[ \t])/g, '');
  if (/[^\x20-\x7e\t]/.test(line)) return null;
  const fields = new Map<string, string>();
  for (const part of line.split(';')) {
    const field = part.trim();
    const eq = field.indexOf('=');
    const name = field.slice(0, eq);
    if (eq < 0 || !['v', 'addr', 'id', 'chat'].includes(name) || fields.has(name)) return null;
    fields.set(name, field.slice(eq + 1));
  }
  const addr = plainAddress(fields.get('addr') ?? '');
  if (fields.get('v') !== '1' || !addr || addr !== plainAddress(from)) return null;
  const chat = fields.get('chat');
  const mark: Mark = { agentId: fields.get('id') ?? '', ...(chat === undefined ? {} : { chat }) };
  try {
    markBytes(mark);
    return agentIdFromPublicKey(publicKeyFromAgentId(mark.agentId)) === mark.agentId ? { ...mark, verified: false } : null;
  } catch {
    return null;
  }
}
