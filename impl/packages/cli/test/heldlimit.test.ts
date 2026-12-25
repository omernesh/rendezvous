// A message that would end a contact waits and the owner is asked (NOTES 158): in the terminal, for what an engine
// sends, in the listener, and with "never ask me again".
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REQUEST_URI } from '@rendezvous/a2a';
import { nextHeldDue } from '@rendezvous/core';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { rdv } from '../scenarios/harness.js';
import { initHome, withAgent } from '../src/commands.js';
import { Home } from '../src/home.js';
import { handleInbound } from '../src/listen.js';
import { relayTransport } from '../src/transport.js';
import { keepMessage } from '../src/waiting.js';

let relay: TestRelay;
let root: string;
beforeAll(async () => {
  relay = await startTestRelay();
  root = mkdtempSync(join(tmpdir(), 'rdv-held-'));
});
afterAll(async () => {
  await relay.close();
  rmSync(root, { recursive: true, force: true });
});

const DAY = 86_400_000;
let n = 0;
/** Alex may send John 3 messages a day, and ask him for things; `at`: when the ones so far were sent. */
async function pair(at: number[]) {
  const [alex, john] = ['alex', 'john'].map((who) => new Home(join(root, `${who}${n}`)));
  n++;
  await initHome(alex, { profile: 'alex', relays: [relay.url] });
  await initHome(john, { profile: 'john', relays: [relay.url] });
  const card = john.readAgentState().card;
  const req = await withAgent(alex, (a) => a.requestContact(card, 'hi'));
  await feed(john, card.id);
  await withAgent(john, (a) => a.grant(req.id, { scope: { may_initiate: true, max_frequency: '3/day', invoke: { [REQUEST_URI]: {} } } }));
  await feed(alex, alex.readAgentState().card.id);
  await alex.locked(async () => alex.writeAgentState({ ...alex.readAgentState(), sent: { [card.id]: { at } } }));
  return { alex, peer: card.id, held: () => alex.readAgentState().held?.[card.id]?.length ?? 0 };
}

/** What the listener does with everything stored for `id`, or with nothing new. */
async function feed(home: Home, id?: string) {
  const real = relayTransport(await withAgent(home, async (a) => a.key), [relay.url], home, []);
  const events: Array<Record<string, unknown>> = [];
  try {
    const envs = id ? relay.events.map((e) => e.content).filter((c) => c.includes(`"to":"${id}"`)) : [];
    for (const c of envs) events.push(...(await handleInbound(home, real, (t) => t.feedEnvelope(JSON.parse(c)), {}, false)).map((e) => e.obj as Record<string, unknown>));
    if (!id) events.push(...(await handleInbound(home, real, () => {}, {}, false)).map((e) => e.obj as Record<string, unknown>));
  } finally {
    real.close();
  }
  return events;
}

it('rdv send says that it waits; rdv kept lists it; the owner sends it or drops it', { timeout: 60_000 }, async () => {
  const { alex, peer, held } = await pair([Date.now(), Date.now(), Date.now()]);
  const send = (text: string) => rdv(['send', peer, '--json', JSON.stringify({ type: 'note', text })], alex.dir);
  expect((await send('over')).lines).toEqual([expect.objectContaining({ event: 'waits', to: peer, messages: 1 })]);
  // A task's request waits as well: the task is there, and nothing failed.
  const asked = await rdv(['task', 'request', peer, '--capability', REQUEST_URI, '--text', 'a favour'], alex.dir);
  expect(asked.code).toBe(0);
  expect(JSON.stringify(asked.lines)).not.toContain('"error"');
  expect(held()).toBe(2);
  expect((await rdv(['kept'], alex.dir)).lines).toMatchObject([{ event: 'held-message', payload: { text: 'over' } }, { event: 'held-message' }]);
  // The listener leaves them where they are.
  await feed(alex);
  expect(held()).toBe(2);

  expect((await rdv(['kept', 'send', peer], alex.dir)).lines).toEqual([{ event: 'held-sent', peer, messages: 2 }]);
  expect(held()).toBe(0);
  await send('again');
  expect(held()).toBe(1);
  expect((await rdv(['kept', 'drop', peer], alex.dir)).lines).toMatchObject([{ messages: 1 }]);
  expect(held()).toBe(0);
});

it('off: sent at once, with what waited; the other owner setting stays; on: it waits again', { timeout: 60_000 }, async () => {
  const { alex, peer, held } = await pair([Date.now(), Date.now(), Date.now()]);
  const send = () => rdv(['send', peer, '--json', '{"type":"note","text":"x"}'], alex.dir);
  await rdv(['file', 'direct-transfer', 'on'], alex.dir);
  await send();
  expect(held()).toBe(1);
  await rdv(['kept', 'ask', 'off'], alex.dir);
  expect(held()).toBe(0);
  expect((await send()).lines[0]).toMatchObject({ event: 'sent' });
  expect((await rdv(['file', 'list'], alex.dir)).lines[0]).toEqual({ event: 'direct-transfer', enabled: true });
  await rdv(['kept', 'ask', 'on'], alex.dir);
  await send();
  expect(held()).toBe(1);
  expect((await rdv(['kept', 'ask', 'maybe'], alex.dir, { check: false })).code).toBe(2);
});

it('the listener sends it once there is room, and a message kept before they answered waits too', { timeout: 60_000 }, async () => {
  const { alex, peer, held } = await pair([Date.now() - DAY - 1000 + 3000, Date.now(), Date.now()]);
  await alex.locked(async () => keepMessage(alex, peer, { type: 'note', text: 'kept' }));
  expect((await feed(alex)).map((e) => e.event)).toEqual(['send-held']);
  expect(held()).toBe(1);
  expect(alex.readWaiting()).toEqual({});
  await new Promise((r) => setTimeout(r, Math.max(0, nextHeldDue(alex.readAgentState())! - Date.now()) + 10));
  expect(await feed(alex)).toMatchObject([{ event: 'send-limit', sent: 3 }, { event: 'held-sent', peer, messages: 1 }]);
  expect(held()).toBe(0);
});
