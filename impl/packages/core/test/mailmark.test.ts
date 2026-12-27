// The mark in an email (SPEC §5.2.5): header name and value, reading it.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { generateKey, MAIL_MARK_HEADER, mailMarkHeader, newChatCode, readMailMark } from '../src/index.js';

const { id, mail } = JSON.parse(readFileSync(new URL('../vectors/mark-v1.json', import.meta.url), 'utf8'));
const markOf = (chat: string | null) => ({ agentId: id, ...(chat ? { chat } : {}) });

describe('the email header', () => {
  it('is written as in the vectors', () => {
    expect(MAIL_MARK_HEADER).toBe(mail.header);
    for (const v of mail.valid.slice(0, 2)) expect(mailMarkHeader(mail.from, markOf(v.chat))).toEqual({ name: mail.header, value: v.value });
    expect(mailMarkHeader(' Alex@Example.com ', markOf(null)).value).toBe(mail.valid[1].value);
  });

  it.each(mail.valid as Array<{ why?: string; chat: string | null; value: string }>)('is read: $why $chat', ({ value, chat }) => {
    expect(readMailMark([value], mail.from)).toEqual({ ...markOf(chat), verified: false });
    expect(readMailMark([value], 'ALEX@example.com')).toEqual({ ...markOf(chat), verified: false });
  });

  it.each(mail.invalid as Array<{ why: string; value: string }>)('is ignored: $why', ({ value }) => {
    expect(readMailMark([value], mail.from)).toBeNull();
  });

  it('is ignored when there is none, more than one, or From is not one bare address', () => {
    const { value } = mail.valid[0];
    expect(readMailMark([], mail.from)).toBeNull();
    expect(readMailMark([value, value], mail.from)).toBeNull();
    for (const from of ['', 'john@doe.com', 'Alex <alex@example.com>', '<alex@example.com>', 'alex@example.com, john@doe.com', 'alex@example.com,john@doe.com']) {
      expect(readMailMark([value], from), from).toBeNull();
    }
  });

  it('refuses to write what could not be read, or could add a line', () => {
    const bad = ['alex', 'Alex <alex@example.com>', '"a;b"@example.com', 'a;v=1@example.com', 'alex@example.com\r\nBcc: john@doe.com', 'älex@example.com', 'alex@exämple.com', `${'a'.repeat(65)}@example.com`, `a@${'b'.repeat(260)}`];
    for (const from of bad) expect(() => mailMarkHeader(from, markOf(null)), from).toThrow(/address/);
    expect(() => mailMarkHeader(mail.from, { agentId: id, chat: 'aaaaaaa' })).toThrow(/chat code/);
    expect(() => mailMarkHeader(mail.from, { agentId: 'rdv1:x' })).toThrow();
  });

  it('comes back for any address it accepts', () => {
    for (const from of ["o'neil+rdv=1@sub.example.com", 'a@b.co', `${'a'.repeat(64)}@${'b'.repeat(180)}.com`]) {
      const mark = { agentId: generateKey().id, chat: newChatCode() };
      expect(readMailMark([mailMarkHeader(from, mark).value], from)).toEqual({ ...mark, verified: false });
    }
  });

  it('a huge value is refused at once', () => {
    const t = Date.now();
    expect(readMailMark(['\r\n '.repeat(500_000)], mail.from)).toBeNull();
    expect(Date.now() - t).toBeLessThan(500);
  });
});
