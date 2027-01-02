// An agent that is off for days gets what was written to it, once and in
// order (issue #293, NOTES 197). Real relay code on localhost, whose storage
// the test can limit, and a clock the test moves.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent, type AgentEvents, type AgentState, type Envelope, NostrTransport, RECEIPTS_EXTENSION, type RelayStatus, sealEnvelope } from '../src/index.js';
import { type TestRelay, startTestRelay } from '../src/testing/relay.js';

const DAY = 86_400_000;
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 150 && !ok(); i++) await settle(20);
}

interface Side {
  agent: Agent;
  notes: string[];
  lost: AgentEvents['message-expired'][0][];
  unconfirmed: AgentEvents['delivery-unconfirmed'][0][];
  never: number[];
  confirmed: number[];
  /** What the next start of this agent reads from its home. */
  listened: RelayStatus[];
}

let relay: TestRelay;
let open: Agent[] = [];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-01T10:00:00Z') });
  relay = await startTestRelay();
});
afterEach(async () => {
  for (const a of open) a.close();
  open = [];
  await relay.close();
  vi.useRealTimers();
});

/** The relay forgets what it stored more than `ms` ago. */
function forget(ms: number): void {
  const from = Math.floor((Date.now() - ms) / 1000);
  for (let i = relay.events.length - 1; i >= 0; i--) if (relay.events[i].created_at < from) relay.events.splice(i, 1);
}

function up(s?: Side): Side {
  const listened: RelayStatus[] = s ? [...s.listened] : [];
  const transport = (key: Agent['key']) => new NostrTransport({ key, relays: [relay.url], maxEventsPerSecond: 1000, burst: 1000, relayState: listened, onRelayStatus: (x) => void listened.splice(0, 9, ...structuredClone(x)) });
  const agent = s
    ? Agent.fromJSON(JSON.parse(JSON.stringify(s.agent.toJSON())) as AgentState, transport)
    : Agent.create(transport, { rendezvous: [{ type: 'nostr', relay: relay.url, pref: 1 }], capabilities: ['rdv/v1', RECEIPTS_EXTENSION] });
  agent.receiptTiming = { ackDelayMs: 0, ackMinIntervalMs: 0, ackJitterMs: 0, retryAfterMs: 60_000, maxRetries: 4 };
  const o: Side = { agent, notes: s?.notes ?? [], lost: s?.lost ?? [], unconfirmed: s?.unconfirmed ?? [], never: s?.never ?? [], confirmed: s?.confirmed ?? [], listened };
  agent.on('message', (_, p) => o.notes.push(String(p.text)));
  agent.on('message-expired', (e) => o.lost.push(e));
  agent.on('delivery-unconfirmed', (e) => o.unconfirmed.push(e));
  agent.on('delivery-expired', (e) => o.never.push(...e.seqs));
  agent.on('delivery-confirmed', (e) => o.confirmed.push(...e.seqs));
  agent.start({ deliveryTimer: false });
  open.push(agent);
  return o;
}

function off(s: Side): void {
  s.agent.close();
  open = open.filter((a) => a !== s.agent);
}

async function connected(): Promise<{ alex: Side; john: Side }> {
  const [alex, john] = [up(), up()];
  await settle();
  await alex.agent.requestContact(john.agent.card, 'hi', { label: 'John' });
  await until(() => Object.keys(john.agent.book.state.pending).length > 0);
  await john.agent.grant(Object.keys(john.agent.book.state.pending)[0], { tier: 'friend', label: 'Alex' });
  await until(() => !!alex.agent.book.contact(john.agent.id));
  await ticks(alex, john);
  return { alex, john };
}

async function ticks(...sides: Side[]): Promise<void> {
  for (let i = 0; i < 3; i++) {
    later(1000);
    for (const s of sides) await s.agent.deliveryTick();
    await settle();
  }
}

/** Until neither waits for a receipt: a slow relay or computer may need more than a few ticks. */
async function settled(a: Side, b: Side): Promise<void> {
  const open = (x: Side, y: Side) => {
    const s = x.agent.deliveryStatus(y.agent.id);
    return s.waiting + s.not_confirmed;
  };
  for (let i = 0; i < 40 && open(a, b) + open(b, a) > 0; i++) await ticks(a, b);
}

const note = (from: Side, to: Side, text: string) => from.agent.send(to.agent.id, { type: 'note', text });

/** `n` days in which Alex' agent runs, writes once a day, and does what its clock tells it to. */
async function days(alex: Side, john: Side, n: number, keeps = Infinity, write = true): Promise<string[]> {
  const said: string[] = [];
  for (let d = 1; d <= n; d++) {
    if (write) {
      said.push(`day ${d}`);
      await note(alex, john, `day ${d}`);
    }
    for (let h = 0; h < 4; h++) {
      later(DAY / 4);
      await alex.agent.deliveryTick();
    }
    if (Number.isFinite(keeps)) forget(keeps);
  }
  return said;
}

describe('an agent that is off for days (issue #293)', () => {
  for (const n of [3, 10]) {
    for (const [name, keeps, slow] of [['a relay that keeps everything', Infinity, 0], ['a relay that forgets after two days', 2 * DAY, 0], ['a slow relay', Infinity, 50]] as const) {
      it(`off for ${n} days, ${name}: every message once, in order, and both sides know`, { timeout: 30_000 }, async () => {
        let { alex, john } = await connected();
        off(john);
        const said = await days(alex, john, n, keeps);
        if (slow) relay.faults.ackDelayMs = slow;
        john = up(john);
        await until(() => john.notes.length >= n);
        await settled(john, alex);
        expect(john.notes).toEqual(said);
        expect([john.lost, alex.never]).toEqual([[], []]);
        expect(alex.agent.deliveryStatus(john.agent.id)).toMatchObject({ waiting: 0, not_confirmed: 0, expired: 0 });
        expect(alex.confirmed).toHaveLength(n - 1); // the last one was not reported as unconfirmed yet
        // Nothing comes again, whatever goes out or is asked for again.
        john = (off(john), up(john));
        alex = (off(alex), up(alex));
        await alex.agent.resendUnconfirmed();
        await note(alex, john, 'after');
        await until(() => john.notes.length > n);
        await settled(john, alex);
        expect(john.notes).toEqual([...said, 'after']);
      });
    }
  }

  it('the sender is off as well when the other one comes back: the relay has what it sent last', { timeout: 30_000 }, async () => {
    let { alex, john } = await connected();
    off(john);
    const said = await days(alex, john, 5, 2 * DAY);
    off(alex);
    later(DAY / 2);
    john = up(john);
    await until(() => john.notes.length >= 5);
    expect(john.notes).toEqual(said);
    expect(john.lost).toEqual([]);
    alex = up(alex);
    await settled(john, alex);
    expect(alex.agent.deliveryStatus(john.agent.id).not_confirmed).toBe(0);
  });

  it('the relay lost the first ones and the sender is off: they are not given up before it is back', { timeout: 30_000 }, async () => {
    let { alex, john } = await connected();
    off(john);
    await note(alex, john, 'first');
    later(8 * DAY);
    await note(alex, john, 'eighth');
    off(alex);
    forget(DAY);
    later(1000);
    john = up(john);
    await settle(300);
    expect([john.notes, john.lost]).toEqual([[], []]);
    later(DAY);
    alex = up(alex);
    await ticks(alex, john);
    await alex.agent.resendUnconfirmed();
    await until(() => john.notes.length === 2);
    expect(john.notes).toEqual(['first', 'eighth']);
    expect(john.lost).toEqual([]);
  });

  it('30 days and no answer: the sender hears that it stops, and the receiver hears that something is missing', { timeout: 30_000 }, async () => {
    let { alex, john } = await connected();
    off(john);
    const e = await note(alex, john, 'hello?');
    await days(alex, john, 32, 2 * DAY, false);
    expect(alex.unconfirmed).toMatchObject([{ seqs: [e.seq] }, { seqs: [e.seq], stopped: true }]);
    const sent = relay.events.length;
    await days(alex, john, 3, 2 * DAY, false);
    expect(relay.events.length).toBeLessThanOrEqual(sent);
    john = up(john);
    await settle();
    await note(alex, john, 'new');
    await until(() => john.notes.length > 0);
    for (let i = 0; i < 40 && alex.never.length === 0; i++) await ticks(john, alex);
    expect(john.notes).toEqual(['new']);
    expect(john.lost).toMatchObject([{ peer: alex.agent.id, messages: 1, what: 'message' }]);
    expect(alex.never).toEqual([e.seq]);
  });

  it('the sender does not want it any more: it is not sent again, and what it writes later still arrives', { timeout: 30_000 }, async () => {
    let { alex, john } = await connected();
    off(john);
    await note(alex, john, 'forget this');
    for (let i = 0; i < 6; i++) {
      later(20 * 60_000);
      await alex.agent.deliveryTick();
    }
    expect(alex.agent.stopSending(john.agent.id)).toBe(1);
    expect(alex.agent.stopSending(john.agent.id)).toBe(0);
    await days(alex, john, 4, 2 * DAY, false);
    john = up(john);
    await settle();
    await note(alex, john, 'but this');
    await settle(200);
    // The gone notice gives the relays ten minutes (NOTES 149).
    for (let i = 0; i < 24; i++) {
      later(30_000);
      await john.agent.deliveryTick();
    }
    await until(() => john.notes.length > 0);
    expect(john.notes).toEqual(['but this']);
    expect(john.lost).toHaveLength(1);
  });
});

it('a send that fails for an agent nobody listens to for errors does not stop what comes after it', async () => {
  const { alex, john } = await connected();
  const queue = alex.agent as unknown as { enqueue(f: () => Promise<void>): void };
  const dropped: unknown[] = [];
  alex.agent.on('dropped', (why) => dropped.push(why));
  queue.enqueue(() => Promise.reject(new Error('transport closed')));
  await note(john, alex, 'still here');
  await until(() => alex.notes.length > 0);
  expect([alex.notes, dropped]).toEqual([['still here'], ['failed']]);
});

describe('how far back a start asks (NOTES 197)', () => {
  /** In days, of the last request for envelopes. */
  const asked = () => Math.round((Date.now() / 1000 - relay.requests.filter((f) => f['#p']).at(-1)!.since!) / 86_400);

  it('30 days when nothing is known, else two days more than it was off', async () => {
    let a = up();
    await until(() => a.listened.some((r) => r.listened));
    expect(asked()).toBe(30);
    for (const [days, back] of [[0, 2], [5, 7], [40, 30]] as const) {
      off(a);
      later(days * DAY);
      a = up(a);
      await settle(100);
      expect(asked()).toBe(back);
    }
  });
});

describe('with a version from before (issue #293)', () => {
  it('what an older sender sealed for 48 hours is delivered late as well', { timeout: 30_000 }, async () => {
    let { alex, john } = await connected();
    off(john);
    const { seq, prev } = alex.agent.channels.nextOutbound(john.agent.id);
    const env = sealEnvelope(alex.agent.key, john.agent.id, { type: 'note', text: 'friday' } as { type: string }, { seq, prev, ttl: '48h' });
    await alex.agent.transport.sendEnvelope(env, [relay.url]);
    later(5 * DAY);
    john = up(john);
    await until(() => john.notes.length > 0);
    expect(john.notes).toEqual(['friday']);
  });

  it('an older receiver that asks for expired ones has let them go: never called delivered', { timeout: 30_000 }, async () => {
    const { alex, john } = await connected();
    off(john);
    const e = await note(alex, john, 'friday');
    later(8 * DAY);
    // What 0.37 sends after it moved past an expired envelope: no `late`, then the receipt.
    const ch = john.agent.channels.nextOutbound(alex.agent.id);
    const ask = sealEnvelope(john.agent.key, alex.agent.id, { type: 'rdv/resend', from_seq: e.seq, to_seq: e.seq } as { type: string }, { ...ch });
    const ack = sealEnvelope(john.agent.key, alex.agent.id, { type: 'rdv/ack', v: 1, seq: e.seq } as { type: string }, { seq: 0, prev: null });
    const pipe = new NostrTransport({ key: john.agent.key, relays: [relay.url] });
    await pipe.sendEnvelope(ask as Envelope, [relay.url]);
    await until(() => alex.never.length > 0);
    await pipe.sendEnvelope(ack as Envelope, [relay.url]);
    await settle(200);
    pipe.close();
    expect(alex.never).toEqual([e.seq]);
    expect(alex.agent.deliveryOf(john.agent.id, e.seq)).toBe('expired');
  });

});
