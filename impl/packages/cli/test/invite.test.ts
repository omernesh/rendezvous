// Invite links (SPEC §5.2.3, NOTES 101) with real `rdv` processes on the
// in-memory relay: the inviter makes a link, a new person runs one command
// with it, and they are contacts.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseInvite } from '@rendezvous/core';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { unsafeInviteRelays } from '../src/invites.js';
import type { Ctx, Tty } from '../src/commands.js';
import { init as initCmd } from '../src/commands.js';
import { Home } from '../src/home.js';
import { inviteAccept } from '../src/invites.js';
import { Output } from '../src/output.js';
import { Listener, rdv } from '../scenarios/harness.js';

describe('rdv invite', () => {
  let relay: TestRelay;
  let root: string;
  beforeAll(async () => {
    relay = await startTestRelay();
    root = mkdtempSync(join(tmpdir(), 'rdv-invite-'));
    // The test relay is ws://127.0.0.1: the `rdv` processes allow it only through the test hook (review of PR #120).
    process.env.RDV_TEST_UNSAFE_INVITE_RELAYS = relay.url;
  });
  afterAll(async () => {
    delete process.env.RDV_TEST_UNSAFE_INVITE_RELAYS;
    await relay.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('contact request to an address with no agent is sent and names the invite command (NOTES 120)', async () => {
    const home = join(root, 'asker');
    await rdv(['init', '--profile', 'asker', '--email', 'alex.asks@example.com', '--relay', relay.url], home);
    const sent = (await rdv(['contact', 'request', 'nobody.here@example.com'], home)).lines[0];
    expect(sent).toMatchObject({ event: 'request-sent', via: 'topic', agent_found: false });
    const johnHome = join(root, 'listed');
    await rdv(['init', '--profile', 'john', '--email', 'john.listed@doe.com', '--relay', relay.url, '--public-pointer'], johnHome);
    await rdv(['card', 'publish'], johnHome);
    expect((await rdv(['contact', 'request', 'john.listed@doe.com'], home)).lines[0]).toMatchObject({ via: 'topic', agent_found: true });
  });

  it('contact link: printed by its owner, with a file for print, and used to ask for contact (NOTES 130)', async () => {
    const john = join(root, 'card-john');
    await rdv(['init', '--profile', 'john', '--email', 'john.card@doe.com', '--relay', relay.url, '--public-pointer'], john);
    await rdv(['card', 'publish'], john);
    const file = join(root, 'card.svg');
    const l = (await rdv(['contact', 'link', '--qr', file], john)).lines[0] as unknown as { link: string; readable_link: string };
    expect(l.readable_link).toBe('https://rendezvous.nesher.co/to#john.card@doe.com');
    expect(readFileSync(file, 'utf8')).toMatch(/^<svg /);
    const sig = (await rdv(['contact', 'signature', '--name', 'John'], john)).lines[0] as unknown as Record<string, string>;
    expect(sig.signature).toMatch(/^John\nMessage my AI agent: /);
    for (const k of ['signature', 'signature_html', 'profile_line']) expect(sig[k]).toContain(l.link);
    expect(sig.signature_page).toMatch(/\/qr#to\.[\w-]{46}&sign=John$/);
    const alex = join(root, 'card-alex');
    await rdv(['init', '--profile', 'alex', '--relay', relay.url], alex);
    expect((await rdv(['contact', 'request', l.link], alex)).lines[0]).toMatchObject({ event: 'request-sent', via: 'card' });
    expect((await rdv(['contact', 'request', l.readable_link], alex)).lines[0]).toMatchObject({ event: 'request-sent', via: 'topic', to: 'john.card@doe.com' });
  });

  it('asks in the human\'s own terminal what they call the inviter, and only there (NOTES 177)', async () => {
    const alexHome = join(root, 'named-alex');
    await rdv(['init', '--profile', 'alex', '--relay', relay.url], alexHome);
    const link = async () => (await rdv(['invite', 'create'], alexHome)).lines[0].url as string;
    const names = (h: Home) => Object.values((h.readAgentState() as { book: { outstanding: Record<string, { label?: string }> } }).book.outstanding).map((o) => o.label);
    const term = (answers: string[], interactive = true) => {
      const said: string[] = [];
      const tty: Tty = { interactive, say: (t) => void said.push(t), ask: async () => answers.shift()!, secret: async () => '' };
      return { tty, said, answers };
    };
    const text: string[] = [];
    class Capture extends Output {
      override emit(_obj: object, human?: string): void {
        if (human !== undefined) text.push(human);
      }
    }
    const ctx = (home: Home, values: Ctx['values'], positionals: string[], tty: Tty): Ctx => ({ home, out: new Capture(values.json === true), values, positionals, tty });

    // A new person: a name that can't be one is asked again, and the steps printed are those of the invite.
    const john = new Home(join(root, 'named-john'));
    const t = term(['x'.repeat(500), ' Alex ']);
    await initCmd(ctx(john, { relay: [relay.url], invite: await link() }, [], t.tty));
    expect(t.said).toHaveLength(1);
    expect(names(john)).toEqual(['Alex']);
    expect(text.join('\n')).toContain('rdv send Alex "Hi"');
    expect(text.join('\n')).not.toContain('Next steps');

    // The same command with an agent here keeps it; with anything else to set, it refuses, and asks nothing.
    const before = (john.readAgentState() as { secretKey: string }).secretKey;
    expect(before).toBeTruthy();
    await initCmd(ctx(john, { invite: await link() }, [], term(['Lex']).tty));
    expect((john.readAgentState() as { secretKey: string }).secretKey).toBe(before);
    expect(names(john)).toContain('Lex');
    const unasked = term(['Mallory']);
    await expect(initCmd(ctx(john, { invite: await link(), email: ['john@doe.com'] }, [], unasked.tty))).rejects.toThrow(/already exists/);
    expect(unasked.answers).toEqual(['Mallory']);

    // An agent that exists: asked too; Enter for no name.
    for (const [who, answers, want] of [['named-dana', ['Alex'], 'Alex'], ['named-kim', [''], undefined]] as const) {
      const home = new Home(join(root, who));
      await rdv(['init', '--relay', relay.url], home.dir);
      await inviteAccept(ctx(home, {}, [await link()], term([...answers]).tty));
      expect(names(home)).toEqual([want]);
    }
    // Not asked: with --json, and without a terminal (an assistant's shell).
    for (const [who, values, interactive] of [['named-json', { json: true }, true], ['named-pipe', {}, false]] as const) {
      const home = new Home(join(root, who));
      await rdv(['init', '--relay', relay.url], home.dir);
      const never = term(['Mallory'], interactive);
      await inviteAccept(ctx(home, values, [await link()], never.tty));
      expect(never.answers).toEqual(['Mallory']);
      expect(names(home)).toEqual([undefined]);
    }
  }, 40_000);

  it('create -> init --invite -> contacts at once; reuse waits for the human; list and revoke', async () => {
    const alexHome = join(root, 'alex');
    await rdv(['init', '--profile', 'alex', '--email', 'alex@example.com', '--relay', relay.url], alexHome);
    const alexId = (await rdv(['whoami'], alexHome)).lines[0].id as string;

    const made = (await rdv(['invite', 'create', '--tier', 'colleague', '--label', 'John', '--expires', '3d'], alexHome)).lines[0];
    expect(made).toMatchObject({ event: 'invite', tier: 'colleague', label: 'John' });
    // No name in the link by default (NOTES 105); the message to send names the profile.
    expect(made.name).toBeUndefined();
    expect(made.share_text).toContain('alex invites you');
    expect(made.url).toMatch(/^https:\/\/rendezvous\.nesher\.co\/i#[A-Za-z0-9_-]+$/);
    expect(made.share_text).toContain(made.url);
    expect(made.qr_url).toBe(made.url.replace('/i#', '/qr#'));
    // Requests of any kind come with it (NOTES 127), unless --no-requests.
    expect(Object.keys(made.scope.invoke)).toContain('https://rendezvous.nesher.co/ext/request/v1');
    const less = (await rdv(['invite', 'create', '--no-requests'], alexHome)).lines[0];
    expect(Object.keys(less.scope.invoke)).not.toContain('https://rendezvous.nesher.co/ext/request/v1');
    expect(Object.keys(less.scope.invoke)).toContain('https://rendezvous.nesher.co/ext/meetings/v1');
    await rdv(['invite', 'revoke', less.invite_id], alexHome);
    const link = parseInvite(made.url, { unsafeAllowRelays: [relay.url] });
    expect(link).toMatchObject({ agentId: alexId, relays: [relay.url] });
    expect(link.name).toBeUndefined();
    // Only a hash is kept: the secret is nowhere in the home.
    expect(readFileSync(join(alexHome, 'agent.json'), 'utf8')).not.toContain(link.secret);

    const alexL = new Listener('alex', alexHome);
    const johnHome = join(root, 'john');
    let johnL: Listener | undefined;
    try {
      await alexL.waitFor((l) => l.event === 'ready', 'ready', 10_000);
      // The new person: one command, no address, no publishing.
      const init = await rdv(['init', '--profile', 'john', '--relay', relay.url, '--invite', made.url], johnHome);
      expect(init.lines[0]).toMatchObject({ event: 'init' });
      expect(init.lines[1]).toMatchObject({ event: 'request-sent', via: 'invite', to: alexId });
      expect(init.lines[1].name_in_link).toBeUndefined();
      const johnId = init.lines[0].id as string;

      const red = await alexL.waitFor((l) => l.event === 'invite-redeemed', 'invite redeemed', 15_000);
      expect(red).toMatchObject({ invite_id: made.invite_id, invite_label: 'John', peer: johnId, tier: 'colleague', label: 'John' });
      johnL = new Listener('john', johnHome);
      await johnL.waitFor((l) => l.event === 'contact' && l.peer === alexId, 'john gets the grant', 15_000);
      await rdv(['send', alexId, '--json', '{"type":"note","text":"hi from the invite"}'], johnHome);
      const msg = await alexL.waitFor((l) => l.event === 'message', 'alex gets the message', 10_000);
      expect(msg.payload).toMatchObject({ text: 'hi from the invite' });

      // Someone else with the same link: used up, an ordinary pending request.
      const daveHome = join(root, 'dave');
      await rdv(['init', '--profile', 'dave', '--relay', relay.url], daveHome);
      const sent = await rdv(['invite', 'accept', made.url], daveHome);
      expect(sent.lines[0]).toMatchObject({ event: 'request-sent', via: 'invite', to: alexId });
      const asked = await alexL.waitFor((l) => l.event === 'request' && l.id === sent.lines[0].request_id, 'dave waits', 15_000);
      // Dave never agreed to send his name (issue #195).
      expect(asked.greeting).toBe('Hello, I accept your invite.');
      expect(JSON.stringify(asked)).not.toMatch(/dave/i);
      expect(alexL.lines.filter((l) => l.event === 'invite-redeemed')).toHaveLength(1);

      const list = (await rdv(['invite', 'list'], alexHome)).lines;
      expect(list.filter((v) => v.invite_id !== less.invite_id)).toEqual([expect.objectContaining({ invite_id: made.invite_id, status: 'used', redeemed_by: johnId })]);
      expect(JSON.stringify(list)).not.toMatch(/hash|secret/);
      const revoked = (await rdv(['invite', 'revoke', made.invite_id], alexHome)).lines[0];
      expect(revoked).toMatchObject({ status: 'used' }); // already used: revoke the contact instead
    } finally {
      await Promise.all([alexL.stop(), johnL?.stop()]);
    }
  }, 90_000);

  it('a revoked invite, a family tier, and a bad link are refused clearly', async () => {
    const home = join(root, 'inviter2');
    await rdv(['init', '--profile', 'ann', '--relay', relay.url], home);
    const made = (await rdv(['invite', 'create', '--name', 'Ann', '--no-meetings'], home)).lines[0];
    expect(made.tier).toBe('friend');
    expect(made.scope.may_propose_meetings).toBe(false);
    // --name puts a name in the link (the owner asked for it).
    expect(parseInvite(made.url, { unsafeAllowRelays: [relay.url] }).name).toBe('Ann');
    expect((await rdv(['invite', 'revoke', made.invite_id], home)).lines[0]).toMatchObject({ status: 'revoked' });
    expect((await rdv(['invite', 'list'], home)).lines[0]).toMatchObject({ status: 'revoked' });
    expect((await rdv(['invite', 'revoke', 'nope'], home, { check: false })).stderr).toMatch(/no invite nope/);

    const family = await rdv(['invite', 'create', '--tier', 'family'], home, { check: false });
    expect([family.code, family.stderr]).toEqual([2, expect.stringMatching(/tiers friend, colleague, business, stranger/)]);
    expect((await rdv(['invite', 'create', '--expires', '45d'], home, { check: false })).stderr).toMatch(/at most 30 days/);

    const fresh = join(root, 'fresh');
    const bad = await rdv(['init', '--profile', 'x', '--relay', relay.url, '--invite', 'https://rendezvous.nesher.co/i#nope'], fresh, { check: false });
    expect(bad.code).toBe(2);
    expect(bad.stderr).toMatch(/not an invite/);
    // Nothing was made for a bad link.
    expect((await rdv(['whoami'], fresh, { check: false })).code).not.toBe(0);

    // Muse Network's link (made up): said what it is, not repeated, nothing made (NOTES 123).
    const museLink = 'https://muse.ai/peer/accept?pv=EXAMPLE_not_a_real_invite_0123456789';
    for (const text of [museLink, `Connect our Muses: ${museLink}#EXAMPLE_fragment_0123456789`]) {
      const muse = await rdv(['init', '--profile', 'x', '--relay', relay.url, '--invite', text], fresh, { check: false });
      expect([muse.code, muse.stderr]).toEqual([2, expect.stringMatching(/Muse Network invite, not a Rendezvous one.*accept it in your own Muse app/)]);
      expect(muse.stderr).not.toContain('EXAMPLE');
    }
    expect((await rdv(['whoami'], fresh, { check: false })).code).not.toBe(0);

    // A link shortened with "…": the error says to ask for the full link.
    const cut = await rdv(['invite', 'accept', `${made.url.slice(0, 50)}…${made.url.slice(-10)}`], home, { check: false });
    expect([cut.code, cut.stderr]).toEqual([2, expect.stringMatching(/looks cut off.*ask the person who sent it for the full link/)]);
    const own = await rdv(['invite', 'accept', made.url], home, { check: false });
    expect(own.stderr).toMatch(/your own/);

    // L4: without the test hook a link naming a ws:// or local relay is refused before anything is sent or made.
    const strict = { env: { RDV_TEST_UNSAFE_INVITE_RELAYS: '' } };
    const other = join(root, 'strict');
    const refused = await rdv(['init', '--profile', 'strict', '--relay', relay.url, '--invite', made.url], other, { check: false, ...strict });
    expect([refused.code, refused.stderr]).toEqual([2, expect.stringMatching(/not a usable invite link.*wss:\/\//)]);
    expect((await rdv(['whoami'], other, { check: false })).code).not.toBe(0);

    // The test hook is honoured only under NODE_ENV=test: set in production, it opens nothing (re-review of PR #120).
    const prod = await rdv(['init', '--profile', 'strict', '--relay', relay.url, '--invite', made.url], other, {
      check: false,
      env: { NODE_ENV: 'production', RDV_TEST_UNSAFE_INVITE_RELAYS: relay.url },
    });
    expect([prod.code, prod.stderr]).toEqual([2, expect.stringMatching(/not a usable invite link.*wss:\/\//)]);
    expect(unsafeInviteRelays([], { NODE_ENV: 'production', RDV_TEST_UNSAFE_INVITE_RELAYS: relay.url })).toEqual([]);
    expect(unsafeInviteRelays([], { NODE_ENV: 'test', RDV_TEST_UNSAFE_INVITE_RELAYS: relay.url })).toEqual([relay.url]);
  }, 60_000);
});
