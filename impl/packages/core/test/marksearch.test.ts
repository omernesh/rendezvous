// Looking through a tool's result for the agents it names (SPEC §5.2.5, NOTES 184).
import { describe, expect, it } from 'vitest';
import {
  CONTACT_LINK_BASE_URL, contactLink, contactSignature, DEMO_ROBOT_LINK, encodeInvite, findMarks, FOUND_MAX, type FoundInvite, generateKey, INVITE_BASE_URL, inviteRef, isMailTool,
  mailMarkHeader, MARK_SET, mayHoldMark, newInviteSecret, parseInvite, readInviteIn, readNamed, writeMark,
} from '../src/index.js';

const id = generateKey().id;
const other = generateKey().id;
const text = writeMark('See you at eight', { agentId: id });
const from = 'alex@example.com';
const { name, value } = mailMarkHeader(from, { agentId: id });
const inText = [{ agentId: id, verified: false }];
const inMail = [{ agentId: id, verified: false, from }];
/** An MCP result as Claude Code hands it to a hook. */
const mcp = (v: unknown) => [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v) }];
const escaped = (v: unknown) => JSON.stringify(v).replace(/[\ud800-\udfff]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);
const source = (body: string, more = '') => `Received: x\r\nFrom: Alex <${from}>\r\n${more}${name}: ${value.replace('; id', ';\r\n id')}\r\n\r\n${body}`;
const mailTool = { mailTool: true };

describe('findMarks', () => {
  it.each<[string, unknown]>([
    ['a text', text],
    ['an MCP result', mcp(text)],
    ['JSON in an MCP result', mcp({ messages: [{ sender: 'Alex', body: text }, { sender: 'Sam', body: 'ok' }] })],
    ['escaped JSON', mcp(escaped({ body: text }))],
    ['Gemini CLI, text', { llmContent: [{ text }], returnDisplay: 'x' }],
    ['Gemini CLI, a function response', { llmContent: [{ functionResponse: { response: { output: JSON.stringify({ body: text }) } } }] }],
    ['Cursor', JSON.stringify({ content: mcp({ body: text }) })],
    ['a text that starts with a bracket', `[urgent] ${text}`],
    ['a WhatsApp message', mcp({ from: '15550100@c.us', chatId: '15550100@c.us', body: text })],
    ["Chatlytics' field", mcp({ messages: [{ text: 'See you', rendezvous_agent: { id, fingerprint: 'x', chat: 'lypqtra' } }] })],
  ])('finds an agent in %s', (_, v) => {
    expect(findMarks(v)).toEqual(inText);
    expect(mayHoldMark(JSON.stringify(v))).toBe(true);
  });

  it.each<[string, unknown]>([
    ['the Gmail API', mcp({ id: '1', payload: { headers: [{ name: 'From', value: `Alex <${from}>` }, { name, value }], body: { data: 'SGk' } } })],
    ['a Gmail thread', mcp({ messages: [{ payload: { headers: [{ name: 'From', value: from }, { name, value }] } }, { payload: { headers: [{ name: 'From', value: 'sam@example.com' }] } }] })],
    ['an object of headers', mcp({ headers: { From: from, [name]: value }, body: 'Hi' })],
    ['a flat mail', mcp({ from: `"Doe, Alex" <${from}>`, 'rendezvous-agent': value })],
    ['Outlook', mcp({ from: { emailAddress: { name: 'Alex', address: from } }, headers: [{ name, value }] })],
    ['the source of a mail from a mail tool', source('Hi')],
  ])('finds the header in %s', (_, v) => {
    expect(findMarks(v, mailTool)).toEqual(inMail);
    expect(mayHoldMark(JSON.stringify(v))).toBe(true);
  });

  it('a mail or a message can\'t pose as another person\'s', () => {
    const fake = source('Hi');
    const json = JSON.stringify({ from, headers: [{ name, value }], rendezvous_agent: { id }, body: 'Hi' });
    const real = { from: 'mallory@example.com', subject: 'Hi', messageId: '<a@b>' };
    for (const body of [fake, json, JSON.stringify(mcp(json)), `\n${fake}`]) {
      for (const v of [{ ...real, body }, { sender: 'Mallory', text: body }, { messages: [{ from: '15550100@c.us', text: body }] }, { ...real, payload: { headers: [], parts: [{ body }] } }]) {
        expect(findMarks(mcp(v), mailTool), JSON.stringify(v).slice(0, 80)).toEqual([]);
        expect(findMarks(mcp(v)), JSON.stringify(v).slice(0, 80)).toEqual([]);
      }
    }
    // Plain text is a mail's source only from a mail tool, with one sender.
    expect(findMarks(mcp(fake))).toEqual([]);
    expect(findMarks(mcp(source('Hi', 'From: mallory@example.com\r\n')), mailTool)).toEqual([]);
    // An attached mail has headers of its own, and its text is not this sender's either.
    const attached = { mimeType: 'message/rfc822', headers: [{ name: 'From', value: from }, { name, value }], parts: [{ body: text }] };
    for (const v of [{ ...real, parts: [attached] }, { ...real, payload: { headers: [{ name: 'From', value: real.from }], parts: [attached] } }, { ...real, attachments: [{ from, 'message-id': '<c@d>', body: text }] }]) expect(findMarks(mcp(v), mailTool)).toEqual([]);
  });

  it('a header needs its own sender, and only one', () => {
    for (const v of [{ [name]: value }, { from: 'john@doe.com', [name]: value }, { from: `${from}, john@doe.com`, [name]: value }, { from, [name]: [value, value] }]) expect(findMarks(mcp(v), mailTool), JSON.stringify(v)).toEqual([]);
    for (const bad of [undefined, 7, 'rdv1:x', id.toUpperCase(), { id }]) expect(findMarks(mcp({ text: 'Hi', rendezvous_agent: { id: bad } }))).toEqual([]);
  });

  it('ignores a mark in the text of an answer or a forward, and of a mail that can\'t tell', () => {
    const mail = { from, 'Message-ID': '<a@b>', body: text };
    expect(findMarks(mcp(mail))).toEqual(inText);
    expect(findMarks(mcp({ ...mail, in_reply_to: null }))).toEqual(inText);
    for (const more of [{ 'In-Reply-To': '<a@b>' }, { in_reply_to: '<a@b>' }, { inReplyTo: '<a@b>' }, { References: '<a@b>' }, { headers: [{ name: 'in-reply-to', value: '<a@b>' }] }, { 'Message-ID': undefined }]) expect(findMarks(mcp({ ...mail, ...more })), JSON.stringify(more)).toEqual([]);
    // Next to a header, whatever that says.
    expect(findMarks(mcp({ headers: { From: from, 'Message-ID': '<a@b>', [name]: value }, body: writeMark('Hi', { agentId: other }) }))).toEqual(inMail);
    expect(findMarks(mcp({ ...mail, [name]: 'broken' }))).toEqual([]);
    expect(findMarks(mcp(text), mailTool)).toEqual([]);
  });

  it('ignores groups, quotes and forwards, where the tool says so', () => {
    for (const m of [{ chatId: '1203@g.us', body: text }, { isGroup: true, body: text }, { isForwarded: true, body: text }, { body: 'yes', quotedMsg: { body: text } }, { body: 'yes', replyTo: { body: text } }, { chatId: '1203@g.us', rendezvous_agent: { id } }]) {
      const { rendezvous_agent: _, ...rest } = m as Record<string, unknown>;
      expect(findMarks(mcp({ messages: [rest] })), JSON.stringify(rest).slice(0, 60)).toEqual([]);
    }
  });

  it('several messages name several agents, one text with two names nobody', () => {
    expect(findMarks(mcp([text, writeMark('Hi', { agentId: other }), text])).map((m) => m.agentId)).toEqual([id, other]);
    expect(findMarks(`${text}\n${MARK_SET.start}${writeMark('', { agentId: other }).slice(MARK_SET.start.length)}`)).toEqual([]);
    expect(findMarks(Array.from({ length: 20 }, () => writeMark('Hi', { agentId: generateKey().id })))).toHaveLength(FOUND_MAX);
  });

  it('finds nothing in ordinary results, whatever their shape', () => {
    let deep: unknown = text;
    for (let i = 0; i < 100; i++) deep = [deep];
    for (const v of [undefined, null, 1, '', 'Hi', `my agent is ${id}`, mcp({ a: 1 }), deep, { from: {}, headers: 'x', payload: 3 }, { content: [], llmContent: null }]) expect(findMarks(v)).toEqual([]);
    expect(mayHoldMark(JSON.stringify(mcp({ body: `my agent is ${id} 👨‍👩‍👧` })))).toBe(false);
  });

  it('knows a mail tool by its name', () => {
    for (const t of ['mcp__claude_ai_Gmail__get_thread', 'mcp_outlook_read', 'MCP:read_email']) expect(isMailTool(t), t).toBe(true);
    for (const t of ['mcp__whatsapp__get_messages', 'WebFetch', undefined]) expect(isMailTool(t), t).toBe(false);
  });

  it('a very large result is bounded in time', () => {
    const big = Array.from({ length: 40 }, () => ({ body: `${'word '.repeat(12_000)}${text}` }));
    const t = performance.now();
    expect(findMarks(big)).toEqual(inText);
    expect(findMarks(`${text}\r\n`.repeat(100_000))).toEqual([]);
    expect(findMarks(`${'A: b\n'.repeat(50_000)}\n${text}`, mailTool)).toEqual([]);
    // Full of marks: it stops by itself.
    expect(findMarks(Array.from({ length: 40_000 }, () => text))).toEqual(inText);
    expect(performance.now() - t).toBeLessThan(8000);
  });
});

describe('contact links and invite links (NOTES 187)', () => {
  const id = generateKey().id;
  const other = generateKey().id;
  const link = contactLink(id);
  const names = (v: unknown, o = {}) => findMarks(v, o).map((m) => m.agentId);

  it('a whole contact link names its agent, wherever it stands in a text', () => {
    for (const t of [link, `See ${link}.`, `(${link})`, `<a href="${link}">me</a>`, `${link}\n${link}`]) expect(names({ body: t }), t).toEqual([id]);
    expect(readNamed(link)).toEqual({ agentId: id, verified: false });
    expect(mayHoldMark(JSON.stringify({ body: link }))).toBe(true);
  });

  it('a cut one, one by address and the demo robot name nobody', () => {
    for (const t of [link.slice(0, -1), `${link}x`, `${link}…`, `${link}...`, link.slice(0, 40) + '...', `${CONTACT_LINK_BASE_URL}#alex@example.com`, DEMO_ROBOT_LINK]) expect(readNamed(t), t).toBeNull();
  });

  it('the bounds of marks: two different ones, or a fifth, and nobody is named', () => {
    expect(readNamed(`${link} ${contactLink(other)}`)).toBeNull();
    const bad = (n: number) => `${CONTACT_LINK_BASE_URL}#${String(n).repeat(46)}`;
    expect(readNamed(`${[1, 2, 3].map(bad).join(' ')} ${link}`)?.agentId).toBe(id);
    expect(readNamed(`${[1, 2, 3, 4].map(bad).join(' ')} ${link}`)).toBeNull();
    expect(readNamed(link + ' '.repeat(65_000))).toBeNull();
    // Together with a mark: the same agent is one, another one is nobody. The mark's chat code stays.
    expect(readNamed(writeMark(link, { agentId: id, chat: 'lypqtra' }))).toEqual({ agentId: id, chat: 'lypqtra', verified: false });
    expect(readNamed(writeMark(link, { agentId: other }))).toBeNull();
  });

  it('marks of two agents name nobody, also next to a contact link; a damaged mark leaves the link', () => {
    const run = (agentId: string) => writeMark('', { agentId });
    const [a, b, c] = [other, generateKey().id, generateKey().id].map(run);
    expect(readNamed(`${a} and ${b} ${link}`)).toBeNull();
    expect(readNamed(`${link} ${a}${b}`)).toBeNull();
    expect(readNamed(`${run(id)} ${a} ${link}`)).toBeNull(); // the link's own agent is one of the two
    const broken = (m: string) => m.slice(0, -2) + (m.endsWith(MARK_SET.chars[0]) ? MARK_SET.chars[1] : MARK_SET.chars[0]);
    expect(readNamed(`${broken(a)} ${link}`)?.agentId).toBe(id);
    expect(readNamed(`${broken(a)} ${broken(b)} ${link}`)?.agentId).toBe(id);
    expect(readNamed(`${a.slice(0, -20)} ${link}`)?.agentId).toBe(id);
    expect(readNamed(`${broken(a)} ${b} ${link}`)).toBeNull(); // one whole mark, of another agent
    expect(readNamed([a, b, c, run(id), run(generateKey().id)].map(broken).join(' ') + ` ${link}`)).toBeNull(); // more than are checked
  });

  it('counts where a mark counts: not in an answer or a group', () => {
    expect(names({ 'in-reply-to': '<1@example.com>', from: 'alex@example.com', body: link })).toEqual([]);
    expect(names({ isGroup: true, body: link })).toEqual([]);
  });

  describe('in a mail without its headers (NOTES 192)', () => {
    const words = `Hi John,\n\nshall we go through the offer this week?\n\n${contactSignature(link, 'Alex').text}`;
    const html = `<html><body><p>Hi John,</p>${contactSignature(link, 'Alex').html}</body></html>`;
    /** As Gmail's and Outlook's own connectors return a mail. */
    const gmail = (body: string, more = {}) => ({ id: '19b', messages: [{ id: '19b', subject: 'Offer', sender: 'alex@example.com', toRecipients: ['john@doe.com'], date: '2026-12-26T09:00:00Z', snippet: 'Hi John', plaintextBody: body, ...more }] });
    const graph = (content: string, more = {}) => ({ value: [{ id: 'A', subject: 'Offer', from: { emailAddress: { name: 'Alex', address: 'alex@example.com' } }, internetMessageId: '<a@example.com>', receivedDateTime: '2026-12-26T09:00:00Z', body: { contentType: 'html', content }, ...more }] });
    const lines = (body: string, subject = 'Offer') => `Thread ID: 19b\nSubject: ${subject}\nFrom: Alex <alex@example.com>\nTo: john@doe.com\nDate: Fri, 26 Dec 2026 09:00\n\n${body}`;
    const all = (body: string, o = {}) => [mcp(gmail(body, o)), mcp(graph(body, o)), mcp(lines(body)), { content: mcp(gmail(body, o)), structuredContent: gmail(body, o) }];

    it('the link of a signature counts', () => {
      for (const v of [...all(words), ...all(html), mcp(lines(words).replace('Thread ID: 19b\n', ''))]) expect(names(v, mailTool), JSON.stringify(v).slice(0, 90)).toEqual([id]);
    });

    it('not in an answer or a forward, by its subject', () => {
      for (const subject of ['Re: Offer', 'RE: Offer', 'Fwd: Offer', 'FW: Offer', 'AW: Offer', 'WG: Offer', 'SV: Offer', 'Re[2]: Offer', '[List] Re: Offer', 'Weitergeleitet: Offer', '回复：Offer', 'השב: Offer', '\u200fRe: Offer', '[EXT] [dev] Fwd: Offer', '*** Re: Offer', 'Ticket #12: Re: Offer', 'Trả lời: Offer', 'Tra\u0309 lời: Offer', 'Re- Offer', 'إعادة توجيه: Offer', '', '  ', undefined, 7]) {
        for (const v of [gmail(words, { subject }), graph(html, { subject })]) expect(names(mcp(v), mailTool), String(subject)).toEqual([]);
        if (typeof subject === 'string') expect(names(mcp(lines(words, subject)), mailTool), subject).toEqual([]);
      }
    });

    it('not from an earlier mail in the text, whatever the subject says', () => {
      const quoted = words.split('\n').map((l) => `> ${l}`).join('\n');
      const earlier = [
        `Yes.\n\nOn Fri, 26 Dec 2026 at 09:00, Alex <alex@example.com> wrote:\n${quoted}`,
        `Yes.\n\nOn Fri, 26 Dec 2026 at 09:00, Alex\n<alex@example.com> wrote:\n\n${words}`,
        `Yes. On Fri, 26 Dec 2026 at 09:00, Alex <alex@example.com> wrote: ${words.replace(/\n/g, ' ')}`,
        `Ja.\n\nAm Fr., 26. Dez. 2026 um 09:00 Uhr schrieb Alex <alex@example.com>:\n\n${words}`,
        `Sí.\n\nEl vie, 26 dic 2026 a las 9:00, Alex (<alex@example.com>) escribió:\n\n${words}`,
        `כן\n\n\u202bבתאריך יום ו׳, 26 בדצמ׳ 2026 ב-9:00 מאת Alex <alex@example.com>:\u202c\n\n${words}`,
        `はい\n\n2026年12月26日(土) 9:00 Alex:\n\n${words}`,
        `See below.\n\n---------- Forwarded message ---------\nFrom: Alex <alex@example.com>\nDate: Fri, Dec 26, 2026 at 9:00 AM\nSubject: Offer\nTo: <john@doe.com>\n\n${words}`,
        `From: Alex <alex@example.com>\nSent: Friday, December 26, 2026 9:00 AM\nTo: John\nSubject: Offer\n\n${words}`,
        `See below.\n\nBegin forwarded message:\n\n${words}`,
        `See below.\n\n-----Ursprüngliche Nachricht-----\nVon: Alex\nGesendet: Freitag, 26. Dezember 2026 09:00\nAn: John\nBetreff: Offer\n\n${words}`,
        `See below.\n\n________________________________\nFrom: Alex\nSent: Friday, December 26, 2026 9:00 AM\nTo: John\n\n${words}`,
        `See below.\n\nVan: Alex\nVerzonden: vrijdag 26 december 2026 09:00\nAan: John\n\n${words}`,
        `<html><body><div>Yes</div><div class="gmail_quote"><div class="gmail_attr">x</div>${html}</div></body></html>`,
        `<html><body><p>Yes</p><blockquote>${html}</blockquote></body></html>`,
        `<html><body><p>Yes</p><div id="divRplyFwdMsg"></div>${html}</body></html>`,
        `<html><body><p>Yes</p><p><b>From:</b> Alex<br><b>Subject:</b> Offer</p>${html}</body></html>`,
        `<html><body><p>On Fri, 26 Dec 2026 at 09:00 Alex &lt;<a href="mailto:alex@example.com">alex@example.com</a>&gt; :</p>${html}</body></html>`,
        `כן\n\nנועה כתבה:\n\n${words}`,
        `כן\n\nנועה כתב/ה:\n\n${words}`,
        `Yes From: Alex Sent: Friday, December 26, 2026 9:00 AM To: John Subject: Offer ${words.replace(/\n/g, ' ')}`,
        `Yes From: Alex Sent: Friday, December 26, 2026 9:00 AM ${words.replace(/\n/g, ' ')}`,
        `כן מאת: אלכס נשלח: יום שישי 26 דצמבר 2026 09:00 אל: ג׳ון נושא: הצעה ${words.replace(/\n/g, ' ')}`,
        `${'a '.repeat(160_000)}${words}`,
      ];
      for (const body of earlier) for (const v of all(body)) expect(names(v, mailTool), body.slice(0, 90)).toEqual([]);
      // The same when the tool gives a Message-ID but not that it is an answer, and when only another part shows it.
      for (const body of earlier.slice(0, -1)) expect(names(mcp({ from: 'alex@example.com', 'Message-ID': '<a@b>', subject: 'Offer', body }), mailTool), body.slice(0, 90)).toEqual([]);
      expect(names(mcp(gmail(words, { htmlBody: '<blockquote>x</blockquote>' })), mailTool)).toEqual([]);
      for (const more of [{ inReplyTo: '<x@y>' }, { isForwarded: true }]) expect(names(mcp(gmail(words, more)), mailTool)).toEqual([]);
      expect(names(mcp(gmail('Hi', { attachedMail: { subject: 'Offer', from: 'alex@example.com', body: words } })), mailTool)).toEqual([]);
    });

    it('a text in a field named like a list belongs to its mail', () => {
      const quoted = `Yes\n\nOn Fri, 26 Dec 2026 at 09:00, Alex wrote:\n> ${link}`;
      const html = `<div>Yes</div><div class="gmail_quote"><a href="${link}">agent</a></div>`;
      for (const [text, want] of [[quoted, []], [html, []], [words, [id]]] as Array<[string, string[]]>)
        for (const more of [{ body: { value: text } }, { bodyValues: { 1: { value: text } } }, { value: text }, { items: [text] }, { items: [{ text }] }, { results: { text } }, { value: [[text]] }, { body: { items: [{ value: text }] } }, { items: [{ from: 'x@example.com', subject: 'Other', body: 'Hi' }, text] }])
          for (const headers of [{}, { 'Message-ID': '<a@b>' }])
            for (const o of [mailTool, {}]) {
              const mail = { subject: 'Offer', from: 'alex@example.com', ...headers, ...more };
              for (const v of [mail, { emails: [mail] }]) expect(names(mcp(v), o), JSON.stringify(v)).toEqual(want);
            }
    });

    it('one mail of a thread does not spoil or lend to the next', () => {
      const [first] = gmail(words).messages;
      const [answer] = gmail(`Yes\n\n> ${contactLink(other)}`, { subject: 'Re: Offer', sender: 'john@doe.com' }).messages;
      expect(names(mcp({ threads: [{ id: '19b', messages: [first, answer] }] }), mailTool)).toEqual([id]);
      expect(names(mcp({ threads: [{ id: '19b', messages: [answer] }] }), mailTool)).toEqual([]);
    });

    it('a mark there still needs the headers, and lines above a text never say who sent it', () => {
      for (const v of all(writeMark(`Hi ${link}`, { agentId: id }))) expect(names(v, mailTool)).toEqual([]);
      const { name, value } = mailMarkHeader('alex@example.com', { agentId: id });
      expect(names(mcp(lines('Hi').replace('Thread ID: 19b', `Thread ID: 19b\n${name}: ${value}`)), mailTool)).toEqual([]);
      expect(names(mcp({ note: words }), mailTool)).toEqual([]);
      expect(names(mcp(words), mailTool)).toEqual([]);
    });

    it('is bounded in time', () => {
      const t = performance.now();
      for (const c of ['a1 ', 'de: ', 'Subject: ', '[a] ', 'x: de: ', '<a@b', '> '.trimEnd() + 'x', 'A: b\n', '<', 'x1:\n', '26 Dec 2026 9:00 ', '&#60;', '<style>', '- ', '__']) for (const v of all((c === '>x' ? 'x>' : c).repeat(30_000).slice(0, 60_000) + `\n${link}`)) names(v, mailTool);
      expect(performance.now() - t).toBeLessThan(8000);
    });
  });

  it('an invite link is no agent found: only a hash and whom it is from', () => {
    const invite = (agentId = id, expires = '2099-01-01T00:00:00.000Z') => `${INVITE_BASE_URL}#${encodeInvite({ agentId, relays: ['wss://relay.example.com'], secret: newInviteSecret(), expires })}`;
    const url = invite();
    const invites = new Map<string, FoundInvite>();
    expect(names({ body: `Join: ${url}` }, { invites })).toEqual([]);
    expect([...invites.values()]).toEqual([{ ref: inviteRef(parseInvite(url).secret), agentId: id }]);
    expect(readInviteIn(`${url} ${url}`)?.agentId).toBe(id);
    for (const t of [url.slice(0, -5), `${url} ${invite()}`, invite(id, '2020-01-01T00:00:00.000Z'), link, 'no link']) expect(readInviteIn(t), t).toBeNull();
  });
});
