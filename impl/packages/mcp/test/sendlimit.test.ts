// NOTES 156: the assistant tells its user before too many messages end a contact (issue #225).
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { rdvArgv } from '../../cli/scenarios/harness.js';
import { startTestRelay } from '@rendezvous/core/testing';
import type { AgentState } from '@rendezvous/core';
import { expect, it } from 'vitest';
import { makeSide, ok, type Side, waitEvent } from './flow.js';

it('the inviter hears it at 40 and 50 of the 50 a day that the other side allows without saying so', async () => {
  const relay = await startTestRelay();
  const root = mkdtempSync(join(tmpdir(), 'rdv-limit-'));
  const sides: Side[] = [];
  const forms: string[] = [];
  const answers: Array<{ action: 'accept' | 'decline'; content?: Record<string, boolean> }> = [];
  try {
    for (const name of ['alex', 'john']) {
      sides.push(await makeSide(name, join(root, name), { elicit: (p) => {
        if (!p.message.includes('even if it ends the contact')) return { action: 'accept', content: { approve: true } };
        forms.push(p.message);
        return answers.shift() ?? { action: 'decline' };
      }, unsafeInviteRelays: [relay.url], inviteWaitMs: 15_000 }));
    }
    const [alex, john] = sides;
    await ok(alex, 'rdv_init', { profile: 'alex', relays: [relay.url] });
    const url = (await ok(alex, 'rdv_invite', { action: 'create', label: 'John' })).url as string;
    const made = await ok(john, 'rdv_init', { profile: 'john', invite: url, relays: [relay.url] });
    expect(made.invite.connected).toBe(true);
    await waitEvent(alex, (x) => x.type === 'invite_redeemed', 'invite_redeemed');
    await ok(alex, 'rdv_inbox'); // the new contact is no news any more

    const news: string[] = [];
    const send = async (n: number) => {
      const r = await ok(alex, 'rdv_send', { to: 'John', payload: { type: 'note', text: `n${n}` } });
      if (r.news) news.push(`${n}: ${r.news.line}`);
    };
    for (let i = 1; i <= 49; i++) await send(i);
    expect(news).toEqual(['40: Rendezvous: You sent John 40 of about 50 messages a day, about 10 left; going over ends the contact.']);
    const early = (await ok(alex, 'rdv_inbox', { limit: 200 })).events.find((x: { type: string }) => x.type === 'send_limit');
    expect(early).toMatchObject({ sent: 40, left: 10, next_step: expect.stringContaining('nothing has to wait yet') });
    expect(early).not.toHaveProperty('frees_at');
    // From a terminal: printed there, and in the same log.
    const peer = (await ok(alex, 'rdv_status')).contacts[0].agent_id as string;
    const { stdout } = await promisify(execFile)(process.execPath, rdvArgv(['send', peer, '--payload', '{"type":"note","text":"n50"}', '--home', alex.home.dir]), { windowsHide: true });
    expect(stdout).toMatch(/message limit: 50 of about 50 messages a day to John \(rdv1:.*\), none left; one more ends the contact\. The next one is free at \d{4}-\d\d-\d\d \d\d:\d\d\./);
    const e = await waitEvent(alex, (x) => x.type === 'send_limit' && x.sent === 50, 'send_limit');
    expect(e).toMatchObject({ local_label: 'John', allowed: 50, assumed: true, left: 0, frees_at: expect.any(String), summary: '50 of about 50 messages a day to John: none left; one more ends the contact.' });

    // And it is true: 50 arrive, the next one ends the contact there.
    await waitEvent(john, (x) => x.type === 'message' && JSON.stringify(x).includes('n50'), 'the 50th message', 30_000);
    expect((await ok(john, 'rdv_status')).contacts).toHaveLength(1);

    // The next one waits and the user is asked (NOTES 158). A no: it stays, and leaves by itself later.
    const note = (text: string) => ({ to: 'John', payload: { type: 'note', text } });
    const no = await ok(alex, 'rdv_send', note('n51'));
    expect(no).toMatchObject({ sent: false, waits: true, messages_waiting: 1, limit: 'about 50 a day', note: expect.stringContaining('said no') });
    expect(no.news.line).toContain('What you wrote to John waits: one more message now would end the contact.');
    expect(forms).toHaveLength(1);
    expect(forms[0]).toContain('John');
    const waiting = (await ok(alex, 'rdv_status')).contacts[0].messages_waiting_for_the_limit as number;
    expect(waiting).toBe(1);
    expect(forms).toHaveLength(1);
    expect((await ok(alex, 'rdv_inbox', { limit: 200 })).events.some((x: { type: string; next_step?: string }) => x.type === 'send_held' && x.next_step?.includes('send_held: true'))).toBe(true);
    const { stdout: listed } = await promisify(execFile)(process.execPath, rdvArgv(['kept', '--home', alex.home.dir]), { windowsHide: true });
    expect(listed).toContain('n51');
    expect((await ok(john, 'rdv_status')).contacts).toHaveLength(1);

    // "Never ask me again" alone, without the yes, is no yes.
    answers.push({ action: 'accept', content: { approve: false, never_ask: true } });
    expect((await ok(alex, 'rdv_send', { agent_id: peer, send_held: true })).sent).not.toBe(true);
    expect((await ok(alex, 'rdv_status')).may_end_contacts_without_asking).toBeUndefined();

    // With it: sent now, the contact ends there, and from here on nobody is asked.
    answers.push({ action: 'accept', content: { approve: true, never_ask: true } });
    expect(await ok(alex, 'rdv_send', { agent_id: peer, send_held: true })).toMatchObject({ sent: true, messages: waiting });
    expect((await ok(alex, 'rdv_status')).may_end_contacts_without_asking).toBe(true);
    expect(forms).toHaveLength(3);
    await send(52);
    expect(forms).toHaveLength(3);
    expect(news.at(-1)).toMatch(/^52: .*over the limit, which ends the contact\./);
    // And back, as the assistant may: it only narrows.
    expect(await ok(alex, 'rdv_send', { ask_over_limit: true })).toMatchObject({ ask_over_limit: true, changed: true });
    expect(await ok(alex, 'rdv_send', note('n53'))).toMatchObject({ waits: true, messages_waiting: 1 });
    expect(forms).toHaveLength(4);
    expect(await ok(alex, 'rdv_send', { agent_id: peer, forget_kept: true })).toMatchObject({ dropped: 1 });
    expect((alex.home.readAgentState() as AgentState).held).toBeUndefined();
    for (let i = 0; i < 100 && (await ok(john, 'rdv_status')).contacts.length; i++) await new Promise((r) => setTimeout(r, 100));
    expect((await ok(john, 'rdv_status')).contacts).toHaveLength(0);
  } finally {
    for (const s of sides) await s.close();
    await relay.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

it('only a yes sends what goes over the limit, also when there is room again by then', async () => {
  const relay = await startTestRelay();
  const root = mkdtempSync(join(tmpdir(), 'rdv-limit-'));
  const sides: Side[] = [];
  let forms = 0;
  let answer: () => Promise<{ action: 'accept' | 'decline'; content?: Record<string, boolean> }> = async () => ({ action: 'decline' });
  try {
    for (const name of ['alex', 'john']) {
      sides.push(await makeSide(name, join(root, name), { elicit: (p) => (p.message.includes('even if it ends the contact') ? (forms++, answer()) : { action: 'accept', content: { approve: true } }), unsafeInviteRelays: [relay.url], inviteWaitMs: 15_000 }));
    }
    const [alex, john] = sides;
    await ok(alex, 'rdv_init', { profile: 'alex', relays: [relay.url] });
    await ok(john, 'rdv_init', { profile: 'john', invite: (await ok(alex, 'rdv_invite', { action: 'create', label: 'John' })).url, relays: [relay.url] });
    await waitEvent(alex, (x) => x.type === 'invite_redeemed', 'invite_redeemed');
    const agent_id = (await ok(alex, 'rdv_status')).contacts[0].agent_id as string;
    /** As if `used` of the 50 a day were sent just now. */
    const used = (n: number) => alex.home.locked(async () => alex.home.writeAgentState({ ...(alex.home.readAgentState() as AgentState), sent: { [agent_id]: { at: Array(n).fill(Date.now()) } } }));
    const waiting = () => (alex.home.readAgentState() as AgentState).held?.[agent_id]?.length ?? 0;
    const send = (text: string) => ok(alex, 'rdv_send', { agent_id, payload: { type: 'note', text } });
    await used(50);
    for (let i = 1; i <= 4; i++) await send(`w${i}`);
    expect(waiting()).toBe(4);
    forms = 0;

    // Room for one before it is called: nobody is asked, one leaves, the others wait.
    await used(49);
    expect(await ok(alex, 'rdv_send', { agent_id, send_held: true })).toMatchObject({ sent: false, waits: true, messages_waiting: 3, messages_sent: 1, frees_at: expect.any(String) });
    expect(forms).toBe(0);
    // Room for one while the form is open, and a no: the same.
    const freed = (a: Awaited<ReturnType<typeof answer>>) => async () => (await used(49), a);
    answer = freed({ action: 'decline' });
    expect(await ok(alex, 'rdv_send', { agent_id, send_held: true })).toMatchObject({ sent: false, messages_waiting: 2, messages_sent: 1 });
    expect(forms).toBe(1);
    // "Never ask me again" without the yes sets nothing.
    answer = freed({ action: 'accept', content: { approve: false, never_ask: true } });
    expect(await ok(alex, 'rdv_send', { agent_id, send_held: true })).toMatchObject({ messages_waiting: 1, messages_sent: 1 });
    expect((await ok(alex, 'rdv_status')).may_end_contacts_without_asking).toBeUndefined();
    // A yes is a yes to all of it, room or not, and "Never ask me again" with it is kept.
    answer = async () => ({ action: 'decline' });
    await send('w5');
    expect(waiting()).toBe(2);
    answer = freed({ action: 'accept', content: { approve: true, never_ask: true } });
    expect(await ok(alex, 'rdv_send', { agent_id, send_held: true })).toMatchObject({ sent: true, messages: 2 });
    expect((await ok(alex, 'rdv_status')).may_end_contacts_without_asking).toBe(true);
  } finally {
    for (const s of sides) await s.close();
    await relay.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
