// Looking through a tool's result for the agents it names (SPEC §5.2.5, NOTES 184).
import { describe, expect, it } from 'vitest';
import { findMarks, FOUND_MAX, generateKey, mailMarkHeader, MARK_SET, mayHoldMark, writeMark } from '../src/index.js';

const id = generateKey().id;
const other = generateKey().id;
const text = writeMark('See you at eight', { agentId: id });
const from = 'alex@example.com';
const { name, value } = mailMarkHeader(from, { agentId: id });
const inText = [{ agentId: id, verified: false }];
const inMail = [{ agentId: id, verified: false, from }];
/** An MCP result as Claude Code hands it to a hook. */
const mcp = (v: unknown) => [{ type: 'text', text: JSON.stringify(v) }];
const escaped = (v: unknown) => JSON.stringify(v).replace(/[\ud800-\udfff]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);

describe('findMarks', () => {
  it.each<[string, unknown]>([
    ['a text', text],
    ['an MCP result', [{ type: 'text', text }]],
    ['JSON in an MCP result', mcp({ messages: [{ sender: 'Alex', body: text }, { sender: 'Sam', body: 'ok' }] })],
    ['escaped JSON', [{ type: 'text', text: escaped({ body: text }) }]],
    ['Gemini CLI', { llmContent: [{ text }], returnDisplay: 'x' }],
    ['a text that starts with a bracket', `[urgent] ${text}`],
  ])('finds a mark in %s', (_, v) => {
    expect(findMarks(v)).toEqual(inText);
    expect(mayHoldMark(JSON.stringify(v))).toBe(true);
  });

  it.each<[string, unknown]>([
    ['the Gmail API', mcp({ payload: { headers: [{ name: 'From', value: `Alex <${from}>` }, { name, value }] } })],
    ['an object of headers', mcp({ headers: { From: from, [name]: value }, body: 'Hi' })],
    ['a flat mail', mcp({ from: `"Doe, Alex" <${from}>`, 'rendezvous-agent': value })],
    ['Outlook', mcp({ from: { emailAddress: { name: 'Alex', address: from } }, headers: [{ name, value }] })],
    ['the source of a mail', `Received: x\r\nFrom: Alex <${from}>\r\n${name}: ${value.replace('; id', ';\r\n id')}\r\n\r\nHi`],
  ])('finds the header in %s', (_, v) => {
    expect(findMarks(v)).toEqual(inMail);
    expect(mayHoldMark(JSON.stringify(v))).toBe(true);
  });

  it('a header needs its own sender, and only one', () => {
    for (const v of [{ [name]: value }, { from: 'john@doe.com', [name]: value }, { from: `${from}, john@doe.com`, [name]: value }, { from, [name]: [value, value] }, { from, body: `Hi\n${name}: ${value}` }]) {
      expect(findMarks(mcp(v)), JSON.stringify(v)).toEqual([]);
    }
  });

  it('ignores a mark in the text of an answer or a forward, and next to a header', () => {
    for (const headers of [{ 'In-Reply-To': '<a@b>' }, { References: '<a@b>' }, [{ name: 'in-reply-to', value: '<a@b>' }]]) expect(findMarks(mcp({ headers, body: text }))).toEqual([]);
    expect(findMarks(mcp({ headers: { From: from, [name]: value }, body: writeMark('Hi', { agentId: other }) }))).toEqual(inMail);
    expect(findMarks(`In-Reply-To: <a@b>\nFrom: ${from}\n\n${text}`)).toEqual([]);
    expect(findMarks(mcp({ in_reply_to: null, body: text }))).toEqual(inText);
    // A mail without its headers can't tell whether it is an answer.
    expect(findMarks(mcp({ subject: 'Dinner', from, body: text }))).toEqual([]);
    expect(findMarks(mcp({ headers: { Subject: 'Dinner', From: from, 'Message-ID': '<a@b>' }, body: text }))).toEqual(inText);
  });

  it('several messages name several agents, one text with two names nobody', () => {
    expect(findMarks(mcp([text, writeMark('Hi', { agentId: other }), text])).map((m) => m.agentId)).toEqual([id, other]);
    expect(findMarks(`${text}\n${MARK_SET.start}${writeMark('', { agentId: other }).slice(MARK_SET.start.length)}`)).toEqual([]);
    expect(findMarks(Array.from({ length: 20 }, () => writeMark('Hi', { agentId: generateKey().id })))).toHaveLength(FOUND_MAX);
  });

  it('finds nothing in ordinary results, whatever their shape', () => {
    let deep: unknown = text;
    for (let i = 0; i < 100; i++) deep = [deep];
    for (const v of [undefined, null, 1, '', 'Hi', `my agent is ${id}`, mcp({ a: 1 }), deep, { from: {}, headers: 'x', payload: 3 }]) expect(findMarks(v)).toEqual([]);
    expect(mayHoldMark(JSON.stringify(mcp({ body: `my agent is ${id} 👨‍👩‍👧` })))).toBe(false);
  });

  it('a very large result is bounded in time', () => {
    const big = Array.from({ length: 40 }, () => ({ body: `${'word '.repeat(12_000)}${text}` }));
    const t = performance.now();
    expect(findMarks(big)).toEqual(inText);
    expect(findMarks(`${text}\r\n`.repeat(100_000))).toEqual([]);
    expect(findMarks(`${'A: b\n'.repeat(50_000)}\n${text}`)).toEqual([]);
    expect(findMarks(`${'A: b\n'.repeat(12_000)}\n${text}`)).toEqual(inText);
    // Full of marks: it stops by itself.
    expect(findMarks(Array.from({ length: 40_000 }, () => text))).toEqual(inText);
    expect(performance.now() - t).toBeLessThan(8000);
  });
});
