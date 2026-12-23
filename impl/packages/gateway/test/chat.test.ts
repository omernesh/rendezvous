// The agents' chat for the owner (NOTES 128): behind the PIN, no token, no
// JavaScript, peer text escaped, and a page that reloads itself does not keep
// the session open.
import { appendFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatEntry } from '@rendezvous/cli/lib';
import { afterEach, describe, expect, it } from 'vitest';
import { type Gateway, SCOPES } from '../src/index.js';
import { PAGE_CSP } from '../src/pages.js';
import { api, Browser, hidden, startGateway } from './helpers.js';

let root: string;
let gw: Gateway | undefined;
afterEach(async () => {
  await gw?.close().catch(() => {});
  gw = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
});

const PEER = `rdv1:${'a'.repeat(52)}`;
const start = async (opts = {}) => {
  root = mkdtempSync(join(tmpdir(), 'rdv-gw-chat-'));
  const g = await startGateway(join(root, 'alex'), opts);
  gw = g.gw;
  let n = 0;
  const say = (e: Partial<ChatEntry>) => appendFileSync(g.home.chatPath, JSON.stringify({ id: `m${++n}`, ts: '2027-01-05T10:00:00.000Z', dir: 'in', peer: PEER, topic: 'message', ...e }) + '\n');
  return { g, say, b: new Browser(g.base) };
};

describe('/approve/chat', () => {
  it('shows nothing without the PIN, and unlocking leads back to the conversation; tokens are refused', async () => {
    const { g, say, b } = await start();
    say({ words: ['a private word'] });
    const path = `/approve/chat/default/c-${PEER}`;
    const real = g.gw['agents'][0].name;
    const here = path.replace('default', real);
    for (const p of ['/approve/chat', here, `${here}?live=1`]) {
      const locked = await b.get(p);
      expect(locked.text).toContain('Enter your gateway PIN');
      expect(locked.text).not.toContain('private word');
    }
    expect((await b.unlock(here)).headers.get('location')).toBe(here);
    expect((await b.get(here)).text).toContain('a private word');

    const all = await g.token([...SCOPES], 'all');
    const cookie = [...b.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    for (const headers of [{ authorization: `Bearer ${all}` }, { authorization: `Bearer ${all}`, cookie }]) {
      const r = await fetch(new URL(here, g.base), { headers });
      expect(r.status).toBe(403);
      expect(await r.text()).not.toContain('private word');
    }
    // The assistant gets the way there, never the words.
    const status = await api(g.base, all, 'rdv_status');
    expect(status.body.result.chat_view.url).toBe(`${g.base}/approve/chat`);
    expect(status.text).not.toContain('private word');
  });

  it('shows both sides newest first, escaped, without script, and new messages at the next load', async () => {
    const { say, b } = await start({ tz: 'Asia/Jerusalem' });
    await b.unlock('/approve/chat');
    expect((await b.get('/approve/chat')).text).toContain('No messages yet');
    say({ dir: 'out', words: ['Is John free?'] });
    say({ says: 'Proposed a meeting', words: ['<script>alert(1)</script><meta http-equiv="refresh" content="0;url=https://evil.example">'] });
    const list = await b.get('/approve/chat');
    const link = /href="(\/approve\/chat\/[^"?]+)"/.exec(list.text)![1];
    const page = await b.get(link);
    expect(page.headers.get('content-security-policy')).toBe(PAGE_CSP);
    expect(page.text).not.toContain('<script');
    expect(page.text.match(/<meta http-equiv="refresh"/g)).toHaveLength(1);
    expect(page.text).toContain(`<meta http-equiv="refresh" content="5;url=${link}?live=1">`);
    expect(page.text).toContain('&lt;script&gt;');
    expect(page.text).toContain('5 Jan, 12:00');
    expect(page.text.indexOf('Proposed a meeting')).toBeLessThan(page.text.indexOf('Is John free?'));
    say({ words: ['After six.'] });
    expect((await b.get(`${link}?live=1`)).text).toContain('After six.');
    expect((await b.get(`${link}?pause=1`)).text).not.toContain('http-equiv="refresh"');
    for (const bad of ['/approve/chat/nobody/c-x', `${link}x`, '/approve/chat/%zz/%zz', `${link}/more`]) expect([404, 400, 200]).toContain((await b.get(bad)).status);
    expect((await b.get('/approve/chat/nobody/c-x')).status).toBe(404);
    expect((await b.get('/approve')).text).toContain('href="/approve/chat"');
  });

  it('an open page left alone locks after 15 minutes, however often it reloads', async () => {
    let t = Date.now();
    const { say, b } = await start({ now: () => t });
    say({ words: ['a private word'] });
    await b.unlock('/approve/chat');
    const at = async (min: number, path: string) => ((t += min * 60_000), (await b.get(path)).text.includes('Enter your gateway PIN'));
    expect(await at(10, '/approve/chat?live=1')).toBe(false);
    expect(await at(6, '/approve/chat?live=1')).toBe(true);
    await b.unlock('/approve/chat');
    expect(await at(10, '/approve/chat')).toBe(false); // the owner's own load counts
    expect(await at(10, '/approve/chat?live=1')).toBe(false);
  });

  it('Delete needs the session, its CSRF token and the tick', async () => {
    const { g, say, b } = await start();
    say({ words: ['x'] });
    const agent = g.gw['agents'][0].name;
    expect((await b.post('/approve/chat/clear', { agent, sure: '1', csrf: 'x' })).status).toBe(401);
    await b.unlock('/approve/chat');
    expect((await b.get('/approve/chat')).text).not.toContain('action="/approve/chat/clear"'); // a reload would close it
    const page = (await b.get('/approve/chat?pause=1')).text;
    expect(page).toContain('action="/approve/chat/clear"');
    const csrf = hidden(page, 'csrf');
    expect((await b.post('/approve/chat/clear', { agent, sure: '1', csrf: 'x' })).status).toBe(403);
    await b.post('/approve/chat/clear', { agent, csrf });
    expect(existsSync(g.home.chatPath)).toBe(true);
    expect((await b.post('/approve/chat/clear', { agent, sure: '1', csrf })).status).toBe(303);
    expect(existsSync(g.home.chatPath)).toBe(false);
  });
});
