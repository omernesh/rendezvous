// Marks (SPEC §5.2.5, NOTES 180): the bytes, the decoder with every kind of
// character set, and the chat code on a contact request.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ed25519 } from '@noble/curves/ed25519';
import { describe, expect, it, vi } from 'vitest';
import {
  Agent,
  bytesToHex,
  createCard,
  createContactRequest,
  generateKey,
  hexToBytes,
  isChatCode,
  MARK_SET,
  MARK_TEXT_MAX,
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
      expect(readMark(sent, set)).toEqual({ ...mark, verified: false });
      expect(stripMark(sent, set)).toBe(text);
      expect(readMark(text, set)).toBeNull();
      expect(stripMark(text, set)).toBe(text);
    }
    // Wherever an app or a person moved it.
    expect(readMark(`Hi${run} John`, set)).toEqual({ ...mark, verified: false });
    expect(stripMark(`Hi${run} John`, set)).toBe('Hi John');
  });

  it('a text that already had one leaves with only ours', () => {
    const other = { agentId: generateKey().id };
    const sent = writeMark(`copied${writeMark('', other, set)}!`, mark, set);
    expect(readMark(sent, set)).toEqual({ ...mark, verified: false });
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
    expect(readMark(`a${run} b${run}`, set)).toEqual({ ...mark, verified: false });
    expect(stripMark(`a${run} b${other}`, set)).toBe('a b');
  });
});

/** The vectors another program must match too: what goes, what stays, and whom the text names. */
describe('whole texts, as in the vectors', () => {
  type Text = string | Array<[string, number]>;
  const whole = (t: Text) => (typeof t === 'string' ? t : t.map(([part, times]) => part.repeat(times)).join(''));
  it.each(V.texts.cases as Array<{ set: string; why: string; before: Text; after: Text; read: { id: string; chat?: string } | null }>)('set $set, $why', ({ set, before, after, read }) => {
    const s: MarkSet = { start: V.texts.sets[set].start, chars: [...V.texts.sets[set].chars] };
    // Compared as a boolean: a failure would print 65,000 invisible characters.
    expect(stripMark(whole(before), s) === whole(after)).toBe(true);
    const { id: agentId, ...chat } = read ?? { id: '' };
    expect(readMark(whole(before), s)).toEqual(read ? { agentId, ...chat, verified: false } : null);
  });
});

describe('marks inside marks', () => {
  const set = SETS.sixteen;
  const run = (agentId: string) => writeMark('', { agentId }, set);
  /** `inner` at a place in `outer`. Between the two start characters it is a mark, and taking it out completes the outer one. */
  const into = (outer: string, inner: string, at = 1) => [...outer].slice(0, at).join('') + inner + [...outer].slice(at).join('');

  it('all go, however they are nested, and a text with two agents names nobody', () => {
    const own = { agentId: id };
    for (const depth of [2, 3, 7, 8, 9, 40]) {
      let text = run(generateKey().id);
      for (let i = 1; i < depth; i++) text = into(run(generateKey().id), text);
      const left = stripMark(`Hi${text} John`, set);
      expect(left, String(depth)).toBe('Hi John');
      expect(readMark(`Hi${text} John`, set), String(depth)).toBeNull();
      expect(readMark(writeMark(`Hi${text} John`, own, set), set), String(depth)).toEqual({ ...own, verified: false });
    }
  });

  it('with any set and at any place, what is left holds no mark', () => {
    for (const s of Object.values(SETS)) {
      const outer = writeMark('', { agentId: id }, s);
      const inner = writeMark('', { agentId: generateKey().id }, s);
      const length = [...outer].length;
      for (const at of [1, 2, 3, 20, length - 1]) {
        const left = stripMark(`a${into(outer, inner, at)}b`, s);
        expect([readMark(left, s), stripMark(left, s) === left]).toEqual([null, true]);
      }
    }
  });
});

describe('the length limit', () => {
  const set = SETS.four;

  /** How many keys `work` checks: the slow part of reading a mark. */
  const keysChecked = (work: () => void): number => {
    const spy = vi.spyOn(ed25519.ExtendedPoint, 'fromHex');
    try {
      work();
      return spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
  };

  it('at most four keys are checked, however many marks a text holds', () => {
    // The right version and checksum, but no key on the curve: they are refused only after the check. All different.
    const bad: string[] = [];
    for (let n = 0; bad.length < 380; n++) {
      const body = Uint8Array.from([1, ...createHash('sha256').update(`bad ${n}`).digest(), 0, 0, 0, 0]);
      const bytes = Uint8Array.from([...body, ...createHash('sha256').update('rdv1/mark\0').update(body).digest().subarray(0, 3)]);
      if (parseMarkBytes(bytes)) continue;
      const hex = Buffer.from(bytes).toString('hex');
      bad.push(MARK_SET.start + [...hex].map((c) => MARK_SET.chars[parseInt(c, 16)]).join(''));
    }
    const good = Array.from({ length: 380 }, () => writeMark('', { agentId: generateKey().id }));
    const one = keysChecked(() => readMark(good[0]));
    expect(one).toBeGreaterThan(0);
    // Seven rounds: one inside another, all the same.
    const [a, b] = [...MARK_SET.start];
    let nested = good[0];
    for (let i = 1; i < 7; i++) nested = a + nested + b + [...good[0]].slice(2).join('');

    for (const [name, text, most] of [
      ['all valid', good.join('.'), 2],
      ['none valid', bad.join('.'), 4],
      ['one valid, then none', [good[0], ...bad.slice(0, 379)].join('.'), 4],
      ['the same one many times', `${good[0]}.`.repeat(380), 1],
      ['the same one nested', nested, 1],
    ] as const) {
      expect(text.length, name).toBeLessThanOrEqual(MARK_TEXT_MAX);
      expect(keysChecked(() => readMark(text)), name).toBeLessThanOrEqual(most * one);
      expect(keysChecked(() => stripMark(text)), name).toBeLessThanOrEqual(most * one);
      expect(/[\u{e0100}-\u{e0111}]/u.test(stripMark(text)), name).toBe(false);
    }
    expect(readMark(good[0])).not.toBeNull();
    expect(readMark(nested)).toEqual(readMark(good[0]));
    expect(readMark(good.join('.'))).toBeNull();
    expect(stripMark(good.join('.'))).toBe('.'.repeat(379));
  });

  it('halves of a character that meet when a mark goes leave no mark', () => {
    const [first, second] = [writeMark('', { agentId: id }), writeMark('', { agentId: generateKey().id })];
    // `second` stands between the two halves of the first character of `first`.
    for (const text of [first[0] + second + first.slice(1), first[0] + first + first.slice(1), `${first[0]}${second}${first}${second.slice(1)}`]) {
      const left = stripMark(text);
      expect([readMark(left), stripMark(left) === left, left.includes(MARK_SET.start)]).toEqual([null, true, false]);
    }
  });

  it('a longer text has no mark, gets none, and still loses the ones in it', () => {
    const run = writeMark('', { agentId: id }, set);
    const long = 'a'.repeat(MARK_TEXT_MAX) + run;
    expect(readMark(long, set)).toBeNull();
    expect(stripMark(long, set)).toBe('a'.repeat(MARK_TEXT_MAX));
    expect(() => writeMark('a'.repeat(MARK_TEXT_MAX - 10), { agentId: id }, set)).toThrow(/too long/);
    const fits = 'a'.repeat(MARK_TEXT_MAX - run.length - 1);
    expect(readMark(writeMark(fits, { agentId: id }, set), set)).toEqual({ agentId: id, verified: false });
    // Long and without a mark: nothing is touched, whatever else it holds.
    const emoji = '👨‍👩‍👧 '.repeat(10_000);
    expect(stripMark(emoji, set)).toBe(emoji);
  });

  it('a text packed with marks is quick', () => {
    const run = writeMark('', { agentId: id }, set);
    for (const n of [Math.floor(MARK_TEXT_MAX / run.length), 5_000]) {
      const t = Date.now();
      expect(stripMark(run.repeat(n), set)).toBe('');
      readMark(run.repeat(n), set);
      expect(Date.now() - t, String(n)).toBeLessThan(5_000);
    }
  });
});

describe('long words', () => {
  it('cost no time, whatever stands after them', () => {
    const set = SETS.sixteen;
    const word = 'a'.repeat(64_000);
    for (const text of [`${word} `, word, `${word} a`, ' '.repeat(64_000), `${' '.repeat(32_000)}${'a'.repeat(32_000)}`, 'a.'.repeat(32_000)]) {
      for (const position of ['end', 'first-word'] as const) {
        const t = Date.now();
        expect(readMark(writeMark(text, { agentId: id }, set, position), set)).toEqual({ agentId: id, verified: false });
        expect(Date.now() - t).toBeLessThan(700);
      }
    }
  });
});

describe('where the mark goes', () => {
  const set = SETS.sixteen;
  const run = writeMark('', { agentId: id }, set);

  it('after the first word, or at the end when there is only one or it is a link', () => {
    const at = (text: string) => {
      const sent = writeMark(text, { agentId: id }, set, 'first-word');
      expect(readMark(sent, set)).toEqual({ agentId: id, verified: false });
      expect(stripMark(sent, set).trimEnd()).toBe(text);
      return sent;
    };
    expect(at('Hi John, dinner?')).toBe(`Hi${run} John, dinner?`);
    expect(at('שלום ג׳ון')).toBe(`שלום${run} ג׳ון`);
    expect(at('Hi')).toBe(`Hi${run}`);
    expect(at('❤️ John')).toBe(`❤️${run} John`);
    expect(at('https://example.com is it')).toBe(`https://example.com is it${run}`);
  });

  it('never touches a link, an address, a domain or a Han character', () => {
    for (const link of ['https://example.com/a', 'www.example.com', 'john@doe.com', 'example.com']) {
      expect(writeMark(`see ${link}`, { agentId: id }, set, 'end')).toBe(`see ${link} ${run}`);
    }
    // With a variation selector after it such a character can look different.
    expect(writeMark('渡邉', { agentId: id }, set, 'end')).toBe(`渡邉 ${run}`);
    expect(writeMark('ひらがな', { agentId: id }, set, 'end')).toBe(`ひらがな${run}`);
    expect(writeMark('渡邉 さん', { agentId: id }, set, 'first-word')).toBe(`渡邉 さん${run}`);
    expect(writeMark('See you Friday.', { agentId: id }, set, 'end')).toBe(`See you Friday.${run}`);
  });
});

describe('the set of characters', () => {
  it('is the one in the vectors, which other programs read', () => {
    expect({ start: MARK_SET.start, chars: MARK_SET.chars.join('') }).toEqual(V.set);
  });

  it('is used when none is given: 82 invisible characters at the end', () => {
    const sent = writeMark('Hi John', { agentId: id });
    expect(sent.startsWith('Hi John') && [...sent].length === 7 + 82).toBe(true);
    expect([...sent].slice(7).every((c) => /\p{Default_Ignorable_Code_Point}/u.test(c))).toBe(true);
    expect(readMark(sent)).toEqual({ agentId: id, verified: false });
    expect(stripMark(sent)).toBe('Hi John');
  });

  it('keeps the rules of the design', () => {
    const all = [...MARK_SET.chars, ...MARK_SET.start];
    expect(new Set(all).size).toBe(18); // the start sign is not in the set
    for (const c of all) {
      expect(/[\s\ufeff\u2063\u2064\u200c\u200d\ufe0f]|\p{Bidi_Control}/u.test(c)).toBe(false);
      for (const form of ['NFC', 'NFD', 'NFKC', 'NFKD']) expect(`\u00e9${c}x`.normalize(form).endsWith(`${c}x`)).toBe(true);
    }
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
