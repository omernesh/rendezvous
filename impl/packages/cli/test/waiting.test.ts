// Messages kept until someone we asked for contact answers (issue #210, NOTES
// 144): only for our own requests and by agent ID, sent once and in order when
// the contact is made, bounded, and dropped when too old.
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initHome, withAgent } from '../src/commands.js';
import { Home } from '../src/home.js';
import { handleInbound } from '../src/listen.js';
import { relayTransport } from '../src/transport.js';
import { awaitsAnswer, dropWaiting, keepMessage, sendWaiting, unanswered, WAITING_MS, WAITING_PER_PEER } from '../src/waiting.js';

const note = (text: string) => ({ type: 'note', text });

describe('messages kept until the other side answers', () => {
  let relay: TestRelay;
  let root: string;
  let n = 0;
  beforeAll(async () => {
    relay = await startTestRelay();
    root = mkdtempSync(join(tmpdir(), 'rdv-waiting-'));
  });
  afterAll(async () => {
    await relay.close();
    rmSync(root, { recursive: true, force: true });
  });

  /** John asked Alex by card; Alex has not answered. */
  async function asked() {
    const [alex, john] = ['alex', 'john'].map((who) => new Home(join(root, `${who}${n}`)));
    n++;
    await initHome(alex, { profile: 'alex', relays: [relay.url] });
    await initHome(john, { profile: 'john', relays: [relay.url] });
    const card = alex.readAgentState().card;
    const req = await withAgent(john, (a) => a.requestContact(card, 'hi'));
    /** Alex's agent hears the request and grants it. */
    const grant = async () => {
      const env = relay.events.map((e) => e.content).filter((c) => c.includes(card.id));
      await receive(alex, env);
      await withAgent(alex, (a) => a.grant(req.id));
    };
    return { alex, john, peer: card.id, johnId: john.readAgentState().card.id, grant };
  }
  /** Feed stored envelopes to a home as its listener would. */
  async function receive(home: Home, contents: string[]) {
    const real = relayTransport(await withAgent(home, async (a) => a.key), [relay.url], home, []);
    const events: Awaited<ReturnType<typeof handleInbound>> = [];
    try {
      for (const c of contents) events.push(...(await handleInbound(home, real, (t) => t.feedEnvelope(JSON.parse(c)), {}, false)));
    } finally {
      real.close();
    }
    return events.map((e) => e.obj);
  }
  const to = (id: string) => relay.events.map((e) => e.content).filter((c) => JSON.parse(c).to === id);

  it('keeps for an agent we asked, sends in order when it answers, and only once', async () => {
    const c = await asked();
    await withAgent(c.john, async (a) => {
      expect(awaitsAnswer(a, c.peer)).toBe(true);
      expect(keepMessage(c.john, c.peer, note('one'))).toBe(1);
      expect(keepMessage(c.john, c.peer, note('two'))).toBe(2);
      expect(await sendWaiting(c.john, a)).toEqual([]); // no answer: nothing leaves
      expect(unanswered(c.john, a.book.state)).toMatchObject([{ peer: c.peer, kept: 2 }]);
    });
    expect(statSync(c.john.waitingPath).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600);
    await c.grant();
    const events = await receive(c.john, to(c.johnId));
    expect(events.map((e) => e.event)).toContain('contact');
    expect(events.filter((e) => e.event === 'kept-sent')).toMatchObject([{ peer: c.peer, messages: 2 }]);
    expect(c.john.readWaiting()).toEqual({});
    await withAgent(c.john, async (a) => {
      expect(await sendWaiting(c.john, a)).toEqual([]);
      expect(awaitsAnswer(a, c.peer)).toBe(false);
      expect(unanswered(c.john, a.book.state)).toEqual([]);
    });
    await receive(c.alex, to(c.peer));
    expect(c.alex.readInbox().map((m) => m.payload.text)).toEqual(['one', 'two']);
  });

  it('a stranger, a blocked agent and an address have nobody to keep for; the owner can drop what is kept', async () => {
    const c = await asked();
    await withAgent(c.john, async (a) => {
      expect(awaitsAnswer(a, a.id)).toBe(false);
      await a.requestContact('alex@example.com', 'hi');
      expect(unanswered(c.john, a.book.state)).toHaveLength(1);
      keepMessage(c.john, c.peer, note('one'));
      expect(dropWaiting(c.john, c.peer)).toBe(1);
      expect(dropWaiting(c.john, c.peer)).toBe(0);
      a.book.block(c.peer);
      expect(awaitsAnswer(a, c.peer)).toBe(false);
      expect(unanswered(c.john, a.book.state)).toEqual([]);
    });
  });

  it('is bounded, and drops what is too old', async () => {
    const c = await asked();
    for (let i = 0; i < WAITING_PER_PEER; i++) keepMessage(c.john, c.peer, note(String(i)));
    expect(() => keepMessage(c.john, c.peer, note('more'))).toThrow(/the most until it answers/);
    expect(() => keepMessage(c.john, c.johnId, note('x'.repeat(9000)))).toThrow(/too long/);
    await withAgent(c.john, async (a) => {
      expect(await sendWaiting(c.john, a, new Date(Date.now() + WAITING_MS + 1000))).toMatchObject([{ event: 'kept-dropped', reason: 'expired', messages: WAITING_PER_PEER }]);
    });
    expect(c.john.readWaiting()).toEqual({});
  });

  it('a message has left the file before it is published, so it is not sent twice', async () => {
    const c = await asked();
    await c.grant();
    await receive(c.john, to(c.johnId));
    keepMessage(c.john, c.peer, note('one'));
    await withAgent(c.john, async (a) => {
      a.transport.sendEnvelope = async () => {
        expect(c.john.readWaiting()).toEqual({});
        expect(JSON.stringify(c.john.readAgentState().outbox)).toContain(c.peer);
        throw new Error('no relay');
      };
      // Tracked (Alex's agent confirms): the usual resend carries it.
      expect(await sendWaiting(c.john, a)).toMatchObject([{ event: 'kept-sent', messages: 1 }]);
    });
  });
});
