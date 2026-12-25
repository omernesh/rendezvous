// A warning before our messages go over a contact's max_frequency (issue #225, NOTES 156).
import { describe, expect, it } from 'vitest';
import { Agent, type AgentState, backupAgentState, ContactBook, createCard, createContactRequest, createGrant, generateKey, HELD_PER_PEER, nextHeldDue, type SendLimit, type SentCount, type Transport } from '../src/index.js';

const DAY = 86_400_000;
const T0 = Date.parse('2026-12-01T00:00:00Z');
const card = { rendezvous: [{ type: 'nostr' as const, relay: 'wss://relay.example', pref: 1 }] };

/** Alex asked, John granted `max_frequency` (or none): both books. */
function pair(max_frequency?: string) {
  const [alex, john] = [generateKey(), generateKey()];
  const [alexCard, johnCard] = [createCard(alex, card), createCard(john, card)];
  const [a, j] = [new ContactBook(), new ContactBook()];
  const request = createContactRequest(alex, alexCard, { toHint: john.id, greeting: 'hi' });
  a.trackOutstanding(request, 'claimed', john.id);
  j.receiveRequest(request, 'claimed');
  const grant = createGrant(john, johnCard, request, { tier: 'friend', scope: { may_initiate: true, ...(max_frequency ? { max_frequency } : {}) } });
  j.recordIssuedGrant(grant, request, 'claimed');
  a.receiveGrant(grant, alex.id);
  return { alex, john, alexCard, a, j };
}

describe('send limit', () => {
  const sendAll = (book: ContactBook, peer: string, times: number[]) => {
    const counts: Record<string, SentCount> = {};
    return times.map((t) => book.countSent(peer, counts, new Date(T0 + t)));
  };

  it('warns once at 80 %, then at the last allowed one, and the receiver ends the contact one later', () => {
    const { alex, john, a, j } = pair('10/day');
    const t = Date.now();
    const counts: Record<string, SentCount> = {};
    const got: Array<SendLimit | null> = [];
    const admitted: boolean[] = [];
    for (let i = 0; i < 11; i++) {
      got.push(a.countSent(john.id, counts, new Date(t + i * 1000)));
      admitted.push(j.admitInbound(alex.id, new Date(t + i * 1000), new Date(t + i * 1000).toISOString()));
    }
    expect(got.map((g) => g?.sent ?? 0)).toEqual([0, 0, 0, 0, 0, 0, 0, 8, 0, 10, 11]);
    expect(got[7]).toEqual({ peer: john.id, sent: 8, allowed: 10, per: 'day', assumed: false, frees_at: new Date(t + DAY).toISOString() });
    expect(admitted).toEqual([...Array(10).fill(true), false]);
  });

  it('counts one window only, and warns again in the next', () => {
    const { john, a } = pair('10/day');
    const first = Array.from({ length: 9 }, (_, i) => i * 1000);
    expect(sendAll(a, john.id, first).filter(Boolean)).toHaveLength(1);
    expect(sendAll(a, john.id, [...first, ...first.map((x) => x + DAY + 60_000)]).map((g) => g?.sent ?? 0).filter(Boolean)).toEqual([8, 8]);
    expect(sendAll(a, john.id, Array.from({ length: 40 }, (_, i) => i * (DAY / 5))).filter(Boolean)).toEqual([]);
  });

  it('assumes the default where the peer never granted us anything, and none where its grant sets none', () => {
    const { alex, j, john, a } = pair();
    const many = Array.from({ length: 50 }, (_, i) => i);
    expect(sendAll(j, alex.id, many).filter(Boolean)).toMatchObject([{ sent: 40, allowed: 50, assumed: true }, { sent: 50, allowed: 50, assumed: true }]);
    expect(sendAll(a, john.id, many).filter(Boolean)).toEqual([]);
  });

  it('keeps no count for a stranger, a huge limit or an unreadable clock', () => {
    const { john, a } = pair('1000000/day');
    const counts: Record<string, SentCount> = {};
    expect(a.countSent(john.id, counts)).toBeNull();
    expect(a.countSent(generateKey().id, counts)).toBeNull();
    expect(pair('1/day').a.countSent(john.id, counts, new Date(NaN))).toBeNull();
    expect(counts).toEqual({});
  });

  it('is saved before the message leaves, survives a restart and goes with the contact', async () => {
    const { alex, john, alexCard, a } = pair('5/day');
    const pipe = { sendEnvelope: async () => undefined, close: () => {} } as unknown as Transport;
    let state: AgentState = JSON.parse(JSON.stringify(new Agent(alex, alexCard, pipe, { book: a.toJSON() }).toJSON())) as AgentState;
    expect(state.sent).toBeUndefined();
    const told: number[] = [];
    for (let i = 0; i < 5; i++) {
      const agent = Agent.fromJSON(state, () => pipe);
      agent.on('error', () => {});
      agent.on('send-limit', (l) => told.push(l.sent));
      agent.beforeSend = (x) => void (state = JSON.parse(JSON.stringify(x.toJSON())) as AgentState);
      await agent.send(john.id, { type: 'note', text: `n${i}` });
      expect(state.sent![john.id].at).toHaveLength(i + 1);
    }
    expect(told).toEqual([4, 5]);
    const agent = Agent.fromJSON(state, () => pipe);
    await agent.revoke(john.id);
    expect(agent.toJSON().sent).toBeUndefined();
  });
});

describe('a message that would end the contact waits (NOTES 158)', () => {
  /** Alex with a limit of `max` set by John, as a host that builds an agent per item; `at`: what was sent already. */
  function side(max: string, at: number[] = []) {
    const { alex, john, alexCard, a, j } = pair(max);
    const left: string[] = [];
    let down = false;
    const pipe = { sendEnvelope: async (e: { seq: number }) => void (down ? (() => { throw new Error('no relay'); })() : left.push(String(e.seq))), close: () => {} } as unknown as Transport;
    let state = JSON.parse(JSON.stringify({ ...new Agent(alex, alexCard, pipe, { book: a.toJSON() }).toJSON(), sent: { [john.id]: { at } } })) as AgentState;
    const events: unknown[] = [];
    const open = (hold = true) => {
      const agent = Agent.fromJSON(state, () => pipe);
      agent.holdOverLimit = hold;
      agent.on('error', () => {});
      agent.beforeSend = (x) => void (state = JSON.parse(JSON.stringify(x.toJSON())) as AgentState);
      for (const e of ['send-held', 'held-sent', 'held-dropped'] as const) agent.on(e, (x: unknown) => events.push([e, x]));
      return agent;
    };
    return { alex, john, j, left, events, open, state: () => state, set: (s: AgentState) => (state = s), relays: (up: boolean) => (down = !up) };
  }
  const note = (text: string) => ({ type: 'note', text });
  const texts = (s: AgentState) => Object.values(s.held ?? {}).flat().map((m) => m.payload.text);

  it('holds from the first one over on, saves it, and sends all of it in order once the human says so', async () => {
    const s = side('2/day');
    await s.open().send(s.john.id, note('1'));
    await s.open().send(s.john.id, note('2'));
    await expect(s.open().send(s.john.id, note('3'))).rejects.toMatchObject({ name: 'SendHeldError', held: 1, limit: { sent: 2, allowed: 2, per: 'day' } });
    await expect(s.open().sendGated(s.john.id, { type: 'a2a/message', text: '4' })).rejects.toMatchObject({ held: 2 });
    expect(s.left).toHaveLength(2);
    expect(texts(s.state())).toEqual(['3', '4']);
    expect(nextHeldDue(s.state())! - Date.now()).toBeGreaterThan(DAY - 60_000);
    // A tick changes nothing before there is room.
    await s.open().deliveryTick();
    expect(s.left).toHaveLength(2);
    const agent = s.open();
    expect(await agent.sendHeld(s.john.id, { overLimit: true })).toBe(2);
    expect(s.left).toHaveLength(4);
    expect(agent.toJSON().held).toBeUndefined();
    s.set(JSON.parse(JSON.stringify(agent.toJSON())) as AgentState);
    expect(s.events.at(-1)).toEqual(['held-sent', { peer: s.john.id, messages: 2 }]);
    // Still over: the next one waits again.
    await expect(s.open().send(s.john.id, note('5'))).rejects.toMatchObject({ held: 1 });
  });

  it('leaves by itself when there is room, and the receiver still knows us', async () => {
    const old = Date.now() - DAY - 1000 + 400;
    const s = side('2/day', [old, Date.now() - 5000]);
    await expect(s.open().send(s.john.id, note('waits'))).rejects.toThrow('would end this contact');
    await new Promise((r) => setTimeout(r, Math.max(0, nextHeldDue(s.state())! - Date.now()) + 5));
    await s.open().deliveryTick();
    expect(s.left).toHaveLength(1);
    for (const at of [old, ...s.state().sent![s.john.id].at]) expect(s.j.admitInbound(s.alex.id, new Date(at), new Date(at).toISOString())).toBe(true);
  });

  it('goes out at once where the host does not hold, and what waited before goes first', async () => {
    const s = side('1/day', [Date.now()]);
    await expect(s.open().send(s.john.id, note('first'))).rejects.toThrow();
    const agent = s.open(false);
    const order: unknown[] = [];
    agent.on('sent', (_, p) => order.push(p.text));
    await agent.send(s.john.id, note('second'));
    expect(order).toEqual(['first', 'second']);
  });

  it('is not said to be sent before a relay took it: the same envelope is tried again, and the rest waits behind it', async () => {
    const s = side('1/day', [Date.now()]);
    await expect(s.open().send(s.john.id, note('a'))).rejects.toThrow();
    await expect(s.open().send(s.john.id, note('b'))).rejects.toThrow();
    s.relays(false);
    let agent = s.open();
    s.events.length = 0;
    expect(await agent.sendHeld(s.john.id, { overLimit: true })).toBe(0);
    expect(s.events).toEqual([]);
    expect(texts(s.state())).toEqual(['a', 'b']); // the save with the envelope: a crash right here loses nothing
    const { sent_as } = s.state().held![s.john.id][0];
    expect(sent_as).toBeDefined();
    expect(agent.heldTried(s.john.id)).toBe(true);
    s.set(JSON.parse(JSON.stringify(agent.toJSON())) as AgentState);
    // Due by the relays, not by the limit; and not before that.
    expect(nextHeldDue(s.state())! - Date.now()).toBeLessThan(61_000);
    s.relays(true);
    await s.open().deliveryTick();
    expect(s.left).toEqual([]);
    const later = JSON.parse(JSON.stringify(s.state())) as AgentState;
    later.held![s.john.id][0].retry = new Date(Date.now() - 1).toISOString();
    s.set(later);
    agent = s.open();
    await agent.deliveryTick();
    expect(s.left).toEqual(['1']); // the one sealed envelope, over the limit as the human said; b was never tried and waits for room
    expect(agent.toJSON().outbox[s.john.id].map((e) => e.seq)).toEqual([1]);
    expect(texts(agent.toJSON())).toEqual(['b']);
    expect(s.events).toEqual([['held-sent', { peer: s.john.id, messages: 1 }]]);
  });

  it('one that could not be saved is not lost either, and keeps its place', async () => {
    const s = side('1/day', [Date.now()]);
    await expect(s.open().send(s.john.id, note('a'))).rejects.toThrow();
    const agent = s.open();
    agent.beforeSend = () => {
      throw new Error('disk full');
    };
    expect(await agent.sendHeld(s.john.id, { overLimit: true })).toBe(0);
    expect(s.left).toEqual([]);
    expect(texts(agent.toJSON())).toEqual(['a']);
    expect(agent.toJSON().held![s.john.id][0].retry).toBeDefined();
  });

  it('a new message never overtakes one that no relay took', async () => {
    const s = side('5/day', [Date.now() - DAY - 1000 + 300, ...Array(4).fill(Date.now())]);
    await expect(s.open().send(s.john.id, note('a'))).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 350)); // room for one
    s.relays(false);
    const agent = s.open(false); // "never ask me again"
    s.events.length = 0;
    await expect(agent.send(s.john.id, note('b'))).rejects.toMatchObject({ name: 'SendHeldError', limit: null, held: 2 });
    expect(texts(agent.toJSON())).toEqual(['a', 'b']);
    expect(s.events).toEqual([]); // no word about a limit
    s.relays(true);
    expect(await agent.sendHeld(s.john.id, { overLimit: true })).toBe(2);
    expect(s.left).toEqual(['1', '2']);
  });

  it('after a restore: the save of the notice still has the message', async () => {
    const s = side('1/day', [Date.now()]);
    await expect(s.open().send(s.john.id, note('a'))).rejects.toThrow();
    const state = JSON.parse(JSON.stringify(s.state())) as AgentState;
    state.channels[s.john.id] = { ...(state.channels[s.john.id] ?? { outSeq: 0, outPrev: null, inSeq: 0, inPrev: null }), restoreNotice: 'due' } as AgentState['channels'][string];
    s.set(state);
    const agent = s.open();
    const saves: Array<{ texts: unknown[]; sealed: boolean; out: number }> = [];
    agent.beforeSend = (a) => {
      const x = a.toJSON();
      saves.push({ texts: texts(x), sealed: x.held?.[s.john.id]?.[0].sent_as !== undefined, out: x.outbox[s.john.id].length });
    };
    expect(await agent.sendHeld(s.john.id, { overLimit: true })).toBe(1);
    expect(saves).toEqual([{ texts: ['a'], sealed: false, out: 1 }, { texts: ['a'], sealed: true, out: 2 }]);
    expect(s.left).toHaveLength(2);
  });

  it('ends with the contact, after 30 days, and stays out of a backup', async () => {
    const s = side('1/day', [Date.now()]);
    await expect(s.open().send(s.john.id, note('a'))).rejects.toThrow();
    expect(backupAgentState(s.state()).held).toBeUndefined();
    const late = JSON.parse(JSON.stringify(s.state())) as AgentState;
    late.held![s.john.id][0].held = new Date(Date.now() - 31 * DAY).toISOString();
    await s.open().revoke(s.john.id);
    expect(s.events.at(-1)).toEqual(['held-dropped', { peer: s.john.id, messages: 1, reason: 'ended' }]);
    s.set(late);
    const agent = s.open();
    await agent.deliveryTick();
    expect(agent.toJSON().held).toBeUndefined();
    expect(s.events.at(-1)).toEqual(['held-dropped', { peer: s.john.id, messages: 1, reason: 'expired' }]);
    expect(s.left).toHaveLength(1); // the revoke
  });

  it('refuses what is too large at once, and more than it keeps', async () => {
    const s = side('1/day', [Date.now()]);
    await expect(s.open().send(s.john.id, note('x'.repeat(40_000)))).rejects.toMatchObject({ name: 'EnvelopeTooLargeError' });
    const agent = s.open();
    for (let i = 0; i < HELD_PER_PEER; i++) await expect(agent.send(s.john.id, note('m'))).rejects.toMatchObject({ held: i + 1 });
    await expect(agent.send(s.john.id, note('one more'))).rejects.toThrow('was not kept');
    expect(agent.forgetHeld(s.john.id)).toBe(HELD_PER_PEER);
  });
});
