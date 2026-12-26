// Relays through the proxy of HTTPS_PROXY (NOTES 166). A local proxy, no network.
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { proxyFor, proxyOptions, proxyProblem } from '../src/transport/proxy.js';

describe('which relays go through it', () => {
  const via = (relay: string, no_proxy = '', extra: NodeJS.ProcessEnv = {}) => proxyFor(relay, { HTTPS_PROXY: 'http://p:8080', NO_PROXY: no_proxy, ...extra }) !== undefined;
  it('wss relays, unless NO_PROXY names them; never this computer', () => {
    expect(via('wss://nos.lol')).toBe(true);
    expect(proxyFor('wss://nos.lol', {})).toBeUndefined();
    expect(proxyFor('wss://nos.lol', { https_proxy: 'http://small', HTTPS_PROXY: 'http://BIG' })).toBe('http://small');
    for (const url of ['ws://nos.lol', 'wss://localhost:7000', 'wss://127.0.0.1', 'wss://[::1]:7000']) expect(via(url), url).toBe(false);
    for (const list of ['nos.lol', '.nos.lol', '*', 'a.b, NOS.LOL', 'nos.lol:443', 'lol']) expect(via('wss://nos.lol', list), list).toBe(false);
    for (const list of ['os.lol', 'nos.lol:8443', 'relay.nos.lol', '10.0.0.0/8']) expect(via('wss://nos.lol', list), list).toBe(true);
    expect(via('wss://relay.nos.lol', '*.nos.lol')).toBe(false);
  });
});

describe('the tunnel', () => {
  let proxy: Server | undefined;
  afterEach(() => void proxy?.close());
  /** A proxy that answers CONNECT with `status`; 200 hands the first bytes over and hangs up. */
  async function start(status: number) {
    const asked: Array<{ target: string; auth?: string }> = [];
    let hello = '';
    proxy = createServer();
    proxy.on('connect', (req, socket: Socket) => {
      asked.push({ target: req.url!, auth: req.headers['proxy-authorization'] });
      socket.on('error', () => {});
      if (status !== 200) return void socket.end(`HTTP/1.1 ${status} No\r\n\r\n`);
      socket.write('HTTP/1.1 200 OK\r\n\r\n');
      socket.once('data', (d) => {
        hello = d.toString('latin1');
        socket.destroy();
      });
    });
    await new Promise<void>((r) => proxy!.listen(0, '127.0.0.1', r));
    return { asked, hello: () => hello, host: `127.0.0.1:${(proxy.address() as AddressInfo).port}` };
  }
  const failure = (url: string, value: string, lookup?: Parameters<typeof proxyOptions>[1]) =>
    new Promise<string>((resolve) => {
      const ws = new WebSocket(url, { ...proxyOptions(url, lookup, { HTTPS_PROXY: value }) });
      ws.on('error', (e) => resolve(e.message));
    });

  it('asks for the relay by name, with the login, and speaks TLS to the relay itself', async () => {
    const p = await start(200);
    await failure('wss://relay.example', `http://al%40ex:p%3Aw@${p.host}`);
    expect(p.asked).toEqual([{ target: 'relay.example:443', auth: `Basic ${Buffer.from('al@ex:p:w').toString('base64')}` }]);
    expect(p.hello()).toContain('relay.example'); // the name in the TLS greeting
    expect(proxyProblem()).toMatchObject({ proxy: p.host, reason: expect.stringContaining('let us through, but') });
  });

  it('says why it refused, never with the login', async () => {
    for (const [status, why] of [[403, /refused the connection \(403\)/], [407, /asks for a user name and password/]] as const) {
      const p = await start(status);
      const text = await failure('wss://relay.example', `http://alex:hush@${p.host}`);
      expect(text).toMatch(why);
      expect(JSON.stringify([text, proxyProblem()])).not.toMatch(/hush|alex/);
      proxy!.close();
    }
    expect(await failure('wss://relay.example', 'http://127.0.0.1:9')).toMatch(/does not answer \(ECONNREFUSED\)/);
    expect(await failure('wss://relay.example', 'socks5://127.0.0.1:9')).toMatch(/can't use \(socks5\)/);
  });

  it('a relay somebody else named is resolved and checked here, and the proxy gets the address', async () => {
    const p = await start(403);
    await failure('wss://relay.example', `http://${p.host}`, (_h, _o, cb) => cb(null, '203.0.113.7', 4));
    expect(p.asked[0].target).toBe('203.0.113.7:443');
    const refused = await failure('wss://inside.example', `http://${p.host}`, (_h, _o, cb) => cb(new Error('not a public address'), '', 4));
    expect(refused).toContain('not a public address');
    expect(p.asked).toHaveLength(1);
  });
});
