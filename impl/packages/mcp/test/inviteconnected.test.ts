// NOTES 155: accepting an invite says itself whether it connected, so no call before or after is needed.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pendingNews } from '@rendezvous/cli/lib';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { makeSide, ok, type Side } from './flow.js';

let relay: TestRelay;
let root: string;
let sides: Side[];
beforeAll(async () => {
  relay = await startTestRelay();
});
afterAll(() => relay.close());
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rdv-connected-'));
  sides = [];
});
afterEach(async () => {
  for (const s of sides) await s.close();
  rmSync(root, { recursive: true, force: true });
});
async function side(name: string, inviteWaitMs: number) {
  const s = await makeSide(name, join(root, name), { elicit: () => ({ action: 'accept', content: { approve: true } }), unsafeInviteRelays: [relay.url], inviteWaitMs });
  sides.push(s);
  return s;
}

it('rdv_init with an invite returns connected, for a new agent and for one that exists, and it is no news then', async () => {
  const alex = await side('alex', 0);
  await ok(alex, 'rdv_init', { profile: 'alex', relays: [relay.url] });
  const link = async (label: string) => (await ok(alex, 'rdv_invite', { action: 'create', label })).url as string;

  const john = await side('john', 15_000);
  const made = await ok(john, 'rdv_init', { invite: await link('John'), relays: [relay.url] });
  expect(made).toMatchObject({ created: true, invite: { connected: true } });
  expect(made.invite.next_step).toContain('they are connected');
  expect(JSON.stringify(pendingNews(john.home) ?? null)).not.toContain('connected');

  const dana = await side('dana', 15_000);
  const first = await ok(dana, 'rdv_init', { relays: [relay.url] });
  const again = await ok(dana, 'rdv_init', { invite: await link('Dana') });
  expect(again).toMatchObject({ created: false, agent_id: first.agent_id, invite: { connected: true } });
}, 60_000);

it('an inviter who is off costs only the wait', async () => {
  const alex = await side('alex', 0);
  await ok(alex, 'rdv_init', { profile: 'alex', relays: [relay.url] });
  const url = (await ok(alex, 'rdv_invite', { action: 'create', label: 'John' })).url as string;
  await alex.close();
  sides = [];
  const john = await side('john', 500);
  const at = Date.now();
  const made = await ok(john, 'rdv_init', { invite: url, relays: [relay.url] });
  expect(Date.now() - at).toBeGreaterThanOrEqual(500);
  expect(made).toMatchObject({ created: true, invite: { connected: false } });
  expect(made.invite.next_step).toContain('they can write already');
  expect(await ok(john, 'rdv_send', { agent_id: made.invite.to, payload: { type: 'note', text: 'hi' } })).toMatchObject({ kept: true });
}, 60_000);
