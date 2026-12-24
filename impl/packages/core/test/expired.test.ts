// A message that expires on its way must not hold back what comes after it
// (issue #220, NOTES 147). Two agents on a pipe without a relay, and a clock
// the test moves.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent, type AgentEvents, type Envelope, generateKey, openEnvelope, RECEIPTS_EXTENSION, sealEnvelope, type Transport } from '../src/index.js';

const HOUR = 3_600_000;
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** Who is on, and what reaches whom; an agent that is off never gets what was sent meanwhile. */
class Pipe {
  on = new Map<string, (e: unknown) => void>();
  off = new Set<string>();
  sent: Envelope[] = [];
  transport(): Transport {
    return {
      sendEnvelope: async (e: Envelope) => {
        this.sent.push(e);
        if (!this.off.has(e.to)) this.on.get(e.to)?.(structuredClone(e));
      },
      onEnvelopes: (me: string, handler: (e: unknown) => void) => {
        this.on.set(me, handler);
        return () => {};
      },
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
  return listen(Agent.create(() => pipe.transport(), { rendezvous: [{ type: 'nostr', relay: 'wss://relay.example', pref: 1 }], capabilities: ['rdv/v1', RECEIPTS_EXTENSION] }));
}

const restart = (pipe: Pipe, s: Side, edit?: (state: ReturnType<Agent['toJSON']>) => void): Side => {
  const state = JSON.parse(JSON.stringify(s.agent.toJSON()));
  edit?.(state);
  return listen(Agent.fromJSON(state, () => pipe.transport()));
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
    later(49 * HOUR);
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
    later(49 * HOUR);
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
    later(49 * HOUR);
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
    later(49 * HOUR);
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
    later(49 * HOUR);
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
    for (let i = 0; i < 30; i++) await note(alex, john, String(i));
    await settle();
    expect(pipe.sent.filter((e) => e.from === john.agent.id).length - before).toBe(10);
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
    later(49 * HOUR);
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
    later(49 * HOUR);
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

  it('after a revoke, nothing written before it leaves again, only the revoke and the new request', async () => {
    const pipe = new Pipe();
    const { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    const secret = await note(alex, john, 'written before');
    const revokeAt = alex.agent.toJSON().channels[john.agent.id].outSeq + 1;
    await alex.agent.revoke(john.agent.id);
    expect(alex.agent.toJSON().outbox[john.agent.id].map((e) => e.seq)).toEqual([revokeAt]);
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
    const old = alex.agent.toJSON().outbox[john.agent.id];
    await alex.agent.revoke(john.agent.id);
    alex = restart(pipe, alex, (s) => {
      s.outbox[john.agent.id] = [...old, ...s.outbox[john.agent.id]];
      delete s.channels[john.agent.id].outFloor;
    });
    later(HOUR);
    pipe.off.clear();
    await alex.agent.requestContact(john.agent.card, 'again');
    await settle();
    expect(pipe.sent.filter((e) => e.seq === secret.seq && e.from === alex.agent.id)).toHaveLength(1);
  });

  it('thirty days after our request, its target gets no answer any more', async () => {
    const pipe = new Pipe();
    const { alex, john } = await connected(pipe);
    pipe.off.add(john.agent.id);
    await alex.agent.revoke(john.agent.id);
    await alex.agent.requestContact(john.agent.card, 'again');
    pipe.off.clear();
    const answers = async (d: number) => {
      const before = pipe.sent.filter((e) => e.from === alex.agent.id).length;
      const c = john.agent.toJSON().channels[alex.agent.id];
      pipe.on.get(alex.agent.id)?.(sealEnvelope(john.agent.key, alex.agent.id, { type: 'rdv/resend', from_seq: 1, to_seq: 99 } as never, { seq: c.outSeq + d, prev: d === 1 ? c.outPrev : 'x' }));
      await settle();
      return pipe.sent.filter((e) => e.from === alex.agent.id).length - before;
    };
    later(29 * 24 * HOUR);
    expect(await answers(5)).toBeGreaterThan(0);
    later(2 * 24 * HOUR);
    expect(await answers(6)).toBe(0);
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
