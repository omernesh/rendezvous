// Public is the recommended card (the owner's decision, NOTES 122); the user hears it before setup publishes (NOTES 138).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROBE_GREETING } from '@rendezvous/cli/lib';
import { DEMO_ROBOT_LINK, parseContactLink } from '@rendezvous/core';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeSide, ok, type Side } from './flow.js';

let root: string;
let relay: TestRelay;
const sides: Side[] = [];
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'rdv-public-'));
  relay = await startTestRelay();
});
afterAll(async () => {
  for (const s of sides) await s.close();
  await relay.close();
  rmSync(root, { recursive: true, force: true });
});
async function init(name: string, args: Record<string, unknown>) {
  const s = await makeSide(name, join(root, name));
  sides.push(s);
  return { s, r: await ok(s, 'rdv_init', { profile: 'alex', relays: [relay.url], ...(args.emails || args.phone ? { public_pointer: true } : {}), ...args }) };
}

describe('the public card at setup', () => {
  it('an address without public_pointer makes nothing: the assistant must ask the user first, in any app', async () => {
    for (const [name, args] of [['ask-mail', { emails: ['alex.ask@example.com'] }], ['ask-phone', { phone: '+14155550144' }]] as const) {
      const s = await makeSide(name, join(root, name));
      sides.push(s);
      const r = await s.call('rdv_init', { profile: 'alex', relays: [relay.url], ...args });
      expect([r.isError, r.text]).toEqual([true, expect.stringContaining('Tell your user first')]);
      expect(s.home.initialized()).toBe(false);
    }
  });

  it('setup itself puts the card on the relays: found by email or phone with no second step (issue #192)', async () => {
    const { s, r } = await init('mail', { emails: ['alex@example.com'] });
    expect(r).toMatchObject({ public_pointer: true, card: { published: true, on_relays: [{ address: 'alex@example.com', served: true }], tell_your_user: expect.stringContaining('take my email off') } });
    expect(await ok(s, 'rdv_discover', { address: 'alex@example.com' })).toMatchObject({ own_card_on_relays: true });
    expect((await init('phone', { phone: '+14155550123' })).r.public_pointer).toBe(true);
  });

  it('public_pointer: false keeps it off the relays', async () => {
    const { s, r } = await init('private', { emails: ['alex.private@example.com'], public_pointer: false });
    expect(r.public_pointer).toBe(false);
    expect(r.card).toBeUndefined();
    const { s: other } = await init('private-looker', {});
    expect((await ok(other, 'rdv_discover', { address: 'alex.private@example.com' })).found).toBe(0);
    expect((await s.call('rdv_publish_card')).isError).toBe(true);
  });

  it('one step takes the email off the card: others no longer find it', async () => {
    const at = 'alex.undo@example.com';
    const { s } = await init('undo', { emails: [at] });
    const { s: other } = await init('looker', {});
    expect((await ok(other, 'rdv_discover', { address: at })).found).toBe(1);
    const r = await ok(s, 'rdv_addresses', { action: 'make_private', address: at });
    expect(r).toMatchObject({ made_private: { address: at, public: false }, card_republished: true });
    expect((await ok(other, 'rdv_discover', { address: at })).found).toBe(0);
  });

  it('started from an invite, so without an address: the first one is public only after the user was asked, and then found (NOTES 186)', async () => {
    const at = 'alex.later@example.com';
    const { s, r } = await init('later', {});
    expect(r.public_pointer).toBe(false);
    const { s: other } = await init('later-looker', {});
    const asked = await s.call('rdv_addresses', { action: 'add', address: at });
    expect([asked.isError, asked.text]).toEqual([true, expect.stringContaining('Tell your user first')]);
    expect((await ok(s, 'rdv_addresses', { action: 'list' })).addresses).toEqual([]);
    expect(await ok(s, 'rdv_addresses', { action: 'add', address: at, public: true })).toMatchObject({ added: { address: at, public: true }, card_republished: true });
    expect((await ok(s, 'rdv_status')).public_pointer).toBe(true);
    expect((await ok(other, 'rdv_discover', { address: at })).found).toBe(1);
    // Said no: kept here, and nothing is published.
    const { s: no } = await init('later-no', {});
    expect(await ok(no, 'rdv_addresses', { action: 'add', address: 'alex.no@example.com', public: false })).toMatchObject({ added: { public: false }, card_republished: false });
    expect((await ok(no, 'rdv_status')).public_pointer).toBe(false);
  });

  it('a user who said no to a public card at setup keeps that when an address is added', async () => {
    const { s } = await init('said-no', { emails: ['alex.said-no@example.com'], public_pointer: false });
    expect(await ok(s, 'rdv_addresses', { action: 'add', address: 'alex.second@example.com', public: true })).toMatchObject({ card_republished: false });
    expect((await ok(s, 'rdv_status')).public_pointer).toBe(false);
  });

  it('an address added earlier on a card that is not public: the answer says what helps, and one step turns it on after the yes', async () => {
    const [at, two, hidden] = ['alex.first@example.com', 'alex.two@example.com', 'alex.hidden@example.com'];
    const { s } = await init('stuck', { emails: [at], public_pointer: false });
    const { s: other } = await init('stuck-looker', {});
    const added = await ok(s, 'rdv_addresses', { action: 'add', address: two, public: true });
    expect(added.note).toContain(`Ask your user first: "${at} and ${two} would go on a public card`);
    // The question first, whoever calls: without the yes nothing changes.
    for (const args of [{}, { address: at }]) {
      const asked = await s.call('rdv_addresses', { action: 'make_public', ...args });
      expect([asked.isError, asked.text]).toEqual([true, expect.stringContaining(`"${at} and ${two} would go on`)]);
    }
    expect(await ok(s, 'rdv_addresses', { action: 'make_public', public: false })).toMatchObject({ made_public: false });
    expect((await ok(s, 'rdv_status')).public_pointer).toBe(false);
    expect((await ok(other, 'rdv_discover', { address: at })).found).toBe(0);

    expect(await ok(s, 'rdv_addresses', { action: 'make_public', public: true })).toMatchObject({ card_republished: true, note: expect.stringContaining('now on a public card') });
    expect((await ok(s, 'rdv_status')).public_pointer).toBe(true);
    for (const x of [at, two]) expect((await ok(other, 'rdv_discover', { address: x })).found).toBe(1);
    // A private one goes on it by name only.
    await ok(s, 'rdv_addresses', { action: 'add', address: hidden, public: false });
    expect((await s.call('rdv_addresses', { action: 'make_public', address: 'nobody@example.com' })).text).toContain('not one of this agent');
    expect((await s.call('rdv_addresses', { action: 'make_public', public: true })).text).toContain('is public already');
    expect(await ok(s, 'rdv_addresses', { action: 'make_public', address: hidden, public: true })).toMatchObject({ made_public: { address: hidden, public: true } });
    expect((await ok(other, 'rdv_discover', { address: hidden })).found).toBe(1);
  });

  it('no relay answers: the agent is made all the same, and the result says nobody can find it yet', { timeout: 60_000 }, async () => {
    const { r } = await init('offline', { emails: ['alex.offline@example.com'], relays: ['ws://127.0.0.1:9'] });
    expect(r).toMatchObject({ created: true, card: { published: false, note: expect.stringContaining('nobody can find your user') } });
  });

  it('an agent that exists keeps its setting when setup runs again', async () => {
    const { s } = await init('kept', { emails: ['alex.kept@example.com'], public_pointer: false });
    expect(await ok(s, 'rdv_init', { profile: 'alex', emails: ['alex.kept@example.com'] })).toMatchObject({ created: false, public_pointer: false });
  });

  it('asking by email or phone without a greeting tells the relays no name', async () => {
    const own = await startTestRelay();
    try {
      const { s, r } = await init('asker', { relays: [own.url], emails: ['alex@example.com'], public_pointer: false });
      for (const target of ['john@doe.com', '+14155550199']) {
        const before = own.events.length;
        await ok(s, 'rdv_request_contact', { target });
        const seen = JSON.stringify(own.events.slice(before));
        expect(seen).toContain(PROBE_GREETING);
        expect(seen).not.toMatch(/alex's|alex@/i);
      }
      // By agent ID the request is encrypted, so it still says who asks, and the relay can't read that.
      const { s: john, r: j } = await init('asked', { relays: [own.url], profile: 'john', emails: ['john.other@doe.com'] });
      await ok(john, 'rdv_publish_card');
      await ok(s, 'rdv_request_contact', { target: String(j.agent_id) });
      await expect
        .poll(async () => JSON.stringify(await ok(john, 'rdv_pending_requests')), { timeout: 15_000 })
        .toContain("alex's agent would like to get in touch.");
      expect(JSON.stringify(own.events)).not.toMatch(/alex's agent/i);
      expect(r.created).toBe(true);
    } finally {
      await own.close();
    }
  }, 60_000);

  it('setup says what comes next, the welcome agent first; every way in names the same one (issues #172, #292)', async () => {
    const { s, r } = await init('next', {});
    expect(r.next_step).toContain(DEMO_ROBOT_LINK);
    expect(r.next_step).toMatch(/Only on a yes.*The welcome agent is resting/);
    expect((await ok(s, 'rdv_init', {})).next_step).toBeUndefined();
    expect(parseContactLink(DEMO_ROBOT_LINK)).toHaveProperty('agentId');
    const file = (p: string) => readFileSync(join(import.meta.dirname, '..', '..', '..', '..', p), 'utf8');
    for (const p of ['plugins/rendezvous/skills/rdv-onboarding/SKILL.md', 'site/agent.md']) {
      expect(file(p), p).toMatch(/Say hello to the welcome agent\?/);
      expect(file(p), p).toContain('The welcome agent is resting');
      expect(file(p), p).toContain(DEMO_ROBOT_LINK);
    }
    for (const p of ['site/install-gateway.sh', 'impl/deploy/demo/check.mjs']) expect(file(p), p).toContain(DEMO_ROBOT_LINK);
    expect(file('site/index.html')).toContain(`href="${new URL(DEMO_ROBOT_LINK).pathname}${new URL(DEMO_ROBOT_LINK).hash}"`);
  });

  it('with no address there is nothing to publish', async () => {
    expect((await init('none', {})).r.public_pointer).toBe(false);
  });

  it('the tool tells the assistant to say so first', async () => {
    const { s } = await init('desc', {});
    const tool = (await s.client.listTools()).tools.find((t) => t.name === 'rdv_init');
    expect(JSON.stringify(tool?.inputSchema)).toContain('tell your user first that it will be on a public card, and pass true only when they agreed');
  });
});
