// NOTES 156: the assistant tells its user before too many messages end a contact (issue #225).
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { rdvArgv } from '../../cli/scenarios/harness.js';
import { startTestRelay } from '@rendezvous/core/testing';
import { expect, it } from 'vitest';
import { makeSide, ok, type Side, waitEvent } from './flow.js';

it('the inviter hears it at 40 and 50 of the 50 a day that the other side allows without saying so', async () => {
  const relay = await startTestRelay();
  const root = mkdtempSync(join(tmpdir(), 'rdv-limit-'));
  const sides: Side[] = [];
  try {
    for (const name of ['alex', 'john']) {
      sides.push(await makeSide(name, join(root, name), { elicit: () => ({ action: 'accept', content: { approve: true } }), unsafeInviteRelays: [relay.url], inviteWaitMs: 15_000 }));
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
    await send(51);
    expect(news.at(-1)).toBe('51: Rendezvous: You sent John 51 of about 50 messages a day, over the limit, which ends the contact.');
    for (let i = 0; i < 100 && (await ok(john, 'rdv_status')).contacts.length; i++) await new Promise((r) => setTimeout(r, 100));
    expect((await ok(john, 'rdv_status')).contacts).toHaveLength(0);
  } finally {
    for (const s of sides) await s.close();
    await relay.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
