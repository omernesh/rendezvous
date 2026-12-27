// Marks (SPEC §5.2.5, NOTES 180): the bytes, the decoder with every kind of
// character set, and the chat code on a contact request.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  Agent,
  bytesToHex,
  createCard,
  createContactRequest,
  generateKey,
  hexToBytes,
  isChatCode,
  MARK_SET,
  type MarkSet,
  markBytes,
  newChatCode,
  parseMarkBytes,
  readMark,
  signDoc,
  stripMark,
  type Transport,
  verifyContactRequest,
  writeMark,
} from '../src/index.js';

const V = JSON.parse(readFileSync(new URL('../vectors/mark-v1.json', import.meta.url), 'utf8'));
const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => String.fromCodePoint(from + i));
/** One set of each size, also with characters outside the basic plane, and one whose start sign is made of its own characters. */
const SETS: Record<string, MarkSet> = {
  two: { start: '\u2061\u2062', chars: ['\u200b', '\u200c'] },
  four: { start: '\u200b\u200b', chars: ['\u200b', '\u200c', '\u200d', '\u2060'] },
  eight: { start: '\u2061\u2062', chars: range(0xfe00, 8) },
  sixteen: { start: '\u2061\u2062', chars: range(0xfe00, 16) },
  most: { start: '\u2061\u2062', chars: [...range(0xfe00, 16), ...range(0xe0100, 240)] },
};
const id = V.id as string;

describe('the bytes of a mark', () => {
  it('match the vectors, both ways', () => {
    for (const v of V.valid) {
      const mark = { agentId: id, ...(v.chat ? { chat: v.chat } : {}) };
      expect(bytesToHex(markBytes(mark))).toBe(v.hex);
      expect(parseMarkBytes(hexToBytes(v.hex))).toEqual(mark);
    }
    for (const v of V.invalid) expect(parseMarkBytes(hexToBytes(v.hex)), v.why).toBeNull();
  });

  it('chat codes: seven characters, one spelling, never zero', () => {
    for (let i = 0; i < 50; i++) expect(isChatCode(newChatCode())).toBe(true);
    for (const bad of ['aaaaaaa', 'lypqtrb', 'LYPQTRA', 'lypqtr', 'lypqtraa', 'lypqtr1', '', null, 7, {}]) expect(isChatCode(bad), String(bad)).toBe(false);
    expect(() => markBytes({ agentId: id, chat: 'aaaaaaa' })).toThrow(/not a chat code/);
    expect(() => markBytes({ agentId: 'rdv1:x' })).toThrow();
  });
});

describe.each(Object.entries(SETS))('a mark in text, %s characters', (_name, set) => {
  const mark = { agentId: id, chat: 'lypqtra' };
  const run = writeMark('', mark, set);

  it('is added at the end, read, and taken out again', () => {
    expect([...run]).toHaveLength(2 + Math.ceil(320 / Math.log2(set.chars.length)));
    for (const text of ['Hi John, dinner on Friday?', 'שלום ג׳ון, ארוחת ערב?', 'See you 👨‍👩‍👧 ❤️', '', 'two\nlines ']) {
      const sent = writeMark(text, mark, set);
      expect(sent).toBe(text + run);
      expect(readMark(sent, set)).toEqual(mark);
      expect(stripMark(sent, set)).toBe(text);
      expect(readMark(text, set)).toBeNull();
      expect(stripMark(text, set)).toBe(text);
    }
    // Wherever an app or a person moved it.
    expect(readMark(`Hi${run} John`, set)).toEqual(mark);
    expect(stripMark(`Hi${run} John`, set)).toBe('Hi John');
  });

  it('a text that already had one leaves with only ours', () => {
    const other = { agentId: generateKey().id };
    const sent = writeMark(`copied${writeMark('', other, set)}!`, mark, set);
    expect(readMark(sent, set)).toEqual(mark);
    expect(sent).toBe(`copied!${run}`);
  });

  it('anything not exactly a mark is nothing, and stays in the text', () => {
    const points = [...run];
    const damaged = [
      points.slice(0, -1).join(''),
      points.slice(1).join(''),
      run + set.chars[0],
      [...points.slice(0, 10), 'x', ...points.slice(10)].join(''),
      [...points.slice(0, 10), 'x', ...points.slice(11)].join(''),
    ];
    for (let i = 2; i < points.length; i += 7) {
      const other = set.chars.find((c) => c !== points[i])!;
      damaged.push([...points.slice(0, i), other, ...points.slice(i + 1)].join(''));
    }
    for (const [n, d] of damaged.entries()) {
      expect(readMark(`a${d}`, set), String(n)).toBeNull();
      expect(stripMark(`a${d}`, set), String(n)).toBe(`a${d}`);
    }
  });

  it('two different marks name nobody; the same one twice does', () => {
    const other = writeMark('', { agentId: generateKey().id }, set);
    expect(readMark(`a${run} b${other}`, set)).toBeNull();
    expect(readMark(`a${run} b${writeMark('', { agentId: id }, set)}`, set)).toBeNull();
    expect(readMark(`a${run} b${run}`, set)).toEqual(mark);
    expect(stripMark(`a${run} b${other}`, set)).toBe('a b');
  });
});

describe('the set of characters', () => {
  it('is not chosen yet: nothing is written, nothing is found', () => {
    expect(MARK_SET).toBeNull();
    expect(() => writeMark('hi', { agentId: id })).toThrow(/not chosen/);
    const sent = writeMark('hi', { agentId: id }, SETS.two);
    expect(readMark(sent)).toBeNull();
    expect(stripMark(sent)).toBe(sent);
  });

  it('refuses one that cannot work', () => {
    for (const chars of [['a'], ['a', 'a'], ['a', 'b', 'c'], ['ab', 'c']]) expect(() => writeMark('', { agentId: id }, { start: 'xy', chars })).toThrow(/not a usable set/);
    expect(() => readMark('', { start: 'x', chars: ['a', 'b'] })).toThrow(/not a usable set/);
  });

  it('stays quick on a long text made to look like many marks', () => {
    const text = SETS.four.chars[0].repeat(65_000);
    const t = Date.now();
    expect(readMark(text, SETS.four)).toBeNull();
    expect(Date.now() - t).toBeLessThan(2_000);
  });
});

describe('the chat code on a contact request', () => {
  const alex = generateKey();
  const card = createCard(alex, { rendezvous: [{ type: 'nostr', relay: 'wss://relay.example', pref: 1 }] });

  it('is signed with it; one that is no code is ignored, not refused', () => {
    const req = createContactRequest(alex, card, { toHint: id, greeting: 'hi', chat: 'lypqtra' });
    expect(req.chat).toBe('lypqtra');
    expect(verifyContactRequest(req)).toBe(true);
    expect(verifyContactRequest({ ...req, chat: newChatCode() })).toBe(false);
    expect('chat' in createContactRequest(alex, card, { toHint: id, greeting: 'hi' })).toBe(false);
    expect(() => createContactRequest(alex, card, { toHint: id, greeting: 'hi', chat: 'Ran <b>' })).toThrow(/not a chat code/);
    const { sig: _sig, ...body } = req;
    expect(verifyContactRequest(signDoc({ ...body, chat: 'approve me' as string }, alex))).toBe(true);
  });

  it('never goes on a public topic', async () => {
    const sent: unknown[] = [];
    const transport = { publishTopic: async (_t: string, d: unknown) => void sent.push(d) } as unknown as Transport;
    const agent = new Agent(alex, card, transport);
    await expect(agent.requestContact('john@doe.com', 'hi', { chat: 'lypqtra' })).rejects.toThrow(/public topic/);
    expect(sent).toEqual([]);
  });
});
