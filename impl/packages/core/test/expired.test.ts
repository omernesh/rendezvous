// A message that expires on its way must not hold back what comes after it
// (issue #220, NOTES 147). Two agents on a pipe without a relay, and a clock
// the test moves.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent, type AgentEvents, type Envelope, generateKey, openEnvelope, RECEIPTS_EXTENSION, sealEnvelope, type Transport } from '../src/index.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Nothing is delivered any more after 30 days (issue #293, NOTES 197). */
const TOO_LATE = 31 * DAY;
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** Who is on, and what reaches whom; an agent that is off never gets what was sent meanwhile. */
class Pipe {
  on = new Map<string, (e: unknown) => void>();
  off = new Set<string>();
  sent: Envelope[] = [];
  /** What never arrives. */
  loses: (e: Envelope) => boolean = () => false;
  /** Agents without a relay connection. */
  cut = new Set<string>();
  /** What a relay stored for someone who was off, when a test keeps it. */
  stored: Envelope[] | null = null;
  transport(id = () => ''): Transport {
    return {
      sendEnvelope: async (e: Envelope) => {
        this.sent.push(e);
        if (this.loses(e)) return;
        if (this.off.has(e.to)) this.stored?.push(structuredClone(e));
        else this.on.get(e.to)?.(structuredClone(e));
      },
      onEnvelopes: (me: string, handler: (e: unknown) => void) => {
        this.on.set(me, handler);
        return () => {};
      },
      connected: () => !this.cut.has(id()),
      publishTopic: async () => {},
      onTopics: () => () => {},
      fetchTopic: async () => [],
      close: () => {},
    } as unknown as Transport;
  }
}

const settle = () => new Promise((r) => setTimeout(r, 40));

interface Side {
  agent: Agent;
  notes: string[];
  lost: AgentEvents['message-expired'][0][];
  never: number[];
  confirmed: number[];
}

function listen(agent: Agent): Side {
  const s: Side = { agent, notes: [], lost: [], never: [], confirmed: [] };
  agent.receiptTiming = { ackDelayMs: 0, ackMinIntervalMs: 0, ackJitterMs: 0, retryAfterMs: 60_000, maxRetries: 4 };
  agent.on('message', (_, p) => s.notes.push(String(p.text)));
  agent.on('message-expired', (e) => s.lost.push(e));
  agent.on('delivery-expired', (e) => s.never.push(...e.seqs));
  agent.on('delivery-confirmed', (e) => s.confirmed.push(...e.seqs));
  agent.on('error', (e) => {
    throw e;
  });
  agent.start({ deliveryTimer: false });
  return s;
}

function make(pipe: Pipe): Side {
  return listen(Agent.create((key) => pipe.transport(() => key.id), { rendezvous: [{ type: 'nostr', relay: 'wss://relay.example', pref: 1 }], capabilities: ['rdv/v1', RECEIPTS_EXTENSION] }));
}

const restart = (pipe: Pipe, s: Side, edit?: (state: ReturnType<Agent['toJSON']>) => void): Side => {
  const state = JSON.parse(JSON.stringify(s.agent.toJSON()));
  edit?.(state);
  return listen(Agent.fromJSON(state, (key) => pipe.transport(() => key.id)));
};

async function connected(pipe: Pipe): Promise<{ alex: Side; john: Side }> {
  const [alex, john] = [make(pipe), make(pipe)];
  await alex.agent.requestContact(john.agent.card, 'hi', { label: 'John' });
  await settle();
  await john.agent.grant(Object.keys(john.agent.book.state.pending)[0], { tier: 'friend', label: 'Alex' });
  await settle();
  await ticks(alex, john);
  expect(alex.agent.deliveryStatus(john.agent.id).waiting + john.agent.deliveryStatus(alex.agent.id).waiting).toBe(0);
  return { alex, john };
}

async function ticks(...sides: Side[]): Promise<void> {
  for (let i = 0; i < 3; i++) {
    later(1000);
    for (const s of sides) await s.agent.deliveryTick();
    await settle();
  }
}

const note = (from: Side, to: Side, text: string) => from.agent.send(to.agent.id, { type: 'note', text });

beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-01T10:00:00Z') }));
afterEach(() => void vi.useRealTimers());

describe('a message that expired on its way (issue #220)', () => {
  it('what comes after it arrives, and both sides hear that one is lost', async () => {
    const pipe = new Pipe();
    const { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    const gone = await note(alex, john, 'friday');
    later(TOO_LATE);
    pipe.off.clear();
    for (const text of ['one', 'two', 'three']) await note(alex, john, text);
    await settle();
    await ticks(alex, john);
    expect(john.notes).toEqual(['one', 'two', 'three']);
    expect(john.lost).toEqual([{ peer: alex.agent.id, messages: 1, what: 'message', sent: gone.created }]);
    expect(alex.never).toEqual([gone.seq]);
    // A receipt covers the lost one's place in the chain, and never says that it was delivered.
    expect(alex.agent.deliveryOf(john.agent.id, gone.seq)).toBe('expired');
    expect(alex.confirmed).not.toContain(gone.seq);
    expect(alex.agent.deliveryOf(john.agent.id, gone.seq + 3)).toBe('delivered');
    expect(alex.agent.deliveryStatus(john.agent.id)).toMatchObject({ waiting: 0, not_confirmed: 0 });
    // The other direction was never touched.
    await note(john, alex, 'back');
    await settle();
    expect(alex.notes).toEqual(['back']);
  });

  it('a reconnect alone tells both sides, without a later message', async () => {
    const pipe = new Pipe();
    const { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    const a = await note(alex, john, 'a');
    const b = await note(alex, john, 'b');
    later(TOO_LATE);
    pipe.off.clear();
    const resent: unknown[] = [];
    alex.agent.on('delivery-resent', (e) => resent.push(e));
    await alex.agent.resendUnconfirmed();
    await settle();
    await ticks(john, alex);
    expect(john.notes).toEqual([]);
    expect(john.lost).toHaveLength(2);
    expect(alex.never).toEqual([a.seq, b.seq]);
    expect(alex.confirmed).toEqual([]);
    expect(resent).toEqual([]); // nobody is told it "was sent again"
  });

  it('a pair stuck by an older version goes on when only the receiver is updated', async () => {
    const pipe = new Pipe();
    let { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    await note(alex, john, 'friday');
    later(TOO_LATE);
    // What the older version left behind: a message that waits for the gap, saved without a mark, expired itself by now.
    const waiting = await note(alex, john, 'monday');
    later(50 * HOUR);
    john = restart(pipe, john, (s) => void (s.buffer = { [alex.agent.id]: [waiting] }));
    pipe.off.clear();
    await note(alex, john, 'wednesday');
    await settle();
    expect(john.notes).toEqual(['monday', 'wednesday']);
    expect(john.lost).toHaveLength(1);
  });

  it('a message that came in time and only waited is delivered, and never reported as lost', async () => {
    const pipe = new Pipe();
    let { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    const gone = await note(alex, john, 'missed');
    pipe.off.clear();
    pipe.off.add(alex.agent.id); // Alex goes off right after this one: John's request for the gap reaches nobody
    const waited = await note(alex, john, 'waits');
    await settle();
    expect(john.notes).toEqual([]);
    later(TOO_LATE);
    john = restart(pipe, john);
    pipe.off.clear();
    await note(alex, john, 'now');
    await settle();
    await ticks(alex, john);
    expect(john.notes).toEqual(['waits', 'now']);
    expect(alex.never).toEqual([gone.seq]);
    expect(alex.agent.deliveryOf(john.agent.id, waited.seq)).toBe('delivered');
  });

  it('both directions stuck: the requests for what is missing do not wait for each other', async () => {
    const pipe = new Pipe();
    const { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id).add(alex.agent.id);
    await note(alex, john, 'lost a');
    await note(john, alex, 'lost j');
    later(TOO_LATE);
    pipe.off.clear();
    await note(alex, john, 'from alex');
    await settle();
    await note(john, alex, 'from john');
    await settle();
    await ticks(alex, john);
    expect(john.notes).toEqual(['from alex']);
    expect(alex.notes).toEqual(['from john']);
    expect([alex.never.length, john.never.length]).toEqual([1, 1]);
  });

  it('a yes to our request still counts when it comes late', async () => {
    const pipe = new Pipe();
    const [alex, john] = [make(pipe), make(pipe)];
    await alex.agent.requestContact(john.agent.card, 'hi', { label: 'John' });
    await settle();
    pipe.off.add(alex.agent.id);
    await john.agent.grant(Object.keys(john.agent.book.state.pending)[0], { tier: 'friend', label: 'Alex' });
    later(60 * HOUR);
    pipe.off.clear();
    await note(john, alex, 'hello');
    await settle();
    expect(alex.agent.book.contact(john.agent.id)?.label).toBe('John');
    expect(alex.notes).toEqual(['hello']);
    expect(alex.lost).toEqual([]);
  });

  it('a gap nobody can fill is given up once everything in it must have expired', async () => {
    const pipe = new Pipe();
    let { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    for (let i = 0; i < 3; i++) await note(alex, john, `gone ${i}`);
    alex = restart(pipe, alex, (s) => void (s.outbox = {})); // its outbox does not reach back that far any more
    pipe.off.clear();
    await note(alex, john, 'waits');
    await settle();
    later(6 * 24 * HOUR);
    await note(alex, john, 'day 6');
    await settle();
    expect(john.notes).toEqual([]);
    later(25 * HOUR);
    await note(alex, john, 'day 7');
    await settle();
    expect(john.notes).toEqual(['waits', 'day 6', 'day 7']);
    expect(john.lost).toEqual([{ peer: alex.agent.id, messages: 3, what: null, sent: null }]);
  });

  it('two gaps nobody can fill do not make the sides ask each other for ever', async () => {
    const pipe = new Pipe();
    let { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id).add(alex.agent.id);
    await note(alex, john, 'gone');
    await note(john, alex, 'gone');
    alex = restart(pipe, alex, (s) => void (s.outbox = {}));
    john = restart(pipe, john, (s) => void (s.outbox = {}));
    pipe.off.clear();
    const before = pipe.sent.length;
    await note(alex, john, 'hello');
    await settle();
    await settle();
    expect(pipe.sent.length - before).toBeLessThan(12);
  });

  it('many messages behind a gap do not ask more often than the other side answers', async () => {
    const pipe = new Pipe();
    let { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    await note(alex, john, 'gone');
    alex = restart(pipe, alex, (s) => void (s.outbox = {}));
    pipe.off.clear();
    const before = pipe.sent.filter((e) => e.from === john.agent.id).length;
    // As with an older version, which does not say that the message is gone (NOTES 149).
    pipe.loses = (e) => {
      const o = e.to === john.agent.id && openEnvelope(john.agent.key, e);
      return !!o && o.ok && 'gone_to' in o.payload;
    };
    for (let i = 0; i < 30; i++) await note(alex, john, String(i));
    await settle();
    expect(pipe.sent.filter((e) => e.from === john.agent.id).length - before).toBeLessThanOrEqual(10);
  });

  it('says what was lost: a task, a file, a group message; and nothing about the agents\' own housekeeping', async () => {
    const pipe = new Pipe();
    const { alex, john } = await connected(pipe);
    const never: string[] = [];
    alex.agent.on('delivery-expired', (e) => never.push(`${e.seqs.length} ${e.what}`));
    const c = alex.agent.toJSON().channels[john.agent.id];
    pipe.off.add(john.agent.id);
    const deliver = (type: string) => (alex.agent as unknown as { deliverTo(p: string, x: object): Promise<unknown> }).deliverTo(john.agent.id, { type });
    expect(c.outSeq).toBeGreaterThan(0);
    for (const t of ['a2a/message', 'a2a/task-update', 'rdv/transfer', 'rdv/group-msg', 'rdv/group-members', 'rdv/resend']) await deliver(t);
    later(TOO_LATE);
    pipe.off.clear();
    await note(alex, john, 'now');
    await settle();
    expect(john.lost.map((l) => l.what)).toEqual(['task', 'task', 'file', 'group-message', 'group-change']);
    expect(never).toEqual(['2 task', '1 file', '1 group-message', '1 group-change']);
    expect(john.notes).toEqual(['now']);
  });

  it('an old envelope published again changes nothing: not a stranger, not a fork, not a chain already past it', async () => {
    const pipe = new Pipe();
    const { alex, john } = await connected(pipe);
    const old = await note(alex, john, 'read');
    await settle();
    const seq = john.agent.toJSON().channels[alex.agent.id].inSeq;
    const at = new Date();
    const stranger = sealEnvelope(generateKey(), john.agent.id, { type: 'note', text: 'x' }, { seq: 1, prev: null });
    const forked = sealEnvelope(alex.agent.key, john.agent.id, { type: 'note', text: 'x' }, { seq: seq + 1, prev: 'f'.repeat(64), now: at });
    later(8 * DAY);
    for (const e of [old, stranger, forked]) pipe.on.get(john.agent.id)?.(e);
    await settle();
    const c = john.agent.toJSON().channels;
    expect(c[alex.agent.id]).toMatchObject({ inSeq: seq });
    expect(c[alex.agent.id].refused).toBeUndefined();
    expect(Object.keys(c)).toEqual([alex.agent.id]);
    expect([john.notes, john.lost]).toEqual([['read'], []]);
    expect(openEnvelope(john.agent.key, old)).toEqual({ ok: false, reason: 'expired' });
  });
});

describe('a revoke ends what its sender asked before', () => {
  it('a revoke that expired on its way still ends the contact when the one who revoked asks again', async () => {
    const pipe = new Pipe();
    const { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    await alex.agent.revoke(john.agent.id);
    later(49 * HOUR);
    pipe.off.clear();
    await alex.agent.requestContact(john.agent.card, 'again');
    await settle();
    expect(john.agent.book.contact(alex.agent.id)).toBeUndefined();
    expect(Object.values(john.agent.book.state.pending).map((p) => p.request.greeting)).toEqual(['again']);
    // Nothing is a contact before John's human says yes.
    expect(alex.agent.book.contact(john.agent.id)).toBeUndefined();
    await john.agent.grant(Object.keys(john.agent.book.state.pending)[0], { tier: 'friend' });
    await settle();
    await note(alex, john, 'friends again');
    await settle();
    expect(john.notes).toEqual(['friends again']);
  });

  it('somebody we revoked and ask again gets the revoke and the new request, not what we wrote before', async () => {
    const pipe = new Pipe();
    const { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    const secret = await note(alex, john, 'written before');
    const revokeAt = alex.agent.toJSON().channels[john.agent.id].outSeq + 1;
    await alex.agent.revoke(john.agent.id);
    later(HOUR);
    await alex.agent.requestContact(john.agent.card, 'again');
    pipe.off.clear();
    const before = pipe.sent.length;
    const c = john.agent.toJSON().channels[alex.agent.id];
    const ask = (d: number) => pipe.on.get(alex.agent.id)?.(sealEnvelope(john.agent.key, alex.agent.id, { type: 'rdv/resend', from_seq: 1, to_seq: 99 } as never, { seq: c.outSeq + d, prev: c.outPrev }));
    ask(1);
    await settle();
    const seqs = pipe.sent.slice(before).filter((e) => e.from === alex.agent.id && e.seq > 0).map((e) => e.seq);
    expect(seqs).toContain(revokeAt);
    expect(seqs).toContain(revokeAt + 1);
    expect(seqs).not.toContain(secret.seq);
  });

  it('a home revoked by an older version keeps its old messages to itself as well', async () => {
    const pipe = new Pipe();
    let { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    const secret = await note(alex, john, 'written before');
    await alex.agent.revoke(john.agent.id);
    alex = restart(pipe, alex, (s) => {
      delete s.channels[john.agent.id].outFloor;
    });
    later(HOUR);
    pipe.off.clear();
    await alex.agent.requestContact(john.agent.card, 'again');
    await settle();
    expect(pipe.sent.filter((e) => e.seq === secret.seq && e.from === alex.agent.id)).toHaveLength(1);
  });

  it('after our restore, somebody we ask again still gets the revoke', async () => {
    const pipe = new Pipe();
    let { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    await alex.agent.revoke(john.agent.id);
    await alex.agent.requestContact(john.agent.card, 'again');
    alex = restart(pipe, alex, (s) => {
      s.channels[john.agent.id].restoreNotice = 'gone from the outbox';
      s.restored = { at: new Date().toISOString(), backup_created: new Date().toISOString() };
    });
    pipe.off.clear();
    const before = pipe.sent.length;
    const c = john.agent.toJSON().channels[alex.agent.id];
    pipe.on.get(alex.agent.id)?.(sealEnvelope(john.agent.key, alex.agent.id, { type: 'rdv/resend', from_seq: c.inSeq + 1, to_seq: 99 } as never, { seq: c.outSeq + 1, prev: c.outPrev }));
    await settle();
    const got = pipe.sent.slice(before).flatMap((e) => {
      const o = e.from === alex.agent.id && e.seq > 0 ? openEnvelope(john.agent.key, e) : null;
      return o?.ok ? [o.payload.type] : [];
    });
    expect(got).toEqual(expect.arrayContaining(['rdv/restored', 'rdv/revoke']));
    expect(john.agent.book.contact(alex.agent.id)).toBeUndefined();
  });

  it('somebody we revoked and did not ask again gets nothing resent', async () => {
    const pipe = new Pipe();
    const { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    await alex.agent.revoke(john.agent.id);
    pipe.off.clear();
    const before = pipe.sent.filter((e) => e.from === alex.agent.id).length;
    await john.agent.sendGated(alex.agent.id, { type: 'note', text: 'x' });
    const c = john.agent.toJSON().channels[alex.agent.id];
    const ask = sealEnvelope(john.agent.key, alex.agent.id, { type: 'rdv/resend', from_seq: 1, to_seq: 99 } as never, { seq: c.outSeq + 1, prev: c.outPrev });
    pipe.on.get(alex.agent.id)?.(ask);
    await settle();
    expect(pipe.sent.filter((e) => e.from === alex.agent.id)).toHaveLength(before);
  });

  it('a leftover request goes with it, so a later one is not refused as "already a contact"', async () => {
    const pipe = new Pipe();
    const [alex, john] = [make(pipe), make(pipe)];
    await alex.agent.requestContact(john.agent.card, 'one');
    later(1000);
    await alex.agent.requestContact(john.agent.card, 'two');
    await settle();
    const [first] = Object.keys(john.agent.book.state.pending);
    await john.agent.grant(first, { tier: 'friend' });
    await settle();
    later(1000);
    await alex.agent.revoke(john.agent.id);
    await settle();
    expect(Object.keys(john.agent.book.state.pending)).toEqual([]);
    later(1000);
    await alex.agent.requestContact(john.agent.card, 'three');
    await settle();
    expect(Object.values(john.agent.book.state.pending).map((p) => p.request.greeting)).toEqual(['three']);
  });
});

describe('the sender says that a message is gone (SPEC §7, NOTES 149)', { timeout: 30_000 }, () => {
  const MIN = 60_000;
  /** Time passes on a computer that is awake: the agents look every 20 seconds. */
  const awake = async (ms: number, ...sides: Side[]) => {
    for (let t = 0; t < ms; t += 20_000) {
      later(20_000);
      for (const s of sides) await s.agent.deliveryTick();
      await settle1();
    }
  };
  const settle1 = () => new Promise((r) => setTimeout(r, 5));
  /** Over its `max_frequency` a grant ends (§5.3): not what these tests are about. */
  const chatty = (...sides: Side[]) => {
    for (const s of sides) for (const c of Object.values(s.agent.book.state.contacts)) if (c.inboundScope) c.inboundScope.max_frequency = '9999/day';
  };
  const by = (pipe: Pipe, s: Side) => pipe.sent.filter((e) => e.from === s.agent.id).length;
  const forgets = (s: ReturnType<Agent['toJSON']>) => void (s.outbox = {});
  const waits = (s: Side, from: Side) => s.agent.toJSON().channels[from.agent.id]?.inGone;
  const sealedNext = (from: Side, to: Side, payload: object) => {
    const c = from.agent.toJSON().channels[to.agent.id];
    return sealEnvelope(from.agent.key, to.agent.id, payload as never, { seq: c.outSeq + 1, prev: c.outPrev });
  };

  /** John misses `n` messages that Alex no longer holds, and has one that came after. */
  async function stuck(n = 1) {
    const pipe = new Pipe();
    let { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    for (let i = 0; i < n; i++) await note(alex, john, `gone ${i}`);
    alex = restart(pipe, alex, forgets);
    pipe.off.clear();
    await note(alex, john, 'after');
    await settle();
    return { pipe, alex, john };
  }

  it('the gap is given up after ten minutes, not after seven days, and nobody hears "delivered"', async () => {
    const { alex, john } = await stuck(2);
    expect(john.notes).toEqual([]);
    await awake(9.5 * MIN, john, alex);
    expect(john.notes).toEqual([]);
    await awake(1 * MIN, john, alex);
    await ticks(john, alex);
    expect(john.notes).toEqual(['after']);
    expect(john.lost).toMatchObject([{ messages: 2, what: null }]);
    expect(alex.never).toHaveLength(2);
    expect(alex.confirmed).toEqual([]);
    expect(waits(john, alex)).toBeUndefined();
    await note(alex, john, 'more');
    await settle();
    expect(john.notes).toEqual(['after', 'more']);
  });

  it('a pair stuck in both directions goes on, and the two do not keep answering each other', async () => {
    const pipe = new Pipe();
    let { alex, john } = await connected(pipe);
    for (const s of [alex, john]) pipe.off.add(s.agent.id);
    await note(alex, john, 'gone a');
    await note(john, alex, 'gone b');
    [alex, john] = [restart(pipe, alex, forgets), restart(pipe, john, forgets)];
    pipe.off.clear();
    const before = pipe.sent.length;
    await note(alex, john, 'to john');
    await note(john, alex, 'to alex');
    await settle();
    await awake(11 * MIN, alex, john);
    await ticks(alex, john);
    expect([john.notes, alex.notes]).toEqual([['to john'], ['to alex']]);
    expect(pipe.sent.length - before).toBeLessThan(40);
    const calm = pipe.sent.length;
    await awake(5 * MIN, alex, john);
    expect(pipe.sent.length).toBe(calm);
    await note(alex, john, 'x');
    await note(john, alex, 'y');
    await settle();
    expect([john.notes, alex.notes]).toEqual([['to john', 'x'], ['to alex', 'y']]);
  });

  it('what a relay hands over in those ten minutes is not lost', async () => {
    const pipe = new Pipe();
    pipe.stored = [];
    const { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    const all = Array.from({ length: 100 }, (_, i) => String(i));
    for (const t of all) await note(alex, john, t);
    pipe.off.clear();
    // Relays hand over the newest first.
    const stored = pipe.stored.splice(0).reverse();
    for (const e of stored.slice(0, 10)) pipe.on.get(john.agent.id)?.(e);
    await settle();
    expect(waits(john, alex)).toBeDefined();
    await awake(5 * MIN, john, alex);
    for (const e of stored.slice(10)) pipe.on.get(john.agent.id)?.(e);
    await settle();
    await awake(12 * MIN, john, alex);
    expect(john.notes).toEqual(all);
    expect(john.lost).toEqual([]);
    expect(waits(john, alex)).toBeUndefined();
  });

  it('a burst the relays lost as well: the rest arrives in order', async () => {
    const pipe = new Pipe();
    const { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    for (let i = 0; i < 100; i++) await note(alex, john, String(i));
    pipe.off.clear();
    await note(alex, john, '100');
    await settle();
    await awake(12 * MIN, john, alex);
    // Alex held 64: the last of them is '100'.
    expect(john.notes).toEqual(Array.from({ length: 64 }, (_, i) => String(i + 37)));
    expect(john.lost).toMatchObject([{ messages: 37, what: null }]);
  });

  it('off with the first of 121 messages lost: the 120 others arrive', async () => {
    const pipe = new Pipe();
    pipe.stored = [];
    const { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    chatty(john);
    for (let i = 0; i < 121; i++) await note(alex, john, String(i));
    later(HOUR);
    pipe.off.clear();
    for (const e of pipe.stored.slice(1).reverse()) pipe.on.get(john.agent.id)?.(e);
    await settle();
    await awake(12 * MIN, john, alex);
    await settle();
    expect(john.notes).toEqual(Array.from({ length: 120 }, (_, i) => String(i + 1)));
    expect(john.lost).toMatchObject([{ messages: 1 }]);
  });

  it('a pair that an older version left stuck both ways, with full buffers and long outboxes, goes on once both are updated', async () => {
    const pipe = new Pipe();
    let { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    pipe.off.add(alex.agent.id);
    chatty(alex, john);
    for (const [from, to] of [[alex, john], [john, alex]]) for (let i = 0; i < 200; i++) await note(from, to, String(i));
    // The older version kept the first 64 that came behind the gap.
    const kept = (from: Side, to: Side) => pipe.sent.filter((e) => e.from === from.agent.id && e.to === to.agent.id && e.seq > 0).filter((e) => e.seq >= 4 && e.seq < 68);
    const [a, j] = [kept(alex, john), kept(john, alex)];
    [alex, john] = [restart(pipe, alex, (s) => void (s.buffer = { [john.agent.id]: j })), restart(pipe, john, (s) => void (s.buffer = { [alex.agent.id]: a }))];
    pipe.off.clear();
    for (let i = 0; i < 9; i++) {
      await note(alex, john, `a${i}`);
      await note(john, alex, `j${i}`);
      await settle();
      await awake(5 * MIN, alex, john);
    }
    for (const [s, k] of [[alex, 'j'], [john, 'a']] as const) {
      expect(s.notes.slice(-9)).toEqual(Array.from({ length: 9 }, (_, i) => `${k}${i}`));
      expect(s.agent.toJSON().buffer).toEqual({});
      // What waited in the buffer is shown, and what is shown is in order.
      const old = s.notes.filter((t) => /^[0-9]/.test(t)).map(Number);
      expect(old.length).toBeGreaterThan(64);
      expect(old).toEqual([...old].sort((x, y) => x - y));
    }
  });

  it('a sender whose clock stepped back does not block what follows the gap', async () => {
    const { pipe, alex, john } = await stuck();
    later(-5000);
    await note(alex, john, 'five seconds earlier');
    await settle();
    await awake(12 * MIN, john, alex);
    await note(alex, john, 'fine');
    await settle();
    expect(john.notes).toEqual(['after', 'five seconds earlier', 'fine']);
    expect(john.agent.toJSON().channels[alex.agent.id].refused).toBeUndefined();
    expect(pipe.off.size).toBe(0);
  });

  it('the same after seven days', async () => {
    const pipe = new Pipe();
    let { alex, john } = await connected(pipe);
    pipe.loses = (e) => {
      const o = e.to === john.agent.id && openEnvelope(john.agent.key, e);
      return !!o && o.ok && 'gone_to' in o.payload;
    };
    pipe.off.add(john.agent.id);
    await note(alex, john, 'gone');
    alex = restart(pipe, alex, forgets);
    pipe.off.clear();
    await note(alex, john, 'one');
    later(-5000);
    await note(alex, john, 'two');
    await settle();
    later(7 * 24 * HOUR + MIN);
    await note(alex, john, 'three');
    await settle();
    expect(john.notes).toEqual(['one', 'two', 'three']);
  });

  it('time without a relay connection does not count, and a restart keeps what was counted', async () => {
    const s = await stuck();
    let { john } = s;
    await awake(6 * MIN, john);
    s.pipe.cut.add(john.agent.id);
    await awake(60 * MIN, john);
    expect(john.notes).toEqual([]);
    john = restart(s.pipe, john);
    s.pipe.cut.clear();
    await awake(3 * MIN, john);
    expect(john.notes).toEqual([]);
    await awake(2 * MIN, john);
    expect(john.notes).toEqual(['after']);
  });

  it('a computer that sleeps through the end does not give up when it wakes', async () => {
    const { alex, john } = await stuck();
    await awake(9 * MIN + 40_000, john);
    later(3 * HOUR);
    await john.agent.deliveryTick();
    await settle();
    expect(john.notes).toEqual([]);
    expect(waits(john, alex)!.left).toBe(2 * MIN);
    await awake(1.5 * MIN, john);
    expect(john.notes).toEqual([]);
    await awake(1 * MIN, john);
    expect(john.notes).toEqual(['after']);
  });

  it('asleep in the middle, and the relay has it after all: it arrives', async () => {
    const pipe = new Pipe();
    pipe.stored = [];
    let { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    await note(alex, john, 'late');
    alex = restart(pipe, alex, forgets);
    pipe.off.clear();
    await note(alex, john, 'after');
    await settle();
    await awake(5 * MIN, john);
    later(8 * HOUR);
    await john.agent.deliveryTick();
    pipe.on.get(john.agent.id)?.(pipe.stored[0]);
    await settle();
    expect(john.notes).toEqual(['late', 'after']);
    expect(john.lost).toEqual([]);
  });

  it('the notice arrives twice, or is said again: nothing changes, and nothing is answered', async () => {
    const { pipe, alex, john } = await stuck();
    await awake(6 * MIN, john);
    const { left } = waits(john, alex)!;
    const notice = pipe.sent.filter((e) => e.from === alex.agent.id).find((e) => {
      const o = openEnvelope(john.agent.key, e, new Date(), { allowExpired: true });
      return o.ok && 'gone_to' in o.payload;
    })!;
    const before = by(pipe, john);
    pipe.on.get(john.agent.id)?.(structuredClone(notice));
    const o = openEnvelope(john.agent.key, notice);
    if (o.ok) pipe.on.get(john.agent.id)?.(sealedNext(alex, john, o.payload));
    await settle();
    expect(waits(john, alex)!.left).toBe(left);
    expect(by(pipe, john)).toBe(before);
  });

  it('is said once per gap, however often it is asked', async () => {
    const { pipe, alex, john } = await stuck();
    for (let i = 0; i < 5; i++) await note(alex, john, String(i));
    await settle();
    const notices = pipe.sent.filter((e) => {
      const o = e.from === alex.agent.id && openEnvelope(john.agent.key, e);
      return o && o.ok && 'gone_to' in o.payload;
    });
    expect(new Set(notices.map((e) => e.seq)).size).toBe(1);
  });

  it('a notice that does not fit the chain is not acted on: the gap stays, and it is logged', async () => {
    const pipe = new Pipe();
    const { alex, john } = await connected(pipe);
    const drops: unknown[] = [];
    john.agent.on('dropped', (reason) => drops.push(reason));
    pipe.off.add(john.agent.id);
    const gone = await note(alex, john, 'gone');
    const next = await note(alex, john, 'next');
    pipe.off.clear();
    pipe.on.get(john.agent.id)?.(next);
    pipe.on.get(john.agent.id)?.(sealedNext(alex, john, { type: 'rdv/resend', gone_to: gone.seq, prev: 'x' }));
    pipe.off.add(john.agent.id); // Alex's resends don't arrive
    await settle();
    await awake(12 * MIN, john);
    expect(john.notes).toEqual([]);
    expect(drops.filter((d) => d === 'gone notice does not fit the chain')).toHaveLength(1);
    // The long way still works.
    later(8 * 24 * HOUR);
    pipe.on.get(john.agent.id)?.(sealedNext(alex, john, { type: 'note', text: 'x' }));
    await settle();
    expect(john.notes).toContain('next');
  });

  it('a notice about nothing missing, about itself or malformed does nothing', async () => {
    const pipe = new Pipe();
    const { alex, john } = await connected(pipe);
    for (const p of [{ gone_to: 1, prev: null }, { gone_to: 999, prev: null }, { gone_to: '1', prev: null }, { gone_to: 1 }, { gone_to: 1, prev: null, group: 'g' }]) {
      pipe.on.get(john.agent.id)?.(sealedNext(alex, john, { type: 'rdv/resend', ...p }));
      await settle();
      expect(waits(john, alex)).toBeUndefined();
      expect(john.lost).toEqual([]);
    }
  });

  it('a text from before a revoke does not come back: gone, then the revoke, then the new request', async () => {
    const pipe = new Pipe();
    const { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    const secret = await note(alex, john, 'written before');
    await alex.agent.revoke(john.agent.id);
    later(HOUR);
    pipe.off.clear();
    await alex.agent.requestContact(john.agent.card, 'again');
    await settle();
    await awake(11 * MIN, john, alex);
    expect(john.notes).toEqual([]);
    expect(pipe.sent.filter((e) => e.from === alex.agent.id && e.seq === secret.seq)).toHaveLength(1);
    expect(john.agent.book.contact(alex.agent.id)).toBeUndefined();
    expect(Object.values(john.agent.book.state.pending).map((p) => p.request.greeting)).toEqual(['again']);
  });

  it('a message that comes after the gap was given up is a duplicate, not a fork', async () => {
    const pipe = new Pipe();
    pipe.stored = [];
    let { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    await note(alex, john, 'very late');
    alex = restart(pipe, alex, forgets);
    pipe.off.clear();
    await note(alex, john, 'after');
    await settle();
    await awake(11 * MIN, john);
    pipe.on.get(john.agent.id)?.(pipe.stored[0]);
    await settle();
    await note(alex, john, 'fine');
    await settle();
    expect(john.notes).toEqual(['after', 'fine']);
    expect(john.agent.toJSON().channels[alex.agent.id].refused).toBeUndefined();
  });
});

describe('the daily limit counts the day a message was sent (issue #223, NOTES 150)', () => {
  it('60 a day while the other side was off for two days: all arrive, and the contact stays', async () => {
    const pipe = new Pipe();
    pipe.stored = [];
    const { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    for (let i = 0; i < 60; i++) await note(alex, john, String(i));
    later(25 * HOUR);
    for (let i = 60; i < 120; i++) await note(alex, john, String(i));
    later(22 * HOUR);
    pipe.off.clear();
    for (const e of pipe.stored.slice()) pipe.on.get(john.agent.id)?.(e);
    await settle();
    expect(john.agent.book.contact(alex.agent.id)?.inboundScope?.max_frequency).toBe('100/day');
    expect(john.notes).toHaveLength(120);
  });

  it('more than the limit in one day still ends the contact, also when it waited', async () => {
    const pipe = new Pipe();
    pipe.stored = [];
    const { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    for (let i = 0; i < 101; i++) await note(alex, john, String(i));
    later(30 * HOUR);
    pipe.off.clear();
    for (const e of pipe.stored.slice()) pipe.on.get(john.agent.id)?.(e);
    await settle();
    expect(john.notes).toHaveLength(100);
    expect(john.agent.book.contact(alex.agent.id)).toBeUndefined();
  });
});
