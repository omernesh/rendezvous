// Messages kept until someone we asked for contact answers (issue #210, NOTES
// 144): only for our own requests and by agent ID, sent once and in order when
// the contact is made, bounded, and dropped when too old.
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REQUEST_URI, TASKS_URI } from '@rendezvous/a2a';
import { Agent, RECEIPTS_EXTENSION } from '@rendezvous/core';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { initHome, withAgent } from '../src/commands.js';
import { Home } from '../src/home.js';
import { handleInbound } from '../src/listen.js';
import { relayTransport } from '../src/transport.js';
import { awaitsAnswer, dropWaiting, keepMessage, nextWaitingDue, sendWaiting, unanswered, WAITING_MS, WAITING_PER_PEER } from '../src/waiting.js';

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
  async function asked(receipts = true) {
    const [alex, john] = ['alex', 'john'].map((who) => new Home(join(root, `${who}${n}`)));
    n++;
    await initHome(alex, { profile: 'alex', relays: [relay.url] });
    if (!receipts) {
      alex.writeConfig({ ...alex.readConfig(), receipts: false });
      await withAgent(alex, (a) => void a.refreshCapabilities(a.card.capabilities.filter((x) => x !== RECEIPTS_EXTENSION), { drop: [RECEIPTS_EXTENSION] }));
    }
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

  it('tells the limiter when a task was sent, not when it arrived (issue #223)', async () => {
    const c = await asked();
    await c.grant();
    await receive(c.john, to(c.johnId));
    await withAgent(c.alex, (a) => void a.book.allowInbound(c.johnId, { tier: 'friend', scope: { may_initiate: true, invoke: { [REQUEST_URI]: { max_frequency: '1/day' } } } }));
    const message = (taskId: string) => ({
      type: 'a2a/message',
      message: {
        kind: 'message', messageId: crypto.randomUUID(), taskId, contextId: crypto.randomUUID(), role: 'agent',
        parts: [{ kind: 'data', data: { rdv: 'task/request', capability: REQUEST_URI } }, { kind: 'text', text: 'please' }], extensions: [TASKS_URI, REQUEST_URI],
      },
    });
    const env = await withAgent(c.john, (a) => a.sendGated(c.peer, message(crypto.randomUUID()) as never));
    const admit = vi.spyOn(Agent.prototype, 'admitTask');
    try {
      await receive(c.alex, [JSON.stringify(env)]);
      expect(admit.mock.calls.map((x) => x[2]?.sent)).toEqual([env.created]);
    } finally {
      admit.mockRestore();
    }
  });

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

  /** Alex answered, and John holds the contact. `receipts: false`: Alex's agent confirms nothing. */
  async function connected(receipts = true) {
    const c = await asked(receipts);
    await c.grant();
    await receive(c.john, to(c.johnId));
    keepMessage(c.john, c.peer, note('one'));
    keepMessage(c.john, c.peer, note('two'));
    return c;
  }
  const down = async (home: Home, now?: Date) =>
    withAgent(home, async (a) => {
      a.transport.sendEnvelope = async () => {
        throw new Error('no relay');
      };
      return sendWaiting(home, a, now);
    });
  const later = (ms: number) => new Date(Date.now() + ms);
  const texts = (home: Home) => home.readInbox().map((m) => m.payload.text);

  it('every relay down, a contact that confirms delivery: tracked, so the usual resend carries it', async () => {
    const c = await connected();
    expect(await down(c.john)).toMatchObject([{ event: 'kept-sent', messages: 2 }]);
    expect(c.john.readWaiting()).toEqual({});
  });

  it('every relay down, a contact without receipts: nothing is lost, and the same envelopes go out later, in order', async () => {
    const c = await connected(false);
    expect(await down(c.john)).toEqual([]);
    const first = c.john.readWaiting()[c.peer];
    expect(first).toMatchObject([{ payload: note('one'), tries: 1, sent_as: expect.any(String) }, { payload: note('two') }]);
    expect(nextWaitingDue(c.john)).toBe(Date.parse(first[0].retry!));
    expect(await withAgent(c.john, (a) => sendWaiting(c.john, a))).toEqual([]); // not due yet
    expect(await down(c.john, later(31_000))).toEqual([]);
    expect(c.john.readWaiting()[c.peer][0]).toMatchObject({ tries: 2, sent_as: first[0].sent_as });
    expect(await withAgent(c.john, (a) => sendWaiting(c.john, a, later(120_000)))).toMatchObject([{ event: 'kept-sent', messages: 2 }]);
    expect(c.john.readWaiting()).toEqual({});
    expect(nextWaitingDue(c.john)).toBeNull();
    await receive(c.alex, to(c.peer));
    expect(texts(c.alex)).toEqual(['one', 'two']);
  });

  it('a crash after it was published: the same envelope again, which the receiver drops', async () => {
    const c = await connected(false);
    const real = c.john.writeWaiting.bind(c.john);
    // The process dies before the file forgets the first message.
    c.john.writeWaiting = (w) => {
      if (w[c.peer]?.length !== 2) throw new Error('crash');
      real(w);
    };
    await expect(withAgent(c.john, (a) => sendWaiting(c.john, a))).rejects.toThrow('crash');
    c.john.writeWaiting = real;
    expect(c.john.readWaiting()[c.peer]).toHaveLength(2);
    expect(nextWaitingDue(c.john)).toBe(0); // at once, when the listener starts
    expect(await withAgent(c.john, (a) => sendWaiting(c.john, a))).toMatchObject([{ event: 'kept-sent', messages: 2 }]);
    await receive(c.alex, to(c.peer));
    expect(texts(c.alex)).toEqual(['one', 'two']);
  });

  it('a crash before the envelope was saved: sent as a new one', async () => {
    const c = await connected(false);
    const w = c.john.readWaiting();
    w[c.peer][0].sent_as = 'x'.repeat(43);
    c.john.writeWaiting(w);
    expect(await withAgent(c.john, (a) => sendWaiting(c.john, a))).toMatchObject([{ event: 'kept-sent', messages: 2 }]);
    await receive(c.alex, to(c.peer));
    expect(texts(c.alex)).toEqual(['one', 'two']);
  });

  it('the sender stops what is not confirmed: it counts once, and is not sent again (NOTES 197)', async () => {
    const c = await connected();
    expect(await down(c.john)).toMatchObject([{ event: 'kept-sent', messages: 2 }]);
    const out = await withAgent(c.john, async (a) => {
      expect(a.stopSending(c.peer)).toBe(0); // still in its first half hour
      for (const p of a.toJSON().delivery![c.peer].pending) p.unconfirmed = true;
      return [a.stopSending(c.peer), a.stopSending(c.peer), a.toJSON().delivery![c.peer].pending.every((p) => p.stopped || p.internal)];
    });
    expect(out).toEqual([2, 0, true]);
  });

  it('no relay for more than 30 days: they are too old, what is written next arrives, and both sides are told (issue #220)', async () => {
    const c = await connected();
    expect(await down(c.john)).toMatchObject([{ event: 'kept-sent', messages: 2 }]); // tracked from here on, like any message
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * 24 * 3600_000 });
    try {
      const has = relay.events.length;
      await withAgent(c.john, (a) => a.send(c.peer, note('three')));
      const fresh = (id: string, from: number) => relay.events.slice(from).map((e) => e.content).filter((x) => JSON.parse(x).to === id);
      await receive(c.alex, fresh(c.peer, has)); // a gap: Alex's agent asks
      const john = await receive(c.john, fresh(c.johnId, has));
      const alex = await receive(c.alex, fresh(c.peer, has));
      expect(texts(c.alex)).toEqual(['three']);
      const lost = alex.filter((e) => e.event === 'message-expired');
      expect(lost).toMatchObject([{ peer: c.johnId, messages: 1 }, { peer: c.johnId, messages: 1 }]);
      const never = john.filter((e) => e.event === 'delivery-expired');
      expect(never).toMatchObject([{ peer: c.peer, seqs: [expect.any(Number), expect.any(Number)] }]);
    } finally {
      vi.useRealTimers();
    }
  });

  for (const how of ['revoke', 'block'] as const) {
    it(`${how} ends every open request to that agent: nothing is kept for it any more, and a late yes does not bring it back`, async () => {
      const c = await asked();
      const card = c.alex.readAgentState().card;
      const second = await withAgent(c.john, (a) => a.requestContact(card, 'again'));
      await c.grant();
      await receive(c.john, to(c.johnId));
      keepMessage(c.john, c.peer, note('one'));
      await withAgent(c.john, async (a) => {
        if (how === 'revoke') await a.revoke(c.peer);
        else a.book.block(c.peer);
        expect(awaitsAnswer(a, c.peer)).toBe(false);
        expect(Object.values(a.book.state.outstanding).filter((o) => o.to === c.peer)).toEqual([]);
        // The safety net, for an end nobody typed (abuse): reported, never silent.
        expect(await sendWaiting(c.john, a)).toMatchObject([{ event: 'kept-dropped', reason: 'ended', messages: 1 }]);
      });
      expect(c.john.readWaiting()).toEqual({});
      await withAgent(c.alex, (a) => (a.book.state.pending[second.id] ? a.grant(second.id) : undefined));
      await receive(c.john, to(c.johnId));
      await withAgent(c.john, async (a) => expect(a.book.contact(c.peer)).toBeUndefined());
    });
  }

  it('shows everyone something is kept for, however many', () => {
    const outstanding = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`r${i}`, { to_hint: '', binding: 'claimed', to: `rdv1:${i}`, sent: new Date(1e12 + i * 1000).toISOString() }]));
    const home = { readWaiting: () => Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`rdv1:${i}`, [{ id: 'x', payload: note('x'), kept: '' }]])) } as unknown as Home;
    const all = unanswered(home, { outstanding, contacts: {}, blocked: [] } as never);
    expect(all.filter((x) => x.kept)).toHaveLength(12);
    expect(all).toHaveLength(22);
  });
});
