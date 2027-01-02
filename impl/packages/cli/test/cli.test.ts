import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { defaultGreeting } from '../src/commands.js';
import { spawn as spawnChild } from 'node:child_process';
import { Listener, RDV_BIN, rdv, until } from '../scenarios/harness.js';
import { acquireLock, LockTimeoutError, writeAtomic } from '../src/fsutil.js';
import { clean, contactText, inboxText, Output, requestText } from '../src/output.js';
import { DEFAULT_INBOUND_SCOPE, DEFAULT_RELAYS, DEMO_ROBOT_LINK, type Contact, MEETINGS_CAPABILITY, type PendingRequest, scopeAllows } from '@rendezvous/core';
import { type Ctx, emptyState, type MeetingScope, meetingsAllowed, parseWindow, propose, receive } from '@rendezvous/a2a';
import { inboundMeetingScope, meetingScope } from '../src/negotiate.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'rdv-test-'));

describe('a profile without an agent (issue #174)', () => {
  it('names the profiles that have one, instead of suggesting a second identity', async () => {
    const user = tmp();
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: user, USERPROFILE: user };
    delete env.RDV_HOME;
    delete env.RDV_PROFILE;
    const run = async (...args: string[]) => {
      const r = spawnSync(process.execPath, [RDV_BIN, ...args], { encoding: 'utf8', env });
      return r.stdout + r.stderr;
    };
    expect(await run('whoami', '--profile', 'alex')).toContain('run "rdv init" first');
    await run('init', '--relay', 'wss://relay.example');
    const said = await run('whoami', '--profile', 'alex');
    expect(said).toContain('you already have one in the profile "default": leave out --profile');
    expect(await run('whoami')).not.toContain('no agent');
    // Outside ~/.rendezvous nothing is looked up.
    expect(await run('whoami', '--home', join(user, 'elsewhere'))).toContain('run "rdv init" first');
    rmSync(user, { recursive: true, force: true });
  }, 30_000);
  it('an agent in "default" does not greet people as "default"', () => {
    expect(defaultGreeting('default')).toBe('Hello, I would like to get in touch.');
    expect(defaultGreeting('default', 'Sammie')).toBe('Sammie would like to get in touch.');
    expect(defaultGreeting('alex')).toBe("alex's agent would like to get in touch.");
  });
});

describe('lock and atomic writes', () => {
  it('breaking a stale lock never removes a lock someone just took (security review L1)', async () => {
    const { breakStale } = await import('../src/fsutil.js');
    const dir = tmp();
    const path = join(dir, 'lock');
    const stale = JSON.stringify({ pid: 999999, host: hostname(), since: '2020-01-01T00:00:00Z' });
    writeFileSync(path, stale);
    // Waiter A breaks the stale lock and takes its own.
    breakStale(path, stale);
    const release = await acquireLock(path, { timeoutMs: 150 });
    const fresh = readFileSync(path, 'utf8');
    // Waiter B read the same stale content earlier and now tries to break it: A's lock survives.
    breakStale(path, stale);
    expect(readFileSync(path, 'utf8')).toBe(fresh);
    // And while another waiter holds the breaker, nobody removes the lock.
    writeFileSync(path, stale);
    writeFileSync(`${path}.break`, '');
    breakStale(path, stale);
    expect(readFileSync(path, 'utf8')).toBe(stale);
    release();
    rmSync(dir, { recursive: true, force: true });
  });

  it('listener.lock: one holder, owner named, dead owner broken, age alone never breaks a live one (issue #9)', async () => {
    const { tryLongLock } = await import('../src/fsutil.js');
    const dir = tmp();
    const path = join(dir, 'listener.lock');
    const first = tryLongLock(path, 'rdv listen', { heartbeatMs: 20, staleMs: 100 });
    expect(first.release).toBeTypeOf('function');
    await new Promise((r) => setTimeout(r, 250)); // older than staleMs, but the heartbeat keeps it fresh
    const second = tryLongLock(path, 'rdv-mcp', { staleMs: 100 });
    expect(second.owner).toMatch(new RegExp(`^rdv listen, pid ${process.pid} on `));
    first.release!();
    const third = tryLongLock(path, 'rdv-mcp');
    expect(third.release).toBeTypeOf('function');
    third.release!();
    // A crashed owner on this host: its lock is broken.
    writeFileSync(path, JSON.stringify({ pid: 999999, host: hostname(), since: '2020-01-01T00:00:00Z', role: 'rdv listen' }));
    const taken = tryLongLock(path, 'rdv-mcp');
    expect(taken.release).toBeTypeOf('function');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ pid: process.pid, role: 'rdv-mcp' });
    taken.release!();
    rmSync(dir, { recursive: true, force: true });
  });

  it('excludes a second holder until released', async () => {
    const dir = tmp();
    const path = join(dir, 'lock');
    const release = await acquireLock(path);
    await expect(acquireLock(path, { timeoutMs: 150 })).rejects.toBeInstanceOf(LockTimeoutError);
    release();
    const again = await acquireLock(path, { timeoutMs: 150 });
    again();
    rmSync(dir, { recursive: true, force: true });
  });

  it('breaks a lock left by a dead process on this host', async () => {
    const dir = tmp();
    const path = join(dir, 'lock');
    writeFileSync(path, JSON.stringify({ pid: 2 ** 22 + 12345, host: hostname(), since: new Date().toISOString() }));
    const release = await acquireLock(path, { timeoutMs: 500 });
    release();
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes atomically without leaving temp files', () => {
    const dir = tmp();
    const path = join(dir, 'a.json');
    writeAtomic(path, '{"a":1}', 0o600);
    writeAtomic(path, '{"a":2}', 0o600);
    expect(readFileSync(path, 'utf8')).toBe('{"a":2}');
    expect(readdirSync(dir)).toEqual(['a.json']);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('rdv commands', () => {
  let relay: TestRelay;
  let root: string;
  beforeAll(async () => {
    relay = await startTestRelay();
    root = tmp();
  });
  afterAll(async () => {
    await relay.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('init writes state, refuses to clobber it, and never prints the secret key', async () => {
    const home = join(root, 'solo');
    const init = await rdv(['init', '--profile', 'solo', '--email', 'Alex@Example.com', '--relay', relay.url], home);
    expect(init.lines[0].event).toBe('init');
    const state = JSON.parse(readFileSync(join(home, 'agent.json'), 'utf8'));
    if (process.platform !== 'win32') expect(statSync(join(home, 'agent.json')).mode & 0o777).toBe(0o600);
    const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    expect(config.addresses).toEqual([{ type: 'email', value: 'alex@example.com' }]);
    // The card advertises the meeting extensions (SPEC §7.5, issue #4), and tasks/v1 with the
    // capability this host routes to it (issue #36: only once routing works, SPEC §4.3).
    expect(state.card.capabilities).toEqual([
      'rdv/v1',
      'a2a/0.3',
      'https://rendezvous.nesher.co/ext/meetings/v1',
      'https://rendezvous.nesher.co/ext/meeting-cancel/v1',
      'https://rendezvous.nesher.co/ext/tasks/v1',
      'https://rendezvous.nesher.co/ext/files/v1', // file parts in tasks (issue #26)
      'https://rendezvous.nesher.co/ext/groups/v1', // group invites and joins (issue #77)
      'https://rendezvous.nesher.co/ext/receipts/v1', // delivery receipts (issue #104)
      'https://rendezvous.nesher.co/ext/request/v1',
    ]);

    const who = await rdv(['whoami'], home);
    expect(who.lines[0].id).toBe(init.lines[0].id);
    for (const out of [init.stdout, who.stdout]) expect(out).not.toContain(state.secretKey);

    const again = await rdv(['init', '--relay', relay.url], home, { check: false });
    expect(again.code).toBe(1);
    const usage = await rdv(['contact', 'grant'], home, { check: false });
    expect(usage.code).toBe(2);
  });

  it('rdv alone shows how to start, --help every command, and status names whoami (NOTES 177)', async () => {
    const run = (args: string[]) => spawnSync(process.execPath, [RDV_BIN, ...args], { encoding: 'utf8', windowsHide: true });
    const start = run([]);
    expect(start.status).toBe(2);
    expect(start.stdout.split('\n').length).toBeLessThan(15);
    for (const c of ['rdv init', 'rdv invite create', 'rdv listen', 'rdv connect', 'rdv --help']) expect(start.stdout).toContain(c);
    expect(run(['--help']).stdout).toContain('owner-secret set');
    expect(run(['status']).stderr).toContain('did you mean "rdv whoami"?');
  });

  it('first-run text: init prints next steps, whoami words the unpublished relays and the unset passphrase calmly (issue #58)', async () => {
    // Not execFileSync: it would freeze the relay, which runs in this process.
    const text = async (home: string, args: string[]) => (await promisify(execFile)(process.execPath, [RDV_BIN, ...args, '--home', home], { encoding: 'utf8', windowsHide: true })).stdout;
    // Public pointer on: init publishes the card itself (issue #192), then whoami and listen.
    const pub = join(root, 'ux-public');
    const a = await text(pub, ['init', '--profile', 'alex', '--email', 'alex@example.com', '--relay', relay.url, '--public-pointer']);
    expect(a).toContain('Next steps:');
    expect(a).toMatch(/published card on \d+ topic\(s\)/);
    expect(a).not.toContain('rdv card publish --profile alex');
    expect(a).toContain('rdv card publish --mirror --profile alex');
    // The link first: it needs no second terminal beside a running listen (NOTES 177).
    expect(a.indexOf('rdv card publish --mirror')).toBeLessThan(a.indexOf('rdv invite create --label <name> --profile alex'));
    expect(a.indexOf('rdv invite create --label <name> --profile alex')).toBeLessThan(a.indexOf('rdv listen --profile alex'));
    // No relay answers: the agent is made all the same, and init says how to publish later.
    const c = await text(join(root, 'ux-offline'), ['init', '--email', 'alex@example.com', '--relay', 'ws://127.0.0.1:9', '--public-pointer']);
    expect(c).toMatch(/fingerprint: rdv1:/);
    expect(c).toContain('Your card is not on the relays yet');
    expect(c).toContain('rdv card publish');
    // Public pointer off: nothing to publish, and the default profile needs no --profile.
    const priv = join(root, 'ux-private');
    const b = await text(priv, ['init', '--email', 'alex@example.com', '--relay', relay.url]);
    expect(b).not.toContain('rdv card publish');
    expect(b).toMatch(/\n {4}rdv invite create --label <name>\n/); // alone on its line: zsh takes no # note behind it
    expect(b).toContain('rdv listen');
    const json = await rdv(['init', '--email', 'alex@example.com', '--relay', relay.url], join(root, 'ux-json'));
    expect(json.lines[0].next_steps).toEqual([`rdv contact request "${DEMO_ROBOT_LINK}"`, 'rdv invite create --label <name>', 'rdv listen']);
    // whoami on a fresh home: no alarming first line, a calm optional line, relays "not published yet".
    const w = await text(priv, ['whoami']);
    expect(w.startsWith('OWNER PASSPHRASE')).toBe(false);
    expect(w).not.toContain('OWNER PASSPHRASE');
    expect(w).toContain('owner passphrase: not set (optional');
    expect(w).toContain(`${relay.url}: not published yet`);
    expect(w).not.toContain('no ok yet');
  });

  it('init --public is not an option: the error points at --public-pointer (issue #58)', async () => {
    const r = await rdv(['init', '--email', 'alex@example.com', '--relay', relay.url, '--public'], join(root, 'ux-bad'), { check: false });
    expect(r.code).toBe(2);
    expect(`${r.stdout}${r.stderr ?? ''}`).toContain('--public-pointer');
  });

  it('init without --relay uses the default public relays; an agent made with --relay keeps its own (NOTES 69)', async () => {
    const home = join(root, 'defaults');
    await rdv(['init', '--email', 'alex@example.com'], home);
    const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    expect(config.relays).toEqual([...DEFAULT_RELAYS]);
    const state = JSON.parse(readFileSync(join(home, 'agent.json'), 'utf8'));
    expect(state.card.rendezvous).toEqual(DEFAULT_RELAYS.map((relay, i) => ({ type: 'nostr', relay, pref: i + 1 })));
    const who = await rdv(['whoami'], home);
    expect(who.lines[0].relay_health).toEqual(DEFAULT_RELAYS.map((url) => ({ url, last_ok: null, last_error: null, cooldown_until: null, down_since: null })));

    const own = join(root, 'own-relay');
    await rdv(['init', '--email', 'john@doe.com', '--relay', relay.url], own);
    expect(JSON.parse(readFileSync(join(own, 'config.json'), 'utf8')).relays).toEqual([relay.url]);
    expect((await rdv(['whoami'], own)).lines[0].relay_health.map((r: { url: string }) => r.url)).toEqual([relay.url]);
  });

  it("whoami shows each relay's last OK, a blocking relay's reason and cooldown, and later commands skip it", async () => {
    const bad = await startTestRelay(0, { okFalse: 'blocked: kind 30417 is not allowed here' });
    try {
      const home = join(root, 'health');
      await rdv(['init', '--email', 'alex@example.com', '--relay', bad.url, '--relay', relay.url, '--public-pointer'], home);
      await rdv(['card', 'publish'], home);
      expect(bad.received).toHaveLength(1); // blocked: never retried
      const who = await rdv(['whoami'], home);
      const [b, g] = who.lines[0].relay_health;
      expect(b).toMatchObject({ url: bad.url, last_ok: null, last_error: { kind: 'blocked', message: 'blocked: kind 30417 is not allowed here' } });
      expect(Date.parse(b.cooldown_until)).toBeGreaterThan(Date.now());
      expect(g).toMatchObject({ url: relay.url, last_error: null, cooldown_until: null, down_since: null });
      expect(Date.parse(g.last_ok)).toBeGreaterThan(Date.now() - 60_000);
      const text = execFileSync(process.execPath, [RDV_BIN, 'whoami', '--home', home], { encoding: 'utf8', windowsHide: true });
      expect(text).toContain(`${bad.url}: not published yet; last error`);
      expect(text).toContain('(blocked): blocked: kind 30417 is not allowed here; cooling down until');
      // The cooldown is saved in the home, so the next process doesn't hammer the relay either.
      await rdv(['card', 'publish'], home);
      expect(bad.received).toHaveLength(1);
      // init --force starts over: a new key, and the old one's bans are dropped.
      await rdv(['init', '--force', '--email', 'alex@example.com', '--relay', bad.url], home);
      expect((await rdv(['whoami'], home)).lines[0].relay_health).toEqual([{ url: bad.url, last_ok: null, last_error: null, cooldown_until: null, down_since: null }]);
    } finally {
      await bad.close();
    }
  });

  it('several emails and phones: init dedupes, rdv address adds, removes, caps and canonicalizes', async () => {
    const home = join(root, 'multi');
    const state = () => JSON.parse(readFileSync(join(home, ['agent', 'json'].join('.')), 'utf8'));
    await rdv(
      ['init', '--email', 'alex@example.com', '--email', 'Alex@Work.Example.com', '--email', 'ALEX@example.com', '--phone', '+1 555 555 0123', '--phone', '+15555550124', '--phone', '+1-555-555-0123', '--relay', relay.url],
      home,
    );
    const four = [
      { type: 'email', value: 'alex@example.com' },
      { type: 'email', value: 'alex@work.example.com' },
      { type: 'phone', value: '+15555550123' },
      { type: 'phone', value: '+15555550124' },
    ];
    expect(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).addresses).toEqual(four);
    expect(state().card.discovery.addresses).toEqual(four);
    const list = await rdv(['address', 'list'], home);
    expect(list.lines.map((l) => [l.value, l.public, typeof l.topic])).toEqual(four.map((a) => [a.value, true, 'string']));

    // Duplicates (in any spelling) and bad input are refused; nothing changes.
    const created = state().card.created;
    expect((await rdv(['address', 'add', 'ALEX@WORK.example.com'], home, { check: false })).code).toBe(1);
    expect((await rdv(['address', 'add', '+1 (555) 555-0124'], home, { check: false })).code).toBe(1);
    expect((await rdv(['address', 'add', 'alex'], home, { check: false })).code).toBe(2);
    expect((await rdv(['address', 'add', '+12'], home, { check: false })).code).toBe(2);
    expect((await rdv(['address', 'add', 'x@example.com', '--public', '--private'], home, { check: false })).code).toBe(2);
    expect((await rdv(['address', 'remove', 'nobody@example.com'], home, { check: false })).code).toBe(1);
    expect(state().card.created).toBe(created);

    // Add: canonical, listed on a newer card; a private one is kept off the card.
    const add = await rdv(['address', 'add', 'Alex@Home.Example.com'], home);
    expect(add.lines[0]).toMatchObject({ event: 'address-added', address: { type: 'email', value: 'alex@home.example.com', public: true }, published: [] });
    expect(Date.parse(state().card.created)).toBeGreaterThan(Date.parse(created));
    expect(state().card.discovery.addresses.at(-1)).toEqual({ type: 'email', value: 'alex@home.example.com' });
    const priv = await rdv(['address', 'add', '+15555550125', '--private'], home);
    expect(priv.lines[0].address).toEqual({ type: 'phone', value: '+15555550125', public: false });
    expect(priv.lines[0].card_created).toBeUndefined();
    expect(state().card.discovery.addresses).toHaveLength(5);
    expect((await rdv(['whoami'], home)).lines[0].addresses.at(-1)).toEqual({ type: 'phone', value: '+15555550125', public: false });

    // The cap counts private addresses too.
    await rdv(['address', 'add', 'alex@a.example.com'], home);
    await rdv(['address', 'add', 'alex@b.example.com'], home);
    const full = await rdv(['address', 'add', 'alex@c.example.com'], home, { check: false });
    expect([full.code, full.stderr]).toEqual([1, expect.stringContaining('the most it may hold')]);

    // Private in one step (NOTES 122): off the card, still ours; doing it again changes nothing.
    const hid = await rdv(['address', 'private', 'alex@a.example.com'], home);
    expect(hid.lines[0]).toMatchObject({ event: 'address-made-private', address: { value: 'alex@a.example.com', public: false } });
    expect(state().card.discovery.addresses.map((a: { value: string }) => a.value)).not.toContain('alex@a.example.com');
    const once = state().card;
    await rdv(['address', 'private', 'alex@a.example.com'], home);
    expect(state().card).toEqual(once);
    expect((await rdv(['address', 'private', 'nobody@example.com'], home, { check: false })).code).toBe(1);

    // Remove: off the card and the config; the private one goes from the config only.
    const rm = await rdv(['address', 'remove', 'ALEX@work.example.com'], home);
    expect(rm.lines[0]).toMatchObject({ event: 'address-removed', address: { value: 'alex@work.example.com', public: true } });
    expect(state().card.discovery.addresses.map((a: { value: string }) => a.value)).not.toContain('alex@work.example.com');
    const before = state().card;
    await rdv(['address', 'remove', '+15555550125'], home);
    expect(state().card).toEqual(before);
    const left = await rdv(['address', 'list'], home);
    expect(left.lines.map((l) => l.value)).toEqual(['alex@example.com', '+15555550123', '+15555550124', 'alex@home.example.com', 'alex@a.example.com', 'alex@b.example.com']);

    // More than the cap at init is a usage error.
    const many = Array.from({ length: 9 }, (_, i) => ['--email', `alex+${i}@example.com`]).flat();
    expect((await rdv(['init', ...many, '--relay', relay.url], join(root, 'many'), { check: false })).code).toBe(2);
  });

  it('auto-grant above stranger needs --auto-grant-any-tier (security review L7)', async () => {
    const home = join(root, 'cap');
    await rdv(['init', '--email', 'cap@example.com', '--relay', 'ws://127.0.0.1:9'], home);
    const r = await rdv(['listen', '--auto-grant', 'spouse'], home, { check: false });
    expect([r.code, r.stderr]).toEqual([2, expect.stringContaining('--auto-grant-any-tier')]);
  });

  it('public pointer, lookup, card-file request with --in-person, auto-grant, revoke', async () => {
    const alexHome = join(root, 'alex');
    const johnHome = join(root, 'john');
    await rdv(['init', '--profile', 'alex', '--email', 'alex@example.com', '--relay', relay.url], alexHome);
    await rdv(['init', '--profile', 'john', '--email', 'john@doe.com', '--relay', relay.url, '--public-pointer'], johnHome);
    const pub = await rdv(['card', 'publish'], johnHome);
    expect(pub.lines[0].event).toBe('published');
    const found = await rdv(['lookup', 'john@doe.com'], alexHome);
    const card = found.lines[0].card;
    const cardFile = join(root, 'john-card.json');
    writeFileSync(cardFile, JSON.stringify(card));

    const johnL = new Listener('john', johnHome, ['--auto-grant', 'colleague', '--auto-grant-any-tier']);
    const alexL = new Listener('alex', alexHome);
    try {
      await johnL.waitFor((l) => l.event === 'ready', 'ready', 10_000);
      await alexL.waitFor((l) => l.event === 'ready', 'ready', 10_000);
      const bad = await rdv(['contact', 'request', cardFile, '--label', ' '], alexHome, { check: false });
      expect(bad.code).toBe(2);
      const req = await rdv(['contact', 'request', cardFile, '--in-person', '--greeting', 'hi', '--label', 'john@doe.com'], alexHome);
      expect(req.lines[0]).toMatchObject({ via: 'card', binding: 'in-person', label: 'john@doe.com' });
      await johnL.waitFor((l) => l.event === 'contact', 'john contact (auto-grant)', 10_000);
      await alexL.waitFor((l) => l.event === 'contact' && l.peer === card.id, 'alex contact', 10_000);
      const contacts = await until(
        async () => {
          const r = await rdv(['contact', 'list'], alexHome);
          return r.lines.length ? r.lines : undefined;
        },
        'alex contact list',
        10_000,
      );
      // John's grant sets what Alex may do; John's rights towards Alex stay the local default.
      expect(contacts[0]).toMatchObject({ peer: card.id, granted_tier: 'colleague', tier: 'stranger', inbound: 'default', binding: 'in-person' });
      // Alex's own grants: one without --tier keeps the tier he gave John before (NOTES 175).
      const grant = async (...more: string[]) => (await rdv(['contact', 'grant', card.id, ...more], alexHome)).lines[0];
      expect(await grant('--tier', 'family')).toMatchObject({ event: 'granted', tier: 'family', inbound: 'granted' });
      expect(await grant('--no-meetings')).toMatchObject({ event: 'granted', tier: 'family' });
      expect(await grant('--tier', 'stranger')).toMatchObject({ tier: 'stranger' });
      expect(await grant()).toMatchObject({ tier: 'stranger' });
      // The label Alex used, kept locally; the human can rename the contact.
      expect(contacts[0].label).toBe('john@doe.com');
      const renamed = await rdv(['contact', 'label', card.id, 'John Doe'], alexHome);
      expect(renamed.lines[0]).toMatchObject({ event: 'labeled', peer: card.id, label: 'John Doe' });
      expect((await rdv(['contact', 'label', 'rdv1:nobody', 'x'], alexHome, { check: false })).code).not.toBe(0);

      const rv = await rdv(['contact', 'revoke', card.id], alexHome);
      expect(rv.lines[0]).toMatchObject({ event: 'revoked', peer: card.id });
      const gone = await johnL.waitFor((l) => l.event === 'revoked', 'john sees revoke', 10_000);
      expect(gone.peer).toMatch(/^rdv1:/);
    } finally {
      await Promise.all([johnL.stop(), alexL.stop()]);
    }
  });

  it('grant with --invoke: deny by default, checked before sending, and the reverse grant carries invoke to the peer (issue #23)', async () => {
    const REVIEW = 'https://rendezvous.nesher.co/ext/review/v1';
    const alexHome = join(root, 'alex-inv');
    const johnHome = join(root, 'john-inv');
    await rdv(['init', '--profile', 'alex', '--email', 'alex@example.com', '--relay', relay.url], alexHome);
    await rdv(['init', '--profile', 'john', '--email', 'john@doe.com', '--relay', relay.url], johnHome);
    const cardFile = join(root, 'john-inv-card.json');
    writeFileSync(cardFile, JSON.stringify((await rdv(['whoami'], johnHome)).lines[0].card));
    const johnL = new Listener('john', johnHome, ['--auto-grant', 'friend', '--auto-grant-any-tier']);
    const alexL = new Listener('alex', alexHome);
    try {
      await johnL.waitFor((l) => l.event === 'ready', 'ready', 10_000);
      await alexL.waitFor((l) => l.event === 'ready', 'ready', 10_000);
      await rdv(['contact', 'request', cardFile, '--greeting', 'hi'], alexHome);
      const alexC = await alexL.waitFor((l) => l.event === 'contact', 'alex contact', 10_000);
      const john = alexC.peer as string;
      // Main's behaviour is unchanged: John's default grant lets Alex propose meetings, nothing else.
      expect(alexC).toMatchObject({ outbound_meetings: true, inbound_invoke: [] });
      expect([...alexC.outbound_invoke].sort()).toEqual(['https://rendezvous.nesher.co/ext/meeting-cancel/v1', 'https://rendezvous.nesher.co/ext/meetings/v1']);

      // Refused before anything is recorded or sent: not a capability URI, a wildcard, meetings through --invoke, a self-contradicting scope file.
      const scopeFile = join(root, 'bad-scope.json');
      writeFileSync(scopeFile, JSON.stringify({ may_propose_meetings: true, invoke: { [REVIEW]: {} } }));
      for (const extra of [['--invoke', 'review'], ['--invoke', 'https://example.com/*'], ['--invoke', 'https://rendezvous.nesher.co/ext/meetings/v1'], ['--scope-file', scopeFile]]) {
        const bad = await rdv(['contact', 'grant', john, ...extra], alexHome, { check: false });
        expect(bad.code, extra.join(' ')).toBe(2);
      }
      expect((await rdv(['contact', 'list'], alexHome)).lines[0]).toMatchObject({ inbound: 'default', inbound_invoke: [] });

      const g = await rdv(['contact', 'grant', john, '--tier', 'friend', '--invoke', REVIEW, '--no-meetings'], alexHome);
      expect(g.lines[0]).toMatchObject({ event: 'granted', peer: john, inbound: 'granted', inbound_invoke: [REVIEW] });
      const rev = await johnL.waitFor((l) => l.event === 'reverse-grant', 'john gets the reverse grant', 10_000);
      expect(rev).toMatchObject({ outbound_meetings: false, outbound_invoke: [REVIEW] });
      // It set only what John may do towards Alex: Alex's rights towards John are still John's own grant (meetings).
      const jc = (await rdv(['contact', 'list'], johnHome)).lines[0];
      expect(jc).toMatchObject({ outbound_invoke: [REVIEW], outbound_meetings: false, inbound: 'granted' });
      expect(jc.inbound_invoke).toContain('https://rendezvous.nesher.co/ext/meetings/v1');
      expect(jc.inbound_invoke).not.toContain(REVIEW);
    } finally {
      await Promise.all([johnL.stop(), alexL.stop()]);
    }
  });
});

describe('terminal safety (security regression)', () => {
  const ESC = String.fromCharCode(27);
  const BEL = String.fromCharCode(7);
  const CSI1 = String.fromCharCode(0x9b); // single-byte CSI
  const RLO = String.fromCharCode(0x202e);
  const evil = `${ESC}[2J${ESC}]0;pwned${BEL}${CSI1}31m${RLO}\nfake line`;
  const unsafe = [ESC, BEL, CSI1, RLO, '\n'];

  it('strips escape sequences from every peer-controlled field', () => {
    const p = {
      request: { id: evil, from: 'rdv1:x', to_hint: evil, greeting: evil },
      binding: 'claimed',
      received: evil,
    } as unknown as PendingRequest;
    const c = { peer: 'rdv1:x', tier: evil, binding: 'claimed', since: evil, expires: evil } as unknown as Contact;
    const texts = [
      requestText(p),
      contactText(c),
      inboxText({ ts: evil, from: 'rdv1:x', seq: 1, payload: { type: evil, text: evil } }),
      inboxText({ ts: evil, from: 'rdv1:x', seq: 1, payload: { type: evil, text: evil } }, evil),
    ];
    for (const t of texts) {
      // A view may use its own newlines between lines, never a peer's.
      for (const line of t.split('\n')) for (const ch of unsafe.slice(0, 4)) expect(line).not.toContain(ch);
      expect(t).not.toContain('\nfake line');
    }
    expect(clean(evil)).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });
});


describe('lines to copy (NOTES 174)', () => {
  it('a request names the commands that answer it, each on a line of its own', () => {
    const p = { request: { id: 'abc', from: 'rdv1:x', to_hint: 'a', greeting: 'hi' }, binding: 'claimed', received: 'now' } as unknown as PendingRequest;
    const lines = requestText(p).split('\n').map((l) => l.trim());
    expect(lines).toContain('to approve: rdv contact grant abc');
    expect(lines).toContain('to say no: rdv contact decline abc');
  });

  it('names the profile, so a copied line acts for the same agent', () => {
    const said: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((s) => (said.push(String(s)), true));
    try {
      const out = new Output(false);
      out.profileArg = ' --profile work';
      out.emit({}, 'x\n  to approve: rdv contact grant abc\n  greeting (untrusted): "to y: rdv z"');
    } finally {
      spy.mockRestore();
    }
    expect(said.join('')).toBe('x\n  to approve: rdv contact grant abc --profile work\n  greeting (untrusted): "to y: rdv z"\n');
  });

  it('a damaged or missing config.json stops neither init --force nor uninstall', async () => {
    const dir = tmp();
    try {
      const home = join(dir, '.rendezvous', 'default'); // where uninstall looks: it takes no --home
      const env = { ...process.env, HOME: dir, USERPROFILE: dir, RDV_HOME: '', RDV_DIR: '', RDV_BIN_DIR: '' };
      const init = ['init', '--relay', 'ws://127.0.0.1:9'];
      await rdv(init, home);
      for (const damage of [() => writeFileSync(join(home, 'config.json'), '{"prof'), () => writeFileSync(join(home, 'config.json'), 'null'), () => rmSync(join(home, 'config.json'))]) {
        damage();
        expect((await promisify(execFile)(process.execPath, [RDV_BIN, 'uninstall', '--dry-run'], { encoding: 'utf8', windowsHide: true, env })).stdout).toContain(home);
        expect((await rdv([...init, '--force'], home)).code).toBe(0);
        expect(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).profile).toBe('default');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('help for a word shows only its commands', async () => {
    const home = join(tmp(), 'h');
    for (const argv of [['help', 'group'], ['group', '--help']]) {
      const r = await rdv(argv, home, { json: false });
      expect(r.stdout).toContain('rdv group post <group-id> "text"');
      expect(r.stdout).not.toContain('rdv contact');
    }
    expect((await rdv(['help'], home, { json: false })).stdout).toContain('contact grant');
  });
});

describe('inbound items that change nothing (security review M1)', () => {
  it('junk is filtered before the lock, and a replay does not rewrite agent.json', async () => {
    const { utimesSync } = await import('node:fs');
    const { createCard, createContactRequest, generateKey, keyFromSecret, b64decode, sealEnvelope, dtopic } = await import('@rendezvous/core');
    const { FeedTransport, handleInbound, isJunk } = await import('../src/listen.js');
    const { Home } = await import('../src/home.js');
    const { initHome } = await import('../src/commands.js');
    const dir = tmp();
    try {
      const home = new Home(join(dir, 'h'));
      await initHome(home, { profile: 'bob', relays: ['ws://127.0.0.1:9'], emails: ['bob@x.com'] });
      const me = keyFromSecret(b64decode(home.readAgentState().secretKey));
      const k = generateKey();
      const req = createContactRequest(k, createCard(k, { rendezvous: [{ type: 'nostr', relay: 'ws://127.0.0.1:9', pref: 1 }] }), {
        toHint: 'bob@x.com',
        greeting: 'hi',
      });
      // Stateless junk: wrong recipient, garbage, our own request.
      expect(isJunk(me, { envelope: sealEnvelope(k, k.id, { type: 'note' }, { seq: 1, prev: null }) })).toBe(true);
      expect(isJunk(me, { doc: { junk: true } })).toBe(true);
      expect(isJunk(me, { doc: req })).toBe(false);

      const real = { sendEnvelope: async () => {}, publishTopic: async () => {}, fetchTopic: async () => [], onEnvelopes: () => () => {}, onTopics: () => () => {}, close() {} };
      const topic = dtopic({ type: 'email', value: 'bob@x.com' });
      const feed = (t: InstanceType<typeof FeedTransport>) => t.feedTopic(req, topic);
      await handleInbound(home, real, feed, {});
      expect(Object.keys(home.readAgentState().book.pending)).toEqual([req.id]);
      const old = new Date('2020-01-01T00:00:00Z');
      utimesSync(home.agentPath, old, old);
      const again = await handleInbound(home, real, feed, {}); // relay replay
      expect(again.map((e) => e.obj.event)).toEqual(['dropped']);
      expect(statSync(home.agentPath).mtimeMs).toBe(old.getTime());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('agent.json durability (security review M3)', () => {
  it('keeps the last good state as agent.json.bak and falls back to it when agent.json is torn', async () => {
    const dir = tmp();
    try {
      const home = join(dir, 'h');
      const first = await rdv(['init', '--email', 'bob@x.com', '--relay', 'ws://127.0.0.1:9'], home);
      const id = first.lines[0].id;
      const { Home } = await import('../src/home.js');
      const h = new Home(home);
      h.writeAgentState(h.readAgentState()); // a second save: the backup now holds the first state
      const bak = JSON.parse(readFileSync(join(home, 'agent.json.bak'), 'utf8'));
      expect(bak.card.id).toBe(id);
      writeFileSync(join(home, 'agent.json'), ''); // power cut after the rename
      const who = await rdv(['whoami'], home);
      expect(who.lines[0].id).toBe(id);
      expect(who.stderr).toContain('agent.json.bak');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('floods are shown to the human', () => {
  it('rdv contact pending reports dropped probe answers and dropped requests', async () => {
    const dir = tmp();
    try {
      const home = join(dir, 'h');
      await rdv(['init', '--email', 'bob@x.com', '--relay', 'ws://127.0.0.1:9'], home);
      const path = join(home, 'agent.json');
      const state = JSON.parse(readFileSync(path, 'utf8'));
      const ref = '00000000-0000-4000-8000-0000000000aa';
      state.book.outstanding[ref] = { to_hint: 'alice@x.com', sent: new Date().toISOString(), binding: 'claimed', dropped: 7 };
      state.book.pendingEvicted = 12;
      writeFileSync(path, JSON.stringify(state));
      const r = await rdv(['contact', 'pending'], home);
      expect(r.lines).toContainEqual({ event: 'probe-overflow', request_ref: ref, to_hint: 'alice@x.com', dropped: 7 });
      expect(r.lines).toContainEqual({ event: 'pending-evicted', total: 12 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a contact that rolled back its chain (issue #13)', () => {
  it('listen reports it with the resync hint, refuses it, and rdv contact resync takes it back', async () => {
    const { Channels, createCard, generateKey, sealEnvelope } = await import('@rendezvous/core');
    const { handleInbound } = await import('../src/listen.js');
    const { Home } = await import('../src/home.js');
    const { initHome } = await import('../src/commands.js');
    const dir = tmp();
    try {
      const home = new Home(join(dir, 'h'));
      await initHome(home, { profile: 'john', relays: ['ws://127.0.0.1:9'], emails: ['john@doe.com'] });
      const alex = generateKey();
      const state = home.readAgentState();
      const johnId = state.card.id;
      state.book.contacts[alex.id] = {
        peer: alex.id,
        card: createCard(alex, { rendezvous: [{ type: 'nostr', relay: 'ws://127.0.0.1:9', pref: 1 }] }),
        tier: 'friend',
        inboundScope: { may_initiate: true },
        outboundScope: { may_initiate: true },
        binding: 'claimed',
        grantId: 'g',
        expires: null,
        since: new Date().toISOString(),
      };
      home.writeAgentState(state);
      const real = { sendEnvelope: async () => {}, publishTopic: async () => {}, fetchTopic: async () => [], onEnvelopes: () => () => {}, onTopics: () => () => {}, close() {} };
      const alexCh = new Channels();
      const base = Date.now() - 60_000;
      const send = (ch: InstanceType<typeof Channels>, text: string, at: number) => {
        const { seq, prev } = ch.nextOutbound(johnId);
        const e = sealEnvelope(alex, johnId, { type: 'note', text }, { seq, prev, now: new Date(at) });
        ch.commitOutbound(johnId, e);
        return e;
      };
      const inbound = (e: unknown) => handleInbound(home, real, (t) => t.feedEnvelope(e), {});
      await inbound(send(alexCh, 'one', base));
      const backup = JSON.stringify(alexCh.state);
      await inbound(send(alexCh, 'two', base + 1000));
      const restored = new Channels(JSON.parse(backup)); // Alex restored an old agent.json
      const forked = send(restored, 'two again', base + 30_000);
      const events = await inbound(forked);
      expect(events.map((e) => e.obj)).toEqual([{ event: 'dropped', reason: 'envelope chain fork (rollback)', detail: { peer: alex.id, seq: 2, accepted: 2 } }]);
      expect(events[0].human).toContain(`rdv contact resync ${alex.id}`);
      expect((await inbound(send(restored, 'three', base + 31_000))).map((e) => e.obj.event)).toEqual(['dropped']);

      const notRefused = await rdv(['contact', 'resync', generateKey().id], home.dir, { check: false });
      expect(notRefused.code).not.toBe(0);
      const r = await rdv(['contact', 'resync', alex.id], home.dir);
      expect(r.lines[0]).toEqual({ event: 'resync', peer: alex.id, kind: 'rollback', seq: 2, accepted: 2 });
      const back = await inbound(send(restored, 'four', base + 32_000));
      expect(back.map((e) => [e.obj.event, (e.obj.payload as { text?: string } | undefined)?.text])).toEqual([['message', 'four']]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a busy lock does not lose inbound items (security review L8)', () => {
  it('handleInbound waits out a held lock instead of dropping the item', async () => {
    const { createCard, createContactRequest, generateKey, dtopic } = await import('@rendezvous/core');
    const { handleInbound } = await import('../src/listen.js');
    const { Home } = await import('../src/home.js');
    const { initHome } = await import('../src/commands.js');
    const dir = tmp();
    try {
      const home = new Home(join(dir, 'h'));
      await initHome(home, { profile: 'bob', relays: ['ws://127.0.0.1:9'], emails: ['bob@x.com'] });
      const k = generateKey();
      const req = createContactRequest(k, createCard(k, { rendezvous: [{ type: 'nostr', relay: 'ws://127.0.0.1:9', pref: 1 }] }), {
        toHint: 'bob@x.com',
        greeting: 'hi',
      });
      const real = { sendEnvelope: async () => {}, publishTopic: async () => {}, fetchTopic: async () => [], onEnvelopes: () => () => {}, onTopics: () => () => {}, close() {} };
      const feed = (t: InstanceType<typeof import('../src/listen.js').FeedTransport>) => t.feedTopic(req, dtopic({ type: 'email', value: 'bob@x.com' }));
      const release = await acquireLock(home.lockPath); // another command is busy
      // One short attempt times out (the caller sees it)...
      await expect(handleInbound(home, real, feed, {}, false, { timeoutMs: 150, attempts: 1 })).rejects.toBeInstanceOf(LockTimeoutError);
      // ...more attempts outlast the holder, and the item is handled.
      setTimeout(release, 400);
      const events = await handleInbound(home, real, feed, {}, false, { timeoutMs: 150, attempts: 10 });
      expect(events.map((e) => e.obj.event)).toEqual(['request']);
      expect(Object.keys(home.readAgentState().book.pending)).toEqual([req.id]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10_000); // the old code waited a fixed 60 s, then dropped the item
});

describe('negotiation scope by direction (security review H2)', () => {
  const NOW = new Date('2026-10-25T10:00:00Z');
  const window = parseWindow('next week evenings', { now: NOW, offsetMinutes: 120 });
  const ctx = (scope: MeetingScope): Ctx => ({
    now: NOW,
    busy: [],
    busyRange: { start: '2026-10-01T00:00:00Z', end: '2027-01-01T00:00:00Z' },
    window,
    offsetMinutes: 120,
    scope,
    autoConfirm: true,
  });
  const loud = { may_initiate: true, may_propose_meetings: true, may_access_calendar: 'full' } as const;
  // We requested Mallory; her grant gave us `loud`, our human gave her nothing yet.
  const contact = {
    peer: 'rdv1:mallory',
    inboundScope: { ...DEFAULT_INBOUND_SCOPE },
    inboundGranted: false,
    outboundScope: loud,
  } as unknown as Contact;

  it('a peer whose grant we hold cannot start a negotiation with us', () => {
    const theirs = propose(emptyState(), 'rdv1:us', ctx(loud));
    const payload = theirs.outgoing[0].payload;
    const state = emptyState();
    const step = receive(state, 'rdv1:mallory', payload, ctx(inboundMeetingScope(contact, state, payload)));
    expect(step.events[0]).toMatchObject({ kind: 'invalid' });
    expect(step.outgoing).toEqual([]);
    expect(step.effects).toEqual([]);
  });

  it("core's reading rule decides, and the engine agrees with it on every shape (issue #23)", () => {
    const M = MEETINGS_CAPABILITY;
    const REVIEW = 'https://rendezvous.nesher.co/ext/review/v1';
    const shapes: object[] = [
      {},
      { may_propose_meetings: true },
      { may_propose_meetings: false },
      { invoke: { [M]: {} } },
      { invoke: {} },
      { may_propose_meetings: true, invoke: { [M]: {} } },
      { may_propose_meetings: true, invoke: { [REVIEW]: {} } },
      { may_propose_meetings: false, invoke: { [M]: {} } },
      { may_propose_meetings: true, invoke: { [M]: {}, '*': {} } },
    ];
    for (const s of shapes) {
      expect(meetingsAllowed(s as MeetingScope), JSON.stringify(s)).toBe(scopeAllows(s, M));
      const c = { ...contact, inboundScope: s, outboundScope: s } as unknown as Contact;
      expect(meetingsAllowed(meetingScope(c, 'inbound')), JSON.stringify(s)).toBe(scopeAllows(s, M));
    }
    // A peer whose inbound grant lists only review/v1 (and a stale boolean) cannot start a negotiation.
    const narrow = { ...contact, inboundScope: { may_propose_meetings: true, invoke: { [REVIEW]: {} } } } as unknown as Contact;
    const theirs = propose(emptyState(), 'rdv1:us', ctx(loud));
    const state = emptyState();
    const step = receive(state, 'rdv1:mallory', theirs.outgoing[0].payload, ctx(inboundMeetingScope(narrow, state, theirs.outgoing[0].payload)));
    expect([step.outgoing, step.state.tasks]).toEqual([[], {}]);
  });

  it('replies on a negotiation we proposed ride our outbound grant', () => {
    const ours = propose(emptyState(), 'rdv1:mallory', ctx(meetingScope(contact, 'outbound')));
    const hers = receive(emptyState(), 'rdv1:us', ours.outgoing[0].payload, ctx(loud));
    const reply = hers.outgoing.find((o) => o.payload.type === 'a2a/message')!.payload;
    const step = receive(ours.state, 'rdv1:mallory', reply, ctx(inboundMeetingScope(contact, ours.state, reply)));
    expect(step.events.map((e) => e.kind)).toContain('completed');
  });
});

describe('a reader that leaves early (rdv … | head -1)', () => {
  it('ends the command without a crash', async () => {
    const child = spawnChild(process.execPath, [RDV_BIN, '--help'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child.stdout.destroy(); // before rdv writes anything
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    const code = await new Promise((r) => child.once('close', r));
    expect(err).toBe('');
    expect(code).toBe(0);
  }, 30_000);
});
