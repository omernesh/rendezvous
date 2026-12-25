// A warning before our messages go over a contact's max_frequency (issue #225, NOTES 156).
import { describe, expect, it } from 'vitest';
import { Agent, type AgentState, ContactBook, createCard, createContactRequest, createGrant, generateKey, type SendLimit, type SentCount, type Transport } from '../src/index.js';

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
