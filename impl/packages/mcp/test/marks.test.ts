// The chat a request says it comes from, on the approval form (SPEC §5.2.5, NOTES 180).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newChatCode } from '@rendezvous/core';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { requestContactTo, withAgent } from '../../cli/src/commands.js';
import { rememberChat } from '../../cli/src/marks.js';
import { makeSide, ok, type Side, waitEvent } from './flow.js';

let relay: TestRelay;
let root: string;
const sides: Side[] = [];
beforeAll(async () => {
  relay = await startTestRelay();
  root = mkdtempSync(join(tmpdir(), 'rdv-mark-'));
});
afterAll(async () => {
  for (const s of sides) await s.close().catch(() => {});
  await relay.close();
  rmSync(root, { recursive: true, force: true });
});

it.each([true, false])('the form names the chat only when the code is ours (%s), and the assistant is not told', async (known) => {
  const shown: string[] = [];
  const make = async (name: string, elicit?: Parameters<typeof makeSide>[2]) => {
    const s = await makeSide(name, join(root, `${name}-${known}`), elicit);
    sides.push(s);
    await ok(s, 'rdv_init', { profile: name, email: `${name}-${known}@example.com`, relays: [relay.url], public_pointer: true });
    return s;
  };
  const john = await make('john', {
    elicit: (p) => {
      shown.push(String(p.message));
      return { action: 'accept', content: { approve: false } };
    },
  });
  const alex = await make('alex');
  await ok(john, 'rdv_publish_card');
  const johnId = (await ok(john, 'rdv_status')).agent_id as string;
  const code = known ? rememberChat(john.home, 'WhatsApp', 'Alex') : newChatCode();
  const sent = await withAgent(alex.home, (agent) => requestContactTo(alex.home, agent, johnId, undefined, { chat: code }));
  const event = await waitEvent(john, (e) => e.type === 'contact_request' && e.request_id === sent.id, 'the request', 15_000);
  expect(JSON.stringify([event, await ok(john, 'rdv_pending_requests')])).not.toMatch(/WhatsApp|"chat"/);
  await john.client.callTool({ name: 'rdv_grant', arguments: { request_id: sent.id } });
  expect(shown).toHaveLength(1);
  expect(shown[0].includes('This request says it comes from your WhatsApp chat with "Alex". Anyone who got that message could say so.')).toBe(known);
  expect(shown[0]).not.toContain(code);
}, 60_000);
