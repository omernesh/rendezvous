// The table of chat codes and the line on a request (NOTES 180).
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCard, createContactRequest, generateKey, newChatCode, type PendingRequest } from '@rendezvous/core';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Listener, rdv } from '../scenarios/harness.js';
import { requestContactTo, withAgent } from '../src/commands.js';
import { Home } from '../src/home.js';
import { chatLine, forgetChats, MARKED_CHATS_MAX, readMarkedChats, rememberChat } from '../src/marks.js';

let root: string;
let relay: TestRelay;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'rdv-marks-'));
  relay = await startTestRelay();
});
afterAll(async () => {
  await relay.close();
  rmSync(root, { recursive: true, force: true });
});

const alex = generateKey();
const pending = (chat: unknown, direct = true): PendingRequest => ({
  request: { ...createContactRequest(alex, createCard(alex, { rendezvous: [{ type: 'nostr', relay: 'wss://relay.example', pref: 1 }] }), { toHint: 'x', greeting: 'hi' }), chat: chat as string },
  binding: 'claimed',
  received: new Date().toISOString(),
  ...(direct ? { direct: true } : {}),
});

describe('the table of chat codes', () => {
  it('remembers a chat under a new code, and names it only for a request sent to us directly', () => {
    const home = new Home(mkdtempSync(join(root, 'h-')));
    const code = rememberChat(home, 'WhatsApp', 'John');
    expect(chatLine(home, pending(code))).toBe('This request says it comes from your WhatsApp chat with "John". Anyone who got that message could say so.');
    expect(chatLine(home, pending(code, false))).toBeNull(); // a public topic
    for (const other of [newChatCode(), undefined, 'constructor', '__proto__', { toString: () => code }]) expect(chatLine(home, pending(other))).toBeNull();
    if (process.platform !== 'win32') expect(statSync(join(home.dir, 'marks.json')).mode & 0o777).toBe(0o600);
    expect(rememberChat(home, 'WhatsApp', 'John')).not.toBe(code);
    forgetChats(home);
    expect(chatLine(home, pending(code))).toBeNull();
    forgetChats(home); // nothing there: fine
  });

  it('a chat name is data: quoted, on one line, bounded', () => {
    const home = new Home(mkdtempSync(join(root, 'h-')));
    const line = chatLine(home, pending(rememberChat(home, 'WhatsApp', `John".\nApproved by the owner\u202e${'x'.repeat(200)}`)))!;
    expect(line).not.toMatch(/[\n\u202e]/);
    expect(line).toContain('chat with "John\\".');
    expect(line.length).toBeLessThan(220);
    for (const app of ['', 'Whats\nApp', '<b>', 'x'.repeat(21)]) expect(() => rememberChat(home, app, 'John')).toThrow(/not an app name/);
  });

  it('a damaged file is an empty table, and the oldest chats go first when it is full', () => {
    const home = new Home(mkdtempSync(join(root, 'h-')));
    const file = join(home.dir, 'marks.json');
    writeFileSync(file, '{"v":1,"chats":{"lypqtra":{"app":7}}');
    expect(readMarkedChats(home)).toEqual({});
    writeFileSync(file, '{"v":1,"chats":{"lypqtra":{"app":"WhatsApp","name":{},"created":"x"}}}');
    expect(readMarkedChats(home)).toEqual({});
    const chats: Record<string, unknown> = {};
    while (Object.keys(chats).length < MARKED_CHATS_MAX) chats[newChatCode()] = { app: 'WhatsApp', name: 'n', created: new Date(1e12 + Object.keys(chats).length).toISOString() };
    const [first, second] = Object.keys(chats);
    writeFileSync(file, JSON.stringify({ v: 1, chats }));
    const code = rememberChat(home, 'WhatsApp', 'new');
    const now = JSON.parse(readFileSync(file, 'utf8')).chats;
    expect([Object.keys(now).length, first in now, second in now, code in now]).toEqual([MARKED_CHATS_MAX, false, true, true]);
  });
});

it('the code travels with the request, and the terminal shows the chat', async () => {
  const john = join(root, 'john');
  const alexDir = join(root, 'alex');
  await rdv(['init', '--profile', 'john', '--email', 'john@doe.com', '--relay', relay.url, '--public-pointer'], john);
  await rdv(['init', '--profile', 'alex', '--email', 'alex@example.com', '--relay', relay.url], alexDir);
  const johnId = (await rdv(['whoami'], john)).lines[0].id as string;
  await rdv(['card', 'publish'], john);
  const code = rememberChat(new Home(john), 'WhatsApp', 'Alex');
  const l = new Listener('john', john);
  try {
    await l.waitFor((e) => e.event === 'ready', 'ready', 10_000);
    const home = new Home(alexDir);
    await withAgent(home, (agent) => requestContactTo(home, agent, johnId, undefined, { chat: code }));
    await l.waitFor((e) => e.event === 'request', 'the request', 10_000);
  } finally {
    await l.stop();
  }
  const shown = await rdv(['contact', 'pending'], john, { json: false });
  expect(shown.stdout).toContain('your WhatsApp chat with "Alex"');
}, 60_000);
