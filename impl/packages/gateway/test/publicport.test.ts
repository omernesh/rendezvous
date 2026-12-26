// Two listeners (NOTES 164): the tunnel's port serves assistants only; approvals, the PIN, the settings and the chat
// stay on the owner's port, which this computer alone reaches.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { Home, initHome } from '@rendezvous/cli/lib';
import { RdvMcpServer } from '@rendezvous/mcp';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Gateway } from '../src/index.js';
import { api, Browser, hidden, PIN, rawRequest, startGateway, type TestGateway } from './helpers.js';

const HOST = 'laptop.example.ts.net';
const PUBLIC = `https://${HOST}`;
const REDIRECT = 'https://client.example/oauth/callback';

let relay: TestRelay;
let root = '';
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

const portOf = (gw: Gateway, which: 'http' | 'publicHttp'): number => (gw as unknown as Record<string, { address(): { port: number } }>)[which].address().port;

async function start(opts: Parameters<typeof startGateway>[1] = {}): Promise<TestGateway & { own: string; pub: number }> {
  root = mkdtempSync(join(tmpdir(), 'rdv-gw-pub-'));
  const g = await startGateway(join(root, 'alex'), { relays: [relay.url], publicUrl: PUBLIC, publicPort: 0, clientIpHeader: 'x-forwarded-for', ...opts });
  gws.push(g);
  return { ...g, own: `http://127.0.0.1:${portOf(g.gw, 'http')}`, pub: portOf(g.gw, 'publicHttp') };
}

interface Got {
  status: number;
  text: string;
  headers: Record<string, string | string[] | undefined>;
}

/** As the tunnel sends it: the public name as Host, the client's address in x-forwarded-for. */
function tunnel(port: number, path: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Got> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: o.method ?? 'GET', headers: { host: HOST, 'x-forwarded-for': '198.51.100.7', ...o.headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(o.body);
  });
}

/** A request line exactly as written: node's client would refuse or change some of these. */
function rawLine(port: number, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => s.write(`${line}\r\nHost: ${HOST}\r\nConnection: close\r\n\r\n`));
    let text = '';
    s.setEncoding('utf8');
    s.on('data', (c) => (text += c));
    s.on('end', () => resolve(text));
    s.on('error', reject);
  });
}

describe('the public listener', () => {
  it('refuses every page of the owner, in every spelling, and shows none of it', async () => {
    const g = await start();
    const { token } = await g.gw.store.createToken('cloud', ['read', 'send']);
    // Unlocked on this computer: even the owner's own session cookie opens nothing under the public name.
    const b = new Browser(g.own);
    await b.unlock();
    const cookie = [...b.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    expect(cookie).toContain('rdvg_owner=');
    const paths = [
      '/approve',
      '/approve/',
      '/approve/unlock',
      '/approve/lock',
      '/approve/admin',
      '/approve/admin/token',
      '/approve/chat',
      '/approve/apr_AAAAAAAAAAAA',
      '/approve/oauth/x',
      '/x/../approve',
      '/mcp/../approve',
      '/mcp/%2e%2e/approve',
      '/x\\..\\approve',
      '/%61pprove',
      '/approve%2Fadmin',
      '/APPROVE',
      '//approve',
      '//127.0.0.1/approve',
      '/approve?x=/mcp',
      '/approve#/mcp',
      '/a/alex/approve',
      '/a/alex/mcp',
      '/assets/gateway.css',
      '/openapi.json',
      '/api/v1/tools',
      '/api/v1/tools/rdv_status',
      '/sse',
      '/messages',
      '/',
    ];
    for (const path of paths) {
      for (const method of ['GET', 'POST', 'PUT']) {
        const r = await tunnel(g.pub, path, { method, headers: { cookie, authorization: `Bearer ${token}` } });
        expect(r.status, `${method} ${path}`).toBe(404);
        expect(r.text, `${method} ${path}`).toBe('{"error":"not found","code":"not_found"}');
        expect(r.headers['set-cookie']).toBeUndefined();
      }
    }
    for (const line of [`GET http://127.0.0.1/approve HTTP/1.1`, `GET ${g.own}/approve/admin HTTP/1.1`, 'GET /mcp/..\\approve HTTP/1.1', 'GET /mcp/../approve HTTP/1.1']) {
      expect(await rawLine(g.pub, line), line).toMatch(/^HTTP\/1\.1 404 /);
    }
    expect(await rawLine(g.pub, 'GET \\approve HTTP/1.1')).toMatch(/^HTTP\/1\.1 400 /); // refused by node itself
  });

  it('takes no PIN: the right one opens nothing there, wrong ones do not lock the owner out', async () => {
    const g = await start();
    const page = await new Browser(g.own).get('/approve');
    const pre = page.headers.getSetCookie()[0].split(';')[0];
    for (let i = 0; i < 40; i++) {
      const r = await tunnel(g.pub, '/approve/unlock', {
        method: 'POST',
        headers: { cookie: pre, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ csrf: hidden(page.text, 'csrf'), next: '/approve', pin: i ? 'wrong-pin' : PIN }).toString(),
      });
      expect(r.status).toBe(404);
    }
    expect((await new Browser(g.own).unlock()).status).toBe(303);
  });

  it('answers to the public name only', async () => {
    const g = await start();
    for (const host of [`127.0.0.1:${g.pub}`, 'localhost', `127.0.0.1:${new URL(g.own).port}`, 'other.example.com', `${HOST}:8443`, '']) {
      expect((await tunnel(g.pub, '/healthz', { headers: { host } })).status, host).toBe(421);
    }
    expect((await tunnel(g.pub, '/healthz')).status).toBe(200);
  });
});

describe("the owner's listener beside a public one", () => {
  it('refuses the public name and whatever came through a tunnel, so a tunnel pointed at it opens nothing', async () => {
    const g = await start();
    const port = Number(new URL(g.own).port);
    const own = { host: `127.0.0.1:${port}` };
    const names: Array<Record<string, string>> = [{ 'x-forwarded-for': '198.51.100.7' }, { forwarded: 'for=198.51.100.7' }, { 'cf-connecting-ip': '198.51.100.7' }, { 'tailscale-funnel-request': '?1' }];
    for (const path of ['/approve', '/approve/admin', '/mcp', '/healthz']) {
      expect((await tunnel(port, path)).status, path).toBe(421); // the public name, as a tunnel sends it
      expect((await rawRequest(g.own, path, { Host: HOST })).status, path).toBe(421); // and from a tunnel that adds no header
      for (const h of names) {
        // A stranger who writes this computer's own name into Host still has the tunnel's header on the request.
        const r = await fetch(`${g.own}${path}`, { headers: h });
        expect(r.status, `${path} ${JSON.stringify(h)}`).toBe(421);
        expect(r.headers.get('set-cookie')).toBeNull();
      }
      expect((await fetch(`${g.own}${path}`, { headers: own })).status, path).not.toBe(421);
    }
    expect(g.log.join('\n')).toContain('point the tunnel at the public port');
  });

  it('is needed only with a public https name, on this computer, on another port', () => {
    const home = new Home(join(tmpdir(), 'nope'));
    const ok = { home, publicUrl: PUBLIC, clientIpHeader: 'x-forwarded-for' };
    expect(() => new Gateway({ home, publicPort: 1 })).toThrow(/--public-url/);
    expect(() => new Gateway({ home, publicPort: 1, publicUrl: 'http://localhost:9' })).toThrow(/--public-url/);
    expect(() => new Gateway({ ...ok, publicPort: 1, host: '0.0.0.0', allowRemoteBind: true })).toThrow(/on this computer/);
    expect(() => new Gateway({ ...ok, publicPort: 8787 })).toThrow(/must differ/);
    expect(() => new Gateway({ ...ok, clientIpHeader: undefined, publicPort: 1 })).toThrow(/--client-ip-header/);
  });
});

describe('several agents beside a public port', () => {
  it('names their addresses where they answer: on this computer', async () => {
    root = mkdtempSync(join(tmpdir(), 'rdv-gw-pub-'));
    for (const name of ['kids', 'work']) await initHome(new Home(join(root, 'gw', 'agents', name)), { profile: name, relays: [relay.url], emails: [`${name}@example.com`] });
    const g = await startGateway(join(root, 'gw'), { init: false, publicUrl: PUBLIC, publicPort: 0, clientIpHeader: 'x-forwarded-for' });
    gws.push(g);
    const lines = g.log.filter((l) => l.startsWith('agent '));
    expect(lines).toHaveLength(2);
    for (const l of lines) {
      expect(l).toContain(`http://127.0.0.1:${portOf(g.gw, 'http')}/a/`);
      expect(l).not.toContain(HOST);
    }
  });
});

describe('connecting and asking through it', () => {
  it('an assistant connects by the public name, the owner decides on this computer, and an ask links there', async () => {
    const g = await start();
    const json = { 'content-type': 'application/json' };
    const form = { 'content-type': 'application/x-www-form-urlencoded' };

    const challenge401 = await tunnel(g.pub, '/mcp', { method: 'POST', headers: json, body: '{}' });
    expect(challenge401.status).toBe(401);
    expect(challenge401.headers['www-authenticate']).toContain(`${PUBLIC}/.well-known/oauth-protected-resource/mcp`);
    expect(challenge401.headers['strict-transport-security']).toBeDefined();
    const prm = JSON.parse((await tunnel(g.pub, '/.well-known/oauth-protected-resource/mcp')).text);
    expect(prm).toMatchObject({ resource: `${PUBLIC}/mcp`, authorization_servers: [PUBLIC] });
    const meta = JSON.parse((await tunnel(g.pub, '/.well-known/oauth-authorization-server')).text);
    expect(meta.authorization_endpoint).toBe(`${PUBLIC}/oauth/authorize`);

    const reg = JSON.parse((await tunnel(g.pub, '/oauth/register', { method: 'POST', headers: json, body: JSON.stringify({ client_name: 'ChatGPT', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }) })).text);
    const verifier = randomBytes(32).toString('base64url');
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: reg.client_id,
      redirect_uri: REDIRECT,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state: 'a&b=c d',
      resource: `${PUBLIC}/mcp`,
    });

    // The public name only sends the browser on to this computer: no cookie, nothing decided, nothing read.
    const on = await tunnel(g.pub, `/oauth/authorize?${q}`);
    expect(on.status).toBe(303);
    expect(on.headers['set-cookie']).toBeUndefined();
    const here = new URL(String(on.headers.location));
    expect(here.origin).toBe(g.own);
    expect([...here.searchParams]).toEqual([...q]);
    expect((await tunnel(g.pub, `/oauth/authorize?${q}`, { method: 'POST' })).status).toBe(405);

    const b = new Browser(g.own);
    const parked = await b.get(here.pathname + here.search);
    expect(parked.status).toBe(303);
    const path = parked.headers.get('location')!;
    await b.unlock(path);
    const page = await b.get(path);
    expect(page.text).toContain('Connect a client to your agent?');
    // The same consent under the public name, with the same cookies: not there.
    expect((await tunnel(g.pub, path, { headers: { cookie: [...b.cookies].map(([k, v]) => `${k}=${v}`).join('; ') } })).status).toBe(404);
    const back = await b.post(path, { csrf: hidden(page.text, 'csrf'), digest: hidden(page.text, 'digest'), decision: 'approve', s_read: '1', s_send: '1', 's_contact:request': '1' });
    const cb = new URL(back.headers.get('location')!);
    expect(cb.origin + cb.pathname).toBe(REDIRECT);
    expect(cb.searchParams.get('state')).toBe('a&b=c d');
    expect(cb.searchParams.get('iss')).toBe(PUBLIC);

    const t = JSON.parse(
      (
        await tunnel(g.pub, '/oauth/token', {
          method: 'POST',
          headers: form,
          body: new URLSearchParams({ grant_type: 'authorization_code', code: cb.searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: verifier, client_id: reg.client_id, resource: `${PUBLIC}/mcp` }).toString(),
        })
      ).text,
    );
    expect(t.access_token).toMatch(/^rdvo_/);

    const mcp = { ...json, accept: 'application/json, text/event-stream', authorization: `Bearer ${t.access_token}` };
    const init = await tunnel(g.pub, '/mcp', { method: 'POST', headers: mcp, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'chatgpt', version: '1' } } }) });
    expect(init.status, init.text).toBe(200);
    const sid = String(init.headers['mcp-session-id']);
    const call = await tunnel(g.pub, '/mcp', {
      method: 'POST',
      headers: { ...mcp, 'mcp-session-id': sid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'rdv_invite', arguments: { action: 'create' } } }),
    });
    const out = JSON.parse(/^data: (.*)$/m.exec(call.text)![1]).result.content[0].text as string;
    expect(out).toContain('awaiting_human');
    expect(out).toContain('not on a phone or another computer');
    const link = new URL(/"approve_url": ?"([^"]+)"/.exec(out)![1]);
    expect(link.origin).toBe(g.own);
    expect((await tunnel(g.pub, link.pathname)).status).toBe(404);
    expect((await b.get(link.pathname)).status).toBe(200);
  });

  it('beside an app on this computer that already runs the agent: the same agent, and an approval here is done', async () => {
    root = mkdtempSync(join(tmpdir(), 'rdv-gw-pub-'));
    const home = new Home(join(root, 'alex'));
    await initHome(home, { profile: 'alex', relays: [relay.url], emails: ['alex@example.com'] });
    const app = new RdvMcpServer({ home, humanLog: () => {}, pollMs: 150 });
    app.startListening();
    try {
      const g = await startGateway(home.dir, { init: false, publicUrl: PUBLIC, publicPort: 0, clientIpHeader: 'x-forwarded-for' });
      gws.push(g);
      const own = `http://127.0.0.1:${portOf(g.gw, 'http')}`;
      const token = (await g.gw.store.createToken('cloud', ['read', 'send', 'contact:request'])).token;
      const status = await api(own, token, 'rdv_status');
      expect(status.text).toContain(home.readAgentState().card.id);
      expect(status.body.result.inbound).toBe('attached');
      const path = new URL((await api(own, token, 'rdv_invite', { action: 'create' })).body.result.approve_url).pathname;
      const b = new Browser(own);
      await b.unlock(path);
      const page = await b.get(path);
      const done = await b.post(path, { csrf: hidden(page.text, 'csrf'), digest: hidden(page.text, 'digest'), decision: 'approve', f_label: 'John', f_tier: 'friend', f_expires_days: '7' });
      expect(done.status, done.text).toBe(200);
      expect((await api(own, token, 'rdv_invite', { action: 'list' })).body.result.invites).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
});
