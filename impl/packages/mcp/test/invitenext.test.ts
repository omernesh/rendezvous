// A contact request for an address nobody has an agent at leads to an invite link (NOTES 120).
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RdvMcpServer } from '../src/index.js';
import { type ElicitHandler, makeSide, ok, type Side, waitEvent } from './flow.js';

let relay: TestRelay;
let root: string;
let sides: Side[];
beforeAll(async () => {
  relay = await startTestRelay();
});
afterAll(() => relay.close());
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rdv-invitenext-'));
  sides = [];
});
afterEach(async () => {
  for (const s of sides) await s.close();
  rmSync(root, { recursive: true, force: true });
});

async function side(name: string, elicit?: ElicitHandler) {
  const s = await makeSide(name, join(root, name), { elicit, unsafeInviteRelays: [relay.url] });
  sides.push(s);
  return s;
}
const mail = (n: string) => `${n}+${randomBytes(4).toString('hex')}@example.com`;

describe('a contact request for an address with no agent', () => {
  it('is sent, says no agent was found, and leads to an invite that connects them', async () => {
    let forms = 0;
    const alex = await side('alex', () => (forms++, { action: 'accept', content: { approve: true } }));
    await ok(alex, 'rdv_init', { public_pointer: true, profile: 'alex', email: mail('alex'), relays: [relay.url] });
    const danaAt = mail('dana');
    const r = await ok(alex, 'rdv_request_contact', { target: danaAt, label: 'Dana' });
    expect(r).toMatchObject({ via: 'discovery probe', agent_found: false });
    expect(r.next_step).toContain('probably do not have Rendezvous yet');
    expect(r.next_step).toContain('rdv_invite with action "create" and label "Dana"');
    // Nothing is made on its own: no form yet, no invite.
    expect(forms).toBe(0);
    expect((await ok(alex, 'rdv_invite', { action: 'list' })).invites).toEqual([]);

    const made = await ok(alex, 'rdv_invite', { action: 'create', label: 'Dana' });
    expect(forms).toBe(1);

    // Asking again names the open invite instead of making a second one, and never repeats the link.
    const again = await ok(alex, 'rdv_request_contact', { target: danaAt, label: 'Dana' });
    expect(again).toMatchObject({ agent_found: false, open_invite: made.invite_id });
    expect(JSON.stringify(again)).not.toContain(made.url);

    const dana = await side('dana');
    const init = await ok(dana, 'rdv_init', { profile: 'dana', relays: [relay.url], invite: made.url });
    const c = await waitEvent(alex, (e) => e.type === 'invite_redeemed', 'the redeemed invite', 15_000);
    expect(c).toMatchObject({ peer: init.agent_id, local_label: 'Dana' });
  }, 60_000);

  it('says nothing about an invite when the address has a card, or the target is an agent ID', async () => {
    const alex = await side('alex');
    const john = await side('john');
    await ok(alex, 'rdv_init', { public_pointer: true, profile: 'alex', email: mail('alex'), relays: [relay.url] });
    const johnAt = mail('john');
    const j = await ok(john, 'rdv_init', { profile: 'john', email: johnAt, relays: [relay.url], public_pointer: true });
    await ok(john, 'rdv_publish_card');
    const byMail = await ok(alex, 'rdv_request_contact', { target: johnAt });
    expect(byMail.agent_found).toBe(true);
    expect(byMail).not.toHaveProperty('next_step');
    const byId = await ok(alex, 'rdv_request_contact', { target: j.agent_id });
    expect(byId).not.toHaveProperty('agent_found');
    expect(byId).not.toHaveProperty('next_step');
  }, 60_000);

  it('through a gateway, the assistant asks the user before making an invite', async () => {
    const alex = await side('alex');
    await ok(alex, 'rdv_init', { public_pointer: true, profile: 'alex', email: mail('alex'), relays: [relay.url] });
    const cloud = new RdvMcpServer({ home: alex.home, humanLog: () => {}, remote: { ask: () => 'https://gw.example.com/approve/x', assistantInvites: () => true } });
    try {
      const r = await cloud.invoke('rdv_request_contact', { target: mail('dana') });
      expect(r).toMatchObject({ ok: true, value: { agent_found: false } });
      const next = (r as { value: { next_step: string } }).value.next_step;
      expect(next).toContain('Ask your user:');
      expect(next).toContain('On yes, call');
    } finally {
      await cloud.close();
    }
  }, 60_000);
});
