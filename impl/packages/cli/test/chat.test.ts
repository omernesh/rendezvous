// The chat history (NOTES 128): both sides' words, in the owner's home only.
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Listener, rawSend, rdv, until } from '../scenarios/harness.js';
import { CHAT_KEPT, CHAT_KEPT_EACH, CHAT_TEXT_MAX, type ChatEntry, chatNames, chatText, conversations, describePayload, readChat, recordChat, setChat } from '../src/chat.js';
import { withAgent } from '../src/commands.js';
import { Home } from '../src/home.js';

const REQUEST = 'https://rendezvous.nesher.co/ext/request/v1';

describe('describePayload', () => {
  const msg = (...parts: unknown[]) => ({ type: 'a2a/message', message: { parts } });
  it('says meetings and tasks in words', () => {
    const slots = [{ start: '2027-01-05T18:00:00+02:00', end: '2027-01-05T20:00:00+02:00' }];
    expect(describePayload(msg({ kind: 'data', data: { rdv: 'meeting/propose', slots, place: { name: 'Cafe', area: 'Haifa' } } }))).toEqual({
      topic: 'meeting',
      says: 'Proposed a meeting',
      words: ['Tue 5 Jan 2027, 18:00 to 20:00 (UTC+02:00)', 'Place: Cafe, Haifa'],
    });
    expect(describePayload(msg({ kind: 'data', data: { rdv: 'task/request', capability: REQUEST } }, { kind: 'text', text: 'Which dentist do you use?' }))).toEqual({
      topic: 'task',
      says: 'Asked for something',
      words: ['Kind: request/v1', 'Which dentist do you use?'],
    });
    expect(describePayload({ type: 'a2a/task-update', update: { status: { state: 'working' } } })).toEqual({ topic: 'task', says: 'Started working on it' });
    expect(describePayload({ type: 'a2a/artifact-update', update: { artifact: { parts: [{ kind: 'text', text: 'Dr. Levi' }] } } })).toEqual({ topic: 'task', says: 'Sent an answer', words: ['Dr. Levi'] });
  });

  it('a file is its name and size: never its key, address or bytes', () => {
    const file = {
      kind: 'file',
      file: { name: 'plan.pdf', uri: 'https://files.example/SECRETPATH', bytes: undefined },
      metadata: { 'https://rendezvous.nesher.co/ext/files/v1': { size: 12345, key: 'SECRETKEY', nonce: 'SECRETNONCE', sha256: 'ab' } },
    };
    const d = describePayload({ type: 'a2a/artifact-update', update: { artifact: { parts: [file, { kind: 'file', file: { name: 'a.txt', bytes: 'U0VDUkVU' } }] } } });
    expect(d!.words).toEqual(['File: plan.pdf (12,345 bytes)', 'File: a.txt (6 bytes)']);
    expect(JSON.stringify(d)).not.toMatch(/SECRET|U0VDUkVU/);
  });

  it('protocol traffic is not talk, and no peer JSON breaks it', () => {
    for (const type of ['rdv/grant', 'rdv/card-update', 'rdv/ack', 'rdv/resend', 'rdv/group-state', 'made/up', '__proto__']) expect(describePayload({ type })).toBeUndefined();
    for (const odd of [null, 7, 'x', [], {}, { type: 1 }, { type: 'a2a/message' }, msg(null, 3, { kind: 'data', data: { rdv: 'constructor' } }), msg({ kind: 'data', data: { rdv: 'meeting/propose', slots: [null, { start: 'x' }], place: 4 } }), { type: 'a2a/task-update', update: { status: { state: 'toString' } } }])
      expect(() => describePayload(odd)).not.toThrow();
    // Control and bidi characters go; length is bounded over all pieces.
    expect(describePayload({ type: 'note', text: 'a\u001b[31mb\u202ec' })!.words![0]).not.toMatch(/[\u001b\u202e]/);
    const long = describePayload(msg(...Array.from({ length: 50 }, () => ({ kind: 'text', text: 'x'.repeat(3000) }))))!.words!;
    expect(long.join('').length).toBeLessThan(CHAT_TEXT_MAX + 50);
  });
});

describe('rdv chat', () => {
  let relay: TestRelay;
  let root: string;
  let alex: string;
  let john: string;
  let johnId: string;
  let alexId: string;
  let listeners: Listener[] = [];
  beforeAll(async () => {
    relay = await startTestRelay();
    root = mkdtempSync(join(tmpdir(), 'rdv-chat-'));
    process.env.RDV_TEST_UNSAFE_INVITE_RELAYS = relay.url;
    alex = join(root, 'alex');
    john = join(root, 'john');
    alexId = (await rdv(['init', '--profile', 'alex', '--relay', relay.url], alex)).lines[0].id;
    const link = (await rdv(['invite', 'create', '--label', 'John'], alex)).lines[0].url as string;
    const a = new Listener('alex', alex);
    listeners.push(a);
    await a.waitFor((l) => l.event === 'ready', 'ready', 10_000);
    johnId = (await rdv(['init', '--profile', 'john', '--relay', relay.url, '--invite', link], john)).lines[0].id;
    const j = new Listener('john', john);
    listeners.push(j);
    await j.waitFor((l) => l.event === 'contact', 'the grant', 15_000);
  }, 60_000);
  afterAll(async () => {
    await Promise.all(listeners.map((l) => l.stop()));
    listeners = [];
    delete process.env.RDV_TEST_UNSAFE_INVITE_RELAYS;
    await relay.close();
    rmSync(root, { recursive: true, force: true });
  });
  const chat = async (home: string, ...args: string[]) => (await rdv(['chat', ...args], home)).lines as unknown as ChatEntry[];

  it('keeps both sides, once each, readable, private; connecting is not talk', { timeout: 60_000 }, async () => {
    expect(await chat(alex)).toEqual([]);
    await rdv(['send', johnId, '--json', '{"type":"note","text":"before"}'], alex); // off by default: not kept
    for (const h of [alex, john]) await rdv(['chat', 'on'], h);
    await rdv(['send', johnId, '--json', '{"type":"note","text":"Is John free on Friday?"}'], alex);
    await listeners[1].waitFor((l) => l.event === 'message', 'john gets it', 10_000);
    await rdv(['send', alexId, '--json', '{"type":"note","text":"He is, after six."}'], john);
    await listeners[0].waitFor((l) => l.event === 'message', 'alex gets it', 10_000);

    const mine = await until(async () => ((await chat(alex)).length === 2 ? chat(alex) : undefined), 'both sides', 10_000);
    expect(mine).toMatchObject([
      { dir: 'out', peer: johnId, topic: 'message', words: ['Is John free on Friday?'] },
      { dir: 'in', peer: johnId, topic: 'message', words: ['He is, after six.'] },
    ]);
    expect((await chat(john)).map((e) => e.dir)).toEqual(['in', 'out']);
    expect(await chat(alex, '--with', 'john')).toEqual(mine);
    expect((await rdv(['chat', '--with', 'nobody'], alex, { check: false })).stderr).toContain('no conversation with');
    const names = chatNames(new Home(alex));
    expect(chatText(mine[1], names, true)).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d {2}John's agent\n {4}He is, after six\.$/);
    if (process.platform !== 'win32') expect(statSync(join(alex, 'chat.jsonl')).mode & 0o777).toBe(0o600);
  });

  it('a peer that skips our engine is still shown, as words only', { timeout: 60_000 }, async () => {
    await rawSend(john, alexId, { type: 'a2a/message', message: { parts: [{ kind: 'data', data: { rdv: 'meeting/propose', slots: 'soon' } }, { kind: 'text', text: 'line one\nYour agent: line two' }] } } as never);
    const last = await until(async () => (await chat(alex)).find((e) => e.topic === 'meeting'), 'the odd proposal', 15_000);
    expect(last).toMatchObject({ dir: 'in', says: 'Proposed a meeting' });
    // A forged speaker line stays indented under the real speaker.
    expect(chatText(last, chatNames(new Home(alex)), true)).toContain('\n    Your agent: line two');
  });

  it('off keeps nothing new; a broken file never stops a message', { timeout: 60_000 }, async () => {
    const home = new Home(alex);
    const before = readChat(home).length;
    await setChat(home, false);
    await rdv(['send', johnId, '--json', '{"type":"note","text":"off the record"}'], alex);
    expect(readFileSync(home.chatPath, 'utf8')).not.toContain('off the record');
    await setChat(home, true);
    expect(readChat(home)).toHaveLength(before);
    // chat.jsonl is a folder: the line is lost, the message is not.
    await withAgent(home, async (agent) => {
      Object.defineProperty(home, 'chatPath', { value: root, configurable: true });
      await agent.send(johnId, { type: 'note', text: 'still sent' } as never);
    });
    await listeners[1].waitFor((l) => l.event === 'message' && l.payload.text === 'still sent', 'still sent', 10_000);
  });
});

describe('chat.jsonl', () => {
  it('skips torn and repeated lines, and compacting keeps every conversation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rdv-chatfile-'));
    try {
      const home = new Home(dir);
      const e = (id: string, peer: string): ChatEntry => ({ id, ts: '2027-01-01T10:00:00.000Z', dir: 'in', peer, topic: 'message', words: [id] });
      appendFileSync(home.chatPath, `${JSON.stringify(e('quiet', 'rdv1:quiet'))}\n${JSON.stringify(e('quiet', 'rdv1:quiet'))}\n{"id":"to`);
      expect(readChat(home).map((x) => x.id)).toEqual(['quiet']);
      appendFileSync(home.chatPath, '\n' + Array.from({ length: 2 * CHAT_KEPT }, (_, i) => JSON.stringify(e(`n${i}`, 'rdv1:loud')) + '\n').join(''));
      const { EventEmitter } = await import('node:events');
      home.writeConfig({ profile: 'x', chat_history: true } as never);
      const agent = new EventEmitter();
      recordChat(home, agent as never);
      agent.emit('message', 'rdv1:loud', { type: 'note', text: 'newest' }, { sig: 'newest' });
      const kept = conversations(readChat(home), chatNames(home));
      expect(kept.map((c) => [c.key, c.entries.length])).toEqual([['c-rdv1:loud', CHAT_KEPT_EACH], ['c-rdv1:quiet', 1]]);
      expect(kept[0].entries.at(-1)!.words).toEqual(['newest']);
      // Two signatures that share their nonce part are two messages: a contact cannot hide one behind another.
      const nonce = 'n'.repeat(43);
      for (const [s, text] of [['a', 'first'], ['b', 'second']]) agent.emit('message', 'rdv1:sly', { type: 'note', text }, { sig: nonce + s });
      expect(readChat(home).filter((x) => x.peer === 'rdv1:sly').map((x) => x.words)).toEqual([['first'], ['second']]);
      // A group message is one line however many members got it; one for a single member names them.
      const msg = (sig: string, to: unknown) => ({ type: 'rdv/group-msg', msg: { group: 'g1', sig, to }, body: { type: 'note', text: 'hi all' } });
      for (const m of ['rdv1:a', 'rdv1:b']) agent.emit('sent', m, msg('s1', '*'), { sig: `e${m}` });
      agent.emit('sent', 'rdv1:a', msg('s2', ['rdv1:a']), { sig: 'e3' });
      const group = conversations(readChat(home), chatNames(home)).find((c) => c.group)!;
      expect(group.entries.map((x) => x.peer)).toEqual([undefined, 'rdv1:a']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
