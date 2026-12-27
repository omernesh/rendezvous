// Invite links from the chat (SPEC §5.2.3, NOTES 101): rdv_invite "create"
// behind an approval form, rdv_init with invite and rdv_accept_invite on the
// other side, and the inviter told with an invite_redeemed event.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newInviteSecret, parseInvite, inviteUrl, qrPng } from '@rendezvous/core';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import type { ElicitRequest } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { REMOTE_INSTRUCTIONS } from '../src/index.js';
import { type ElicitHandler, makeSide, ok, type Side, waitEvent } from './flow.js';

let relay: TestRelay;
let root: string;
let sides: Side[] = [];
beforeAll(async () => {
  relay = await startTestRelay();
});
afterAll(async () => {
  await relay.close();
});
afterEach(async () => {
  for (const s of sides) await s.close();
  sides = [];
  if (root) rmSync(root, { recursive: true, force: true });
});

/** A human who answers each form with the next answer (default: approve as shown). */
function human(...answers: Array<Record<string, unknown> | 'decline'>): { handler: ElicitHandler; asked: ElicitRequest['params'][] } {
  const asked: ElicitRequest['params'][] = [];
  return {
    asked,
    handler: (params) => {
      asked.push(params);
      const a = answers.shift() ?? {};
      if (a === 'decline') return { action: 'decline' };
      return { action: 'accept', content: { approve: true, ...a } };
    },
  };
}

async function side(name: string, opts: { elicit?: ElicitHandler; formWaitMs?: number; strict?: boolean } = {}, init = true) {
  root ??= mkdtempSync(join(tmpdir(), 'rdv-invite-mcp-'));
  // The test relay is ws://127.0.0.1: allowed only through the test option (review of PR #120); `strict` leaves it out.
  const s = await makeSide(name, join(root, name), { ...opts, ...(opts.strict ? {} : { unsafeInviteRelays: [relay.url] }) });
  sides.push(s);
  if (init) await ok(s, 'rdv_init', { public_pointer: true, profile: name, email: `${name}+${randomBytes(3).toString('hex')}@example.com`, relays: [relay.url] });
  return s;
}

describe('without a connection (NOTES 165)', () => {
  it('the inviter hears it with the link and in the status, the invited one with the refusal; neither once it works', async () => {
    root = mkdtempSync(join(tmpdir(), 'rdv-invite-mcp-'));
    const own = await startTestRelay();
    const port = Number(new URL(own.url).port);
    const alex = await makeSide('alex', join(root, 'alex'), { elicit: human().handler, unsafeInviteRelays: [own.url] });
    const dana = await makeSide('dana', join(root, 'dana'), { elicit: human().handler, unsafeInviteRelays: [own.url] });
    sides.push(alex, dana);
    await ok(alex, 'rdv_init', { profile: 'alex', relays: [own.url] });
    expect((await ok(alex, 'rdv_invite', { action: 'create' })).no_connection).toBeUndefined();
    expect((await ok(alex, 'rdv_status')).no_connection).toBeUndefined();

    await own.close();
    await vi.waitFor(async () => expect((await ok(alex, 'rdv_status')).no_connection).toContain('None of your relays can be reached'), 25_000);
    const made = await ok(alex, 'rdv_invite', { action: 'create' });
    expect(made).toMatchObject({ created: true, no_connection: expect.stringContaining('outgoing WebSocket') });
    const init = await ok(dana, 'rdv_init', { profile: 'dana', relays: [own.url], invite: made.url });
    expect(init.created).toBe(true);
    expect(init.invite.accepted).toBe(false);
    expect(init.invite.error).toContain('The relays named in the invite link could not be reached');

    const back = await startTestRelay(port);
    await vi.waitFor(async () => expect((await ok(alex, 'rdv_status')).no_connection).toBeUndefined(), 20_000);
    await back.close();
  }, 90_000);
});

describe('invite links from the chat', () => {
  it('create (form) -> rdv_init with invite -> contact at once, the inviter told; reuse waits; list and revoke', async () => {
    root = mkdtempSync(join(tmpdir(), 'rdv-invite-mcp-'));
    const h = human({ approve: false, change_terms: true, label: 'Dana' }, { tier: 'colleague', expires_days: 3 });
    const alex = await side('alex', { elicit: h.handler });
    const made = await ok(alex, 'rdv_invite', { action: 'create', label: 'Dan', name: 'Alex' });
    // The form said what it does, and the human changed the label there and the tier and the days in the full form.
    expect(h.asked).toHaveLength(2);
    expect(String(h.asked[0].message)).toContain('Whoever opens this link first becomes your contact at once');
    const msg = String(h.asked[1].message);
    expect(h.asked[1].requestedSchema.properties.label).toMatchObject({ default: 'Dana' });
    expect(msg).toContain('Whoever opens this link first becomes your contact at once');
    expect(msg).toContain('send it only to the person you mean');
    expect(msg).toContain('Your name in the link: "Alex"');
    expect((h.asked[1].requestedSchema.properties.tier as { enum: string[] }).enum).toEqual(['friend', 'colleague', 'business', 'stranger']);
    expect(made).toMatchObject({ created: true, tier: 'colleague', local_label: 'Dana', name: 'Alex', may_propose_meetings: true });
    expect(Date.parse(made.expires) - Date.now()).toBeGreaterThan(3 * 86_400_000 - 60_000);
    expect(Date.parse(made.expires) - Date.now()).toBeLessThan(3 * 86_400_000 + 60_000);
    expect(made.share_text).toContain(made.url);
    expect(made.qr_url).toBe(made.url.replace('/i#', '/qr#'));
    // Requests of any kind come with it unless the human unticks them, each still at the two gates (NOTES 127).
    expect(made).toMatchObject({ may_send_requests: true, invoke: [] });
    expect(msg).toContain('you approve each request before it starts and each answer before it leaves');
    const link = parseInvite(made.url, { unsafeAllowRelays: [relay.url] });
    expect(readFileSync(join(alex.home.dir, 'agent.json'), 'utf8')).not.toContain(link.secret);
    const alexId = (await ok(alex, 'rdv_status')).agent_id as string;

    // Dana's assistant: one call, with the link Dana pasted.
    const dana = await side('dana', {}, false);
    const init = await ok(dana, 'rdv_init', { profile: 'dana', relays: [relay.url], invite: `Accept this: ${made.url}`.slice('Accept this: '.length) });
    expect(init.created).toBe(true);
    expect(init.invite).toMatchObject({ to: alexId, name_in_link: { untrusted_peer_text: 'Alex' } });

    const red = await waitEvent(alex, (e) => e.type === 'invite_redeemed', 'invite_redeemed', 15_000);
    expect(red).toMatchObject({ invite_id: made.invite_id, peer: init.agent_id, local_label: 'Dana', tier: 'colleague' });
    expect(red.next_step).toContain('rdv_revoke');
    const c = await waitEvent(dana, (e) => e.type === 'contact' && e.peer === alexId, 'dana contact', 15_000);
    expect(c.local_label).toBeNull();
    await ok(dana, 'rdv_send', { agent_id: alexId, payload: { type: 'note', text: 'hi via invite' } });
    await waitEvent(alex, (e) => e.type === 'message' && e.from === init.agent_id, 'message', 10_000);

    // The same link again, by an agent that exists: an ordinary request for Alex's human.
    const eve = await side('eve');
    const again = await ok(eve, 'rdv_accept_invite', { invite: made.url });
    await waitEvent(alex, (e) => e.type === 'contact_request' && e.request_id === again.request_id, 'eve waits', 15_000);

    const list = await ok(alex, 'rdv_invite', { action: 'list' });
    expect(list.invites).toEqual([expect.objectContaining({ invite_id: made.invite_id, status: 'used', redeemed_by: init.agent_id, local_label: 'Dana' })]);
    expect(JSON.stringify(list)).not.toContain(link.secret);
    expect((await ok(alex, 'rdv_invite', { action: 'revoke', invite_id: made.invite_id })).note).toContain('already used');
    // The link is in the result once, never in the human log or later listings.
    expect(alex.humanLog.join('\n')).not.toContain(link.secret);
  }, 90_000);

  it('the short form: the terms in one line under the yes; "Change the terms first" makes nothing and asks in full (NOTES 159)', async () => {
    root = mkdtempSync(join(tmpdir(), 'rdv-invite-mcp-'));
    const h = human({}, { change_terms: true }, 'decline', { approve: false, change_terms: true }, { approve: false });
    const alex = await side('alex', { elicit: h.handler });
    const approve = (i: number) => h.asked[i].requestedSchema.properties.approve as { description?: string; default?: boolean };
    const made = await ok(alex, 'rdv_invite', { action: 'create', label: 'John' });
    expect(made).toMatchObject({ created: true, tier: 'friend', local_label: 'John', may_propose_meetings: true, may_send_requests: true });
    expect(approve(0)).toMatchObject({ default: false, description: 'As a friend: write, propose meetings, ask for things (you approve each). Works once, for 7 days' });
    expect(Object.keys(h.asked[0].requestedSchema.properties)).toEqual(['approve', 'label', 'change_terms']);
    expect(String(h.asked[0].message)).not.toContain('Don\'t ask again');

    // Both boxes ticked: still the full form, and a no there makes nothing.
    expect(await ok(alex, 'rdv_invite', { action: 'create', tier: 'stranger', may_propose_meetings: false, may_send_requests: false, expires_days: 1 })).toMatchObject({ approved: false });
    expect(approve(1).description).toBe('As a stranger: write. Works once, for 1 day');
    expect(h.asked[2].requestedSchema.properties).toMatchObject({ tier: { default: 'stranger' }, may_propose_meetings: { default: false }, may_send_requests: { default: false }, expires_days: { default: 1 } });
    expect(await ok(alex, 'rdv_invite', { action: 'create' })).toMatchObject({ approved: false });
    expect(Object.keys(h.asked[4].requestedSchema.properties)).toEqual(['approve', 'label', 'tier', 'may_propose_meetings', 'may_send_requests', 'expires_days', 'always_allow']);
    expect(h.asked).toHaveLength(5);
    expect((await ok(alex, 'rdv_invite', { action: 'list' })).invites).toHaveLength(1);
  }, 60_000);

  it('the short form answered after the call returned: the full form follows under the same approval', async () => {
    root = mkdtempSync(join(tmpdir(), 'rdv-invite-mcp-'));
    const h = human({ approve: false, change_terms: true, label: 'Dana' }, { tier: 'colleague' });
    const alex = await side('alex', { elicit: async (p) => (await new Promise((r) => setTimeout(r, 300)), h.handler(p)), formWaitMs: 0 });
    const ask = await ok(alex, 'rdv_invite', { action: 'create' });
    expect(ask).toMatchObject({ status: 'awaiting_human' });
    const ev = await waitEvent(alex, (e) => e.type === 'approval' && e.approval_id === ask.approval_id, 'the decision', 15_000);
    expect(ev).toMatchObject({ outcome: 'decided', result: { created: true, tier: 'colleague', local_label: 'Dana' } });
    expect(h.asked).toHaveLength(2);
    expect((await ok(alex, 'rdv_invite', { action: 'link', approval_id: ask.approval_id })).url).toContain('/i#');
  }, 60_000);

  it('each full form opens and has its outcome, also while the very same one is open', async () => {
    root = mkdtempSync(join(tmpdir(), 'rdv-invite-mcp-'));
    const open: Array<{ full: boolean; answer: (r: { action: 'accept' | 'decline'; content?: Record<string, unknown> }) => void }> = [];
    const alex = await side('alex', { formWaitMs: 0, elicit: (p) => new Promise((answer) => open.push({ full: !('change_terms' in (p as { requestedSchema: { properties: object } }).requestedSchema.properties), answer })) });
    const until = async (n: number) => {
      for (let i = 0; i < 200 && open.length < n; i++) await new Promise((r) => setTimeout(r, 20));
      expect(open).toHaveLength(n);
    };
    const create = async () => (await ok(alex, 'rdv_invite', { action: 'create' })).approval_id as string;
    const terms = { action: 'accept' as const, content: { approve: false, change_terms: true } };
    const base = open.length; // rdv_init asked nothing that stays open
    const first = await create();
    await until(base + 1);
    open[base].answer(terms);
    await until(base + 2);
    const second = await create();
    await until(base + 3);
    open[base + 2].answer(terms);
    await until(base + 4);
    expect([open[base + 1].full, open[base + 3].full]).toEqual([true, true]);
    open[base + 1].answer({ action: 'accept', content: { approve: true } });
    open[base + 3].answer({ action: 'decline' });
    expect(await waitEvent(alex, (e) => e.type === 'approval' && e.approval_id === first, 'the first outcome', 10_000)).toMatchObject({ outcome: 'decided', result: { created: true } });
    expect(await waitEvent(alex, (e) => e.type === 'approval' && e.approval_id === second, 'the second outcome', 10_000)).toMatchObject({ result: { approved: false } });
  }, 60_000);

  it('the link also comes as a QR code picture, only in the result that hands over the link', async () => {
    root = mkdtempSync(join(tmpdir(), 'rdv-invite-mcp-'));
    const alex = await side('alex', { elicit: human().handler });
    const r = await alex.call('rdv_invite', { action: 'create' });
    const url = (r.json as { url: string }).url;
    expect(r.images).toEqual([{ mimeType: 'image/png', data: Buffer.from(qrPng(url)!).toString('base64') }]);
    expect((r.json as { qr_image: string }).qr_image).toContain('QR code image');
    expect((r.json as { next_step: string }).next_step).toContain('give them qr_url');
    expect((await alex.call('rdv_invite', { action: 'list' })).images).toEqual([]);
    expect((await alex.call('rdv_status')).images).toEqual([]);
    expect(readFileSync(join(alex.home.dir, 'events.jsonl'), { encoding: 'utf8', flag: 'a+' })).not.toContain('image/png');
  }, 60_000);

  it('a decline makes nothing; without a form it is refused and names the terminal command; revoke, bad and own links', async () => {
    root = mkdtempSync(join(tmpdir(), 'rdv-invite-mcp-'));
    const h = human('decline', {});
    const alex = await side('alex', { elicit: h.handler });
    expect(await ok(alex, 'rdv_invite', { action: 'create' })).toMatchObject({ approved: false, answer: 'declined' });
    expect((await ok(alex, 'rdv_invite', { action: 'list' })).invites).toEqual([]);

    const made = await ok(alex, 'rdv_invite', { action: 'create', may_propose_meetings: false, may_send_requests: false });
    expect(made).toMatchObject({ tier: 'friend', may_propose_meetings: false, may_send_requests: false });
    expect(alex.home.readAgentState().book.invites![made.invite_id].scope.invoke).toEqual({});
    // No name in the link unless the human asks (NOTES 105); the message to send still names them.
    expect(made.name).toBeNull();
    // No name asked for: no field for it. The rarely changed fields are one box away (NOTES 159).
    expect(String(h.asked[1].message)).not.toContain('Your name in the link');
    expect(Object.keys(h.asked[1].requestedSchema.properties)).toEqual(['approve', 'label', 'change_terms']);
    expect(parseInvite(made.url, { unsafeAllowRelays: [relay.url] }).name).toBeUndefined();
    expect(made.share_text).toContain('alex invites you');
    // Handed over verbatim: the result, the tools and both instruction sets say so.
    expect(made.next_step).toContain('exactly as returned and in full');
    expect(made.next_step).toContain('never shorten');
    for (const text of [REMOTE_INSTRUCTIONS(true), alex.client.getInstructions()]) expect(text).toContain('whole and unchanged');
    const { tools } = await alex.client.listTools();
    expect(tools.find((t) => t.name === 'rdv_invite')!.description).toContain('exactly as returned, in full');
    expect(tools.find((t) => t.name === 'rdv_accept_invite')!.description).toContain('ask your user for the full link');
    expect(await ok(alex, 'rdv_invite', { action: 'revoke', invite_id: made.invite_id })).toMatchObject({ status: 'revoked' });
    expect((await alex.call('rdv_invite', { action: 'revoke', invite_id: 'nope' })).text).toContain('no invite');
    const own = await alex.call('rdv_accept_invite', { invite: made.url });
    expect([own.isError, own.text]).toEqual([true, expect.stringContaining('your own')]);

    const plain = await side('plain');
    const refused = await plain.call('rdv_invite', { action: 'create' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('there is no confirm phrase for it');
    expect(refused.text).toContain('rdv invite create --tier friend');
    expect((await plain.call('rdv_invite', { action: 'create', tier: 'family' })).isError).toBe(true);

    // A revoked invite: the request waits for the human.
    const r = await ok(plain, 'rdv_accept_invite', { invite: made.url });
    await waitEvent(alex, (e) => e.type === 'contact_request' && e.request_id === r.request_id, 'request waits', 15_000);

    const bad = await plain.call('rdv_accept_invite', { invite: 'https://rendezvous.nesher.co/i#nope' });
    expect([bad.isError, bad.text]).toEqual([true, expect.stringContaining('not an invite')]);
    // Shortened with "…" (the 2026-11-01 failure) or cut short: the error says to ask for the full link.
    const cut = await plain.call('rdv_accept_invite', { invite: `${made.url.slice(0, 50)}…${made.url.slice(-12)}` });
    expect([cut.isError, cut.text]).toEqual([true, expect.stringContaining('ask the person who sent it for the full link, exactly as it was sent')]);
    expect((await plain.call('rdv_accept_invite', { invite: made.url.slice(0, -5) })).text).toContain('looks cut off');
    const expired = inviteUrl({ ...parseInvite(made.url, { unsafeAllowRelays: [relay.url] }), secret: newInviteSecret(), expires: new Date(Date.now() - 1000).toISOString() });
    expect((await plain.call('rdv_accept_invite', { invite: expired })).text).toContain('expired');
    // rdv_init with a bad link makes nothing.
    const fresh = await side('fresh', {}, false);
    expect((await fresh.call('rdv_init', { profile: 'fresh', relays: [relay.url], invite: 'nope' })).isError).toBe(true);
    expect(fresh.home.initialized()).toBe(false);

    // L4: without the test option, a link naming a ws:// (or local) relay is refused and nothing is made.
    const strict = await side('strict', { strict: true }, false);
    const strictInit = await strict.call('rdv_init', { profile: 'strict', relays: [relay.url], invite: made.url });
    expect([strictInit.isError, strictInit.text]).toEqual([true, expect.stringMatching(/not a usable invite link.*wss:\/\//)]);
    expect(strict.home.initialized()).toBe(false);
  }, 90_000);

  it("setup with an invite whose relay is down: the agent and its card are out, and the result says the invite was not sent", async () => {
    root = mkdtempSync(join(tmpdir(), 'rdv-invite-mcp-'));
    const alex = await side('alex', { elicit: human({}).handler });
    const made = await ok(alex, 'rdv_invite', { action: 'create' });
    const dead = 'ws://127.0.0.1:9';
    const url = inviteUrl({ ...parseInvite(made.url, { unsafeAllowRelays: [relay.url] }), relays: [dead] });
    const dana = await makeSide('dana', join(root, 'dana'), { unsafeInviteRelays: [relay.url, dead] });
    sides.push(dana);
    const r = await ok(dana, 'rdv_init', { profile: 'dana', email: 'dana.down@example.com', public_pointer: true, relays: [relay.url], invite: url });
    expect(r).toMatchObject({ created: true, card: { published: true, on_relays: [{ served: true }] }, invite: { accepted: false, note: expect.stringContaining('rdv_accept_invite') } });
    expect((await ok(alex, 'rdv_discover', { address: 'dana.down@example.com' })).found).toBe(1);
  }, 60_000);

  it('M1: approved after the call returned, the link is kept out of events.jsonl and handed to the asking client once', async () => {
    root = mkdtempSync(join(tmpdir(), 'rdv-invite-mcp-'));
    const h = human({});
    const alex = await side('alex', { elicit: h.handler, formWaitMs: 0 });
    const asked = await ok(alex, 'rdv_invite', { action: 'create', label: 'Dana' });
    expect(asked).toMatchObject({ status: 'awaiting_human', via: 'approval form' });
    const ev = await waitEvent(alex, (e) => e.type === 'approval' && e.tool === 'rdv_invite', 'the approval', 15_000);
    expect(ev.outcome).toBe('decided');
    expect(ev.result).toMatchObject({ created: true, local_label: 'Dana' });
    expect(ev.result.url).toBeUndefined();
    expect(ev.result.share_text).toBeUndefined();
    expect(ev.result.qr_url).toBeUndefined();
    expect(ev.held_for_you).toContain('rdv_invite action "link"');
    const got = await ok(alex, 'rdv_invite', { action: 'link', approval_id: ev.approval_id });
    expect(got.url).toMatch(/^https:\/\/rendezvous\.nesher\.co\/i#/);
    const secret = parseInvite(got.url, { unsafeAllowRelays: [relay.url] }).secret;
    expect(readFileSync(join(alex.home.dir, 'events.jsonl'), 'utf8')).not.toContain(got.url.split('#')[1]);
    expect(readFileSync(join(alex.home.dir, 'events.jsonl'), 'utf8')).not.toContain(secret);
    const again = await alex.call('rdv_invite', { action: 'link', approval_id: ev.approval_id });
    expect([again.isError, again.text]).toEqual([true, expect.stringContaining('nothing is held')]);
  }, 60_000);

  it('L3: the terminal command named without a form carries no text from the model', async () => {
    root = mkdtempSync(join(tmpdir(), 'rdv-invite-mcp-'));
    const plain = await side('plain');
    const r = await plain.call('rdv_invite', { action: 'create', name: 'Alex $(touch pwned)', label: '`id` Dana', invoke: ['https://example.com/x;rm'] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('rdv invite create --tier friend');
    expect(r.text).toContain('--name "<your name>" --label "<their name>"');
    expect(r.text).toContain('--invoke <capability-uri>');
    expect(r.text).not.toMatch(/touch pwned|`id`|x;rm/);
    expect(plain.humanLog.join('\n')).not.toMatch(/touch pwned|`id`|x;rm/);

    // The same for the backup and restore lines (re-review of PR #120): a model-chosen path with shell syntax is a placeholder.
    const evil = join(root, 'b$(touch pwned).rdvbackup');
    for (const action of ['create', 'restore'] as const) {
      const b = await plain.call('rdv_backup', { action, path: evil });
      expect(b.isError).toBe(true);
      expect(b.text).toContain(`rdv ${action === 'create' ? 'backup' : 'restore'} "<backup file>"`);
      expect(b.text).not.toContain('touch pwned');
    }
    expect(plain.humanLog.join('\n')).not.toContain('touch pwned');
    // Network (UNC) paths are refused for both, before any form or file access (re-review of PR #120).
    for (const action of ['create', 'restore'] as const) {
      const slash = await plain.call('rdv_backup', { action, path: '//evil.example/share/b.rdvbackup' });
      expect([slash.isError, slash.text]).toEqual([true, expect.stringContaining('not a network path')]);
      const unc = await plain.call('rdv_backup', { action, path: '\\\\evil.example\\share\\b.rdvbackup' });
      expect([unc.isError, unc.text]).toEqual([true, expect.stringMatching(process.platform === 'win32' ? /not a network path/ : /absolute path|network path/)]);
      if (process.platform === 'win32') {
        const dev = await plain.call('rdv_backup', { action, path: '\\\\?\\UNC\\evil.example\\share\\b.rdvbackup' });
        expect(dev.text).toContain('not a network path');
      }
    }
    const fine = join(root, 'my backup.rdvbackup');
    expect((await plain.call('rdv_backup', { action: 'create', path: fine })).text).toContain(`rdv backup "${fine}"`);
  }, 30_000);
});
