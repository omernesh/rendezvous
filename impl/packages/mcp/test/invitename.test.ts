// Accepting an invite asks once what our user calls the inviter (NOTES 162), so their first "tell Alex hi" finds someone.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElicitRequest, ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { REQUEST_URI } from '@rendezvous/a2a';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TICK_NOTE, trueNote } from '../src/index.js';
import { makeSide, ok, type Side, waitEvent } from './flow.js';

let relay: TestRelay;
let root: string;
let sides: Side[] = [];
beforeAll(async () => {
  relay = await startTestRelay();
});
afterAll(() => relay.close());
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rdv-invitename-'));
});
afterEach(async () => {
  for (const s of sides) await s.close();
  sides = [];
  rmSync(root, { recursive: true, force: true });
});

const add = async (name: string, opts: Parameters<typeof makeSide>[2] = {}) => {
  const s = await makeSide(name, join(root, name), { unsafeInviteRelays: [relay.url], inviteWaitMs: 10_000, ...opts });
  sides.push(s);
  return s;
};
const yes = (content: Record<string, unknown> = {}): ElicitResult => ({ action: 'accept', content: { approve: true, ...content } });
/** Alex, with a link that carries `name`, or none. */
async function inviter(name?: string): Promise<{ alex: Side; url: string; id: string }> {
  const alex = await add('alex', { elicit: () => yes() });
  const id = (await ok(alex, 'rdv_init', { profile: 'alex', relays: [relay.url] })).agent_id as string;
  return { alex, id, url: (await ok(alex, 'rdv_invite', { action: 'create', ...(name ? { name } : {}) })).url };
}
/** John, whose human answers each form with the next answer, as shown when there is none. */
async function john(answers: Array<ElicitResult | (() => Promise<ElicitResult>)> = [], opts: Parameters<typeof makeSide>[2] = {}) {
  const asked: ElicitRequest['params'][] = [];
  const s = await add('john', { elicit: (p) => (asked.push(p), ((a) => (typeof a === 'function' ? a() : a))(answers.shift() ?? yes())), ...opts });
  return { s, asked, field: (i = 0) => (asked[i] as { requestedSchema: { properties: Record<string, { default?: unknown }> } }).requestedSchema.properties };
}

describe('the name asked when an invite is accepted', () => {
  it('one form with setup, the suggested name in it; "tell Alex hi" then works at once', async () => {
    const { alex, url, id } = await inviter();
    const j = await john();
    const r = await ok(j.s, 'rdv_init', { profile: 'john', relays: [relay.url], invite: url, invite_label: 'Alex' });
    expect(j.asked).toHaveLength(1);
    expect(j.asked[0].message).toContain('accept this invite?');
    expect(j.asked[0].message).toContain('Name in link: (none)');
    expect(j.asked[0].message).toContain('"Alex" (suggested by your assistant)');
    expect(j.field()).toMatchObject({ approve: { default: false }, label: { default: 'Alex' } });
    // The run that asked made the agent; the result that comes with the answer still says so.
    expect(r).toMatchObject({ created: true, invite: { connected: true, to: id, local_label: 'Alex' } });
    await ok(j.s, 'rdv_send', { to: 'Alex', payload: { type: 'note', text: 'hi' } });
    await waitEvent(alex, (e) => e.type === 'message', 'the hello', 10_000);
  }, 60_000);

  it('starts with the name in the link, marked as a claim; what the human types is what counts, also nothing', async () => {
    const { url } = await inviter('Alexander');
    const j = await john([yes({ label: '' })]);
    await ok(j.s, 'rdv_init', { profile: 'john', relays: [relay.url] });
    const r = await ok(j.s, 'rdv_accept_invite', { invite: url });
    expect(j.asked[0].message).toContain('"Alexander" (their own claim, not checked)');
    expect(j.field().label.default).toBe('Alexander');
    expect(r).toMatchObject({ connected: true, local_label: null });
    expect((await ok(j.s, 'rdv_status')).contacts[0].local_label ?? null).toBeNull();
    // A link that can't be used is refused without a question.
    expect((await j.s.call('rdv_accept_invite', { invite: url })).text).toContain('already a contact');
    expect(j.asked).toHaveLength(1);
  }, 60_000);

  it('"They may ask my assistant for things": off until ticked, then the inviter asks at once, also when they connect later (NOTES 176)', async () => {
    const { alex, url } = await inviter();
    const ask = (id: string) => alex.call('rdv_task', { action: 'request', agent_id: id, text: 'The notes, please' });
    const plain = await john();
    const p = await ok(plain.s, 'rdv_init', { profile: 'john', relays: [relay.url], invite: url });
    expect(plain.field().may_send_requests).toMatchObject({ title: 'They may ask my assistant for things', default: false });
    expect(p.invite).not.toHaveProperty('may_send_requests');
    expect((await ask(p.agent_id)).isError).toBe(true);

    const url2 = (await ok(alex, 'rdv_invite', { action: 'create' })).url;
    await alex.close();
    // Alex is offline: the tick waits with the request, also over a restart of John's app.
    const dir = join(root, 'dana');
    const make = () => makeSide('dana', dir, { unsafeInviteRelays: [relay.url], inviteWaitMs: 200, elicit: () => yes({ label: 'Alex', may_send_requests: true }) });
    let dana = await make();
    const d = await ok(dana, 'rdv_init', { profile: 'dana', relays: [relay.url], invite: url2 });
    expect(d.invite).toMatchObject({ connected: false, may_send_requests: true });
    await dana.close();
    dana = await make();
    sides.push(dana);
    const again = await add('alex', { elicit: () => yes() });
    await waitEvent(again, (e) => e.type === 'reverse_grant' && e.peer === d.agent_id, 'the rights', 20_000);
    const t = await ok(again, 'rdv_task', { action: 'request', agent_id: d.agent_id, text: 'The notes, please', capability: REQUEST_URI });
    // Each request still waits for Dana's own yes.
    const ev = await waitEvent(dana, (e) => e.type === 'task' && e.task_id === t.task_id, 'the request', 10_000);
    expect(ev).toMatchObject({ kind: 'received', state: 'submitted', capability: REQUEST_URI });
  }, 60_000);

  it('a no: nothing is sent, the agent just made stays, and the link still works', async () => {
    const { alex, url } = await inviter();
    const j = await john([{ action: 'decline' }, yes({ label: 'Al' })]);
    const r = await ok(j.s, 'rdv_init', { profile: 'john', relays: [relay.url], invite: url });
    expect(r).toMatchObject({ created: true, invite: { accepted: false, answer: 'declined' } });
    expect((await ok(alex, 'rdv_invite', { action: 'list' })).invites[0].status).toBe('open');
    expect(await ok(j.s, 'rdv_accept_invite', { invite: url })).toMatchObject({ connected: true, local_label: 'Al' });
  }, 60_000);

  it('answered after the call returned: the call says the agent is there, the event says both', async () => {
    const { url } = await inviter();
    let answer!: (r: ElicitResult) => void;
    const j = await john([() => new Promise((r) => (answer = r))], { formWaitMs: 200 });
    const args = { profile: 'john', relays: [relay.url], invite: url };
    const r = await ok(j.s, 'rdv_init', args);
    expect(r).toMatchObject({ status: 'awaiting_human', created: true, agent_id: expect.stringMatching(/^rdv1:/) });
    expect(r.note).toMatch(/^The agent was created.*repeat this call/);
    // Repeated as the note says: the same form, not a second one.
    expect(await ok(j.s, 'rdv_init', args)).toMatchObject({ status: 'awaiting_human', approval_id: r.approval_id });
    expect(j.asked).toHaveLength(1);
    answer(yes({ label: 'Alex' }));
    const ev = await waitEvent(j.s, (e) => e.type === 'approval' && e.approval_id === r.approval_id, 'the outcome', 20_000);
    expect(ev).toMatchObject({ outcome: 'decided', result: { created: true, invite: { connected: true, local_label: 'Alex' } } });
    expect(JSON.stringify(ev)).not.toContain(url.split('#')[1]);
  }, 60_000);

  it('a name that cannot be used is asked again; the agent just made stays, and the last answer still reports it', async () => {
    const { alex, url } = await inviter();
    const j = await john([yes({ label: 'a\u202eb' }), yes({ label: 'Alex' })]);
    const args = { profile: 'john', relays: [relay.url], invite: url };
    const no = await j.s.call('rdv_init', args);
    expect(no.isError).toBe(true);
    expect(no.text).toContain('ask your user for another name');
    expect(no.text).toContain('The invite was not accepted yet.');
    expect(no.text).not.toContain('Nothing was done yet');
    expect((await ok(alex, 'rdv_invite', { action: 'list' })).invites[0].status).toBe('open');
    expect(await ok(j.s, 'rdv_init', args)).toMatchObject({ created: true, invite: { connected: true, local_label: 'Alex' } });
    expect(j.asked).toHaveLength(2);
  }, 60_000);

  it('a form sent back without a yes: the note fits a box and Codex', async () => {
    const { url } = await inviter();
    const j = await john([{ action: 'accept', content: { approve: false } }]);
    await ok(j.s, 'rdv_init', { profile: 'john', relays: [relay.url] });
    expect((await ok(j.s, 'rdv_accept_invite', { invite: url })).note).toContain('tick the box, or choose True');
  }, 60_000);

  it('no form and no page: accepted on the word of the human, as before, and nobody is named', async () => {
    const { url } = await inviter('Alex');
    const headless = await add('headless', { approvalPage: { open: async () => false } });
    const r = await ok(headless, 'rdv_init', { profile: 'john', relays: [relay.url], invite: url, invite_label: 'Alex' });
    expect(r).toMatchObject({ created: true, invite: { connected: true, local_label: null } });
  }, 60_000);

  it('a page that waits unanswered is never passed by asking again', async () => {
    const { alex, url } = await inviter();
    const p = await add('page', { approvalPage: { open: async () => true } });
    await ok(p, 'rdv_init', { profile: 'john', relays: [relay.url] });
    for (let i = 0; i < 2; i++) expect(await ok(p, 'rdv_accept_invite', { invite: url })).toMatchObject({ status: 'awaiting_human', via: 'approval page' });
    expect((await ok(alex, 'rdv_invite', { action: 'list' })).invites[0].status).toBe('open');
  }, 60_000);

  it('Codex is told about True and False, the others about the box', async () => {
    const { url } = await inviter();
    const no: ElicitResult = { action: 'decline' };
    const j = await john([no], { clientInfo: { name: 'codex-mcp-client', version: '0.180.0' } });
    await ok(j.s, 'rdv_init', { profile: 'john', relays: [relay.url], invite: url });
    expect(j.asked[0].message).toContain(trueNote('Connect'));
    expect(j.asked[0].message).not.toContain('tick');
    const k: ElicitRequest['params'][] = [];
    const other = await add('kim', { elicit: (p) => (k.push(p), no) });
    await ok(other, 'rdv_init', { profile: 'kim', relays: [relay.url], invite: url });
    expect(k[0].message).toContain(TICK_NOTE);
  }, 60_000);
});
