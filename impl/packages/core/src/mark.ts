// Marks (SPEC §5.2.5, NOTES 180): a few invisible characters in a chat
// message that name the sender's agent. A mark is only a hint. It can be
// copied, it proves nothing, and reading one sends nothing to anyone.
//
// The program that sends or receives a message calls these, never a language
// model: models drop and change invisible characters.
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import { randomBytes } from '@noble/hashes/utils';
import { b32decode, b32encode, utf8ToBytes } from './encoding.js';
import { agentIdFromPublicKey, publicKeyFromAgentId } from './identity.js';

/** How the bytes of a mark are written: `start`, then one of `chars` for each few bits, most significant first. */
export interface MarkSet {
  /** Two characters that open a mark. */
  start: string;
  /** 2, 4, 8 … 256 different characters. */
  chars: readonly string[];
}

/**
 * The characters of every mark: 16 variation selectors, with two more as the
 * start sign. Apps keep them, they show nothing, and ordinary text has them
 * only singly, after a Han character. DO NOT CHANGE: every
 * program that reads marks has this set, from vectors/mark-v1.json.
 */
export const MARK_SET: MarkSet = {
  start: '\u{e0110}\u{e0111}',
  chars: Array.from({ length: 16 }, (_, i) => String.fromCodePoint(0xe0100 + i)),
};

/** Where a mark goes: at the end of the text, or after its first word. Reading and removing find it anywhere. */
export type MarkPosition = 'end' | 'first-word';
export const MARK_POSITION: MarkPosition = 'end';

/** Longer texts are never searched for a mark: no chat app sends one, and a search has a cost. */
export const MARK_TEXT_MAX = 65_000;
/** Taking marks out can join the halves of another one. Nobody writes that by accident, so few rounds are enough. */
const ROUNDS = 8;

export interface Mark {
  agentId: string;
  /** Which chat the mark was put in, in the writer's own table (`newChatCode`). It means nothing to anyone else. */
  chat?: string;
}

/** What a message or a mail says. Nobody has checked it: it can be copied, forwarded or made up. */
export interface ReadMark extends Mark {
  verified: false;
}

const VERSION = 1;
const CODE = 4;
const CHECK = 3;
const LENGTH = 1 + 32 + CODE + CHECK;
const TAG = utf8ToBytes('rdv1/mark\0');

function codeBytes(s: unknown): Uint8Array | null {
  if (typeof s !== 'string' || !/^[a-z2-7]{7}$/.test(s)) return null;
  try {
    const b = b32decode(s);
    // 7 characters carry 35 bits: only the encoding of 4 bytes round-trips. All zero means "no code".
    return b.length === CODE && b32encode(b) === s && b.some((x) => x !== 0) ? b : null;
  } catch {
    return null;
  }
}

/** Whether this is a chat code: 4 bytes, not all zero, in base32 (7 characters). */
export const isChatCode = (s: unknown): s is string => codeBytes(s) !== null;

/** A new random code for one chat. */
export function newChatCode(): string {
  for (;;) {
    const s = b32encode(randomBytes(CODE));
    if (isChatCode(s)) return s;
  }
}

function check(body: Uint8Array): Uint8Array {
  return sha256(Uint8Array.from([...TAG, ...body])).slice(0, CHECK);
}

/** The 40 bytes of a mark. */
export function markBytes(mark: Mark): Uint8Array {
  const code = mark.chat === undefined ? new Uint8Array(CODE) : codeBytes(mark.chat);
  if (!code) throw new Error('not a chat code');
  const key = publicKeyFromAgentId(mark.agentId);
  if (ed25519.ExtendedPoint.fromHex(key).isSmallOrder()) throw new Error('not an agent key');
  const body = Uint8Array.from([VERSION, ...key, ...code]);
  return Uint8Array.from([...body, ...check(body)]);
}

/** The mark in exactly these bytes, or null. Never says why, and never returns what it refused. */
export function parseMarkBytes(bytes: Uint8Array): Mark | null {
  if (bytes.length !== LENGTH || bytes[0] !== VERSION) return null;
  const want = check(bytes.slice(0, LENGTH - CHECK));
  if (want.some((b, i) => b !== bytes[LENGTH - CHECK + i])) return null;
  const code = bytes.slice(33, 33 + CODE);
  const mark: Mark = { agentId: agentIdFromPublicKey(bytes.slice(1, 33)), ...(code.some((x) => x !== 0) ? { chat: b32encode(code) } : {}) };
  try {
    markBytes(mark); // a real key: on the curve and not of small order
    return mark;
  } catch {
    return null;
  }
}

/** Bits per character. Throws on a set that can't work. */
function bitsOf(set: MarkSet): number {
  const bits = Math.log2(set.chars.length);
  const one = (c: string) => [...c].length === 1;
  if (!Number.isInteger(bits) || bits < 1 || bits > 8 || new Set(set.chars).size !== set.chars.length || !set.chars.every(one) || [...set.start].length !== 2) {
    throw new Error('not a usable set of mark characters');
  }
  return bits;
}

function encode(bytes: Uint8Array, set: MarkSet): string {
  const bits = bitsOf(set);
  const all = [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('');
  let out = set.start;
  for (let i = 0; i < all.length; i += bits) out += set.chars[parseInt(all.slice(i, i + bits).padEnd(bits, '0'), 2)];
  return out;
}

/** The mark in the values of exactly one run of characters, or null. */
function parseRun(run: readonly number[], bits: number): Mark | null {
  const all = run.map((v) => v.toString(2).padStart(bits, '0')).join('');
  if (/1/.test(all.slice(LENGTH * 8))) return null; // stray low bits
  return parseMarkBytes(Uint8Array.from({ length: LENGTH }, (_, n) => parseInt(all.slice(n * 8, n * 8 + 8), 2)));
}

/**
 * Every valid mark in the text, with where it stands (in code points).
 * `checked` keeps what each run of characters turned out to be, from round to
 * round: DO NOT drop it, or a text full of bad marks is checked again each time.
 */
function marksIn(points: readonly string[], set: MarkSet, checked: Map<string, Mark | null>): Array<{ from: number; to: number; mark: Mark }> {
  const bits = bitsOf(set);
  const count = Math.ceil((LENGTH * 8) / bits);
  const value = new Map(set.chars.map((c, i) => [c, i]));
  const [a, b] = [...set.start];
  const found: Array<{ from: number; to: number; mark: Mark }> = [];
  for (let i = 0; i + 2 + count <= points.length; i++) {
    if (points[i] !== a || points[i + 1] !== b) continue;
    const to = i + 2 + count;
    // Exactly this many: one more character of the set means it is something else.
    if (to < points.length && value.has(points[to])) continue;
    const run = points.slice(i + 2, to).map((c) => value.get(c));
    if (run.includes(undefined)) continue;
    const key = run.join();
    let mark = checked.get(key);
    if (mark === undefined) {
      mark = parseRun(run as number[], bits);
      checked.set(key, mark);
    }
    if (!mark) continue;
    found.push({ from: i, to, mark });
    i = to - 1;
  }
  return found;
}

/**
 * All marks in the text, those that appear once others are taken out too, and
 * the text without any. A text that is too long or nested too deep loses every
 * character of the set and the start sign instead, so that no mark is ever left.
 */
function takeMarks(text: string, set: MarkSet): { marks: Mark[]; rest: string } {
  if (!text.includes(set.start)) return { marks: [], rest: text };
  const marks: Mark[] = [];
  const checked = new Map<string, Mark | null>();
  let points = [...text];
  for (let round = 0; text.length <= MARK_TEXT_MAX && round < ROUNDS; round++) {
    const found = marksIn(points, set, checked);
    if (found.length === 0) return { marks, rest: points.join('') };
    marks.push(...found.map((m) => m.mark));
    const rest: string[] = [];
    let at = 0;
    for (const m of found) {
      for (; at < m.from; at++) rest.push(points[at]);
      at = m.to;
    }
    for (; at < points.length; at++) rest.push(points[at]);
    points = rest;
  }
  const chars = new Set([...set.chars, ...set.start]);
  return { marks: [], rest: points.filter((c) => !chars.has(c)).join('') };
}

/** The text without the marks in it. Other invisible characters stay: they are the app's own matter. */
export function stripMark(text: string, set: MarkSet = MARK_SET): string {
  return takeMarks(text, set).rest;
}

/** The last word of the text, empty when it ends with a space. Walks back: a pattern would try every start in a long text. */
function lastWord(text: string): string {
  let at = text.length;
  while (at > 0 && !/\s/.test(text[at - 1])) at--;
  return text.slice(at);
}

/**
 * A word that a mark must not touch: an app may turn it into a link and take
 * the mark with it, and a Han character can change its shape
 * with a variation selector after it.
 */
const keepsApart = (word: string): boolean => /[^\s][.:/@][^\s]/.test(word) || /\p{Script=Han}$/u.test(word);

/**
 * The text with this mark, and without any mark it already had (it may have
 * been copied from someone else). Throws when the text would be longer than
 * MARK_TEXT_MAX. After a link or a Han character the mark stands
 * behind a space.
 */
export function writeMark(text: string, mark: Mark, set: MarkSet = MARK_SET, position: MarkPosition = MARK_POSITION): string {
  const plain = stripMark(text, set);
  const run = encode(markBytes(mark), set);
  if (plain.length + run.length + 1 > MARK_TEXT_MAX) throw new Error('the text is too long for a mark');
  const first = position === 'first-word' ? /^\s*\S+(?=\s)/.exec(plain)?.[0] : undefined;
  if (first !== undefined && !keepsApart(first)) return first + run + plain.slice(first.length);
  return plain + (keepsApart(lastWord(plain)) ? ' ' : '') + run;
}

/** The one agent the text is marked with. Null for no mark, a damaged one, two that differ, or a text longer than MARK_TEXT_MAX. */
export function readMark(text: string, set: MarkSet = MARK_SET): ReadMark | null {
  bitsOf(set);
  const { marks } = takeMarks(text, set);
  if (marks.length === 0 || marks.some((m) => m.agentId !== marks[0].agentId || m.chat !== marks[0].chat)) return null;
  return { ...marks[0], verified: false };
}
