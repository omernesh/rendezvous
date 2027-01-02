// When something goes wrong, the user gets a sentence they can act on, and nothing is lost (NOTES 190).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forgetRelayDates, noteRelayDate } from '@rendezvous/core';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { appendEvents } from '@rendezvous/cli/lib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { toModelEvent } from '../src/events.js';
import { makeSide, ok, phraseFromHumanLog, type Side, waitEvent } from './flow.js';

let root = '';
const sides: Side[] = [];
const relays: TestRelay[] = [];
const saved = process.env.RDV_RECEIPT_RETRY_MS;
beforeEach(() => {
  process.env.RDV_RECEIPT_RETRY_MS = '2000'; // a minute in real life
});
afterEach(async () => {
  if (saved === undefined) delete process.env.RDV_RECEIPT_RETRY_MS;
  else process.env.RDV_RECEIPT_RETRY_MS = saved;
  forgetRelayDates();
  for (const s of sides.splice(0)) await s.close();
  for (const r of relays.splice(0)) await r.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

async function side(name: string, relay: string, open = true) {
  root ||= mkdtempSync(join(tmpdir(), 'rdv-wrong-'));
  const s = await makeSide(name, join(root, name));
  sides.push(s);
  const init = await ok(s, 'rdv_init', { profile: name, email: `${name}@example.com`, relays: [relay], public_pointer: open });
  return { s, init, id: init.agent_id as string };
}
const relayOn = async (port?: number) => {
  const r = await startTestRelay(port);
  relays.push(r);
  return r;
};
const note = (text: string) => ({ type: 'note', text });

describe('no relay', () => {
  it('a message that no relay took is kept, arrives once, and is not called lost', async () => {
    const r = await relayOn();
    const port = Number(new URL(r.url).port);
    const alex = await side('alex', r.url);
    const john = await side('john', r.url);
    await ok(alex.s, 'rdv_request_contact', { target: john.id });
    const req = await waitEvent(john.s, (e) => e.type === 'contact_request', 'the request', 10_000);
    await ok(john.s, 'rdv_grant', { request_id: req.request_id, confirm_phrase: phraseFromHumanLog(john.s, req.request_id) });
    await waitEvent(alex.s, (e) => e.type === 'contact', 'the contact', 10_000);

    await r.close();
    const sent = await ok(alex.s, 'rdv_send', { agent_id: john.id, payload: note('while the relay is away') });
    expect(sent).toMatchObject({ sent: false, kept: true });
    expect(sent.note).toContain('leaves by itself');
    expect(sent.note).toContain('do not send it again');
    await relayOn(port);
    await waitEvent(john.s, (e) => JSON.stringify(e).includes('while the relay is away'), 'the message', 30_000);
  }, 60_000);

  it('after a night without a relay, the message leaves at the first connection of the next start', async () => {
    const r = await relayOn();
    const port = Number(new URL(r.url).port);
    const alex = await side('alex', r.url);
    const john = await side('john', r.url);
    await ok(alex.s, 'rdv_request_contact', { target: john.id });
    const req = await waitEvent(john.s, (e) => e.type === 'contact_request', 'the request', 10_000);
    await ok(john.s, 'rdv_grant', { request_id: req.request_id, confirm_phrase: phraseFromHumanLog(john.s, req.request_id) });
    await waitEvent(alex.s, (e) => e.type === 'contact', 'the contact', 10_000);
    await r.close();
    expect(await ok(alex.s, 'rdv_send', { agent_id: john.id, payload: note('from last evening') })).toMatchObject({ kept: true });
    await alex.s.close();
    // Its retries are spent.
    const { home } = alex.s;
    const state = home.readAgentState();
    for (const p of state.delivery![john.id].pending) p.unconfirmed = true;
    home.writeAgentState(state);
    await relayOn(port);
    sides.push(await makeSide('alex', join(root, 'alex')));
    await waitEvent(john.s, (e) => JSON.stringify(e).includes('from last evening'), 'the message', 30_000);
  }, 60_000);

  it('is told as such, never as "it stays on the relays"', () => {
    const e = { event: 'delivery-unconfirmed', peer: `rdv1:${'a'.repeat(52)}`, label: 'John', seqs: [4, 5], since: '2026-12-27T12:00:00.000Z' };
    const [never, some, sent] = [{ ...e, unsent: 2 }, { ...e, unsent: 1 }, e].map((x) => toModelEvent(x, false)!);
    expect(never).toMatchObject({ never_left: 2, summary: expect.stringContaining('have not left this computer yet') });
    expect(some.summary).toContain('1 of them have not left');
    for (const x of [never, some]) expect(x.next_step).not.toContain('30 days');
    expect(sent.next_step).toContain('30 days');
    expect(toModelEvent({ ...e, stopped: true }, false)).toMatchObject({ summary: expect.stringContaining('not sent again by themselves any more'), next_step: expect.stringContaining('Send it again if it still matters.') });
    expect(toModelEvent({ event: 'message', from: e.peer, seq: 4, payload: { type: 'note', text: 'hi' }, sent: e.since }, false)).toMatchObject({ sent: e.since, late: true });
    expect(sent).not.toHaveProperty('never_left');
    expect(toModelEvent({ event: 'revoked', peer: e.peer, label: 'John', unsent: 1 }, false)!.next_step).toContain('never will');
  });

  it('the card that setup could not publish goes out once a relay is there', async () => {
    const r = await relayOn();
    const port = Number(new URL(r.url).port);
    await r.close();
    const alex = await side('alex', r.url);
    expect(alex.init.card).toMatchObject({ published: false, note: expect.stringContaining('goes out by itself') });
    expect(alex.s.home.cardDue()).toBe(true);
    await relayOn(port);
    const until = Date.now() + 30_000;
    while (alex.s.home.cardDue() && Date.now() < until) await new Promise((done) => setTimeout(done, 200));
    expect(alex.s.home.cardDue()).toBe(false);
    const john = await side('john', r.url);
    expect((await ok(john.s, 'rdv_discover', { address: 'alex@example.com' })).found).toBe(1);
  }, 60_000);
});

describe('a card that is not public any more', () => {
  it('does not go out, and nothing stays due', async () => {
    const r = await relayOn();
    const alex = await side('alex', r.url, false);
    alex.s.home.setCardDue(true);
    const until = Date.now() + 20_000;
    while (alex.s.home.cardDue() && Date.now() < until) await new Promise((done) => setTimeout(done, 200));
    expect(alex.s.home.cardDue()).toBe(false);
    const john = await side('john', r.url);
    expect((await ok(john.s, 'rdv_discover', { address: 'alex@example.com' })).found).toBe(0);
  }, 30_000);
});

describe('a contact that ended', () => {
  it('is named as such, also as "John\'s agent", and never as a missing nickname', async () => {
    const r = await relayOn();
    const alex = await side('alex', r.url);
    const john = await side('john', r.url);
    await appendEvents(alex.s.home, [{ event: 'revoked', peer: john.id, label: 'John' }]);
    for (const to of ['John', "john's agent"]) {
      const res = await alex.s.call('rdv_send', { to, payload: note('hi') });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('they ended the contact on');
      expect(res.text).not.toContain('nickname');
    }
    // Contacts again since, and this time our user ended it: the old date would be wrong.
    const state = alex.s.home.readAgentState();
    state.channels[john.id] = { ...(state.channels[john.id] ?? { outPrev: null, inSeq: 0, inPrev: null }), outSeq: 1, outRevoke: { type: 'rdv/revoke' } } as (typeof state.channels)[string];
    alex.s.home.writeAgentState(state);
    expect((await alex.s.call('rdv_send', { to: 'John', payload: note('hi') })).text).not.toContain('they ended');
    expect((await alex.s.call('rdv_send', { to: 'Carl', payload: note('hi') })).text).toContain('nicknamed "Carl"');
  }, 30_000);
});

describe('our own result', () => {
  it('is not told as one from the other side', () => {
    const e = { event: 'task', kind: 'artifact', task: '3f1c1f0e-6a0b-4d5a-9a3e-0d5a5b9c1d2e', peer: `rdv1:${'a'.repeat(52)}`, label: 'John' };
    const [ours, theirs] = [{ ...e, ours: true }, e].map((x) => toModelEvent(x, false)!);
    expect(ours.summary).toMatch(/^Your agent's result for the task went to John/);
    expect(ours.next_step).toBeUndefined();
    expect(theirs.summary).toContain('sent a result');
    expect(theirs.next_step).toContain('untrusted');
  });
});

describe('a wrong clock', () => {
  it('is said in rdv_status every time and once elsewhere', async () => {
    const r = await relayOn();
    const { s } = await side('alex', r.url);
    expect(await ok(s, 'rdv_status')).not.toHaveProperty('clock_wrong');
    const say = () => ['a.example', 'b.example'].forEach((h) => noteRelayDate(h, new Date(Date.now() - 3_600_000).toUTCString()));
    say();
    expect(await ok(s, 'rdv_status')).not.toHaveProperty('clock_wrong'); // relays of others
    s.home.writeConfig({ ...s.home.readConfig(), relays: [r.url, 'wss://a.example', 'wss://b.example'] });
    say();
    for (let i = 0; i < 2; i++) expect((await ok(s, 'rdv_status')).clock_wrong).toContain('about 1 hour ahead');
    expect(await ok(s, 'rdv_inbox', {})).not.toHaveProperty('clock_wrong');
  }, 30_000);
});

describe('no calendar', () => {
  it('says how to find a time without one', async () => {
    const r = await relayOn();
    const { s } = await side('alex', r.url);
    const res = await s.call('rdv_negotiate', { action: 'propose', agent_id: `rdv1:${'a'.repeat(52)}` });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('agree by messages (rdv_send');
  }, 30_000);
});
