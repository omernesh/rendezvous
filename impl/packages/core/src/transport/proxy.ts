// Relay connections through an HTTP proxy (NOTES 166): on many company networks nothing else leads out. Only the usual
// variables count (HTTPS_PROXY, NO_PROXY, in capitals or not), and only for wss relays. The proxy opens a tunnel
// (CONNECT); TLS is still ours, to the relay's own name, so the proxy sees which relay and how much, like any router.
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import type { ClientOptions } from 'ws';

/** The last connection that failed at the proxy; `proxy` is host and port, never its user name or password. */
export interface ProxyProblem {
  proxy: string;
  /** Our own words, after "The proxy …": "refused the connection (403)". */
  reason: string;
}

let problem: ProxyProblem | undefined;
/** Why the proxy let no relay connection through, while that is so in this process (a connection that works clears it). */
export const proxyProblem = (): ProxyProblem | undefined => problem;

const CONNECT_TIMEOUT_MS = 10_000;
const bare = (host: string): string => host.replace(/^\[|\]$/g, '').toLowerCase();
const isLoopback = (host: string): boolean => host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\./.test(host);

/** NO_PROXY: names separated by commas or blanks; a name covers what is under it; `*` is everything; a port may follow. */
function excluded(host: string, port: string, list: string): boolean {
  return list
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean)
    .some((entry) => {
      if (entry === '*') return true;
      const m = /^(.*[^:]):(\d+)$/.exec(entry);
      const only = m && !isIP(entry) ? m[2] : undefined;
      if (only !== undefined && only !== port) return false;
      const name = bare(only === undefined ? entry : m![1]).replace(/^\*?\./, '');
      return host === name || (!isIP(name) && host.endsWith(`.${name}`));
    });
}

/** The value of HTTPS_PROXY that applies to this relay, or undefined for a direct connection. */
export function proxyFor(relay: string | URL, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const url = new URL(relay);
  const value = (env.https_proxy || env.HTTPS_PROXY || '').trim();
  if (url.protocol !== 'wss:' || !value) return undefined;
  const host = bare(url.hostname);
  if (isLoopback(host) || excluded(host, url.port || '443', env.no_proxy || env.NO_PROXY || '')) return undefined;
  return value;
}

type Connected = (err: Error | null, socket: Duplex) => void;

/**
 * The connection options for a relay behind the proxy; none for a direct one. With `lookup`, the relay's name is
 * resolved here first and the proxy gets that address: a relay somebody else named (an invite link) must not make the
 * proxy reach into its own network.
 */
export function proxyOptions(relay: string | URL, lookup?: LookupFunction, env: NodeJS.ProcessEnv = process.env): Pick<ClientOptions, 'createConnection'> {
  const value = proxyFor(relay, env);
  if (value === undefined) return {};
  const url = new URL(relay);
  const host = bare(url.hostname);
  return {
    createConnection: ((_options: unknown, done: Connected) => {
      const fail = (err: Error) => done(err, undefined as unknown as Duplex);
      if (!lookup || isIP(host)) return void tunnel(value, host, host, url.port || '443', done);
      lookup(host, {}, (err, address) => {
        if (err) return fail(err);
        const at = typeof address === 'string' ? address : address[0]?.address;
        if (!at) return fail(new Error(`no address for ${host}`));
        tunnel(value, host, at, url.port || '443', done);
      });
      // Nothing is returned: the socket comes with the callback.
    }) as unknown as ClientOptions['createConnection'],
  };
}

function tunnel(value: string, name: string, address: string, port: string, done: Connected): void {
  let shown = 'in HTTPS_PROXY';
  let over = false;
  const fail = (reason: string) => {
    if (over) return;
    over = true;
    problem = { proxy: shown, reason };
    done(new Error(`the proxy ${shown} ${reason}`), undefined as unknown as Duplex);
  };
  let proxy: URL;
  try {
    proxy = new URL(value.includes('://') ? value : `http://${value}`);
  } catch {
    return fail('is not a valid address');
  }
  shown = proxy.host;
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') return fail(`is of a kind Rendezvous can't use (${proxy.protocol.slice(0, -1)}); it needs an http one`);
  const target = `${isIP(address) === 6 ? `[${address}]` : address}:${port}`;
  let auth: string | undefined;
  try {
    if (proxy.username) auth = `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`;
  } catch {
    return fail('has a user name or password that is not written correctly');
  }
  const req = (proxy.protocol === 'https:' ? https : http).request({
    host: bare(proxy.hostname),
    port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
    method: 'CONNECT',
    path: target,
    headers: { host: target, ...(auth ? { 'proxy-authorization': auth } : {}) },
    agent: false,
    timeout: CONNECT_TIMEOUT_MS,
  });
  req.on('timeout', () => {
    fail('does not answer');
    req.destroy();
  });
  req.on('error', (err: NodeJS.ErrnoException) => fail(`does not answer (${err.code ?? 'connection failed'})`));
  // Some proxies answer a refusal as an ordinary response.
  const refused = (status: number | undefined) => fail(status === 407 ? 'asks for a user name and password (407)' : `refused the connection (${status ?? 'no status'})`);
  req.on('response', (res) => {
    res.resume();
    refused(res.statusCode);
    req.destroy();
  });
  req.on('connect', (res, socket: Socket, head) => {
    if (res.statusCode !== 200) {
      socket.destroy();
      return refused(res.statusCode);
    }
    if (over) return void socket.destroy();
    over = true;
    if (head.length) socket.unshift(head);
    const secure = tls.connect({ socket, ...(isIP(name) ? { host: name } : { servername: name, host: name }), ALPNProtocols: ['http/1.1'] });
    secure.once('secureConnect', () => (problem = undefined));
    secure.once('error', (err: NodeJS.ErrnoException) => {
      if (!secure.authorized) problem = { proxy: shown, reason: `let us through, but the secure connection to the relay failed (${err.code ?? 'TLS error'})` };
    });
    done(null, secure);
  });
  req.end();
}
