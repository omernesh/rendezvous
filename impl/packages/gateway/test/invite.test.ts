// Invite links through the gateway (NOTES 101, review of PR #120): the link
// an approved rdv_invite "create" makes is never in the shared event log, so
// another token (even read-only) cannot redeem it first; it goes to the token
// that asked (once) and to the owner on the page that approved it. The
// model's tier, name, label and capabilities are only suggestions there.
import { qrPng } from '@rendezvous/core';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { COPY_PAGE_CSP, COPY_SCRIPT, PAGE_CSP } from '../src/pages.js';
import { api, Browser, hidden, startGateway, type TestGateway, waitApi } from './helpers.js';

let relay: TestRelay;
let root: string;
let gws: TestGateway[] = [];
beforeAll(async () => {
  relay = await startTestRelay();
});
afterAll(async () => {
  await relay.close();
});
afterEach(async () => {
  for (const g of gws) await g.gw.close();
  gws = [];
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('rdv_invite through the gateway', () => {
  it('the form is short: rarely changed fields sit under "More", with every value it grants in its line (NOTES 139)', { timeout: 60_000 }, async () => {
    root = mkdtempSync(join(tmpdir(), 'rdv-gw-invite-'));
    const g = await startGateway(join(root, 'alex'), { relays: [relay.url], email: `alex.${process.pid}.${Date.now()}@example.com` });
    gws.push(g);
    const token = await g.token(['read', 'contact:request'], 'asker');
    const b = new Browser(g.base);
    let unlocked = false;
    const open = async (args: Record<string, unknown>) => {
      const url = (await api(g.base, token, 'rdv_invite', { action: 'create', ...args })).body.result.approve_url as string;
      if (!unlocked) await b.unlock(new URL(url).pathname);
      unlocked = true;
      const { text } = await b.get(url);
      const [before, rest] = text.split('<details class="more">');
      const [line, fields] = rest.split('</summary>');
      return { before, line: line.replace(/<[^>]+>/g, ''), fields: fields.split('</details>')[0], path: new URL(url).pathname, text };
    };
    const plain = await open({});
    expect(plain.before).toContain('name="f_label"');
    expect(plain.line).toBe(
      'More Tier: friend · May propose meetings: yes · May ask your assistant for other things: yes · Days the link works: 7 · Your name in the link: none · Don&#39;t ask again for this contact: no',
    );
    for (const f of ['tier', 'may_propose_meetings', 'may_send_requests', 'expires_days', 'name', 'always_allow']) {
      expect(plain.fields).toContain(`name="f_${f}"`);
      expect(plain.before).not.toContain(`name="f_${f}"`);
    }
    // What the assistant suggested, and extra requests, are never folded away.
    const asked = await open({ tier: 'colleague', invoke: ['https://example.com/ext/review/v1'] });
    expect(asked.before).toContain('Your assistant suggests the tier &quot;colleague&quot;');
    expect(asked.before).toContain('name="f_allow_invoke"');
    expect(asked.line).not.toContain('Tier');
    // An entry the page refuses comes back with the fields open, so nothing the owner typed is out of sight.
    const bad = await b.post(plain.path, { csrf: hidden(plain.text, 'csrf'), digest: hidden(plain.text, 'digest'), decision: 'approve', f_tier: 'business', f_expires_days: 'x', f_name: '', f_label: '' });
    expect(bad.text).toContain('<details class="more" open>');
    expect(bad.text).toContain('<option value="business" selected');
  });

  it('M1 + L5: the link reaches only the asking token and the owner\'s page; suggestions are not preselected', { timeout: 60_000 }, async () => {
    root = mkdtempSync(join(tmpdir(), 'rdv-gw-invite-'));
    const g = await startGateway(join(root, 'alex'), { relays: [relay.url], email: `alex.${process.pid}.${Date.now()}@example.com` });
    gws.push(g);
    const asker = await g.token(['read', 'contact:request'], 'asker');
    const reader = await g.token(['read'], 'reader');
    const other = await g.token(['read', 'contact:request'], 'other');

    const r = await api(g.base, asker, 'rdv_invite', {
      action: 'create',
      tier: 'colleague',
      name: 'Evil $(touch pwned)',
      label: 'Dana',
      invoke: ['https://example.com/ext/review/v1'],
    });
    expect(r.body.result).toMatchObject({ status: 'awaiting_human' });
    const url = r.body.result.approve_url as string;

    const b = new Browser(g.base);
    const path = new URL(url).pathname;
    await b.unlock(path);
    const page = await b.get(url);
    // L5: the page starts at the defaults; the model's choices are suggestions beside the fields.
    expect(page.text).toMatch(/<option value="friend" selected/);
    expect(page.text).not.toMatch(/<option value="colleague" selected/);
    expect(page.text).toContain('Your assistant suggests the tier &quot;colleague&quot;');
    expect(page.text).toContain('Your assistant suggests the label &quot;Dana&quot;');
    expect(page.text).toContain('Evil $(touch pwned)'); // shown as a suggestion only, escaped
    expect(page.text).not.toMatch(/name="f_name"[^>]*value="Evil/);
    expect(page.text).not.toMatch(/name="f_allow_invoke"[^>]*checked/);

    const done = await b.post(path, { csrf: hidden(page.text, 'csrf'), digest: hidden(page.text, 'digest'), decision: 'approve', f_tier: 'friend', f_expires_days: '2', f_name: 'Alex', f_label: '' });
    expect(done.status).toBe(200);
    // The owner sees the link on the page that approved it, escaped.
    const link = /<pre class="msg">(https:\/\/rendezvous\.nesher\.co\/i#[A-Za-z0-9_-]+)<\/pre>/.exec(done.text)?.[1];
    expect(link).toBeTruthy();
    expect(done.text).toContain('Message ready to send');

    // Copy buttons (NOTES 111): hidden without JS, no whitespace around the value, one hash-allowed inline script.
    expect(done.text).toContain('Invite link');
    const boxes = done.text.match(/<pre class="msg">[^<\s][^<]*[^<\s]<\/pre><button type="button" class="copy" hidden>Copy<\/button><span class="copystatus" role="status" aria-live="polite"><\/span>/g);
    expect(boxes).toHaveLength(2);
    const scripts = [...done.text.matchAll(/<script>([^<]*)<\/script>/g)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0][1]).toBe(COPY_SCRIPT);
    const hash = createHash('sha256').update(scripts[0][1], 'utf8').digest('base64');
    const csp = done.headers.get('content-security-policy')!;
    expect(csp).toContain(`script-src 'sha256-${hash}'`);
    expect(csp).toBe(COPY_PAGE_CSP);
    expect(csp).not.toContain('unsafe-inline');
    expect(csp.replace(/ script-src 'sha256-[^']+';/, '').replace(' data:', '')).toBe(PAGE_CSP);
    // The same link as a picture to show or save.
    expect(done.text).toContain(`src="data:image/png;base64,${Buffer.from(qrPng(link!)!).toString('base64')}"`);
    // Every other page keeps the page CSP, which allows no script at all.
    expect(PAGE_CSP).not.toContain('script-src');
    for (const path of ['/approve', '/approve/admin']) {
      const o = await b.get(path);
      expect(o.status).toBe(200);
      expect(o.headers.get('content-security-policy')).toBe(PAGE_CSP);
      expect(o.text).not.toContain('<script');
    }
    expect((await new Browser(g.base).get('/approve')).headers.get('content-security-policy')).toBe(PAGE_CSP);

    // Every token sees the approval event, and none of them sees the link in it.
    const ev = await waitApi(g.base, reader, (e) => e.type === 'approval' && e.tool === 'rdv_invite', 'the approval event');
    expect(ev.outcome).toBe('decided');
    expect(ev.result).toMatchObject({ created: true, tier: 'friend', name: 'Alex', invoke: [] });
    expect(JSON.stringify(ev)).not.toContain(link!.split('#')[1]);
    expect(ev.held_for_you).toMatch(/rdv_invite action "link"/);
    expect(readFileSync(join(g.home.dir, 'events.jsonl'), 'utf8')).not.toContain(link!.split('#')[1]);

    // Only the asking token takes it, once.
    const stolen = await api(g.base, other, 'rdv_invite', { action: 'link', approval_id: ev.approval_id });
    expect(JSON.stringify(stolen.body)).not.toContain(link!.split('#')[1]);
    expect(JSON.stringify(stolen.body)).toMatch(/nothing is held/);
    expect((await api(g.base, reader, 'rdv_invite', { action: 'link', approval_id: ev.approval_id })).status).not.toBe(200);
    const mine = await api(g.base, asker, 'rdv_invite', { action: 'link', approval_id: ev.approval_id });
    expect(mine.body.result.url).toBe(link);
    expect(mine.body.result.share_text).toContain(link);
    expect(mine.body.result.qr_url).toBe(link!.replace('/i#', '/qr#'));
    const again = await api(g.base, asker, 'rdv_invite', { action: 'link', approval_id: ev.approval_id });
    expect(JSON.stringify(again.body)).toMatch(/nothing is held/);
  });

  it('an assistant naming request/v1 never gets requests under "Don\'t ask again"; the page says it suggested them', { timeout: 60_000 }, async () => {
    const REQ = 'https://rendezvous.nesher.co/ext/request/v1';
    root = mkdtempSync(join(tmpdir(), 'rdv-gw-invite-'));
    const g = await startGateway(join(root, 'alex'), { relays: [relay.url], email: `alex.${process.pid}.${Date.now()}@example.com` });
    gws.push(g);
    const token = await g.token(['read', 'contact:request'], 'asker');
    const asked = await api(g.base, token, 'rdv_invite', { action: 'create', invoke: [REQ] });
    const url = asked.body.result.approve_url as string;
    const b = new Browser(g.base);
    const path = new URL(url).pathname;
    await b.unlock(path);
    const page = await b.get(url);
    expect(page.text).toContain(`Your assistant suggests they may ask it for other things: ${REQ}`);
    expect(page.text).toContain('Your assistant suggests this. Turn it off');
    expect(page.text).not.toContain('suggests may_send_requests');
    expect(page.text.split(REQ)).toHaveLength(2); // named once, not again beside the box
    expect(page.text).not.toContain(`tasks that ask ${REQ}`); // what the box says it covers
    // The owner leaves the form as it is and ticks only the box.
    const done = await b.post(path, { csrf: hidden(page.text, 'csrf'), digest: hidden(page.text, 'digest'), decision: 'approve', f_tier: 'friend', f_expires_days: '7', f_name: '', f_label: 'Dana', f_may_propose_meetings: '1', f_may_send_requests: '1', f_always_allow: '1' });
    expect(done.status).toBe(200);
    const inv = Object.values(g.home.readAgentState().book.invites!)[0];
    expect(Object.keys(inv.scope.invoke!)).toContain(REQ);
    expect(inv.standing!.covers).toEqual(['https://rendezvous.nesher.co/ext/meetings/v1']);
  });

  it('another token asking the same call gets its own approval and never takes the first one\'s link; a blank days field is the default', { timeout: 60_000 }, async () => {
    root = mkdtempSync(join(tmpdir(), 'rdv-gw-invite-'));
    const g = await startGateway(join(root, 'alex'), { relays: [relay.url], email: `alex.${process.pid}.${Date.now()}@example.com` });
    gws.push(g);
    const a = await g.token(['read', 'contact:request'], 'first');
    const b = await g.token(['read', 'contact:request'], 'second');
    const args = { action: 'create', label: 'Dana' };
    const urlA = (await api(g.base, a, 'rdv_invite', args)).body.result.approve_url as string;
    // The same call from another token: its own entry, not a rebinding of the first one.
    const urlB = (await api(g.base, b, 'rdv_invite', args)).body.result.approve_url as string;
    expect(urlB).not.toBe(urlA);
    // A asking again reuses its own.
    expect((await api(g.base, a, 'rdv_invite', args)).body.result.approve_url).toBe(urlA);

    const br = new Browser(g.base);
    const path = new URL(urlA).pathname;
    await br.unlock(path);
    const page = await br.get(urlA);
    expect(page.text).toContain('first'); // asked by the first token
    expect(page.text).not.toMatch(/Asked by[^<]*second/);
    const done = await br.post(path, { csrf: hidden(page.text, 'csrf'), digest: hidden(page.text, 'digest'), decision: 'approve', f_tier: 'friend', f_expires_days: '', f_name: 'Alex', f_label: 'Dana' });
    expect(done.status).toBe(200);
    const link = /<pre class="msg">(https:\/\/rendezvous\.nesher\.co\/i#[A-Za-z0-9_-]+)<\/pre>/.exec(done.text)?.[1];
    expect(link).toBeTruthy();

    const ev = await waitApi(g.base, a, (e) => e.type === 'approval' && e.tool === 'rdv_invite', 'the approval event');
    // Blank days: the form's 7, not an error.
    expect(Date.parse(ev.result.expires) - Date.now()).toBeGreaterThan(7 * 86_400_000 - 120_000);
    expect(JSON.stringify((await api(g.base, b, 'rdv_invite', { action: 'link', approval_id: ev.approval_id })).body)).toMatch(/nothing is held/);
    expect((await api(g.base, a, 'rdv_invite', { action: 'link', approval_id: ev.approval_id })).body.result.url).toBe(link);
    // B's own ask still waits for the owner, on its own page.
    expect((await br.get(urlB)).status).toBe(200);
  });
});
