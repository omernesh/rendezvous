// The approval page on this computer (issue #169, NOTES 132): when the client
// shows no approval forms, `rdv-mcp` opens one in the user's own browser.
//
//   where    127.0.0.1 on a random port, only while something waits
//   opened   by this process, with an address that works once and is given to
//            no tool result, log or event
//   the PIN  chosen on the first page and typed once per browser: that browser
//            is remembered until its owner makes it forget
//   paths    the pages are under a path made at each start, and take a session
//            that only a one-time address gives. The remembered browser's
//            cookie has a path of its own, which only a redirect names: no tab
//            shows it, so a stale tab can't hand the cookie to whoever listens
//            on that port next. It only skips the PIN
//   a yes    runs the step again, bound to the digest of the form shown, like
//            an approval form or the gateway's page (`decide`)
//
// `approval-page.json` in the home (mode 600) holds only hashes: the PIN's
// (scrypt) and the remembered browsers' (sha256 of a 256-bit cookie).
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { acquireLock, type Home, writeAtomic } from '@rendezvous/cli/lib';
import type { ApprovalAnswer, ApprovalForm, ApprovalOutcome } from '../server.js';
import { BRAND_CSS, FAVICON_SVG } from './brand.js';
import { openBrowser } from './browser.js';
import { decide } from './decide.js';
import type { PendingApproval } from './forms.js';
import { type AgentLabel, agentTag, CSS, firstLine, type Flash, flash, PAGE_CSP, type Pages, pagesFor } from './html.js';
import { checkPagePost, escapeHtml as e, hmac, HttpError, parseCookies, RateLimiter, randomToken, readForm, redirect, requestUrl, safeEqual, securityHeaders, sendHtml, sha256 } from './http.js';
import { OwnerPin, PIN_MAX, PIN_MIN, type PinData, PinChangedError, pinRuleError } from './pin.js';

export const LOCAL_PAGE_FILE = 'approval-page.json';
/** How long an ask stays open on the page. */
export const LOCAL_ASK_TTL_MS = 10 * 60_000;
export const MAX_LOCAL_ASKS = 32;
/** The page stays up this long after the last answer, for a reload or the Copy buttons. */
const LINGER_MS = 2 * 60_000;
/** The address in the opened tab works once, within this long. */
const ENTRY_TTL_MS = 5 * 60_000;
/** The same ask made again opens a new tab only after this long. */
const REOPEN_MS = 15_000;
const MAX_BROWSERS = 10;
/** A remembered browser gives the PIN again after this long without an approval page; each visit starts it anew. */
const IDLE_MS = 30 * 24 * 3600_000;
const COOKIE_S = IDLE_MS / 1000;
const BODY_MAX = 64 * 1024;

interface PageData extends PinData {
  v: 1;
  /** The path of the remembered browsers' cookie. A cookie goes to 127.0.0.1 on any port, so its path keeps it from other local servers. */
  path: string;
  browsers: Array<{ hash: string; pinSetAt: string; used: number }>;
}

export interface LocalPageOptions {
  /** Opens a URL in the user's browser; false when it could not. */
  open?: (url: string) => Promise<boolean>;
  now?: () => number;
  ttlMs?: number;
  lingerMs?: number;
}

export interface LocalAsk {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  form: ApprovalForm;
  askedBy?: string;
}

interface Hooks {
  agent: () => AgentLabel;
  answer: (item: PendingApproval, a: ApprovalAnswer) => Promise<ApprovalOutcome>;
  /** Nobody answered in time. */
  expired: (item: PendingApproval) => void;
  log: (line: string) => void;
}

type Waiting = PendingApproval & { openedAt: number; timer: ReturnType<typeof setTimeout> };

/** A yes that outlives this one step ("Don't ask again", the closest tiers) takes the PIN each time, in a remembered browser too. */
function needsPin(form: ApprovalForm, answer: URLSearchParams): boolean {
  if (answer.get('decision') !== 'approve') return false;
  const has = (name: string) => Object.hasOwn(form.properties, name);
  return (has('always_allow') && answer.has('f_always_allow')) || (has('tier') && ['family', 'spouse'].includes(answer.get('f_tier') ?? ''));
}

export class LocalApprovals {
  private readonly file: string;
  private readonly pin: OwnerPin;
  private readonly items = new Map<string, Waiting>();
  /** One-time addresses (hash): an opened tab's, then its redirect past the remembered cookie. */
  private readonly entries = new Map<string, { id: string; until: number; step: 'open' | 'remember' }>();
  /** Browsers that came in by one: `browser` is the hash of the remembered cookie, once the PIN was given. */
  private readonly sessions = new Map<string, { browser?: string }>();
  /** The path every page is under, new at each start. */
  private base = '';
  /** Forms (digest) that ran out with no answer: their page may never have been seen. */
  private readonly unanswered = new Set<string>();
  private readonly key = randomBytes(32);
  private readonly tabs: RateLimiter;
  private readonly now: () => number;
  private server?: Server;
  private starting?: Promise<string>;
  private linger?: ReturnType<typeof setTimeout>;
  private closed = false;

  constructor(
    private readonly home: Home,
    private readonly hooks: Hooks,
    private readonly opts: LocalPageOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.file = join(home.dir, LOCAL_PAGE_FILE);
    this.pin = new OwnerPin({ read: () => this.read(), update: (fn) => this.update(fn) }, 'rdv1/local-page-pin');
    this.tabs = new RateLimiter(6, 60_000, this.now);
  }

  /**
   * Show `a` on the page. `full` and `failed` (no browser opened) recorded
   * nothing: the caller asks another way. `again`: this was asked before and
   * nobody answered. A tab that opened is no proof that anyone saw it (a
   * service, another desktop), so the caller then offers another way too.
   */
  async ask(a: LocalAsk): Promise<{ state: 'opened' | 'waiting'; id: string; again: boolean } | { state: 'full' | 'failed' }> {
    const same = [...this.items.values()].find((p) => p.form.digest === a.form.digest);
    const again = same !== undefined || this.unanswered.has(a.form.digest);
    if (!same && this.items.size >= MAX_LOCAL_ASKS) return { state: 'full' };
    if (same) this.wait(same); // asked again: it waits its full time again
    if (same && this.now() - same.openedAt < REOPEN_MS) return { state: 'waiting', id: same.id, again };
    if (this.tabs.take('tab') > 0) return same ? { state: 'waiting', id: same.id, again } : { state: 'full' };
    const item: Waiting = same ?? { ...a, suggestions: [], created: this.now(), openedAt: 0, timer: undefined as never };
    if (!same) {
      this.items.set(item.id, item);
      this.wait(item);
    }
    item.openedAt = this.now();
    let ok = false;
    try {
      const origin = await this.start();
      const once = this.entry(item.id, 'open');
      ok = await (this.opts.open ?? openBrowser)(`${origin}${this.base}/open/${once}`);
      if (!ok) this.entries.delete(sha256(once));
    } catch (err) {
      this.hooks.log(`the approval page could not start: ${(err as Error).message}`);
    }
    if (ok) return { state: 'opened', id: item.id, again };
    if (same) return { state: 'waiting', id: item.id, again };
    this.drop(item.id);
    return { state: 'failed' };
  }

  /** The user decided this call another way (a confirm phrase): its page has nothing left to ask. */
  settled(tool: string, args: Record<string, unknown>): void {
    const key = (x: Record<string, unknown>) => JSON.stringify(Object.entries(x).filter(([k]) => k !== 'confirm_phrase').sort(([a], [b]) => (a < b ? -1 : 1)));
    for (const p of [...this.items.values()]) if (p.tool === tool && !p.busy && key(p.args) === key(args)) this.drop(p.id);
  }

  private entry(id: string, step: 'open' | 'remember'): string {
    for (const [k, x] of this.entries) if (x.until <= this.now()) this.entries.delete(k);
    const once = randomToken(32);
    this.entries.set(sha256(once), { id, until: this.now() + ENTRY_TTL_MS, step });
    return once;
  }

  /** Use up a one-time address; undefined when it is not one, was used, or is too old. */
  private enter(once: string, step: 'open' | 'remember'): string | undefined {
    const h = sha256(once);
    const x = this.entries.get(h);
    if (x?.step !== step) return undefined;
    this.entries.delete(h);
    return x.until > this.now() ? x.id : undefined;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const id of [...this.items.keys()]) this.drop(id);
    this.stop();
  }

  /** (Re)start the time an ask waits for an answer. */
  private wait(item: Waiting): void {
    clearTimeout(item.timer);
    item.timer = setTimeout(() => this.expire(item), this.opts.ttlMs ?? LOCAL_ASK_TTL_MS);
    item.timer.unref();
  }

  private expire(item: Waiting): void {
    if (this.items.get(item.id) !== item) return;
    if (item.busy) {
      // An answer is running: look again when it has finished, since it may leave the ask waiting.
      item.timer = setTimeout(() => this.expire(item), 1000);
      item.timer.unref();
      return;
    }
    this.drop(item.id);
    if (this.unanswered.size >= 100) this.unanswered.clear();
    this.unanswered.add(item.form.digest);
    this.hooks.expired(item);
  }

  private drop(id: string): void {
    const p = this.items.get(id);
    if (p) clearTimeout(p.timer);
    this.items.delete(id);
    clearTimeout(this.linger);
    if (this.items.size > 0) return;
    this.linger = setTimeout(() => this.items.size === 0 && this.stop(), this.opts.lingerMs ?? LINGER_MS);
    this.linger.unref();
  }

  // --- the file -------------------------------------------------------------------

  private read(): PageData {
    if (!existsSync(this.file)) return { v: 1, path: '', lockout: { failures: 0 }, browsers: [] };
    const d = JSON.parse(readFileSync(this.file, 'utf8')) as PageData;
    if (d.v !== 1 || !/^[A-Za-z0-9_-]{16,64}$/.test(d.path) || !Array.isArray(d.browsers) || typeof d.lockout?.failures !== 'number') throw new Error(`${this.file} is damaged`);
    return d;
  }

  private async update<T>(fn: (d: PageData) => T): Promise<T> {
    this.home.ensureDir();
    const release = await acquireLock(join(this.home.dir, 'approval-page.lock'));
    try {
      const d = this.read();
      if (!d.path) d.path = randomToken(16);
      const r = fn(d);
      writeAtomic(this.file, `${JSON.stringify(d, null, 2)}\n`, 0o600);
      return r;
    } finally {
      release();
    }
  }

  // --- the server -----------------------------------------------------------------

  /** The remembered cookie's path, made when there is none (the owner may delete the file while this runs). */
  private async cookiePath(): Promise<string> {
    return `/k/${this.read().path || (await this.update((d) => d.path))}`;
  }

  /** Its origin; started if it is not running. */
  private start(): Promise<string> {
    clearTimeout(this.linger);
    if (this.closed) throw new Error('the server is closing');
    this.starting ??= (async () => {
      await this.cookiePath(); // a damaged file fails here, before anything opens
      const server = createServer((req, res) => void this.handle(req, res));
      server.maxConnections = 64;
      server.requestTimeout = 30_000;
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      if (this.closed) {
        server.close();
        throw new Error('the server is closing');
      }
      server.unref();
      this.base = `/${randomToken(16)}`;
      this.server = server;
      return `http://${this.host()}`;
    })();
    this.starting.catch(() => (this.starting = undefined));
    return this.starting;
  }

  private stop(): void {
    clearTimeout(this.linger);
    this.server?.close();
    this.server?.closeAllConnections();
    this.server = undefined;
    this.starting = undefined;
    this.entries.clear();
    this.sessions.clear();
    this.base = '';
  }

  private host(): string {
    return `127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      securityHeaders(res, false);
      // The exact host: a name that resolves to 127.0.0.1 (DNS rebinding) is not us.
      if (!this.server || req.headers.host !== this.host()) throw new HttpError(421, 'wrong host');
      await this.route(req, res);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) this.hooks.log(`the approval page failed: ${(err as Error).message}`);
      if (res.headersSent) return void res.destroy();
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(err instanceof HttpError ? err.message : 'Something went wrong here. Nothing was approved; ask your assistant again.');
    }
  }

  private pages(): Pages {
    const base = this.base;
    return pagesFor({
      base,
      css: `${base}/page.css`,
      icon: `${base}/icon.svg`,
      footer: 'This page is on your own computer. Only you approve here; your assistant can only ask.',
      lock: { button: 'Forget this browser', text: 'It asks for your PIN again next time.' },
    });
  }

  private csrf(session: string): string {
    return hmac(this.key, `rdv1/local-page-csrf\u0000${session}`);
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const base = this.base;
    const path = requestUrl(req).pathname;
    if (req.method !== 'GET' && req.method !== 'POST') throw new HttpError(405, 'GET or POST');
    const jar = parseCookies(req.headers.cookie);
    const remember = await this.cookiePath();
    const pages = this.pages();
    const cookie = (name: string, value: string, at: string, maxAge?: number) => `${name}=${value}; Path=${at}; HttpOnly; SameSite=Strict${maxAge === undefined ? '' : `; Max-Age=${maxAge}`}`;
    const html = (status: number, body: string, cookies: string[] = [], csp = PAGE_CSP) => sendHtml(res, status, body, csp, cookies.length ? { 'Set-Cookie': cookies } : {});
    const usedUp = () => html(403, pages.errorPage('This tab was opened before', 'For your safety its address works once. Ask your assistant again, and a new page opens.'));
    const at = (id: string) => (this.items.has(id) ? `${base}/${id}` : base);
    const mine = (o: string) => o === `http://${this.host()}`;

    // Second step of an opened tab: the one place the remembered browser's cookie is read.
    if (path.startsWith(`${remember}/`)) {
      const id = this.enter(path.slice(remember.length + 1), 'remember');
      if (id === undefined) return usedUp();
      const token = jar.get('rdv_owner') ?? '';
      const known = this.remembered(this.read(), sha256(token));
      if (known) await this.update((d) => d.browsers.forEach((b) => b.hash === sha256(token) && (b.used = this.now())));
      const session = randomToken(32);
      this.sessions.set(session, known ? { browser: sha256(token) } : {});
      return redirect(res, at(id), { 'Set-Cookie': [cookie('rdv_page', session, base), ...(known ? [cookie('rdv_owner', token, remember, COOKIE_S)] : [])] });
    }

    if (path !== base && !path.startsWith(`${base}/`)) throw new HttpError(404, 'not found');
    const rest = path.slice(base.length + 1);
    if (rest === 'page.css' || rest === 'icon.svg') {
      res.writeHead(200, { 'Content-Type': rest === 'page.css' ? 'text/css; charset=utf-8' : 'image/svg+xml' });
      return void res.end(rest === 'page.css' ? CSS + BRAND_CSS : FAVICON_SVG);
    }
    const sid = jar.get('rdv_page') ?? '';
    const session = this.sessions.get(sid);
    if (rest.startsWith('open/')) {
      const id = this.enter(rest.slice('open/'.length), 'open');
      if (session) return redirect(res, at(id ?? ''));
      if (id === undefined) return usedUp();
      return redirect(res, `${remember}/${this.entry(id, 'remember')}`);
    }
    if (!session) return html(403, pages.errorPage('Open this from your assistant', 'Ask your assistant again, and the approval page opens by itself.'));
    const csrf = this.csrf(sid);

    if (!session.browser || !this.remembered(this.read(), session.browser)) {
      if (rest === 'pin' && req.method === 'POST') {
        const form = await readForm(req, BODY_MAX);
        checkPagePost(req, form, mine, csrf);
        const id = form.get('next') ?? '';
        const next = this.items.has(id) ? id : '';
        const r = await this.givePin(form);
        if ('text' in r) return html(403, this.pinPage(pages, csrf, next, r));
        const known = randomToken(32);
        this.sessions.delete(sid);
        this.sessions.set(known, { browser: sha256(r.token) });
        return redirect(res, at(next), { 'Set-Cookie': [cookie('rdv_page', known, base), cookie('rdv_owner', r.token, await this.cookiePath(), COOKIE_S)] });
      }
      return html(200, this.pinPage(pages, csrf, this.items.has(rest) ? rest : ''));
    }

    const agent = this.hooks.agent();
    if (rest === 'pin') return redirect(res, base); // given in another tab meanwhile
    if (rest === 'lock' && req.method === 'POST') {
      checkPagePost(req, await readForm(req, BODY_MAX), mine, csrf);
      await this.update((d) => void (d.browsers = d.browsers.filter((b) => b.hash !== session.browser)));
      this.sessions.delete(sid);
      return html(200, pages.errorPage('Forgotten', 'This browser asks for your PIN the next time an approval opens.'), [cookie('rdv_page', '', base, 0), cookie('rdv_owner', '', remember, 0)]);
    }
    if (rest === '' && req.method === 'GET') return html(200, this.listPage(pages, agent, csrf));
    const gone = () => html(404, pages.errorPage('Nothing waits here', 'It was decided, or it expired. Your assistant can ask again.'));
    const item = this.items.get(rest);
    if (!item) return gone();
    if (req.method === 'GET') return html(200, pages.approvalPage({ item, agent, csrf }));
    const form = await readForm(req, BODY_MAX);
    checkPagePost(req, form, mine, csrf);
    // Reading the body can take a while: it may have been decided, or expired, since.
    if (this.items.get(rest) !== item) return gone();
    if (needsPin(item.form, form)) {
      const again = (message: Flash) => html(403, pages.approvalPage({ item, agent, csrf, entered: form, askPin: true, message }));
      const pin = form.get('pin') ?? '';
      if (pin === '') return again({ text: 'Nothing was done yet. This choice goes further than one approval, so type your PIN for it.' });
      const bad = await this.checkPin(pin);
      if (typeof bad === 'object') return again(bad);
      if (this.items.get(rest) !== item) return gone();
    }
    const out = await decide({
      pages,
      item,
      agent,
      form,
      csrf,
      answer: (a) => this.hooks.answer(item, a),
      replaceForm: (f) => Object.assign(item, { form: f, changed: true }),
      drop: () => {
        this.unanswered.delete(item.form.digest);
        this.drop(item.id);
      },
      log: (line) => this.hooks.log(`approval ${item.id} (${item.tool}): ${line}`),
    });
    return html(out.status, out.html, [], out.csp);
  }

  // --- the PIN, typed once per browser -----------------------------------------------

  private remembered(d: PageData, h: string): boolean {
    if (!d.owner) return false;
    return d.browsers.some((b) => safeEqual(b.hash, h) && this.now() - b.used < IDLE_MS && b.pinSetAt === d.owner!.created);
  }

  /** The PIN form: the first PIN is chosen here, later browsers give it. A right one makes this browser remembered. */
  private async givePin(form: URLSearchParams): Promise<{ token: string } | Flash> {
    const pin = form.get('pin') ?? '';
    const no = (text: string): Flash => ({ text, bad: true });
    if (!this.read().owner) {
      const why = pinRuleError(pin);
      if (why) return no(`${why[0].toUpperCase()}${why.slice(1)}.`);
      if (pin !== form.get('again')) return no('The two PINs are not the same.');
      try {
        await this.pin.set(pin, null);
      } catch (err) {
        if (err instanceof PinChangedError) return no('A PIN was just chosen in another tab. Type that one.');
        throw err;
      }
    }
    const pinSetAt = await this.checkPin(pin);
    if (typeof pinSetAt === 'object') return pinSetAt;
    const token = randomToken(32);
    await this.update((d) => void (d.browsers = [...d.browsers.filter((b) => b.pinSetAt === pinSetAt), { hash: sha256(token), pinSetAt, used: this.now() }].slice(-MAX_BROWSERS)));
    return { token };
  }

  /** When the PIN was set, if `pin` is it; otherwise what to tell the owner. */
  private async checkPin(pin: string): Promise<string | Flash> {
    const check = await this.pin.check(pin, this.now());
    if (check.ok) return check.pinSetAt;
    return { text: check.lockedFor ? `Too many wrong PINs. Try again in ${Math.ceil(check.lockedFor / 60_000)} minute(s).` : 'That is not the PIN.', bad: true };
  }

  private pinPage(pages: Pages, csrf: string, next: string, message?: Flash): string {
    const first = !this.read().owner;
    const field = (id: string, title: string, auto: string) =>
      `<label for="${id}">${title}</label><input id="${id}" name="${id}" type="password" autocomplete="${auto}" required${first ? ` minlength="${PIN_MIN}"` : ''} maxlength="${PIN_MAX}"${id === 'pin' ? ' autofocus' : ''}>`;
    return pages.layout(
      first ? 'Choose a PIN' : 'Your PIN',
      `<h1>${first ? 'Choose a PIN for approvals' : 'Type your approval PIN'}</h1><p class="muted">${
        first ? `So that only you can approve things for your agent. At least ${PIN_MIN} characters. You type it once: this browser remembers it.` : 'This browser remembers it from now on.'
      }</p>${flash(message)}
<form method="post" action="${e(this.base)}/pin" class="card"><input type="hidden" name="csrf" value="${e(csrf)}"><input type="hidden" name="next" value="${e(next)}">
${field('pin', 'PIN', first ? 'new-password' : 'current-password')}${first ? field('again', 'The same PIN again', 'new-password') : ''}
<div class="row"><button class="primary" type="submit">Continue</button></div></form>${
        first ? '' : `<p class="muted">Forgot it, or never chose one? Delete this file, then ask your assistant again: <code>${e(this.file)}</code></p>`
      }`,
    );
  }

  private listPage(pages: Pages, agent: AgentLabel, csrf: string): string {
    const items = [...this.items.values()];
    const list = items.length
      ? `<ul class="list">${items.map((p) => `<li><a href="${e(this.base)}/${e(p.id)}">${e(firstLine(p.form.message))}</a></li>`).join('')}</ul>`
      : '<p class="muted">Nothing waits for you. You can close this tab.</p>';
    return pages.layout('Rendezvous approvals', `<h1>Waiting for you</h1><p class="for muted">Agent ${agentTag(agent)}</p>${list}`, csrf);
  }
}
