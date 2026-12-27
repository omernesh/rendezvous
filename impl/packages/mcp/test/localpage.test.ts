// The approval page on this computer (issue #169, NOTES 132): a client that
// shows no forms gets a page in the user's own browser. Here the browser is a
// small cookie-keeping HTTP client, and `open` records the address the way
// the real opener would receive it.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REQUEST_URI } from '@rendezvous/a2a';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { groupTaskKey, newcomerKey } from '@rendezvous/cli/lib';
import { browserLikely, openerFor } from '../src/page/index.js';
import { decide } from '../src/page/decide.js';
import { phraseOf } from '../src/server.js';
import { makeSide, ok, phraseFromHumanLog, type Side, waitEvent } from './flow.js';

const T = 15_000;
const PIN = 'correct-7319';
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
  for (const x of sides) await x.close().catch(() => {});
  sides = [];
  if (root) rmSync(root, { recursive: true, force: true });
});

interface Res {
  status: number;
  body: string;
  location?: string;
  headers: Record<string, unknown>;
}

/** A browser: it keeps cookies by path, whatever the port, and follows redirects. */
class Browser {
  readonly jar = new Map<string, { value: string; path: string }>();
  url = '';

  raw(url: string, opts: { method?: string; form?: Record<string, string>; headers?: Record<string, string> } = {}): Promise<Res> {
    const u = new URL(url);
    const body = opts.form ? new URLSearchParams(opts.form).toString() : undefined;
    const cookies = [...this.jar].filter(([, c]) => u.pathname === c.path || u.pathname.startsWith(`${c.path}/`)).map(([k, c]) => `${k}=${c.value}`);
    return new Promise((resolve, reject) => {
      const req = request(
        { host: u.hostname, port: u.port, path: u.pathname, method: opts.method ?? (body ? 'POST' : 'GET'), headers: { ...(cookies.length ? { cookie: cookies.join('; ') } : {}), ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...opts.headers } },
        (res) => {
          let text = '';
          res.on('data', (d) => (text += d));
          res.on('end', () => {
            for (const c of res.headers['set-cookie'] ?? []) {
              const [kv, ...attrs] = c.split('; ');
              const i = kv.indexOf('=');
              expect(attrs).toContain('HttpOnly');
              expect(attrs).toContain('SameSite=Strict');
              if (attrs.includes('Max-Age=0')) this.jar.delete(kv.slice(0, i));
              else this.jar.set(kv.slice(0, i), { value: kv.slice(i + 1), path: attrs.find((a) => a.startsWith('Path='))!.slice(5) });
            }
            resolve({ status: res.statusCode!, body: text, location: res.headers.location, headers: res.headers });
          });
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }

  async go(url: string, form?: Record<string, string>): Promise<Res> {
    this.url = url;
    let r = await this.raw(url, { form });
    while (r.location) {
      this.url = new URL(r.location, this.url).href;
      r = await this.raw(this.url);
    }
    return r;
  }

  /** Send the page's form as it is, with these fields changed. */
  submit(page: Res, fields: Record<string, string>): Promise<Res> {
    return this.go(new URL(/<form method="post" action="([^"]+)"/.exec(page.body)![1], this.url).href, { ...hidden(page), ...defaults(page), ...fields });
  }
}
/** What a browser sends for a form nobody touched. */
const defaults = (p: Res) => ({
  ...Object.fromEntries([...p.body.matchAll(/<select id="[^"]+" name="([^"]+)">(.*?)<\/select>/g)].map((m) => [m[1], /value="([^"]*)" selected/.exec(m[2])![1]])),
  ...Object.fromEntries([...p.body.matchAll(/<input type="(?:text|number)" id="[^"]+" name="([^"]+)"[^>]*? value="([^"]*)"/g)].map((m) => [m[1], m[2]])),
  ...Object.fromEntries([...p.body.matchAll(/<input type="checkbox" id="[^"]+" name="([^"]+)" value="1" checked>/g)].map((m) => [m[1], '1'])),
});
const hidden = (p: Res) => Object.fromEntries([...p.body.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));

const approval = (id: string) => (e: { type: string; approval_id?: string }) => e.type === 'approval' && e.approval_id === id;

/** John's client shows no forms, but there is a browser; Alex asked John for contact. */
async function asked(page: { now?: () => number; ttlMs?: number; lingerMs?: number; open?: (u: string) => Promise<boolean> } = {}, pageWaitMs = 0) {
  root = mkdtempSync(join(tmpdir(), 'rdv-page-'));
  const opened: string[] = [];
  const alex = await makeSide('alex', join(root, 'alex'));
  const john = await makeSide('john', join(root, 'john'), {
    pageWaitMs,
    approvalPage: {
      open: async (u) => {
        opened.push(u);
        return true;
      },
      ...page,
    },
  });
  sides.push(alex, john);
  const tag = randomBytes(3).toString('hex');
  const a = await ok(alex, 'rdv_init', { public_pointer: true, profile: 'alex', email: `alex+${tag}@example.com`, relays: [relay.url] });
  const j = await ok(john, 'rdv_init', { profile: 'john', email: `john+${tag}@doe.com`, relays: [relay.url], public_pointer: true });
  await ok(john, 'rdv_publish_card');
  await new Promise((r) => setTimeout(r, 300));
  await ok(alex, 'rdv_discover', { address: `john+${tag}@doe.com` });
  await ok(alex, 'rdv_request_contact', { target: j.agent_id });
  const req = await waitEvent(john, (e) => e.type === 'contact_request', 'the request', T);
  const grant = () => ok(john, 'rdv_grant', { request_id: req.request_id });
  return { alex, john, opened, grant, alexId: a.agent_id as string, johnId: j.agent_id as string, requestId: req.request_id as string };
}

const choosePin = (b: Browser, page: Res) => b.submit(page, { pin: PIN, again: PIN });

describe('the approval page on this computer (issue #169)', () => {
  it('an invite that could not be sent is not shown as done (NOTES 186)', async () => {
    const item = { form: { digest: 'd', message: 'm', properties: { approve: { type: 'boolean', title: 'Connect' } }, required: ['approve'] }, busy: false } as never;
    const shown: Record<string, unknown>[] = [];
    const pages = { donePage: (p: Record<string, unknown>) => (shown.push(p), ''), approvalPage: () => '' } as never;
    const value = { created: true, invite: { accepted: false, error: 'rdv_init failed: The relays named in the invite link could not be reached.' } };
    await decide({ pages, item, agent: {} as never, form: new URLSearchParams({ decision: 'approve', digest: 'd' }), csrf: '', answer: async () => ({ kind: 'done', value }), replaceForm: () => item, drop: () => {}, log: () => {} } as never);
    expect(shown).toEqual([expect.objectContaining({ title: 'Not connected', text: 'The relays named in the invite link could not be reached.', bad: true })]);
  });

  it('opens in the browser, takes a new PIN once, approves, and never asks this browser for the PIN again', async () => {
    const c = await asked();
    expect((await ok(c.john, 'rdv_status')).approval).toContain('approval page');
    const r = await c.grant();
    expect(r).toMatchObject({ status: 'awaiting_human', via: 'approval page', approval_id: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(c.opened).toHaveLength(1);
    expect(c.opened[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[\w-]+\/open\/[\w-]{43}$/);

    const b = new Browser();
    const first = await b.go(c.opened[0]);
    expect(first.body).toContain('Choose a PIN');
    expect(first.body).not.toContain('contact'); // nothing of the ask before the PIN
    expect((await b.submit(first, { pin: '123456', again: '123456' })).body).toContain('run of digits');
    expect((await b.submit(first, { pin: PIN, again: 'another-one' })).body).toContain('not the same');
    const form = await choosePin(b, first);
    expect(form.body).toContain('Asked by john-claude through rdv_grant');
    expect((await ok(c.john, 'rdv_status')).contacts).toEqual([]);
    const done = await b.submit(form, { decision: 'approve', f_label: 'Alex' });
    expect(done.status, done.body).toBe(200);
    expect(done.body).toContain('<h1>Approved</h1>');
    expect(await waitEvent(c.john, approval(r.approval_id), 'the approval', T)).toMatchObject({ outcome: 'decided', result: { granted: true } });
    await waitEvent(c.alex, (e) => e.type === 'contact' && e.peer === c.johnId, 'the grant (alex)', T);

    // The next approval: straight to the form.
    const again = await ok(c.john, 'rdv_grant', { agent_id: c.alexId, invoke: [REQUEST_URI] });
    const next = await b.go(c.opened[1]);
    expect(next.body).not.toContain('type="password"');
    expect(next.body).toContain(`value="approve"`);
    expect((await b.submit(next, { decision: 'decline' })).body).toContain('<h1>Declined</h1>');
    expect(await waitEvent(c.john, approval(again.approval_id), 'the no', T)).toMatchObject({ outcome: 'declined' });

    // The assistant never saw where the page is, and nothing but hashes is stored.
    const seen = [...c.john.transcript, ...c.john.humanLog, readFileSync(join(c.john.home.dir, 'events.jsonl'), 'utf8')].join('\n');
    const file = join(c.john.home.dir, 'approval-page.json');
    const stored = readFileSync(file, 'utf8');
    expect(seen).not.toContain('127.0.0.1:' + new URL(c.opened[0]).port);
    expect(seen).not.toContain(JSON.parse(stored).path);
    for (const s of [PIN, b.jar.get('rdv_owner')!.value]) expect(stored + seen).not.toContain(s);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  }, 60_000);

  it('a remembered browser stays remembered after the server restarts, and "Forget this browser" ends it', async () => {
    const c = await asked();
    await c.grant();
    const b = new Browser();
    await choosePin(b, await b.go(c.opened[0]));
    const dir = c.john.home.dir;
    await c.john.close();
    const opened: string[] = [];
    const john = await makeSide('john', dir, { approvalPage: { open: async (u) => (opened.push(u), true) } });
    sides.push(john);
    await ok(john, 'rdv_grant', { request_id: c.requestId });
    const form = await b.go(opened[0]);
    expect(form.body).toContain('value="approve"');
    const csrf = hidden(form).csrf;
    const base = new URL(opened[0]).pathname.split('/')[1];
    const origin = new URL(opened[0]).origin;
    const old = new Map(b.jar);
    expect((await b.go(`${origin}/${base}/lock`, { csrf })).body).toContain('Forgotten');
    for (const [k, v] of old) b.jar.set(k, v); // a kept copy of the cookie is worth nothing now
    expect((await b.raw(`${origin}/${base}`)).status).toBe(403);
  }, 60_000);

  it('the address works once; without it, another browser, site or host gets nothing', async () => {
    const c = await asked();
    await c.grant();
    const b = new Browser();
    const page = await b.go(c.opened[0]);
    const u = new URL(c.opened[0]);
    const base = `${u.origin}/${u.pathname.split('/')[1]}`;
    const other = new Browser();
    expect((await other.go(c.opened[0])).body).toContain('works once');
    expect((await other.go(base)).status).toBe(403);
    expect((await other.raw(`${base}/pin`, { form: { ...hidden(page), pin: PIN, again: PIN } })).status).toBe(403);
    expect((await other.raw(u.origin)).status).toBe(404);
    // DNS rebinding, and a form posted from another site or without the token.
    expect((await b.raw(base, { headers: { host: `evil.example:${u.port}` } })).status).toBe(421);
    const post = (headers: Record<string, string>, extra = {}) => b.raw(`${base}/pin`, { form: { ...hidden(page), pin: PIN, again: PIN, ...extra }, headers });
    expect((await post({ origin: 'https://evil.example' })).status).toBe(403);
    expect((await post({ origin: 'http://127.0.0.1:1' })).status).toBe(403);
    expect((await post({ 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await post({ 'sec-fetch-site': 'same-site' })).status).toBe(403);
    expect((await post({}, { csrf: 'x' })).status).toBe(403);
    expect(JSON.parse(readFileSync(join(c.john.home.dir, 'approval-page.json'), 'utf8')).owner).toBeUndefined();
    const form = await choosePin(b, page);
    expect((await b.raw(b.url, { form: { ...hidden(form), decision: 'approve' }, headers: { origin: 'https://evil.example' } })).status).toBe(403);
    expect((await ok(c.john, 'rdv_status')).contacts).toEqual([]);
    expect(form.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(form.headers['cache-control']).toContain('no-store');
  }, 60_000);

  it('a new browser needs the PIN, and wrong ones make it wait', async () => {
    let now = Date.now();
    const c = await asked({ now: () => now });
    await c.grant();
    const b = new Browser();
    await choosePin(b, await b.go(c.opened[0]));
    now += 60_000;
    await c.grant(); // the same ask again: a new tab
    expect(c.opened).toHaveLength(2);
    const other = new Browser();
    const page = await other.go(c.opened[1]);
    expect(page.body).toContain('Type your approval PIN');
    for (let i = 0; i < 4; i++) expect((await other.submit(page, { pin: `wrong-${i}` })).body).toContain('not the PIN');
    expect((await other.submit(page, { pin: 'wrong-5' })).body).toContain('Too many wrong PINs');
    expect((await other.submit(page, { pin: PIN })).body).toContain('Too many wrong PINs');
    now += 2 * 60_000;
    expect((await other.submit(page, { pin: PIN })).body).toContain('value="approve"');
  }, 60_000);

  it('asking the same again opens no second tab at once, and a flood of asks opens only a few', async () => {
    const c = await asked();
    const r = await c.grant();
    expect((await c.grant()).approval_id).toBe(r.approval_id);
    expect(c.opened).toHaveLength(1);
    for (let i = 0; i < 12; i++) await c.john.call('rdv_label', { agent_id: c.alexId, label: `n${i}` });
    for (let i = 0; i < 12; i++) await c.john.call('rdv_invite', { action: 'create', label: `n${i}` });
    expect(c.opened.length).toBeLessThanOrEqual(6);
  }, 60_000);

  it('an invite made on the page shows its link there, and the assistant can take it once', async () => {
    const c = await asked();
    const r = await ok(c.john, 'rdv_invite', { action: 'create' });
    const b = new Browser();
    const done = await b.submit(await choosePin(b, await b.go(c.opened[0])), { decision: 'approve' });
    expect(done.body).toContain('Invite link');
    expect(String(done.headers['content-security-policy'])).toContain('script-src');
    const ev = await waitEvent(c.john, approval(r.approval_id), 'the invite', T);
    const link = await ok(c.john, 'rdv_invite', { action: 'link', approval_id: ev.approval_id });
    expect(done.body).toContain(String(link.url).split('#')[1]);
  }, 60_000);

  it('the call waits for the page: the link, a yes and a no come back in it', async () => {
    const c = await asked({}, 20_000);
    const b = new Browser();
    const tab = async (n: number) => {
      while (c.opened.length <= n) await new Promise((r) => setTimeout(r, 20));
      return b.go(c.opened[n]);
    };
    let call = ok(c.john, 'rdv_invite', { action: 'create' });
    const done = await b.submit(await choosePin(b, await tab(0)), { decision: 'approve' });
    const invite = await call;
    expect(done.body).toContain(String(invite.url).split('#')[1]);
    expect(String(invite.share_text)).toContain(String(invite.url));

    call = c.grant();
    expect((await b.submit(await tab(1), { decision: 'decline' })).body).toContain('Declined');
    expect(await call).toMatchObject({ approved: false, answer: 'declined' });
    call = c.grant();
    expect((await b.submit(await tab(2), { decision: 'approve', f_label: 'Alex' })).body).toContain('Approved');
    expect(await call).toMatchObject({ granted: true });
  }, 60_000);

  it('a step that stopped needing anyone while the page was open: the waiting call says so itself', async () => {
    const c = await asked({}, 20_000);
    const b = new Browser();
    const call = c.grant();
    while (!c.opened.length) await new Promise((r) => setTimeout(r, 20));
    const form = await choosePin(b, await b.go(c.opened[0]));
    // The state moved: the same call now runs without asking anyone.
    const defs = (c.john.server as unknown as { defs: Array<{ name: string; fn: () => Promise<unknown> }> }).defs;
    defs.find((d) => d.name === 'rdv_grant')!.fn = async () => ({ unchanged: true });
    expect((await b.submit(form, { decision: 'approve', f_label: 'Alex' })).body).toContain('No longer needed you');
    const r = await call;
    expect(r).toMatchObject({ unchanged: true, approval_outcome: 'not_needed' });
    expect(r.approval_note).toContain('do not say they approved it');
  }, 60_000);

  it('a tab never shows the remembered cookie\'s path, and that cookie alone approves nothing', async () => {
    const c = await asked();
    await c.grant();
    const b = new Browser();
    const hops: string[] = [];
    const raw = b.raw.bind(b);
    b.raw = async (u, o) => {
      hops.push(u);
      return raw(u, o);
    };
    const form = await choosePin(b, await b.go(c.opened[0]));
    const secret = JSON.parse(readFileSync(join(c.john.home.dir, 'approval-page.json'), 'utf8')).path as string;
    const owner = b.jar.get('rdv_owner')!;
    expect(owner.path).toBe(`/k/${secret}`);
    for (const shown of [c.opened[0], b.url, form.body]) expect(shown).not.toContain(secret);
    expect(hops.filter((h) => h.includes(secret))).toHaveLength(1); // the redirect
    // A thief of the cookie, who even knows both paths and the ask.
    const thief = new Browser();
    thief.jar.set('rdv_owner', { value: owner.value, path: '/' });
    expect((await thief.raw(b.url)).status).toBe(403);
    expect((await thief.raw(b.url, { form: { ...hidden(form), decision: 'approve' } })).status).toBe(403);
    expect((await thief.raw(hops.find((h) => h.includes(secret))!)).status).toBe(403);
    expect((await ok(c.john, 'rdv_status')).contacts).toEqual([]);
  }, 60_000);

  it('a forgotten PIN: deleting the file while the page runs lets the owner choose again', async () => {
    let now = Date.now();
    const c = await asked({ now: () => now });
    await c.grant();
    const first = new Browser();
    await choosePin(first, await first.go(c.opened[0]));
    rmSync(join(c.john.home.dir, 'approval-page.json'), { force: true });
    now += 60_000;
    await c.grant();
    const b = new Browser();
    const page = await b.go(c.opened.at(-1)!);
    expect(page.body).toContain('Choose a PIN');
    expect((await choosePin(b, page)).body).toContain('value="approve"');
  }, 60_000);

  it('two tabs before the PIN: both work', async () => {
    const c = await asked();
    await c.grant();
    await ok(c.john, 'rdv_invite', { action: 'create' });
    const b = new Browser();
    const one = await b.go(c.opened[0]);
    const oneUrl = b.url;
    const two = await b.go(c.opened[1]);
    const twoUrl = b.url;
    b.url = oneUrl;
    expect((await choosePin(b, one)).body).toContain('Approve this contact');
    b.url = twoUrl;
    expect((await choosePin(b, two)).body).toContain('Waiting for you');
  }, 60_000);

  it('a second answer whose body arrives after the first decided runs nothing', async () => {
    const c = await asked();
    await ok(c.john, 'rdv_invite', { action: 'create' });
    const b = new Browser();
    const form = await choosePin(b, await b.go(c.opened[0]));
    const u = new URL(b.url);
    const body = new URLSearchParams({ ...hidden(form), ...defaults(form), decision: 'approve' }).toString();
    const late = new Promise<number>((resolve, reject) => {
      const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { cookie: `rdv_page=${b.jar.get('rdv_page')!.value}`, 'content-type': 'application/x-www-form-urlencoded', 'content-length': body.length } }, (res) => (res.resume(), resolve(res.statusCode!)));
      req.on('error', reject);
      req.write(body.slice(0, 5));
      setTimeout(async () => {
        expect((await b.submit(form, { decision: 'approve' })).body).toContain('Approved');
        req.end(body.slice(5));
      }, 200);
    });
    expect(await late).toBe(404);
    expect(((await ok(c.john, 'rdv_invite', { action: 'list' })).invites as unknown[]).length).toBe(1);
  }, 60_000);

  it('a page nobody saw: asking again, or after it ran out, also gives the confirm phrase, which settles the page', async () => {
    const c = await asked();
    const first = await c.grant();
    expect(first.without_the_page).toBeUndefined();
    expect(first.note).toContain('their own terminal');
    // This server runs from the source, with no installed rdv beside it, as the extension and the plugin do.
    expect(first.note).toContain('comes with the installer');
    const second = await c.grant();
    expect(second).toMatchObject({ status: 'awaiting_human', approval_id: first.approval_id });
    expect(second.without_the_page).toContain('rdv contact pending');
    const phrase = phraseFromHumanLog(c.john, c.requestId);
    expect(JSON.stringify(second)).not.toContain(phrase);
    const b = new Browser();
    await choosePin(b, await b.go(c.opened[0]));
    expect(await ok(c.john, 'rdv_grant', { request_id: c.requestId, confirm_phrase: phrase })).toMatchObject({ granted: true });
    expect((await b.raw(b.url)).status).toBe(404);
  }, 60_000);

  it('a no on the page ends the confirm phrase too; asking again gives a new one', async () => {
    const c = await asked();
    await c.grant();
    await c.grant();
    const phrase = phraseFromHumanLog(c.john, c.requestId);
    const b = new Browser();
    expect((await b.submit(await choosePin(b, await b.go(c.opened[0])), { decision: 'decline' })).body).toContain('Declined');
    const after = await c.john.call('rdv_grant', { request_id: c.requestId, confirm_phrase: phrase });
    expect(after.isError).toBe(true);
    expect((await ok(c.john, 'rdv_status')).contacts).toEqual([]);
    const next = phraseFromHumanLog(c.john, c.requestId);
    expect(next).not.toBe(phrase);
    expect(await ok(c.john, 'rdv_grant', { request_id: c.requestId, confirm_phrase: next })).toMatchObject({ granted: true });
  }, 60_000);

  it('a no ends the phrase of exactly the step it answered', () => {
    const g = '0'.repeat(32);
    const cases: Array<[string, Record<string, unknown>, string, string]> = [
      ['rdv_grant', { request_id: 'r' }, 'request', 'r'],
      ['rdv_grant', { grant_id: 'p' }, 'candidate', 'p'],
      ['rdv_grant', { agent_id: 'a' }, 'inbound', 'a'],
      ['rdv_negotiate', { action: 'confirm', task_id: 't' }, 'meeting', 't'],
      ['rdv_negotiate', { action: 'cancel', task_id: 't' }, 'cancel', 't'],
      ['rdv_task', { action: 'approve-start', task_id: 't' }, 'task-start', 't'],
      ['rdv_task', { action: 'approve-release', task_id: 't', group_id: g }, 'task-release', groupTaskKey(g, 't')],
      ['rdv_group', { action: 'join', invite_id: 'i' }, 'group-join', 'i'],
      ['rdv_group', { action: 'invite', group_id: g, agent_id: 'a' }, 'group-invite', newcomerKey(g, 'a')],
      ['rdv_group', { action: 'invite', group_id: g, to: 'Alex' }, 'group-invite', newcomerKey(g, 'a')],
      ['rdv_group', { action: 'approve', group_id: g, agent_id: 'a' }, 'group-newcomer', newcomerKey(g, 'a')],
      ['rdv_group', { action: 'remove', group_id: g, agent_id: 'a' }, 'group-remove', newcomerKey(g, 'a')],
      ['rdv_group', { action: 'leave', group_id: g }, 'group-leave', g],
      ['rdv_group', { action: 'terms', group_id: g }, 'group-terms', g],
      ['rdv_relays', { action: 'add', url: 'wss://relay.example.com' }, 'relays', 'listen'],
    ];
    const all = cases.map(([, , action, id]) => `${action} ${id}`);
    for (const [tool, args, action, id] of cases) {
      const is = phraseOf(tool, args)!;
      const hit = new Set(all.filter((k) => is(k.split(' ')[0], k.split(' ')[1])));
      expect([...hit], `${tool} ${JSON.stringify(args)}`).toEqual([`${action} ${id}`]);
    }
    expect(phraseOf('rdv_invite', { action: 'create' })).toBeUndefined();
  });

  it('asked again, it waits its full time again', async () => {
    const c = await asked({ ttlMs: 1500 });
    const first = await c.grant();
    await new Promise((r) => setTimeout(r, 1000));
    expect((await c.grant()).approval_id).toBe(first.approval_id);
    await new Promise((r) => setTimeout(r, 1000));
    expect((await c.grant()).approval_id).toBe(first.approval_id);
    await waitEvent(c.john, approval(first.approval_id), 'expiry', T);
  }, 60_000);

  it('a tier no phrase can approve: only the terminal command, with that tier', async () => {
    const c = await asked();
    await ok(c.john, 'rdv_grant', { request_id: c.requestId, tier: 'family' });
    const way = (await ok(c.john, 'rdv_grant', { request_id: c.requestId, tier: 'family' })).without_the_page as string;
    expect(way).toContain(`rdv contact grant ${c.requestId} --tier family`);
    expect(way).not.toContain('Ask them for the confirm phrase');
  }, 60_000);

  it('a step without a phrase names its terminal command when asked again after it ran out', async () => {
    const c = await asked({ ttlMs: 200 });
    const r = await ok(c.john, 'rdv_invite', { action: 'create' });
    expect((await waitEvent(c.john, approval(r.approval_id), 'expiry', T)).note).toContain('without one');
    const again = await ok(c.john, 'rdv_invite', { action: 'create' });
    expect(again.approval_id).not.toBe(r.approval_id);
    expect(again.without_the_page).toContain('rdv invite create');
  }, 60_000);

  it('a browser unused for 30 days gives the PIN again; a used one does not', async () => {
    let now = Date.now();
    const c = await asked({ now: () => now });
    await c.grant();
    const b = new Browser();
    await choosePin(b, await b.go(c.opened[0]));
    for (const [days, pin] of [[20, false], [20, false], [31, true]] as const) {
      now += days * 24 * 3600_000;
      b.jar.delete('rdv_page');
      await c.grant();
      expect((await b.go(c.opened.at(-1)!)).body.includes('type="password"'), `${days}`).toBe(pin);
    }
  }, 60_000);

  it('"Don\'t ask again" and the closest tiers take the PIN again; nothing else does', async () => {
    const c = await asked();
    await c.grant();
    const b = new Browser();
    const form = await choosePin(b, await b.go(c.opened[0]));
    for (const risky of [{ f_always_allow: '1' }, { f_tier: 'family' }, { f_tier: 'spouse' }]) {
      const again = await b.submit(form, { decision: 'approve', ...risky });
      expect(again.status).toBe(403);
      expect(again.body).toContain('Your approval PIN');
      expect((await b.submit(form, { decision: 'approve', ...risky, pin: 'not-the-pin' })).body).toContain('not the PIN');
      expect((await ok(c.john, 'rdv_status')).contacts).toEqual([]);
    }
    // What the owner chose is kept on the page that asks.
    const again = await b.submit(form, { decision: 'approve', f_tier: 'family' });
    expect(defaults(again).f_tier).toBe('family');
    expect((await b.submit(again, { decision: 'approve', pin: PIN })).body).toContain('<h1>Approved</h1>');
    expect((await ok(c.john, 'rdv_status')).contacts).toMatchObject([{ tier: 'family' }]);
  }, 60_000);

  it('a malformed path is a 400', async () => {
    const c = await asked();
    await c.grant();
    const u = new URL(c.opened[0]);
    const status = await new Promise((resolve, reject) => request({ host: u.hostname, port: u.port, path: '//x:y:z' }, (res) => (res.resume(), resolve(res.statusCode))).on('error', reject).end());
    expect(status).toBe(400);
  }, 60_000);

  it('no answer in time expires, and the page goes away once nothing waits', async () => {
    const c = await asked({ ttlMs: 300, lingerMs: 50 });
    const r = await c.grant();
    expect(await waitEvent(c.john, approval(r.approval_id), 'expiry', T)).toMatchObject({ outcome: 'expired' });
    await new Promise((x) => setTimeout(x, 200));
    await expect(new Browser().go(c.opened[0])).rejects.toThrow(/ECONNREFUSED/);
    expect((await ok(c.john, 'rdv_status')).contacts).toEqual([]);
  }, 60_000);

  it('no browser opened: the confirm phrase, as before; and a passphrase is never asked for on the page', async () => {
    const c = await asked({ open: async () => false });
    const solo = await c.john.call('rdv_grant', { request_id: c.requestId });
    expect(solo.text).toContain('confirm phrase');
    const phrase = phraseFromHumanLog(c.john, c.requestId);
    expect(phrase).toBeTruthy();
    const backup = await c.john.call('rdv_backup', { action: 'create', path: join(root, 'b.rdvbackup') });
    expect(backup.isError).toBe(true);
    expect(backup.text).toContain('terminal');
    expect(existsSync(join(root, 'b.rdvbackup'))).toBe(false);
  }, 60_000);
});

describe('where a browser is likely, and how it is opened', () => {
  it('not over SSH, and on Linux only on a desktop', () => {
    expect(browserLikely({}, 'win32')).toBe(true);
    expect(browserLikely({}, 'darwin')).toBe(true);
    expect(browserLikely({ SSH_CONNECTION: '1' }, 'darwin')).toBe(false);
    expect(browserLikely({}, 'linux')).toBe(false);
    expect(browserLikely({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux')).toBe(true);
  });
  it('no shell reads the address', () => {
    const u = 'http://127.0.0.1:1/a/open/b';
    expect(openerFor(u, 'win32', { SystemRoot: 'C:\\Windows' })[1]).toEqual(['url.dll,FileProtocolHandler', u]);
    expect(openerFor(u, 'darwin')).toEqual(['/usr/bin/open', [u]]);
    expect(openerFor(u, 'linux')).toEqual(['xdg-open', [u]]);
  });
});
