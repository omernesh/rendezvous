// Writing to someone before they answer (issue #210, NOTES 144): John accepts
// Alex's invite while Alex's computer is off and says hello at once. The
// message is kept and arrives when Alex is back; nothing else can use it.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeSide, ok, type Side, waitEvent } from './flow.js';

const T = 20_000;
describe('a first message before the answer', () => {
  let relay: TestRelay;
  let root: string;
  const sides: Side[] = [];
  beforeAll(async () => {
    relay = await startTestRelay();
    root = mkdtempSync(join(tmpdir(), 'rdv-waiting-'));
  });
  afterAll(async () => {
    for (const s of sides) await s.close().catch(() => {});
    await relay.close();
    rmSync(root, { recursive: true, force: true });
  });
  const side = async (name: string, elicit = false) => {
    const s = await makeSide(name, join(root, name), { unsafeInviteRelays: [relay.url], ...(elicit ? { elicit: async () => ({ action: 'accept' as const, content: { approve: true, tier: 'friend', expires_days: 7, label: 'John Doe' } }) } : {}) });
    sides.push(s);
    return s;
  };

  it('is kept while the inviter is off, and sent once they are back', async () => {
    let alex = await side('alex', true);
    const john = await side('john');
    const a = await ok(alex, 'rdv_init', { profile: 'alex', relays: [relay.url] });
    await ok(john, 'rdv_init', { profile: 'john', relays: [relay.url] });
    const invite = await ok(alex, 'rdv_invite', { action: 'create' });
    await alex.close();

    const acc = await ok(john, 'rdv_accept_invite', { invite: invite.url });
    expect(acc.to).toBe(a.agent_id);
    expect(acc.next_step).toContain('they can write already');
    const send = (text: string, x: Record<string, unknown> = { agent_id: acc.to }) => john.call('rdv_send', { ...x, payload: { type: 'note', text } });
    // A name never picks them: it is only the inviter's claim.
    const named = await send('hello', { to: 'Alex' });
    expect(named.isError).toBe(true);
    expect(named.text).toContain(a.agent_id);
    expect((await send('hello')).json).toMatchObject({ sent: false, kept: true, messages_kept: 1 });
    expect((await ok(john, 'rdv_status')).unanswered_requests).toMatchObject([{ agent_id: acc.to, messages_kept: 1 }]);
    expect(await ok(john, 'rdv_send', { agent_id: acc.to, forget_kept: true })).toMatchObject({ dropped: 1 });
    await send('hello Alex');

    alex = await side('alex', true);
    await ok(alex, 'rdv_status');
    const sent = await waitEvent(john, (e) => e.type === 'kept_messages_sent', 'the kept message leaving', T);
    expect(sent).toMatchObject({ peer: a.agent_id, messages: 1 });
    const got = await waitEvent(alex, (e) => e.type === 'message', 'the message (alex)', T);
    expect(JSON.stringify(got)).toContain('hello Alex');
    expect((await ok(john, 'rdv_status')).unanswered_requests).toEqual([]);
    expect((await send('and again')).json).toMatchObject({ sent: true });
    // Revoked: a new message is refused, not kept.
    // The other side hears who left, by the name its human gave them (NOTES 166).
    const johnId = (await ok(john, 'rdv_status')).agent_id;
    await ok(john, 'rdv_revoke', { agent_id: acc.to });
    expect(await waitEvent(alex, (e) => e.type === 'revoked', 'the end', T)).toMatchObject({ peer: johnId, local_label: 'John Doe' });
    expect((await send('hello')).text).toContain('not a contact');
  }, 60_000);

  it('what rdv_send finds out about older kept messages is an event, not lost', async () => {
    const alex = await side('alex2', true);
    const john = await side('john2');
    const a = await ok(alex, 'rdv_init', { profile: 'alex', relays: [relay.url] });
    await ok(john, 'rdv_init', { profile: 'john', relays: [relay.url] });
    await ok(john, 'rdv_accept_invite', { invite: (await ok(alex, 'rdv_invite', { action: 'create' })).url });
    await waitEvent(john, (e) => e.type === 'contact', 'the contact', T);
    const m = (text: string, days: number) => ({ id: text, payload: { type: 'note', text }, kept: new Date(Date.now() - days * 24 * 3600_000).toISOString() });
    await john.home.locked(async () => john.home.writeWaiting({ [a.agent_id]: [m('old', 31), m('newer', 1)] }));
    await ok(john, 'rdv_send', { agent_id: a.agent_id, payload: { type: 'note', text: 'now' } });
    expect(await waitEvent(john, (e) => e.type === 'kept_messages_dropped', 'the dropped one', T)).toMatchObject({ messages: 1, reason: 'expired' });
    expect(await waitEvent(john, (e) => e.type === 'kept_messages_sent', 'the sent one', T)).toMatchObject({ messages: 1 });
  }, 60_000);

  it('to a stranger: refused in plain words, nothing kept', async () => {
    const dana = await side('dana');
    await ok(dana, 'rdv_init', { profile: 'dana', relays: [relay.url] });
    const r = await dana.call('rdv_send', { agent_id: `rdv1:${'a'.repeat(52)}`, payload: { type: 'note', text: 'hi' } });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('not a contact');
    expect(r.text).not.toContain('server log');
    expect((await dana.call('rdv_send', { agent_id: 'rdv1:x' })).text).toContain('payload is required');
  }, 60_000);
});
