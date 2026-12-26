// rdv-gateway (issue #12): the owner's Rendezvous agent behind their own
// HTTPS endpoint, for cloud assistants that can only reach a public URL. It
// runs on the owner's machine, the key never leaves it, and it shares the
// home with rdv / rdv-mcp (same files, same locks; one inbound consumer per
// home: like a second rdv-mcp, it attaches when another process holds
// listener.lock, issue #9).
//
//   /mcp            MCP over Streamable HTTP (bearer token, a session per client)
//   /api/v1/tools/* the same tools over REST (bearer token); /openapi.json describes them
//   /sse            the same MCP over the legacy HTTP+SSE transport (POSTs to /messages)
//   /approve        the owner's PIN-locked approval page: the only place anything is approved
//   /approve/admin  the owner's settings on the same page (tokens, OAuth apps, PIN, webhooks; NOTES 110); never a bearer
//   /oauth/*, /.well-known/oauth-*   the built-in OAuth 2.1 authorization server (oauth.ts, slice 2)
//
// Consent never passes through the cloud assistant: the tools run in the MCP
// server's remote mode, where every step that needs the human returns
// `awaiting_human` with a link to /approve/<id>. That page shows the exact
// form the step would have shown, and the owner's answer is bound to its
// digest (RdvMcpServer.answer re-checks it from the state, and the step's
// own check under the home lock binds the commit). Auth is one seam
// (`authenticate`): a static token or an OAuth access token, each a principal
// with scopes; neither can approve anything.
//
// One gateway serves several agents (NOTES 104, agents.ts): one RdvMcpServer,
// one listener and one set of pending approvals per agent, in this process.
// Every principal is bound to exactly one agent and reaches nothing of any
// other: /mcp, /sse and /api/v1 serve the caller's own agent, and
// /a/<name>/… the named one, only to its own principals.
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { type ChatEntry, chatNames, chatOn, chatStamp, clearChat, conversations, readChat, setChat } from '@rendezvous/cli/lib';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { Home } from '@rendezvous/cli/lib';
import { RdvMcpServer, type UpdateCheckOptions } from '@rendezvous/mcp';
import { fingerprint } from '@rendezvous/core';
import { AgentError, AgentRoot, AGENT_NAME_RE, type AgentEntry, isRootBinding, ROOT_BINDING } from './agents.js';
import { Approvals, bootTagOf, newBootTag, type PendingApproval } from './approvals.js';
import {
  BRAND_CSS,
  checkPagePost,
  decide,
  FAVICON_SVG,
  HttpError,
  hmac,
  isLoopbackHost,
  parseCookies,
  RateLimiter,
  randomToken,
  readForm,
  requestUrl,
  readJson,
  redirect,
  safeEqual,
  securityHeaders,
  sendHtml,
  sendJson,
} from '@rendezvous/mcp/page';
import { OAuthServer } from './oauth.js';
import { openApi } from './openapi.js';
import { chatListPage, chatPage } from './chatpages.js';
import { type AgentLabel, approvalPage, consentCsp, consentPage, CSS, donePage, errorPage, type Flash, layout, listPage, PAGE_CSP, unlockPage } from './pages.js';
import { authorizeCall, SCOPES, type Scope, toolScopes } from './scopes.js';
import { GatewayStore, PinChangedError, pinRuleError, StoreError } from './store.js';
import { Notifier, type NotifierOptions, NotifyStore, receiverName } from './notify.js';
import { type AdminAgent, type AdminGrant, type AdminToken, adminPage, inviteEventCommand, tokenMadePage } from './admin.js';

export const DEFAULT_PORT = 8787;
export const API_BODY_MAX = 256 * 1024;
export const FORM_BODY_MAX = 64 * 1024;
export const MAX_MCP_SESSIONS = 32;
/** MCP sessions across every agent of one gateway (NOTES 104). */
export const MAX_MCP_SESSIONS_TOTAL = 128;
/** MCP sessions one token may hold: a new one closes that token's least recently used. */
export const MAX_MCP_SESSIONS_PER_TOKEN = 4;
const MCP_IDLE_MS = 30 * 60_000;
/** How often sessions of revoked principals (and idle ones) are closed. */
const SESSION_SWEEP_MS = 30_000;
/** The owner's unlocked page: idle and absolute lifetimes, and how many at once. */
const OWNER_IDLE_MS = 15 * 60_000;
const OWNER_MAX_MS = 60 * 60_000;
const MAX_OWNER_SESSIONS = 16;

export interface GatewayOptions {
  /** The gateway's root: its own state, and the agents it serves (the root itself, if it is a home, and agents/<name>/). */
  home: Home;
  /** Bind address; loopback by default. Anything else needs `allowRemoteBind`. */
  host?: string;
  port?: number;
  allowRemoteBind?: boolean;
  /** The public base URL the owner's tunnel serves (https; http only for loopback). Approval links use it. */
  publicUrl?: string;
  /**
   * The calendar dinner proposals are answered from. One file for a gateway with one agent; with several, a file
   * per agent by name (a calendar is one person's: another agent never answers from it).
   */
  calendar?: string | Record<string, string>;
  calendarDirs?: string[];
  window?: string;
  tz?: string;
  humanLog?: (line: string) => void;
  pollMs?: number;
  sweepMs?: number;
  /** Look for a newer release (NOTES 121). Default: no check; main.ts turns it on. */
  updateCheck?: UpdateCheckOptions;
  /** Requests per minute per token (API and MCP together). */
  tokenRate?: number;
  /** MCP sessions across every agent (default MAX_MCP_SESSIONS_TOTAL). */
  maxSessionsTotal?: number;
  /**
   * The header your tunnel puts the client's address in (e.g.
   * cf-connecting-ip, x-forwarded-for: its last entry). Set it only when
   * every request comes through that tunnel: anyone reaching the gateway
   * directly could write it. With it, wrong PINs are also counted per client.
   */
  clientIpHeader?: string;
  /**
   * A second listener on 127.0.0.1 for the tunnel (NOTES 164), needs an https publicUrl. It serves only what an
   * assistant needs (PUBLIC_PATHS); the approval pages, the PIN, the settings and the chat stay on `port`, which
   * answers this computer only. Without it, one listener serves everything.
   */
  publicPort?: number;
  /**
   * Strict-Transport-Security behind https (default on). Off for a name this computer uses for other things too: it
   * holds for every port of the name, so a browser would refuse the owner's other http services there for a year.
   */
  hsts?: boolean;
  now?: () => number;
  /** Outbound notifications' timing and resolver (tests); the settings themselves are the owner's (`rdv-gateway notify set`). */
  notify?: Partial<Omit<NotifierOptions, 'store' | 'agents' | 'log'>>;
}

/** Who a request is, once authenticated: the seam slice 2's OAuth plugs into. */
export interface Principal {
  id: string;
  name: string;
  scopes: Scope[];
  /** The one agent it reaches (NOTES 104). */
  agent: string;
}

/** One agent this gateway serves: its own MCP server (and listener), its own approvals. */
export interface AgentRuntime {
  name: string;
  home: Home;
  /** The gateway root is this agent's home (a gateway from before NOTES 104). */
  root: boolean;
  /** Its identity, read at start. */
  id?: string;
  fingerprint?: string;
  server: RdvMcpServer;
  approvals: Approvals;
  openapi?: string;
}

interface McpSession {
  transport: StreamableHTTPServerTransport | SSEServerTransport;
  mcp: McpServer;
  principal: string;
  agent: string;
  lastSeen: number;
}

/** A path under one agent: /a/<name>/<rest>. */
const AGENT_PATH = /^\/a\/([^/]{1,64})(\/.*)$/;

/**
 * All the public listener serves (NOTES 164), exact paths of the parsed URL, the same string the routes below compare.
 * A list of what is let in, never of what is kept out: a page added later is not public until someone puts it here.
 */
const PUBLIC_PATHS: ReadonlySet<string> = new Set([
  '/mcp',
  '/healthz',
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server',
  '/oauth/register',
  '/oauth/token',
  '/oauth/revoke',
  '/oauth/authorize',
]);

/** Headers only a proxy or tunnel writes: with a public listener, the owner's one refuses a request that has any. */
const PROXY_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'cf-connecting-ip', 'cf-ray', 'tailscale-funnel-request', 'tailscale-user-login'];

/** Which listener a request came in by: the owner's (everything, unless there is a public one: then this computer only), or the public one. */
type Door = 'owner' | 'public';

interface OwnerSession {
  created: number;
  lastSeen: number;
  /** When the PIN it was unlocked with was set: a new PIN ends the session. */
  pinSetAt?: string;
}

/** Wrong PINs before a client's own backoff starts, and the global free tries when clients are told apart. */
export const CLIENT_FREE_TRIES = 3;
export const GLOBAL_FREE_TRIES_PER_CLIENT_MODE = 20;
const CLIENT_MAX_WAIT_MS = 60 * 60_000;
const CLIENT_FORGET_MS = 24 * 60 * 60_000;

/** A time as "2026-11-01 13:25 UTC". */
const stampUtc = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

export class Gateway {
  readonly store: GatewayStore;
  /** Outbound webhooks (NOTES 106): the owner's settings per agent, the outbox and the dead letters. */
  readonly notifyStore: NotifyStore;
  private notifier?: Notifier;
  readonly oauth: OAuthServer;
  readonly root: AgentRoot;
  /** Every agent served, the root agent (or else the first by name) first. */
  readonly agents: readonly AgentRuntime[];
  private readonly byName = new Map<string, AgentRuntime>();
  /** The root agent's name now (it follows its profile); tokens and grants store ROOT_BINDING for it, not this. */
  private readonly rootName?: string;
  private readonly skipped: string[] = [];
  private http?: Server;
  private publicHttp?: Server;
  private sweeper?: NodeJS.Timeout;
  /** The origin assistants connect to (OAuth, MCP). */
  private base = '';
  /** Where the owner's pages open: `base`, or this computer's own address with a public listener. */
  private pageBase = '';
  /** The Host the public listener answers to. */
  private publicHost = '';
  private readonly allowedHosts = new Set<string>();
  /** Origins our own page posts from: the public origin and this machine's. */
  private readonly origins = new Set<string>();
  private readonly sessions = new Map<string, McpSession>();
  private readonly owners = new Map<string, OwnerSession>();
  /** Signs CSRF tokens; per process, like the owner sessions it protects. */
  private readonly key = randomBytes(32);
  private readonly now: () => number;
  /** When this process started: approvals and held links are in memory only (issue #140). */
  private readonly bootedAt: number;
  /** This process's tag in the approval ids it makes. */
  private readonly bootTag = newBootTag();
  private readonly log: (line: string) => void;
  private readonly tokenLimiter: RateLimiter;
  private readonly chats = new WeakMap<AgentRuntime, { stamp: string; entries: ChatEntry[] }>();
  private readonly pageLimiter: RateLimiter;
  private readonly unlockLimiter: RateLimiter;
  /** Wrong PINs per client (only told apart with clientIpHeader): a backoff, in memory, bounded. */
  private readonly clientFailures = new Map<string, { failures: number; until?: number; last: number }>();
  /** The owner's pages are behind https (their cookies are Secure, and they open at the public address only). */
  private readonly secure: boolean;
  /** Two listeners: approvals on this computer only. */
  private readonly split: boolean;
  /** The header that tells clients apart on the owner's listener: none when only this computer reaches it. */
  private readonly pageIpHeader?: string;

  constructor(private readonly opts: GatewayOptions) {
    this.now = opts.now ?? Date.now;
    this.bootedAt = this.now();
    this.log = opts.humanLog ?? ((line) => process.stderr.write(`[rdv-gateway] ${line}\n`));
    this.store = new GatewayStore(opts.home);
    this.notifyStore = new NotifyStore(opts.home);
    const host = opts.host ?? '127.0.0.1';
    if (!isLoopbackHost(host) && !opts.allowRemoteBind) {
      throw new Error(`refusing to bind ${host}: the gateway listens on this machine only unless you pass --allow-remote-bind (put your tunnel in front of 127.0.0.1 instead)`);
    }
    if (opts.publicUrl) {
      const u = new URL(opts.publicUrl);
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopbackHost(u.hostname))) throw new Error('--public-url must be https:// (http only for this machine)');
      if (u.pathname !== '/' || u.search || u.hash || u.username || u.password) throw new Error('--public-url is an origin only, like https://rdv.example.com');
    }
    const https = opts.publicUrl?.startsWith('https:') ?? false;
    this.split = opts.publicPort !== undefined;
    if (this.split) {
      if (!https) throw new Error('--public-port needs --public-url https://… (the name your tunnel answers to)');
      if (!isLoopbackHost(host)) throw new Error('--public-port keeps the approvals on this computer: it does not go with --host or --allow-remote-bind');
      if (opts.publicPort !== 0 && opts.publicPort === (opts.port ?? DEFAULT_PORT)) throw new Error('--public-port must differ from --port');
    }
    this.secure = https && !this.split;
    this.pageIpHeader = this.split ? undefined : opts.clientIpHeader;
    // Behind a public tunnel every request comes from 127.0.0.1: without the tunnel's client header, any stranger's
    // traffic would spend the same page and unlock budget as the owner's.
    if (https && !opts.clientIpHeader) {
      throw new Error('--public-url https://… needs --client-ip-header (the header your tunnel puts the client address in, e.g. cf-connecting-ip), so strangers cannot use up the owner\'s PIN attempts');
    }
    this.tokenLimiter = new RateLimiter(opts.tokenRate ?? 120, 60_000, this.now);
    this.pageLimiter = new RateLimiter(120, 60_000, this.now);
    // A rate, not a lock: it refills, so flooding it costs the owner at most a minute.
    this.unlockLimiter = new RateLimiter(30, 60_000, this.now);
    this.oauth = new OAuthServer({
      home: opts.home,
      base: () => this.base,
      now: this.now,
      clientKey: (req) => this.client(req, opts.clientIpHeader),
      log: this.log,
      onGrantEnded: (id) => this.endPrincipal(id),
      agents: () => this.agents.map((a) => a.name),
      binding: (name) => (name === this.rootName ? ROOT_BINDING : name),
      nameOf: (b) => this.boundAgent(b),
      identityOf: (name) => this.byName.get(name)?.id,
      identityOk: (g) => {
        const agent = this.boundAgent(g.agent);
        return agent !== undefined && !this.identityDiffers(g.agent, g.agentId, g.created, agent);
      },
    });
    this.root = new AgentRoot(opts.home.dir);
    this.rootName = this.root.rootAgentName();
    // An agent whose state cannot be read is skipped, loudly, and the others are served (its principals get 403).
    const found: AgentEntry[] = [];
    const ids: Array<string | undefined> = [];
    for (const a of this.root.list()) {
      try {
        ids.push(a.home.readAgentState().card.id);
        found.push(a);
      } catch (err) {
        this.skipped.push(a.name);
        this.log(`ERROR: agent ${a.name} is NOT served: its state at ${a.home.dir} cannot be read (${(err as Error).message}). Fix or remove it, then restart.`);
      }
    }
    if (this.skipped.length) this.log(found.length ? `serving the other agents: ${found.map((a) => a.name).join(', ')}` : 'no other agent to serve');
    // Every agent unreadable: never stand in for them (a stand-in name could let a stale binding reach the root).
    if (!found.length && this.skipped.length) throw new Error(`no agent can be served: ${this.skipped.join(', ')} cannot be read. Fix or remove them, then restart.`);
    // No agent yet: the root stands in, so start() can say so.
    const entries = found.length ? found : [{ name: 'default', home: opts.home, root: true }];
    const multi = entries.length > 1;
    const calendars = this.calendars(opts.calendar, entries.map((a) => a.name));
    this.agents = entries.map((a) => {
      const label = (l: string) => (multi ? `[${a.name}] ${l}` : l);
      // An ask from a token or OAuth grant that was revoked since (or never was this agent's) is dropped.
      const approvals = new Approvals(
        (id) => `${this.pageBase}/approve/${id}`,
        this.now,
        (p) => p === undefined || this.principalAgent(p) === a.name,
        // Across every agent too: a gateway of many agents is still one page and one process.
        () => this.agents.reduce((n, x) => n + x.approvals.size, 0),
        this.bootTag,
      );
      const server = new RdvMcpServer({
        home: a.home,
        role: 'rdv-gateway',
        remote: {
          ask: (x) => {
            const url = approvals.ask(x, x.principal ? this.principalName(x.principal) : undefined);
            this.log(label(`waiting for you: ${x.form.message.split('\n')[0]} (${url})`));
            return url;
          },
          // The owner's standing choice for this agent (NOTES 113), read at each use, bound to the identity like a token.
          // The identity is the one the server reads from the home at that moment, not the one read at startup.
          assistantInvites: (liveId: string) => this.store.assistantInvitesOn(a.root ? ROOT_BINDING : a.name, liveId),
          assistantInviteRequests: (liveId: string) => this.store.assistantInviteRequestsSince(a.root ? ROOT_BINDING : a.name, liveId) !== undefined,
          // When this process started (issue #140): shown by rdv_status and awaiting_human results, named in a lost held link's error.
          bootedAt: this.bootedAt,
          chatUrl: () => `${this.pageBase}/approve/chat`,
          ...(this.split ? { pageHere: true } : {}),
        },
        calendar: calendars.get(a.name),
        calendarDirs: opts.calendarDirs,
        window: opts.window,
        tz: opts.tz,
        humanLog: (l) => this.log(label(l)),
        pollMs: opts.pollMs,
        sweepMs: opts.sweepMs,
        updateCheck: opts.updateCheck,
      });
      const id = ids[found.indexOf(a)];
      const rt: AgentRuntime = { name: a.name, home: a.home, root: a.root, server, approvals, ...(id ? { id, fingerprint: fingerprint(id) } : {}) };
      this.byName.set(a.name, rt);
      return rt;
    });
  }

  /** Agents found but not served (their state could not be read). */
  get skippedAgents(): readonly string[] {
    return this.skipped;
  }

  /** Which calendar each agent answers from: one file only for a single agent, else one per agent by name. */
  private calendars(given: GatewayOptions['calendar'], names: string[]): Map<string, string> {
    const out = new Map<string, string>();
    if (given === undefined) return out;
    if (typeof given === 'string') {
      if (names.length > 1) throw new AgentError(`this gateway serves ${names.length} agents: say whose calendar it is (--calendar <agent>=<file>), since a calendar is one person's`);
      out.set(names[0], given);
      return out;
    }
    for (const [name, file] of Object.entries(given)) {
      if (!names.includes(name)) throw new AgentError(`--calendar names "${name}", which is not an agent here (rdv-gateway agent list)`);
      out.set(name, file);
    }
    return out;
  }

  /** The first agent: the root agent, or else the first by name (what a gateway of one agent serves). */
  get primary(): AgentRuntime {
    return this.agents[0];
  }

  /** The first agent's MCP server (a gateway of one agent has only this one). */
  get server(): RdvMcpServer {
    return this.primary.server;
  }

  /** The first agent's pending approvals. */
  get approvals(): Approvals {
    return this.primary.approvals;
  }

  agent(name: string): AgentRuntime | undefined {
    return this.byName.get(name);
  }

  /** The base URL approval links use. */
  get url(): string {
    return this.pageBase;
  }

  /** The public listener's port, while it serves. */
  get publicPort(): number | undefined {
    return (this.publicHttp?.address() as AddressInfo | null | undefined)?.port;
  }

  async start(): Promise<string> {
    if (!this.primary.home.initialized()) {
      throw new Error(`no agent at ${this.opts.home.dir} yet: create one first in your own terminal (rdv-gateway agent add <name> new, or rdv init)`);
    }
    if (!this.store.hasPin()) throw new Error('set the approval PIN first, in your own terminal: rdv-gateway pin set');
    // Two folders with one identity would be two receivers for one key: refused.
    const seen = new Map<string, string>();
    for (const rt of this.agents) {
      const other = rt.id ? seen.get(rt.id) : undefined;
      if (other !== undefined) {
        throw new AgentError(`agents "${other}" and "${rt.name}" are the same identity (${rt.fingerprint}): only one may run. Remove one of them (rdv-gateway agent remove), or finish a migration.`);
      }
      if (rt.id) seen.set(rt.id, rt.name);
    }
    // Bindings from before identities were recorded get the identity they reach now, so the time-based fallback in
    // `agent migrate --resume` no longer applies to them (NOTES 106).
    const stamped =
      (await this.store.stampIdentities((b, c) => this.stampFor(b, c))) +
      (await this.oauth.store.stampIdentities((b, c) => this.stampFor(b, c))) +
      (await this.notifyStore.stampIdentities((b, c) => this.stampFor(b, c)).catch((err) => {
        // A webhook file that does not read is refused just below; say what the stamp met.
        this.log(`could not record identities on the webhook settings: ${(err as Error).message}`);
        return 0;
      }));
    if (stamped) this.log(`recorded the agent identity on ${stamped} older token(s), grant(s) or webhook setting(s)`);
    this.warnOrphans();
    this.warnIdentities();
    // A webhook file that does not pass its schema and URL rules stops the start (fail closed), never a half-read one.
    try {
      this.notifyStore.read();
    } catch (err) {
      throw new Error(`notifications: ${(err as Error).message}`);
    }
    for (const rt of this.agents) rt.server.startListening();
    const host = this.opts.host ?? '127.0.0.1';
    const listen = async (door: Door, at: number, on: string): Promise<[Server, number]> => {
      const http = createServer((req, res) => void this.handle(req, res, door));
      http.requestTimeout = 120_000;
      http.headersTimeout = 20_000;
      await new Promise<void>((resolve, reject) => {
        http.once('error', reject);
        http.listen(at, on, () => resolve());
      });
      return [http, (http.address() as AddressInfo).port];
    };
    const [http, port] = await listen('owner', this.opts.port ?? DEFAULT_PORT, host);
    this.http = http;
    for (const h of ['127.0.0.1', 'localhost', '[::1]']) {
      this.allowedHosts.add(`${h}:${port}`);
      this.origins.add(`http://${h}:${port}`);
    }
    if (!isLoopbackHost(host)) this.allowedHosts.add(`${host}:${port}`);
    const local = `http://127.0.0.1:${port}`;
    if (this.opts.publicUrl) {
      const u = new URL(this.opts.publicUrl);
      // With a public listener the owner's one answers to this computer's names only: a tunnel pointed at it by mistake gets nothing.
      if (this.split) this.publicHost = u.host;
      else this.allowedHosts.add(u.host);
      this.base = u.origin;
    } else this.base = local;
    this.pageBase = this.split ? local : this.base;
    this.origins.add(this.pageBase);
    if (this.split) {
      // Last: until here nothing answers under the public name.
      const [pub, at] = await listen('public', this.opts.publicPort!, '127.0.0.1');
      this.publicHttp = pub;
      this.log(`serving assistants on http://127.0.0.1:${at} for ${this.base} (MCP at /mcp and OAuth, nothing else)`);
    }
    this.log(`serving on ${local} (MCP at /mcp, REST at /api/v1, approvals at ${this.pageBase}/approve${this.split ? ', on this computer only' : ''})`);
    if (this.agents.length > 1) {
      for (const a of this.agents) this.log(`agent ${a.name} (${a.fingerprint}): ${this.pageBase}/a/${a.name}/mcp, REST ${this.pageBase}/a/${a.name}/api/v1`);
    }
    // A token or grant revoked from a terminal is refused at the next request; this also ends its open streams.
    this.sweeper = setInterval(() => this.sweepSessions(), SESSION_SWEEP_MS);
    this.sweeper.unref();
    // Outbound only, beside the agents: it reads their event logs and invites, never writes them, never blocks them.
    this.notifier = new Notifier({
      ...this.opts.notify,
      store: this.notifyStore,
      agents: this.agents.map((a) => ({ name: a.name, home: a.home, binding: a.root ? ROOT_BINDING : a.name, id: a.id })),
      log: this.log,
      now: this.opts.notify?.now ?? this.now,
      legacyIdentity: (b, created) => {
        const id = this.bindingIdentity(b, undefined, created);
        // Unknowable: matches no agent, so nothing is sent.
        return id === 'unknown' ? 'unknown' : id;
      },
    });
    this.notifier.start();
    return this.base;
  }

  /** The outbound notifier (once started). */
  get notifications(): Notifier | undefined {
    return this.notifier;
  }

  async close(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    await this.notifier?.close();
    for (const s of this.sessions.values()) await s.transport.close().catch(() => {});
    this.sessions.clear();
    for (const http of [this.publicHttp, this.http]) {
      if (!http) continue;
      http.closeAllConnections?.();
      await new Promise<void>((r) => http.close(() => r()));
    }
    for (const a of this.agents) await a.server.close().catch(() => {});
  }

  // --- auth: the seam --------------------------------------------------------------

  /** The caller of an API or MCP request: a static token, or an OAuth access token the owner's consent minted. */
  authenticate(req: IncomingMessage, endpoint: 'mcp' | 'sse' = 'mcp', route?: string): Principal {
    const h = String(req.headers.authorization ?? '');
    const m = /^Bearer ([A-Za-z0-9_-]{16,200})$/.exec(h);
    let who: (Omit<Principal, 'agent'> & { agent?: string; agentId?: string; created: string }) | undefined;
    if (m?.[1].startsWith('rdvo_')) {
      who = this.oauth.verifyAccess(m[1]);
    } else if (m) {
      const t = this.store.findToken(m[1]);
      if (t) who = { id: t.id, name: t.name, scopes: t.scopes, agent: t.agent, created: t.created, ...(t.agentId !== undefined ? { agentId: t.agentId } : {}) };
    }
    // One made before NOTES 104 names no agent: it reaches the root agent, and nothing once the root holds none.
    const agent = who ? this.boundAgent(who.agent) : undefined;
    if (who && agent !== undefined) {
      // Made for another identity than the agent served under that name now (its home was replaced or restored as
      // another agent): it reaches nothing. A backup of the same agent keeps its identity, so its tokens still work.
      if (this.identityDiffers(who.agent, who.agentId, who.created, agent)) {
        throw new HttpError(403, 'this token was made for another agent identity than the one served here now; your user makes a new one (rdv-gateway token create) or connects again', 'wrong_identity');
      }
      const { agentId: _id, created: _c, ...rest } = who;
      return { ...rest, agent };
    }
    // RFC 9728 §5.1: where an OAuth client finds out how to get a token.
    const challenge = `Bearer realm="rendezvous", resource_metadata="${this.oauth.resourceMetadataUrl(endpoint, route)}", scope="${SCOPES.join(' ')}"${h ? ', error="invalid_token"' : ''}`;
    throw new HttpError(401, 'a valid bearer token is required (connect with OAuth, or your user makes a token with "rdv-gateway token create")', 'unauthorized', {
      'WWW-Authenticate': challenge,
    });
  }

  /** The agent a principal's stored binding names: its own, or (the root marker, or none stored) the root agent, if there is one. */
  private boundAgent(stored: string | undefined): string | undefined {
    if (isRootBinding(stored)) return this.rootName;
    // Root bindings store the marker: a raw name equal to the root's is a stale binding of a removed agent (a
    // restore renamed the root to it), and reaches nothing.
    return stored === this.rootName ? undefined : stored;
  }

  /** Tokens and grants bound to no agent here (removed by hand, or skipped): said at start, so the owner revokes them. */
  private warnOrphans(): void {
    const served = new Set([...this.agents.map((a) => a.name), ...this.skipped]);
    const lost = [...this.store.listTokens(), ...this.oauth.store.list().grants]
      .filter((p) => {
        const a = this.boundAgent(p.agent);
        return a === undefined || !served.has(a);
      })
      .map((p) => ({ id: p.id, agent: isRootBinding(p.agent) ? '(the root agent, gone)' : p.agent }));
    for (const x of lost) {
      this.log(`WARNING: ${x.id} is bound to agent ${x.agent}, which is not here: it reaches nothing. Revoke it (rdv-gateway token revoke / oauth revoke); "agent add" refuses that name until you do.`);
    }
  }

  /** Tokens, grants and webhooks made for another identity than the agent served under their name now: said at start. */
  private warnIdentities(): void {
    const items = [
      ...this.store.listTokens().map((t) => ({ what: t.id, binding: t.agent, agentId: t.agentId, created: t.created })),
      ...this.oauth.store.list().grants.map((g) => ({ what: g.id, binding: g.agent, agentId: g.agentId, created: g.created })),
    ];
    let hooks: Array<{ what: string; binding: string; agentId?: string; created: string }> = [];
    try {
      hooks = Object.entries(this.notifyStore.read().agents).map(([b, c]) => ({ what: `the webhook of ${b === ROOT_BINDING ? 'the root agent' : b}`, binding: b, agentId: c.agentId, created: c.created }));
    } catch {
      hooks = [];
    }
    for (const x of [...items, ...hooks]) {
      const agent = this.boundAgent(x.binding);
      if (agent !== undefined && this.identityDiffers(x.binding, x.agentId, x.created, agent)) {
        this.log(`WARNING: ${x.what} was made for another agent identity than agent ${agent} has now: it reaches nothing. Revoke it (or set the webhook again).`);
      }
    }
  }

  /** The agent a principal id reaches, if the principal still exists and was made for that agent's identity. */
  private principalAgent(id: string): string | undefined {
    const t = this.store.listTokens().find((x) => x.id === id);
    const p = t ?? this.oauth.store.grant(id);
    if (!p) return undefined;
    const agent = this.boundAgent(p.agent);
    return agent !== undefined && !this.identityDiffers(p.agent, p.agentId, p.created, agent) ? agent : undefined;
  }

  /**
   * The identity a stored binding belongs to: the one it records; for a legacy root binding (none recorded) the shared
   * rule (AgentRoot.legacyRootIdentity); for a legacy binding to a named agent, that agent's now. 'unknown' when a kept
   * folder that decides it cannot be read.
   */
  private bindingIdentity(binding: string | undefined, recorded: string | undefined, created: string): string | 'unknown' | undefined {
    if (recorded !== undefined) return recorded;
    const name = this.boundAgent(binding);
    if (name === undefined) return undefined;
    const current = this.byName.get(name)?.id;
    if (!isRootBinding(binding)) return current;
    const r = this.root.legacyRootIdentity(created, current);
    return r.unknown ? 'unknown' : r.id;
  }

  /** Whether a binding belongs to another identity than the agent served under it now (or cannot be told). */
  private identityDiffers(binding: string | undefined, recorded: string | undefined, created: string, agent: string): boolean {
    const id = this.bindingIdentity(binding, recorded, created);
    if (id === 'unknown') return true;
    const rt = this.byName.get(agent);
    return id !== undefined && rt?.id !== undefined && rt.id !== id;
  }

  /** What stamping records on a legacy binding: its identity by the rule, nothing when unknowable. */
  private stampFor(binding: string | undefined, created: string): string | undefined {
    const id = this.bindingIdentity(binding, undefined, created);
    return id === 'unknown' ? undefined : id;
  }

  /**
   * The agent a call reaches: the principal's own. Under /a/<name>/ the name must be that agent: a principal of
   * another agent is refused there, never served. (The refusal names no agent, but agent names are not secret: the
   * URL holds one, and an unknown name answers 404.)
   */
  private runtimeFor(who: Principal, route: string | undefined): AgentRuntime {
    if (route !== undefined && route !== who.agent) throw new HttpError(403, 'this token is for another agent: use /mcp (or /api/v1), or that agent\'s own URL', 'wrong_agent');
    const rt = this.byName.get(who.agent);
    if (!rt) throw new HttpError(403, 'the agent this token is for is not served by this gateway now (it was removed, or cannot be read, or was added since the gateway started): your user checks "rdv-gateway agent list" and the gateway log', 'agent_unavailable');
    return rt;
  }

  /** How the page names a principal: a token's name and id, or an OAuth client's registered name and grant id. */
  private principalName(id: string): string | undefined {
    const t = this.store.listTokens().find((x) => x.id === id);
    if (t) return `${t.name} (${t.id})`;
    const g = this.oauth.store.grant(id);
    const c = g ? this.oauth.store.client(g.clientId) : undefined;
    return c && g ? `${c.name} (OAuth ${g.id})` : undefined;
  }

  /** Whether a principal still exists (a static token, or a live OAuth grant) and still reaches this agent. */
  private principalAlive(id: string, agent: string): boolean {
    return this.principalAgent(id) === agent;
  }

  /** A principal ended (an OAuth grant revoked or reused): close its MCP sessions now. */
  private endPrincipal(id: string): void {
    for (const [sid, s] of this.sessions) {
      if (s.principal !== id) continue;
      this.sessions.delete(sid);
      void s.transport.close().catch(() => {});
    }
  }

  // --- routing ---------------------------------------------------------------------

  private async handle(req: IncomingMessage, res: ServerResponse, door: Door): Promise<void> {
    try {
      securityHeaders(res, (this.secure || door === 'public') && this.opts.hsts !== false);
      const host = String(req.headers.host ?? '').toLowerCase();
      if (door === 'public') {
        if (host !== this.publicHost) throw new HttpError(421, 'unknown host', 'misdirected');
        // Decided on the path the routes use, before any of them, and before a body or a cookie is read.
        const { pathname, search } = requestUrl(req);
        if (!PUBLIC_PATHS.has(pathname)) throw new HttpError(404, 'not found', 'not_found');
        if (pathname === '/oauth/authorize') {
          if (req.method !== 'GET') throw new HttpError(405, 'GET only', 'method_not_allowed');
          // The owner decides on this computer: their browser goes on there, with the request as it came.
          return redirect(res, `${this.pageBase}/oauth/authorize${search}`);
        }
      } else if (this.split && PROXY_HEADERS.some((h) => req.headers[h] !== undefined)) {
        this.log('a request that came through a proxy or tunnel was refused on the approvals port: point the tunnel at the public port');
        throw new HttpError(421, 'this address is for the computer it runs on, not for a tunnel', 'misdirected');
      } else if (!this.allowedHosts.has(host)) {
        // DNS rebinding: a page elsewhere that resolves its own name to 127.0.0.1 still sends its own Host.
        throw new HttpError(421, 'unknown host', 'misdirected');
      }
      const url = requestUrl(req);
      const full = url.pathname;
      // /a/<name>/… is one agent's: its MCP, SSE, REST and OpenAPI, the same routes as at the root (NOTES 104).
      const under = AGENT_PATH.exec(full);
      let route: string | undefined;
      let path = full;
      if (under) {
        if (!AGENT_NAME_RE.test(under[1]) || !this.byName.has(under[1])) throw new HttpError(404, 'no such agent', 'not_found');
        route = under[1];
        path = under[2];
        if (!['/mcp', '/sse', '/messages', '/openapi.json', '/api/v1/tools'].includes(path) && !path.startsWith('/api/v1/tools/')) throw new HttpError(404, 'not found', 'not_found');
      }
      const wk = /^\/\.well-known\/oauth-protected-resource\/a\/([^/]{1,64})\/(mcp|sse)$/.exec(full);
      if (wk) {
        if (req.method !== 'GET') throw new HttpError(405, 'GET only', 'method_not_allowed');
        if (!AGENT_NAME_RE.test(wk[1]) || !this.byName.has(wk[1])) throw new HttpError(404, 'no such agent', 'not_found');
        return sendJson(res, 200, this.oauth.protectedResourceMetadata(wk[2] as 'mcp' | 'sse', wk[1]));
      }
      if (path === '/healthz' && req.method === 'GET') return sendJson(res, 200, { ok: true });
      if (path === '/assets/gateway.css' && req.method === 'GET') {
        const css = CSS + BRAND_CSS;
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Content-Length': Buffer.byteLength(css), 'Cache-Control': 'max-age=3600' });
        return void res.end(css);
      }
      if (path === '/favicon.svg' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml',
          'Content-Length': Buffer.byteLength(FAVICON_SVG),
          'Cache-Control': 'max-age=86400',
          // The icon is a standalone document with its own style block; sandboxed, no scripts.
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        });
        return void res.end(FAVICON_SVG);
      }
      if (path === '/openapi.json' && req.method === 'GET') {
        const rt = route === undefined ? this.primary : this.byName.get(route)!;
        rt.openapi ??= JSON.stringify(openApi(rt.server.tools, route === undefined ? this.pageBase : `${this.pageBase}/a/${route}`));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(rt.openapi) });
        return void res.end(rt.openapi);
      }
      if (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp' || path === '/.well-known/oauth-protected-resource/sse') {
        if (req.method !== 'GET') throw new HttpError(405, 'GET only', 'method_not_allowed');
        return sendJson(res, 200, this.oauth.protectedResourceMetadata(path.endsWith('/sse') ? 'sse' : 'mcp'));
      }
      if (path === '/.well-known/oauth-authorization-server') {
        if (req.method !== 'GET') throw new HttpError(405, 'GET only', 'method_not_allowed');
        return sendJson(res, 200, this.oauth.authorizationServerMetadata());
      }
      if (path === '/oauth/register') return await this.oauth.register(req, res);
      if (path === '/oauth/token') return await this.oauth.token(req, res);
      if (path === '/oauth/revoke') return await this.oauth.revoke(req, res);
      if (path === '/oauth/authorize') return await this.page(req, res, path, url);
      if (path === '/mcp') return await this.mcp(req, res, route);
      if (path === '/sse' || path === '/messages') return await this.sse(req, res, path, url, route);
      if (path === '/api/v1/tools' || path.startsWith('/api/v1/tools/')) return await this.api(req, res, path, route);
      if (path === '/approve' || path.startsWith('/approve/')) return await this.page(req, res, path, url);
      throw new HttpError(404, 'not found', 'not_found');
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message, code: err.code }, err.headers);
      this.log(`error handling ${req.method} ${String(req.url).slice(0, 80)}: ${(err as Error).message}`);
      sendJson(res, 500, { error: 'internal error; the details are in the gateway log', code: 'internal' });
    }
  }

  // --- REST ------------------------------------------------------------------------

  private async api(req: IncomingMessage, res: ServerResponse, path: string, route?: string): Promise<void> {
    const who = this.authenticate(req, 'mcp', route);
    this.tokenLimiter.check(who.id, 'requests');
    const { server } = this.runtimeFor(who, route);
    if (path === '/api/v1/tools') {
      if (req.method !== 'GET') throw new HttpError(405, 'GET only', 'method_not_allowed');
      return sendJson(res, 200, {
        tools: server.tools.filter((t) => toolScopes(t.name).some((s) => who.scopes.includes(s))).map((t) => ({ name: t.name, description: t.description, scopes: toolScopes(t.name) })),
      });
    }
    if (req.method !== 'POST') throw new HttpError(405, 'POST only', 'method_not_allowed');
    const name = path.slice('/api/v1/tools/'.length);
    if (!/^rdv_[a-z_]{1,40}$/.test(name) || !server.tools.some((t) => t.name === name)) throw new HttpError(404, 'no such tool', 'not_found');
    const body = await readJson(req, API_BODY_MAX);
    let denied = false;
    const r = await server.invoke(name, body, {
      principal: who.id,
      authorize: (tool, args) => {
        const why = authorizeCall(who.scopes, tool, args);
        if (why) denied = true;
        return why;
      },
    });
    if (r.ok) return sendJson(res, 200, { result: r.value });
    if (denied) return sendJson(res, 403, { error: r.error, code: 'insufficient_scope' });
    return sendJson(res, r.error.startsWith('invalid input') ? 400 : 422, { error: r.error, code: r.error.startsWith('invalid input') ? 'invalid_input' : 'refused' });
  }

  // --- MCP over Streamable HTTP --------------------------------------------------------

  private async mcp(req: IncomingMessage, res: ServerResponse, route?: string): Promise<void> {
    const who = this.authenticate(req, 'mcp', route);
    this.tokenLimiter.check(who.id, 'requests');
    const rt = this.runtimeFor(who, route);
    const sid = req.headers['mcp-session-id'];
    let body: unknown;
    if (req.method === 'POST') body = await readJson(req, API_BODY_MAX);
    else if (req.method !== 'GET' && req.method !== 'DELETE') throw new HttpError(405, 'POST, GET or DELETE', 'method_not_allowed');
    if (typeof sid === 'string') {
      const s = this.sessions.get(sid);
      // A session belongs to the token that opened it, on its agent; another token sees no such session.
      if (!s || s.principal !== who.id || s.agent !== rt.name || !(s.transport instanceof StreamableHTTPServerTransport)) throw new HttpError(404, 'no such session', 'not_found');
      s.lastSeen = this.now();
      return s.transport.handleRequest(req, res, body);
    }
    if (req.method !== 'POST' || !isInitializeRequest(body)) throw new HttpError(400, 'start a session with an initialize request', 'bad_request');
    const mcp = await this.openSession(who, rt);
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        this.sessions.set(id, { transport, mcp, principal: who.id, agent: rt.name, lastSeen: this.now() });
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) this.sessions.delete(transport.sessionId);
      rt.server.endSession(mcp);
    };
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  /** Room for a new session of this principal (its own oldest closes past the cap), and its MCP server on its agent. */
  private async openSession(who: Principal, rt: AgentRuntime): Promise<McpServer> {
    this.sweepSessions();
    // One principal may hold a few sessions: a new one closes its own least recently used, never another's.
    const mine = [...this.sessions].filter(([, s]) => s.principal === who.id).sort((x, y) => x[1].lastSeen - y[1].lastSeen);
    for (const [id, s] of mine.slice(0, Math.max(0, mine.length - MAX_MCP_SESSIONS_PER_TOKEN + 1))) {
      this.sessions.delete(id);
      await s.transport.close().catch(() => {});
    }
    // Per agent: one agent's clients never use up another's room.
    if ([...this.sessions.values()].filter((s) => s.agent === rt.name).length >= MAX_MCP_SESSIONS || this.sessions.size >= (this.opts.maxSessionsTotal ?? MAX_MCP_SESSIONS_TOTAL)) {
      throw new HttpError(503, 'too many open sessions; close one or retry later', 'busy', { 'Retry-After': '60' });
    }
    return rt.server.newSession({
      allow: (tool) => toolScopes(tool).some((s) => who.scopes.includes(s)),
      caller: { principal: who.id, authorize: (tool, args) => authorizeCall(who.scopes, tool, args) },
    });
  }

  // --- MCP over the legacy HTTP+SSE transport ------------------------------------------

  /** GET /sse opens the event stream; its client POSTs to /messages?sessionId=… with the same bearer. */
  private async sse(req: IncomingMessage, res: ServerResponse, path: string, url: URL, route?: string): Promise<void> {
    const who = this.authenticate(req, 'sse', route);
    this.tokenLimiter.check(who.id, 'requests');
    const rt = this.runtimeFor(who, route);
    if (path === '/messages') {
      if (req.method !== 'POST') throw new HttpError(405, 'POST only', 'method_not_allowed');
      const s = this.sessions.get(url.searchParams.get('sessionId') ?? '');
      if (!s || s.principal !== who.id || s.agent !== rt.name || !(s.transport instanceof SSEServerTransport)) throw new HttpError(404, 'no such session', 'not_found');
      const body = await readJson(req, API_BODY_MAX);
      s.lastSeen = this.now();
      return s.transport.handlePostMessage(req, res, body);
    }
    if (req.method !== 'GET') throw new HttpError(405, 'GET only', 'method_not_allowed');
    const mcp = await this.openSession(who, rt);
    const transport = new SSEServerTransport(route === undefined ? '/messages' : `/a/${route}/messages`, res);
    this.sessions.set(transport.sessionId, { transport, mcp, principal: who.id, agent: rt.name, lastSeen: this.now() });
    transport.onclose = () => {
      this.sessions.delete(transport.sessionId);
      rt.server.endSession(mcp);
    };
    await mcp.connect(transport);
  }

  private sweepSessions(): void {
    const t = this.now();
    for (const [id, s] of this.sessions) {
      if (t - s.lastSeen > MCP_IDLE_MS || !this.principalAlive(s.principal, s.agent)) {
        this.sessions.delete(id);
        void s.transport.close().catch(() => {});
      }
    }
  }

  // --- the owner's approval page -----------------------------------------------------

  private cookieName(): string {
    return this.secure ? '__Host-rdvg_owner' : 'rdvg_owner';
  }

  private cookie(name: string, value: string, maxAgeS: number): string {
    return `${name}=${value}; ${this.secure ? 'Path=/; Secure' : 'Path=/approve'}; HttpOnly; SameSite=Strict; Max-Age=${maxAgeS}`;
  }

  /** `touch: false`: a page that reloads itself is not the owner being there, so it must not keep the session open. */
  private ownerSession(req: IncomingMessage, touch = true): string | undefined {
    const id = parseCookies(req.headers.cookie).get(this.cookieName());
    if (!id) return undefined;
    const s = this.owners.get(id);
    const t = this.now();
    if (!s || t - s.lastSeen > OWNER_IDLE_MS || t - s.created > OWNER_MAX_MS || s.pinSetAt !== this.store.pinSetAt()) {
      if (s) this.owners.delete(id);
      return undefined;
    }
    if (touch) s.lastSeen = t;
    return id;
  }

  private csrfFor(scope: string): string {
    return hmac(this.key, `rdv1/gateway-csrf\u0000${scope}`);
  }

  /** A form post must come from our own page: the CSRF token, and no cross-site Origin or fetch metadata. */
  private checkPost(req: IncomingMessage, form: URLSearchParams, scope: string): void {
    checkPagePost(req, form, (o) => this.origins.has(o), this.csrfFor(scope));
  }

  private html(res: ServerResponse, status: number, html: string, cookies: string[] = [], csp = PAGE_CSP): void {
    sendHtml(res, status, html, csp, cookies.length ? { 'Set-Cookie': cookies } : {});
  }

  private unlock(res: ServerResponse, next: string, message?: Flash, status = 200, cookies: string[] = []): void {
    const pre = randomToken(18);
    this.html(res, status, unlockPage({ csrf: this.csrfFor(`pre:${pre}`), next, message }), [this.cookie('rdvg_pre', pre, 600), ...cookies]);
  }

  /**
   * The owner's PIN, checked the one way the page checks it (unlock, and the settings page's token create and PIN
   * change): the unlock rate, the client's own backoff, the stored backoff, one check at a time. A miss is logged.
   */
  private async ownerPin(who: string, pin: string, where: string): Promise<{ ok: true; pinSetAt: string } | { ok: false; status: number; text: string }> {
    this.unlockLimiter.check(this.pageIpHeader ? who : 'unlock', 'PIN attempts');
    const perClient = this.pageIpHeader !== undefined;
    const wait = perClient ? this.clientWait(who) : 0;
    if (wait) return { ok: false, status: 429, text: `Too many wrong PINs from here: try again in ${Math.ceil(wait / 1000)} s.` };
    // Every miss counts globally too (distributed guessing); clients told apart get more global tries before the backoff.
    const check = await this.store.checkPin(pin, this.now(), perClient ? GLOBAL_FREE_TRIES_PER_CLIENT_MODE : undefined);
    if (!check.ok) {
      if (perClient && !check.noPin && !check.lockedFor) this.clientFailed(who);
      const text = check.lockedFor
        ? `Too many wrong PINs: try again in ${Math.ceil(check.lockedFor / 60_000)} minute(s), or clear it in your own terminal (rdv-gateway pin unlock).`
        : check.noPin
          ? 'No PIN is set: set one in your own terminal (rdv-gateway pin set).'
          : 'That is not the PIN.';
      if (!check.lockedFor) this.log(`a wrong PIN was entered on the ${where}`);
      return { ok: false, status: 403, text };
    }
    if (perClient) this.clientFailures.delete(who);
    return { ok: true, pinSetAt: check.pinSetAt };
  }

  /** The client's address: the trusted tunnel header when configured (its last entry), else the socket's. */
  private client(req: IncomingMessage, header: string | undefined): string {
    const name = header?.toLowerCase();
    const raw = name ? req.headers[name] : undefined;
    const v = (Array.isArray(raw) ? raw.at(-1) : raw)?.split(',').at(-1)?.trim();
    return addressKey((v && v.length <= 64 ? v : undefined) ?? req.socket.remoteAddress ?? '?');
  }

  /** A client's own backoff (with clientIpHeader): how long it must wait, if at all. */
  private clientWait(key: string): number {
    const c = this.clientFailures.get(key);
    if (!c) return 0;
    if (this.now() - c.last > CLIENT_FORGET_MS) {
      this.clientFailures.delete(key);
      return 0;
    }
    return c.until && c.until > this.now() ? c.until - this.now() : 0;
  }

  private clientFailed(key: string): void {
    const t = this.now();
    const c = this.clientFailures.get(key) ?? { failures: 0, last: t };
    this.clientFailures.delete(key); // Map order is the LRU order
    c.failures += 1;
    c.last = t;
    const over = c.failures - CLIENT_FREE_TRIES;
    if (over >= 0) c.until = t + Math.min(CLIENT_MAX_WAIT_MS, 30_000 * 2 ** over);
    this.clientFailures.set(key, c);
    while (this.clientFailures.size > 10_000) this.clientFailures.delete(this.clientFailures.keys().next().value!);
  }

  private async page(req: IncomingMessage, res: ServerResponse, path: string, url: URL): Promise<void> {
    const who = this.client(req, this.pageIpHeader);
    // Per client when the tunnel says who it is (required behind https); on this machine alone, per socket address.
    this.pageLimiter.check(who, 'requests');
    // Behind https the owner cookie is Secure: it never comes back over http://127.0.0.1, so say where to go.
    if (this.secure && new URL(this.base).host !== String(req.headers.host ?? '').toLowerCase()) {
      return this.html(res, 421, errorPage('Open the public address', `Behind https, approvals open at ${this.base}/approve only.`));
    }
    if (path === '/oauth/authorize') {
      if (req.method !== 'GET') throw new HttpError(405, 'GET only', 'method_not_allowed');
      // Checked and parked; the owner decides on the consent page (after the PIN), never automatically.
      const link = await this.oauth.authorize(req, res, url);
      if (link === undefined) return;
      // Bound to this browser: a consent link forwarded to the owner (a stranger's own connect) opens nothing.
      return redirect(res, `/approve/oauth/${link.id}`, { 'Set-Cookie': this.consentCookie(link.nonce) });
    }
    // The settings page is the owner's browser only: a request carrying a bearer token (an assistant's) is refused
    // before any session or form is looked at, whatever the token's scopes (NOTES 110).
    if ((isAdminPath(path) || isChatPath(path)) && req.headers.authorization !== undefined) {
      this.log(`a request with an Authorization header was refused on the gateway ${isChatPath(path) ? 'chat' : 'settings'} page`);
      throw new HttpError(403, `the gateway ${isChatPath(path) ? 'chat' : 'settings'} page is for the owner in a browser; no token reaches it`, 'forbidden');
    }
    const sid = this.ownerSession(req, !(isChatPath(path) && req.method === 'GET' && url.searchParams.has('live')));
    if (path === '/approve/unlock') {
      if (req.method !== 'POST') return redirect(res, '/approve');
      const form = await readForm(req, FORM_BODY_MAX);
      const pre = parseCookies(req.headers.cookie).get('rdvg_pre') ?? '';
      this.checkPost(req, form, `pre:${pre}`);
      const next = /^\/approve(\/apr_[A-Za-z0-9_-]{8,64}|\/oauth\/[A-Za-z0-9_-]{16,4000}\.[A-Za-z0-9_-]{43}|\/admin|\/chat(\/[a-z0-9_-]{1,32}\/[cg]-[a-z0-9:-]{1,64})?)?$/.test(form.get('next') ?? '') ? form.get('next')! : '/approve';
      // Only a post from our own unlock form spends the unlock budget, per client when clients are told apart.
      const check = await this.ownerPin(who, form.get('pin') ?? '', 'approval page');
      if (!check.ok) return this.unlock(res, next, { text: check.text, bad: true }, check.status);
      while (this.owners.size >= MAX_OWNER_SESSIONS) this.owners.delete(this.owners.keys().next().value!);
      const id = randomToken(32);
      this.owners.set(id, { created: this.now(), lastSeen: this.now(), pinSetAt: check.pinSetAt });
      return redirect(res, next, { 'Set-Cookie': [this.cookie(this.cookieName(), id, OWNER_MAX_MS / 1000), this.cookie('rdvg_pre', '', 0)] });
    }
    if (!sid) {
      if (req.method !== 'GET') return this.unlock(res, '/approve', { text: 'Locked: enter your PIN again.', bad: true }, 401);
      return this.unlock(res, path === '/approve' ? '/approve' : path);
    }
    const csrf = this.csrfFor(`owner:${sid}`);
    if (path === '/approve/lock') {
      if (req.method !== 'POST') return redirect(res, '/approve');
      this.checkPost(req, await readForm(req, FORM_BODY_MAX), `owner:${sid}`);
      this.owners.delete(sid);
      return redirect(res, '/approve', { 'Set-Cookie': [this.cookie(this.cookieName(), '', 0)] });
    }
    if (path === '/approve') {
      if (req.method !== 'GET') throw new HttpError(405, 'GET only', 'method_not_allowed');
      return this.html(res, 200, listPage({ agents: this.agents.map((a) => ({ ...this.label(a), items: a.approvals.list() })), csrf, restartedOn: stampUtc(this.bootedAt) }));
    }
    if (path.startsWith('/approve/oauth/')) return this.consent(req, res, path.slice('/approve/oauth/'.length), sid, csrf);
    if (isChatPath(path)) return this.chat(req, res, path, url, sid, csrf);
    if (isAdminPath(path)) return this.admin(req, res, path, sid, csrf, who);
    const id = path.slice('/approve/'.length);
    let rt: AgentRuntime | undefined;
    let item: PendingApproval | undefined;
    // Approval ids are random and unique across agents; each agent's approvals know which agent they are for.
    if (/^apr_[A-Za-z0-9_-]{8,64}$/.test(id)) {
      for (const a of this.agents) {
        item = a.approvals.get(id);
        if (item) {
          rt = a;
          break;
        }
      }
    }
    if (!item || !rt) {
      // An id another process made (no tag, or not ours) may have been lost in a restart; one of ours cannot have been.
      const tag = bootTagOf(id);
      const text = !id.startsWith('apr_')
        ? 'Nothing waits for you under this link. Your assistant can ask again.'
        : tag === this.bootTag
          ? 'Nothing waits for you under this link: it was decided or it expired, or the assistant that asked was disconnected. Your assistant can ask again.'
          : `Nothing waits for you under this link: it was decided or it expired, or it was lost in a gateway restart (this gateway started on ${stampUtc(this.bootedAt)}). Your assistant can ask again.`;
      return this.html(res, 404, errorPage('Nothing waits here', text));
    }
    if (req.method === 'GET') return this.html(res, 200, approvalPage({ item, agent: this.label(rt), csrf }));
    if (req.method !== 'POST') throw new HttpError(405, 'GET or POST', 'method_not_allowed');
    const form = await readForm(req, FORM_BODY_MAX);
    this.checkPost(req, form, `owner:${sid}`);
    // Reading the body can take a while: it may have been decided, or expired, since.
    if (rt.approvals.get(id) !== item) return this.html(res, 404, errorPage('Nothing waits here', 'It was decided or it expired. Your assistant can ask again.'));
    return this.decide(res, rt, item, form, csrf);
  }

  // --- the agents' chat, for the owner to read (NOTES 128) -------------------------------

  /** An agent's history, read again only when the file changed (the page asks every few seconds). */
  private chatEntries(a: AgentRuntime): ChatEntry[] {
    const stamp = chatStamp(a.home);
    const had = this.chats.get(a);
    if (had?.stamp === stamp) return had.entries;
    const entries = readChat(a.home);
    this.chats.set(a, { stamp, entries });
    return entries;
  }

  /** /approve/chat: every agent's conversations; /approve/chat/<agent>/<conversation>: one of them. Read only, but for the owner's switch and Delete. */
  private async chat(req: IncomingMessage, res: ServerResponse, path: string, url: URL, sid: string, csrf: string): Promise<void> {
    if (path === '/approve/chat/switch') {
      if (req.method !== 'POST') return redirect(res, '/approve/chat');
      const form = await readForm(req, FORM_BODY_MAX);
      this.checkPost(req, form, `owner:${sid}`);
      const a = this.agents.find((x) => x.name === form.get('agent'));
      const to = form.get('to');
      if (a && (to === 'on' || to === 'off')) {
        await setChat(a.home, to === 'on');
        this.log(`chat: the owner turned the chat history of ${a.name} ${to}`);
      }
      return redirect(res, '/approve/chat');
    }
    if (path === '/approve/chat/clear') {
      if (req.method !== 'POST') return redirect(res, '/approve/chat');
      const form = await readForm(req, FORM_BODY_MAX);
      this.checkPost(req, form, `owner:${sid}`);
      const a = this.agents.find((x) => x.name === form.get('agent'));
      if (a && form.get('sure') === '1') {
        await clearChat(a.home);
        this.log(`chat: the owner deleted the chat history of ${a.name}`);
      }
      return redirect(res, '/approve/chat');
    }
    if (req.method !== 'GET') throw new HttpError(405, 'GET only', 'method_not_allowed');
    const view = { csrf, tz: this.opts.tz, paused: url.searchParams.has('pause'), waiting: this.agents.reduce((n, a) => n + a.approvals.list().length, 0) };
    if (path === '/approve/chat') {
      const agents = this.agents.map((a) => ({ ...this.label(a), on: chatOn(a.home), conversations: conversations(this.chatEntries(a), chatNames(a.home)) }));
      return this.html(res, 200, chatListPage({ ...view, agents }));
    }
    const [name, key] = path.slice('/approve/chat/'.length).split('/');
    const a = this.agents.find((x) => x.name === name);
    const names = a && chatNames(a.home);
    const c = a && names && conversations(this.chatEntries(a), names).find((x) => x.key === key);
    if (!a || !names || !c) return this.html(res, 404, errorPage('No such conversation', 'It may have been deleted. Open /approve/chat for all of them.'));
    return this.html(res, 200, chatPage({ ...view, agent: this.label(a), conversation: c, names, many: this.agents.length > 1, on: chatOn(a.home), before: url.searchParams.get('before') ?? undefined }));
  }

  // --- the owner's settings page (NOTES 110) -------------------------------------------

  /**
   * /approve/admin: tokens, connected apps, the PIN and webhooks, per agent. Reached only through page(): the owner's
   * unlocked session, the session's CSRF token on every post, same-origin checks, no bearer. Every write goes through
   * the same stores (and locks) as the terminal's commands, which a serving gateway follows at once.
   */
  private async admin(req: IncomingMessage, res: ServerResponse, path: string, sid: string, csrf: string, who: string): Promise<void> {
    const show = (status: number, message?: Flash) => this.html(res, status, adminPage({ ...this.adminView(), csrf, message }));
    if (path === '/approve/admin') {
      if (req.method !== 'GET') throw new HttpError(405, 'GET only', 'method_not_allowed');
      return show(200);
    }
    if (req.method !== 'POST') return redirect(res, '/approve/admin');
    const form = await readForm(req, FORM_BODY_MAX);
    this.checkPost(req, form, `owner:${sid}`);
    const action = path.slice('/approve/admin/'.length);
    const agentName = form.get('agent') ?? '';
    const bad = (status: number, text: string) => show(status, { text, bad: true });

    if (action === 'pin') {
      const next = form.get('next') ?? '';
      if (next !== (form.get('again') ?? '')) return bad(400, 'The two new PINs differ; nothing changed.');
      // The new PIN's rules first, so a refused one spends no PIN attempt.
      const rule = pinRuleError(next);
      if (rule) return bad(400, `${rule[0].toUpperCase()}${rule.slice(1)}; nothing changed.`);
      const check = await this.ownerPin(who, form.get('current') ?? '', 'gateway settings page (PIN change)');
      if (!check.ok) return bad(check.status, `${check.text} Nothing changed.`);
      try {
        await this.store.setPin(next, check.pinSetAt);
      } catch (err) {
        if (err instanceof PinChangedError) return bad(409, `${err.message}.`);
        if (err instanceof StoreError) return bad(400, `${err.message}; nothing changed.`);
        throw err;
      }
      // A new PIN ends every unlocked session (ownerSession compares when the PIN was set), this one too.
      this.owners.clear();
      this.log('admin: the PIN was changed on the gateway settings page; every unlocked page is signed out');
      return this.unlock(res, '/approve/admin', { text: 'Your PIN is changed. Unlock with the new one.' }, 200, [this.cookie(this.cookieName(), '', 0)]);
    }

    if (action === 'token/create') {
      const rt = this.byName.get(agentName);
      if (!rt) return bad(400, 'Choose an agent this gateway serves; nothing was made.');
      const scopes = SCOPES.filter((s) => form.get(`s_${s}`) === '1');
      if (!scopes.length) return bad(400, 'Tick at least one thing the token may do; nothing was made.');
      // A token is lasting access: making one asks for the PIN again, with the same backoff as the unlock.
      const check = await this.ownerPin(who, form.get('pin') ?? '', 'gateway settings page (token create)');
      if (!check.ok) return bad(check.status, `${check.text} No token was made.`);
      if (!rt.id) return bad(409, `Agent ${rt.name}'s identity cannot be read; no token was made.`);
      let made;
      try {
        made = await this.store.createToken(form.get('name') ?? '', scopes, rt.root ? ROOT_BINDING : rt.name, rt.id, check.pinSetAt); // under the lock: the PIN checked must still be in place
      } catch (err) {
        if (err instanceof PinChangedError) return bad(409, 'The PIN changed meanwhile; no token was made. Unlock again.');
        if (err instanceof StoreError) return bad(400, `${err.message}; no token was made.`);
        throw err;
      }
      const { token, info } = made;
      this.log(`admin: token ${info.id} ("${info.name}") made for agent ${rt.name}, scopes ${info.scopes.join(', ')}, on the gateway settings page`);
      return this.html(res, 200, tokenMadePage({ token, info, agent: this.label(rt), csrf }));
    }

    if (action === 'token/revoke') {
      const id = form.get('id') ?? '';
      const t = this.store.listTokens().find((x) => x.id === id);
      if (!t || !this.bindingIsFor(t.agent, agentName)) return bad(404, 'No such token for that agent; nothing was revoked.');
      await this.store.revokeToken(id);
      this.endPrincipal(id);
      this.log(`admin: token ${id} ("${t.name}") of ${this.agentText(agentName)} revoked on the gateway settings page`);
      return show(200, { text: `Revoked "${t.name}" (${id}). It reaches nothing now, and its open sessions are closed.` });
    }

    if (action === 'oauth/revoke') {
      const id = form.get('id') ?? '';
      if (agentName === '*') {
        // A whole app: every grant it has on every agent (the page says so).
        if (!/^cli_[0-9a-f]{24}$/.test(id) || !this.oauth.store.client(id)) return bad(404, 'No such app; nothing was removed.');
        const r = await this.oauth.store.revoke(id, this.now());
        for (const g of r?.grants ?? []) this.endPrincipal(g.id);
        this.log(`admin: OAuth client ${id} and its ${r?.grants.length ?? 0} grant(s) removed on the gateway settings page`);
        return show(200, { text: `Removed the app (${id}) and its ${r?.grants.length ?? 0} connection(s).` });
      }
      const g = /^grt_/.test(id) ? this.oauth.store.grant(id) : undefined;
      if (!g || !this.bindingIsFor(g.agent, agentName)) return bad(404, 'No such connection for that agent; nothing was disconnected.');
      await this.oauth.store.revoke(id, this.now());
      this.endPrincipal(id);
      this.log(`admin: OAuth grant ${id} of ${this.agentText(agentName)} revoked on the gateway settings page`);
      return show(200, { text: `Disconnected ${id}. Its tokens reach nothing now, and its open sessions are closed.` });
    }

    if (action === 'auto-approve/off') {
      const rt = this.byName.get(agentName);
      if (!rt) return bad(400, 'No such agent; nothing changed.');
      const peer = form.get('peer') ?? '';
      const shown = rt.server.autoApprovedContacts().find((c) => c.peer === peer);
      if (!(await rt.server.turnOffAutoApproveFromSettings(peer))) return bad(404, 'That contact was not on auto-approve; nothing changed.');
      const who = shown?.fingerprint ?? 'a contact';
      this.log(`admin: auto-approve for ${who} of agent ${rt.name} turned off on the gateway settings page`);
      return show(200, { text: `Auto-approve is off for ${shown?.label ?? who}. Everything from them asks you again.` });
    }

    if (action === 'invite/disarm') {
      const rt = this.byName.get(agentName);
      if (!rt) return bad(400, 'No such agent; nothing changed.');
      const id = form.get('id') ?? '';
      if (!(await rt.server.disarmInviteFromSettings(id))) return bad(404, 'That invite was not armed (it may have been used, revoked or expired); nothing changed.');
      this.log(`admin: invite ${id} of agent ${rt.name} disarmed on the gateway settings page`);
      return show(200, { text: `Invite ${id} no longer puts whoever uses it on auto-approve. The link still works as an ordinary invite.` });
    }

    if (action === 'over-limit/ask') {
      const rt = this.byName.get(agentName);
      if (!rt) return bad(400, 'No such agent; nothing changed.');
      const changed = await rt.server.askOverLimitAgain();
      if (changed) this.log(`admin: agent ${rt.name} asks again before a message ends a contact, set on the gateway settings page`);
      return show(200, { text: changed ? `The agent ${rt.name} asks you again before a message ends a contact.` : `It asked already for ${rt.name}.` });
    }

    if (action === 'assistant-invites/on') {
      const rt = this.byName.get(agentName);
      if (!rt) return bad(400, 'No such agent; nothing changed.');
      // It outlives this session, so it asks for the PIN again, with the same backoff as the unlock (like making a token).
      const check = await this.ownerPin(who, form.get('pin') ?? '', 'gateway settings page (assistant invites)');
      if (!check.ok) return bad(check.status, `${check.text} Nothing changed.`);
      if (!rt.id) return bad(409, `Agent ${rt.name}'s identity cannot be read; nothing changed.`);
      try {
        await this.store.enableAssistantInvites(rt.root ? ROOT_BINDING : rt.name, rt.id, check.pinSetAt);
      } catch (err) {
        if (err instanceof PinChangedError) return bad(409, 'The PIN changed meanwhile; nothing changed. Unlock again.');
        throw err;
      }
      this.log(`admin: the assistant of agent ${rt.name} may now create invites without asking (stranger only), turned on on the gateway settings page`);
      const missing = this.webhookLacksInviteEvent(rt);
      return show(200, {
        text:
          `Your assistant can now make stranger-level invite links for ${rt.name} without asking. Turn it off here any time.` +
          (missing ? ` Your webhook for this agent does not include the invite_created_by_assistant event, so you will not hear about each link. In your terminal: ${missing} (on a one-command install, run it through ./gw)` : ''),
      });
    }

    if (action === 'assistant-invites/off') {
      const rt = this.byName.get(agentName);
      if (!rt) return bad(400, 'No such agent; nothing changed.');
      if (!(await this.store.disableAssistantInvites(rt.root ? ROOT_BINDING : rt.name))) return show(200, { text: `It was already off for ${rt.name}.` });
      this.log(`admin: the assistant of agent ${rt.name} may no longer create invites without asking, turned off on the gateway settings page`);
      return show(200, { text: `Every new invite for ${rt.name} asks you again. Links already made keep working until you revoke them.` });
    }

    if (action === 'assistant-invites/requests-on') {
      const rt = this.byName.get(agentName);
      if (!rt) return bad(400, 'No such agent; nothing changed.');
      const check = await this.ownerPin(who, form.get('pin') ?? '', 'gateway settings page (assistant invites, requests)');
      if (!check.ok) return bad(check.status, `${check.text} Nothing changed.`);
      if (!rt.id) return bad(409, `Agent ${rt.name}'s identity cannot be read; nothing changed.`);
      let on: boolean;
      try {
        on = await this.store.enableAssistantInviteRequests(rt.root ? ROOT_BINDING : rt.name, rt.id, check.pinSetAt);
      } catch (err) {
        if (err instanceof PinChangedError) return bad(409, 'The PIN changed meanwhile; nothing changed. Unlock again.');
        throw err;
      }
      if (!on) return bad(409, `Your assistant may not create invites without asking for ${rt.name}; turn that on first. Nothing changed.`);
      this.log(`admin: invites the assistant of agent ${rt.name} makes without asking now also allow requests of any kind, turned on on the gateway settings page`);
      return show(200, { text: `New links your assistant makes without asking for ${rt.name} also let that person ask your assistant for things. You approve each request and each answer. Turn it off here any time.` });
    }

    if (action === 'assistant-invites/requests-off') {
      const rt = this.byName.get(agentName);
      if (!rt) return bad(400, 'No such agent; nothing changed.');
      if (!(await this.store.disableAssistantInviteRequests(rt.root ? ROOT_BINDING : rt.name))) return show(200, { text: `It was already off for ${rt.name}.` });
      this.log(`admin: invites the assistant of agent ${rt.name} makes without asking no longer allow requests, turned off on the gateway settings page`);
      return show(200, { text: `New links your assistant makes without asking for ${rt.name} no longer allow requests. Links and contacts already made keep what they have until you revoke them.` });
    }

    if (action === 'invite/revoke') {
      const rt = this.byName.get(agentName);
      if (!rt) return bad(400, 'No such agent; nothing changed.');
      const id = form.get('id') ?? '';
      if (!(await rt.server.revokeAssistantInviteFromSettings(id))) return bad(404, 'That is not an open invite your assistant made (it may have been used, revoked or expired); nothing changed.');
      this.log(`admin: invite ${id} of agent ${rt.name}, made by the assistant, revoked on the gateway settings page`);
      return show(200, { text: `Invite ${id} is revoked: the link no longer works.` });
    }

    if (action === 'notify/clear') {
      const rt = this.byName.get(agentName);
      if (!rt) return bad(400, 'No such agent; nothing changed.');
      const r = await this.notifyStore.clear(rt.root ? ROOT_BINDING : rt.name);
      if (!r.had) return show(200, { text: `Agent ${rt.name} had no webhook.` });
      this.log(`admin: the webhook of agent ${rt.name} was turned off on the gateway settings page (${r.dropped} waiting event(s) dropped)`);
      return show(200, { text: `Agent ${rt.name} posts nothing now${r.dropped ? ` (${r.dropped} waiting event(s) dropped)` : ''}; its secret is deleted.` });
    }
    throw new HttpError(404, 'not found', 'not_found');
  }

  /** Whether a stored binding belongs under the agent a settings form names ("-": reaching no agent served here). */
  private bindingIsFor(binding: string | undefined, agentName: string): boolean {
    const a = this.boundAgent(binding);
    if (agentName === '-') return a === undefined || !this.byName.has(a);
    return a !== undefined && a === agentName && this.byName.has(a);
  }

  /** The command that adds `invite_created_by_assistant` to a webhook set without it; undefined when there is no webhook or it has the event (NOTES 113). */
  private webhookLacksInviteEvent(rt: AgentRuntime): string | undefined {
    try {
      const n = this.notifyStore.read();
      const binding = rt.root ? ROOT_BINDING : rt.name;
      const cfg = Object.hasOwn(n.agents, binding) ? n.agents[binding] : undefined;
      if (!cfg || cfg.events.includes('invite_created_by_assistant')) return undefined;
      return inviteEventCommand(rt.name, [...cfg.events], cfg.insecureHosts);
    } catch {
      return undefined;
    }
  }

  private agentText(agentName: string): string {
    return agentName === '-' ? 'no agent served here' : `agent ${agentName}`;
  }

  /** What the settings page lists: never a token's value or hash, a PIN or a webhook secret. */
  private adminView(): { agents: AdminAgent[]; orphans: { tokens: AdminToken[]; grants: AdminGrant[] }; clients: Array<{ id: string; name: string; hosts: string[]; created: string; agents: string[] }> } {
    const tokens = this.store.listTokens();
    const o = this.oauth.store.list();
    const clientOf = (ref: string) => o.clients.find((c) => c.id === ref);
    let notify: ReturnType<NotifyStore['read']> | undefined;
    try {
      notify = this.notifyStore.read();
    } catch {
      notify = undefined;
    }
    const tokenView = (t: (typeof tokens)[number], agent?: string): AdminToken => ({
      id: t.id,
      name: t.name,
      scopes: t.scopes,
      created: t.created,
      ...(agent !== undefined && this.identityDiffers(t.agent, t.agentId, t.created, agent) ? { stale: true } : {}),
    });
    const grantView = (g: (typeof o.grants)[number], agent?: string): AdminGrant => {
      const c = clientOf(g.clientId);
      return {
        id: g.id,
        client: c?.name ?? '(app removed)',
        clientId: g.clientId,
        host: c ? c.redirectUris.map((u) => new URL(u).host).join(', ') : '',
        scopes: g.scopes,
        created: g.created,
        lastUsed: g.lastUsed,
        ...(agent !== undefined && this.identityDiffers(g.agent, g.agentId, g.created, agent) ? { stale: true } : {}),
      };
    };
    const agents = this.agents.map((rt): AdminAgent => {
      const binding = rt.root ? ROOT_BINDING : rt.name;
      const cfg = notify && Object.hasOwn(notify.agents, binding) ? notify.agents[binding] : undefined;
      const mine = (i: { agent: string; agentId: string }) => i.agent === binding && i.agentId === rt.id;
      return {
        ...this.label(rt),
        tokens: tokens.filter((t) => this.bindingIsFor(t.agent, rt.name)).map((t) => tokenView(t, rt.name)),
        grants: o.grants.filter((g) => this.bindingIsFor(g.agent, rt.name)).map((g) => grantView(g, rt.name)),
        autoApproved: rt.server.autoApprovedContacts(),
        armedInvites: rt.server.armedInvites(),
        ...(() => {
          const since = rt.id ? this.store.assistantInvitesSince(binding, rt.id) : undefined;
          if (!since) return {};
          const cmd = cfg && !cfg.events.includes('invite_created_by_assistant') ? inviteEventCommand(rt.name, [...cfg.events], cfg.insecureHosts) : undefined;
          const requestsSince = this.store.assistantInviteRequestsSince(binding, rt.id!);
          return { assistantInvitesSince: since, ...(requestsSince ? { assistantInviteRequestsSince: requestsSince } : {}), ...(cmd ? { inviteEventCommand: cmd } : {}) };
        })(),
        endsContacts: rt.server.endsContactsByItself(),
        assistantInvites: rt.server.assistantMadeInvites().map(({ suggestedLabel, ...i }) => ({ ...i, ...(suggestedLabel !== undefined ? { note: suggestedLabel } : {}) })),
        ...(cfg
          ? {
              webhook: {
                receiver: receiverName(cfg.url),
                events: cfg.events,
                insecureHosts: cfg.insecureHosts,
                since: cfg.created,
                ...(cfg.previousUntil ? { previousUntil: cfg.previousUntil } : {}),
                waiting: notify!.outbox.filter(mine).length,
              },
            }
          : {}),
        dead: notify ? notify.dead.filter(mine).length : 0,
      };
    });
    return {
      agents,
      orphans: {
        tokens: tokens.filter((t) => this.bindingIsFor(t.agent, '-')).map((t) => tokenView(t)),
        grants: o.grants.filter((g) => this.bindingIsFor(g.agent, '-')).map((g) => grantView(g)),
      },
      clients: o.clients.map((c) => ({
        id: c.id,
        name: c.name,
        hosts: c.redirectUris.map((u) => new URL(u).host),
        created: c.created,
        agents: [...new Set(o.grants.filter((g) => g.clientId === c.id).map((g) => this.boundAgent(g.agent)).filter((a): a is string => a !== undefined && this.byName.has(a)))],
      })),
    };
  }

  /** How the page names an agent: its name here and its fingerprint. */
  private label(a: AgentRuntime): AgentLabel {
    return { name: a.name, fingerprint: a.fingerprint ?? '' };
  }

  /**
   * The cookie that binds a parked connection request to the browser that started it. SameSite=Lax, since that
   * browser arrives from the assistant's site (a cross-site top-level navigation, where a Strict cookie is not sent).
   */
  private consentCookie(nonce: string): string {
    const name = this.secure ? '__Host-rdvg_oar' : 'rdvg_oar';
    return `${name}=${this.oauth.browserBinding(nonce)}; ${this.secure ? 'Path=/; Secure' : 'Path=/approve'}; HttpOnly; SameSite=Lax; Max-Age=600`;
  }

  private startedHere(req: IncomingMessage, nonce: string): boolean {
    const got = parseCookies(req.headers.cookie).get(this.secure ? '__Host-rdvg_oar' : 'rdvg_oar') ?? '';
    return safeEqual(got, this.oauth.browserBinding(nonce));
  }

  /** Connecting an OAuth client: the consent page, and the owner's answer bound to the digest of what it showed. */
  private async consent(req: IncomingMessage, res: ServerResponse, id: string, sid: string, csrf: string): Promise<void> {
    const item = this.oauth.consent(id);
    if (!item) return this.html(res, 404, errorPage('Nothing waits here', 'This connection request was decided already, or it expired (after ten minutes). Connect again from your assistant.'));
    if (!this.startedHere(req, item.nonce)) {
      this.log(`a connection request (${item.clientId}) was opened in a browser that did not start it; nothing was shown`);
      return this.html(
        res,
        403,
        errorPage(
          'Not started here',
          'This connection request was started in another browser. Connect only an assistant you are setting up yourself, from this device: if someone sent you this link, do not approve it.',
        ),
      );
    }
    const client = this.oauth.store.client(item.clientId);
    const agents = this.agents.map((a) => this.label(a));
    const show = (status: number, message?: Flash) =>
      sendHtml(res, status, consentPage({ item, csrf, registered: client?.created, message, agents }), consentCsp(item.redirectUri));
    if (req.method === 'GET') return show(200);
    if (req.method !== 'POST') throw new HttpError(405, 'GET or POST', 'method_not_allowed');
    const form = await readForm(req, FORM_BODY_MAX);
    this.checkPost(req, form, `owner:${sid}`);
    const decision = form.get('decision');
    if (decision !== 'approve' && decision !== 'decline') return show(400, { text: 'Choose connect or no.', bad: true });
    const kept = SCOPES.filter((s) => form.get(`s_${s}`) === '1');
    // The agent the owner picked (OAuthServer.decide checks it): with one agent, or one the client asked for, that one.
    const agent = form.get('agent') || item.agent || (this.agents.length === 1 ? this.primary.name : undefined);
    const out = this.oauth.decide(item, form.get('digest') ?? '', decision, kept, agent);
    if ('error' in out) {
      if (this.oauth.consent(item.id)) return show(409, { text: out.error, bad: true });
      return this.html(res, 409, donePage({ title: 'Not connected', text: out.error, csrf, bad: true }));
    }
    return redirect(res, out.redirect);
  }

  /** The owner's answer to one approval: bound to the digest of the form the page showed. */
  private async decide(res: ServerResponse, rt: AgentRuntime, item: PendingApproval, form: URLSearchParams, csrf: string): Promise<void> {
    const agent = this.label(rt);
    const out = await decide({
      pages: { layout, approvalPage, donePage, errorPage },
      item,
      agent,
      form,
      csrf,
      answer: (a) => rt.server.answer(item, a, item.id),
      replaceForm: (f) => {
        rt.approvals.replaceForm(item.id, f);
        return rt.approvals.get(item.id) ?? item;
      },
      drop: () => rt.approvals.drop(item.id),
      log: (line) => this.log(`approval ${item.id} for ${rt.name} (${item.tool}): ${line}`),
    });
    return this.html(res, out.status, out.html, [], out.csp);
  }
}

const isChatPath = (path: string) => path === '/approve/chat' || path.startsWith('/approve/chat/');
const isAdminPath = (path: string) => path === '/approve/admin' || path.startsWith('/approve/admin/');

/**
 * The key a client address is counted under: an IPv6 address by its /64 (one
 * host usually holds a whole /64, so per-address counting would be no limit),
 * an IPv4-mapped one as its IPv4 address, anything else as it is.
 */
export function addressKey(a: string): string {
  const ip = a.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (!ip.includes(':')) return ip;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped) return mapped[1];
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail === undefined ? [] : tail ? tail.split(':') : [];
  if (t.some((x) => x.includes('.')) || h.some((x) => x.includes('.'))) return ip;
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return ip;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
