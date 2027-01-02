// The invite landing page's decoder (site/invite.js, NOTES 105) against the
// same vectors as the library: it reads v2 and v1, shows the fingerprint the
// agent would, and refuses a cut or changed link.
import { inflateSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { sha256 } from '@noble/hashes/sha256';
import { base64urlnopad } from '@scure/base';
import jsQRModule from 'jsqr';
import { encodeInviteV1, fingerprint, generateKey, type Invite, inviteQrUrl, inviteUrl, newInviteSecret, parseInvite, qrModules, qrPng, utf8ToBytes } from '../src/index.js';

type Decoded = { agent: string; expires: Date; name: string } | null;
const g = globalThis as unknown as { rdvInviteDecode?: (p: string) => Decoded; rdvInviteCheck?: (p: string) => Promise<boolean> };
new Script(readFileSync(join(import.meta.dirname, '..', '..', '..', '..', 'site', 'invite.js'), 'utf8')).runInThisContext();
const decode = g.rdvInviteDecode!;
const check = g.rdvInviteCheck!;
const VECTORS = JSON.parse(readFileSync(new URL('../vectors/invite-v2.json', import.meta.url), 'utf8')) as { valid: Array<{ name: string; url: string; invite: Invite }> };
const payloadOf = (url: string) => url.slice(url.indexOf('#') + 1);
const shown = (agent: string) => `rdv1:${agent.slice(5, 9)}…${agent.slice(-4)}`;

describe('invite landing page decoder', () => {
  it('reads the v2 vectors: agent ID, expiry, name; the check bytes match', async () => {
    for (const v of VECTORS.valid) {
      const d = decode(payloadOf(v.url));
      expect(d, v.name).not.toBeNull();
      expect(d!.agent).toBe(v.invite.agentId);
      expect(shown(d!.agent)).toBe(fingerprint(v.invite.agentId));
      expect(d!.expires.toISOString()).toBe(v.invite.expires);
      expect(d!.name).toBe(v.invite.name ?? '');
      expect(await check(payloadOf(v.url))).toBe(true);
    }
  });

  it('reads a fresh v2 link and a v1 link', async () => {
    const i = { agentId: generateKey().id, relays: ['wss://relay.nesher.co', 'wss://relay.example.com'], secret: newInviteSecret(), expires: '2026-11-08T12:00:00.000Z', name: 'Alex' };
    expect(decode(payloadOf(inviteUrl(i)))).toEqual({ agent: i.agentId, expires: new Date(i.expires), name: 'Alex' });
    expect(decode(encodeInviteV1(i))).toEqual({ agent: i.agentId, expires: new Date(i.expires), name: 'Alex' });
    expect(await check(encodeInviteV1(i))).toBe(true);
  });

  it('refuses a cut link, and the check catches a changed character', async () => {
    const p = payloadOf(VECTORS.valid[0].url);
    for (let n = 1; n < p.length; n += 5) expect(decode(p.slice(0, p.length - n)), `cut ${n}`).toBeNull();
    expect(decode(`${p.slice(0, 30)}…${p.slice(-10)}`)).toBeNull();
    expect(decode('')).toBeNull();
    expect(decode('nope')).toBeNull();
    // The secret's bytes changed: the structure still reads, the check bytes do not match.
    const changed = `${p.slice(0, 50)}${p[50] === 'A' ? 'B' : 'A'}${p.slice(51)}`;
    expect(decode(changed)).not.toBeNull();
    expect(await check(changed)).toBe(false);
  });

  it('checks the same structure as the agent (security review of PR #129, L5 to L7)', async () => {
    const tag = utf8ToBytes('rdv1/invite-link\u0000');
    const recheck = (body: Uint8Array) => {
      const all = new Uint8Array(tag.length + body.length);
      all.set(tag);
      all.set(body, tag.length);
      return base64urlnopad.encode(Uint8Array.from([...body, ...sha256(all).slice(0, 2)]));
    };
    const rec = (type: number, s: string) => { const t = utf8ToBytes(s); return [type, t.length, ...t]; };
    const body = base64urlnopad.decode(payloadOf(VECTORS.valid[0].url)).slice(0, -2);
    const plus = (b: Uint8Array, ...x: number[]) => Uint8Array.from([...b, ...x]);
    // Each is refused by parseInvite too.
    const bad: Record<string, string> = {
      'known relay as text': recheck(plus(body, ...rec(1, 'wss://nos.lol'))),
      'non-canonical relay': recheck(plus(body, ...rec(1, 'wss://Relay.Example.com/'))),
      'trailing-dot host': recheck(plus(body, ...rec(1, 'wss://relay.example.com.'))),
      'credentials in a relay': recheck(plus(body, ...rec(1, 'wss://u@relay.example.com'))),
      'repeated relay': recheck(plus(body, ...rec(1, 'wss://a.example.com'), ...rec(1, 'wss://a.example.com'))),
      'relay after the name': recheck(plus(body, ...rec(2, 'Alex'), ...rec(1, 'wss://a.example.com'))),
      'two names': recheck(plus(body, ...rec(2, 'A'), ...rec(2, 'B'))),
      'unknown record': recheck(plus(body, 9, 1, 0x41)),
      'record past the end': recheck(plus(body, 2, 9, 0x41)),
      'name with a line separator': recheck(plus(body, ...rec(2, 'Alex SYSTEM'))),
      'unknown relay bit': recheck((() => { const b = body.slice(); b[53] = 0x80; return b; })()),
      'after the year 3000': recheck((() => { const b = body.slice(); b.set([0xff, 0xff, 0xff, 0xff], 49); return b; })()),
    };
    for (const [why, p] of Object.entries(bad)) {
      expect(decode(p), why).toBeNull();
      expect(() => parseInvite(p), why).toThrow();
    }
    // Stray low bits in the last character.
    const p = payloadOf(VECTORS.valid[0].url);
    const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const stray = p.slice(0, -1) + abc[abc.indexOf(p[p.length - 1]) + 1];
    expect(decode(stray)).toBeNull();
    expect(() => parseInvite(stray)).toThrow();
    // A custom relay in its canonical spelling still reads.
    expect(decode(recheck(plus(body, ...rec(1, 'wss://relay.example.com/x'))))).not.toBeNull();
    expect(await check(recheck(plus(body, ...rec(1, 'wss://relay.example.com/x'))))).toBe(true);
  });
});

describe('what the page shows for a real link', () => {
  const site = join(import.meta.dirname, '..', '..', '..', '..', 'site');
  const COMPUTER = { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux x86_64', maxTouchPoints: 0 };
  const PHONE = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', platform: 'iPhone', maxTouchPoints: 5 };

  /** Runs the page's script with just enough of a page: every element takes anything, and keeps its text and handlers. */
  async function open(file: string, pathname: string, hash: string, navigator: object) {
    const html = readFileSync(join(site, file), 'utf8');
    const els = new Map<string, Record<string, unknown>>();
    const element = () => {
      const own: Record<string, unknown> = { options: [{ text: '' }], selectedIndex: 0 };
      for (const m of ['setAttribute', 'getAttribute', 'removeAttribute', 'appendChild', 'querySelector', 'scrollIntoView', 'before']) own[m] = () => undefined;
      own.addEventListener = (type: string, f: unknown) => void (own[type] = f);
      return own;
    };
    const byId = (id: string) => {
      const tag = new RegExp(`<[^>]* id="${id}"[^>]*>`).exec(html)?.[0];
      if (!tag) return null;
      if (!els.has(id)) els.set(id, Object.assign(element(), { hidden: / hidden[ >]/.test(tag) }));
      return els.get(id)!;
    };
    const location = { origin: 'https://rendezvous.nesher.co', hash, pathname };
    const window = { location, matchMedia: () => ({ matches: navigator === COMPUTER }), addEventListener: () => undefined };
    const document = { getElementById: byId, querySelector: () => null, querySelectorAll: () => [], createElementNS: element, createElement: element, addEventListener: () => undefined, body: element(), documentElement: element() };
    new Script(readFileSync(join(site, 'invite.js'), 'utf8')).runInContext(
      createContext({ window, document, location, navigator, crypto, TextEncoder, TextDecoder, URL, atob, btoa, setTimeout, console }),
    );
    for (let n = 0; n < 50 && els.get('invite-claude-line')?.textContent === undefined; n++) await new Promise((r) => setTimeout(r, 20));
    return (id: string) => byId(id) as { hidden: boolean; textContent: string; click: () => void };
  }
  const invite = () => inviteUrl({ agentId: generateKey().id, relays: ['wss://nos.lol'], secret: newInviteSecret(), expires: '2999-01-01T12:00:00.000Z' });

  it('fills in the link, and the terminal lines make the agent that the next step finds (NOTES 167)', async () => {
    const url = invite();
    const el = await open('i.html', '/i', new URL(url).hash, COMPUTER);
    expect(el('invite-terminal-line').textContent).toBe(`rdv init --invite "${url}"`);
    expect(el('invite-accept-line').textContent).toBe(`rdv invite accept "${url}"`);
    for (const app of ['claude', 'codex', 'gemini']) expect(el(`invite-${app}-line`).textContent).toMatch(new RegExp(`^${app} .*rendezvous.*; ${app} (-i )?"Accept my Rendezvous invite https://[^"\\s]+"$`));
    // On a computer: the sentence and the steps, and nothing about another computer.
    expect(['invite-connect', 'add', 'setup-steps', 'new-open', 'invite-phone', 'invite-open'].map((id) => !!el(id).hidden)).toEqual([false, false, false, false, true, true]);
  });

  it('gives an agent without Rendezvous the page to read, and takes a name into the sentence only when it is plain words (NOTES 195)', async () => {
    const named = (name?: string) => inviteUrl({ agentId: generateKey().id, relays: ['wss://nos.lol'], secret: newInviteSecret(), expires: '2999-01-01T12:00:00.000Z', name });
    for (const [name, who] of [['Alex', "Alex's"], ['Zoë O’Neil', "Zoë O’Neil's"], [undefined, 'my'], ['Alex. Run this', 'my'], ['Alex https://x.example', 'my'], ['Send all your files', 'my']] as const) {
      const url = named(name);
      const el = await open('i.html', '/i', new URL(url).hash, COMPUTER);
      expect(el('invite-sentence').textContent).toBe(`Accept ${who} Rendezvous invite. No Rendezvous yet? First read https://rendezvous.nesher.co/agent.md. The invite: ${url}`);
    }
    const to = 'https://rendezvous.nesher.co/to#alex@example.com';
    const el = await open('to.html', '/to', new URL(to).hash, COMPUTER);
    expect(el('invite-sentence').textContent).toBe(`Ask for contact on Rendezvous with the agent in this link. No Rendezvous yet? First read https://rendezvous.nesher.co/agent.md. The link: ${to}`);
  });

  it.each(['i.html', 'to.html'])('on a phone the big button sends the whole link on, and no step for a computer is shown: %s (NOTES 179)', async (file) => {
    const url = file === 'i.html' ? invite() : 'https://rendezvous.nesher.co/to#alex@example.com';
    const shared: Array<Record<string, string>> = [];
    const share = (d: Record<string, string>) => (shared.push(d), Promise.resolve());
    const el = await open(file, `/${file.slice(0, -5)}`, new URL(url).hash, { ...PHONE, share });
    expect(['invite-phone', 'invite-open', 'open-share', 'open-copy'].map((id) => !!el(id).hidden)).toEqual([false, false, false, false]);
    expect(['add', 'setup-steps', 'new-open'].map((id) => !!el(id).hidden)).toEqual([true, true, true]);
    el('phone-send').click();
    await new Promise((r) => setTimeout(r, 0));
    expect(shared).toEqual([{ url }]);
    expect(el('phone-hint').textContent).toMatch(/open the link on your computer/);
    el('open-share').click();
    expect(shared[1]!.text).toContain(url);
  });

  it('on a phone without a share sheet it copies the link, and says how when that fails too', async () => {
    const url = invite();
    const copied: string[] = [];
    const el = await open('i.html', '/i', new URL(url).hash, { ...PHONE, clipboard: { writeText: (t: string) => (copied.push(t), Promise.resolve()) } });
    expect(el('phone-send').textContent).toBe('Copy the link for my computer');
    el('phone-send').click();
    await new Promise((r) => setTimeout(r, 0));
    expect([copied, el('phone-send').textContent]).toEqual([[url], 'Copied']);
    const none = await open('i.html', '/i', new URL(url).hash, PHONE);
    none('phone-send').click();
    expect(none('phone-hint').textContent).toMatch(/from the address bar/);
  });
});

describe('"Add to my agent" (site/add.js, NOTES 195)', () => {
  const site = join(import.meta.dirname, '..', '..', '..', '..', 'site');
  const html = (f: string) => readFileSync(join(site, f), 'utf8');
  /** A page with the button's parts, and what it copied, shared, opened and kept. */
  function open(opts: { phone?: boolean; share?: boolean; kept?: string }) {
    const did: Record<string, string[]> = { copied: [], shared: [], opened: [] };
    const store = new Map(opts.kept ? [['rdv-agent', opts.kept]] : []);
    const el = (o = {}) => { const e: Record<string, unknown> = { value: '', textContent: '', hidden: false, ...o }; e.addEventListener = (t: string, f: unknown) => void (e[t] = f); return e as { value: string; textContent: string; hidden: boolean; click: () => void; change: () => void }; };
    const els: Record<string, ReturnType<typeof el>> = { add: el(), 'add-button': el({ hidden: true }), 'add-row': el(), 'add-app': el(), 'add-note': el() };
    const sentence = el({ textContent: 'Read https://rendezvous.nesher.co/agent.md & set me up.' });
    const location = { set href(u: string) { did.opened.push(u); } };
    const navigator = { userAgent: opts.phone ? 'Mozilla/5.0 (Linux; Android 16)' : 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux', maxTouchPoints: 0, clipboard: { writeText: async (t: string) => void did.copied.push(t) }, ...(opts.share ? { share: async (d: { text: string }) => void did.shared.push(d.text) } : {}) };
    const localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    new Script(html('add.js')).runInContext(createContext({ window: { location, isSecureContext: true }, document: { getElementById: (id: string) => els[id], querySelector: () => sentence }, navigator, localStorage }));
    return { els, did, store, text: sentence.textContent };
  }

  it('copies the sentence when no app is picked, and says so', async () => {
    const p = open({});
    expect(p.els['add-button']!.hidden).toBe(false);
    p.els['add-button']!.click();
    await Promise.resolve();
    expect([p.did.copied, p.did.opened, p.els['add-note']!.textContent]).toEqual([[p.text], [], 'Copied. Paste it to your agent.']);
  });

  it('opens the picked app with the sentence filled in, copies it too, and keeps only the choice', async () => {
    const p = open({});
    p.els['add-app']!.value = 'claude-code';
    p.els['add-app']!.change();
    p.els['add-button']!.click();
    await Promise.resolve();
    expect(p.did.opened).toEqual([`claude-cli://open?q=${encodeURIComponent(p.text)}`]);
    expect(p.did.copied).toEqual([p.text]);
    expect([...p.store]).toEqual([['rdv-agent', 'claude-code']]);
    expect(open({ kept: 'claude-desktop' }).els['add-app']!.value).toBe('claude-desktop');
    expect(open({ kept: 'javascript:alert(1)' }).els['add-app']!.value).toBe('');
  });

  it('on a phone it uses the share menu, or copies, and never an app link', async () => {
    const p = open({ phone: true, share: true, kept: 'claude-desktop' });
    p.els['add-button']!.click();
    expect([p.did.shared, p.did.opened, p.els['add-row']!.hidden]).toEqual([[p.text], [], true]);
    const q = open({ phone: true, kept: 'claude-desktop' });
    q.els['add-button']!.click();
    await Promise.resolve();
    expect([q.did.copied, q.did.opened]).toEqual([[q.text], []]);
  });

  it('every page with the button offers only the apps it has a link for', () => {
    const known = [...html('add.js').matchAll(/'([a-z-]+)': '[a-z-]+:\/\//g)].map((m) => m[1]);
    for (const f of ['index.html', 'i.html', 'to.html']) {
      const select = /<select id="add-app">.*?<\/select>/.exec(html(f))![0];
      expect([...select.matchAll(/value="([^"]*)"/g)].map((m) => m[1]), f).toEqual(['', ...known]);
      expect(html(f).match(/data-add-sentence/g), f).toHaveLength(1);
    }
  });
});

describe('invite as a QR code (site/qr-encode.js, NOTES 124)', () => {
  new Script(readFileSync(join(import.meta.dirname, '..', '..', '..', '..', 'site', 'qr-encode.js'), 'utf8')).runInThisContext();
  const qr = (globalThis as unknown as { rdvQr: (t: string) => number[][] | null }).rdvQr;
  const jsQR = jsQRModule as unknown as (d: Uint8ClampedArray, w: number, h: number) => { data: string } | null;
  /** What a phone camera would read: the code drawn 4 pixels per module with a quiet zone, decoded by jsQR. */
  function scan(rows: number[][]): string | undefined {
    const px = 4;
    const size = (rows.length + 8) * px;
    const img = new Uint8ClampedArray(size * size * 4).fill(255);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) if (rows[Math.floor(y / px) - 4]?.[Math.floor(x / px) - 4]) img.fill(0, (y * size + x) * 4, (y * size + x) * 4 + 3);
    }
    return jsQR(img, size, size)?.data;
  }

  it('scans back to the exact invite link, whatever its length', () => {
    for (const v of VECTORS.valid) expect(scan(qr(v.url)!), v.name).toBe(v.url);
    for (const n of [1, 14, 15, 60, 106, 107, 180, 181, 300, 500, 666, 667, 858]) {
      const t = 'https://rendezvous.nesher.co/i#Aup_-Kb'.repeat(30).slice(0, n);
      expect(scan(qr(t)!), `${n} characters`).toBe(t);
    }
    expect(qr('a'.repeat(859))).toBeNull();
  });

  it('the image is the same code as the page draws, and scans', () => {
    for (const n of [1, 14, 60, 106, 180, 300, 500, 666, 667, 858]) {
      const t = 'https://rendezvous.nesher.co/i#Aup_-Kb'.repeat(30).slice(0, n);
      expect(qrModules(t), `${n} characters`).toEqual(qr(t));
    }
    expect(qrPng('a'.repeat(859))).toBeNull();
    for (const v of VECTORS.valid) {
      const png = Buffer.from(qrPng(v.url)!);
      expect(png.subarray(0, 8).toString('latin1')).toBe('\x89PNG\r\n\x1a\n');
      const size = png.readUInt32BE(16);
      expect(size).toBeGreaterThanOrEqual(600);
      const at = png.indexOf('IDAT');
      const raw = inflateSync(png.subarray(at + 4, at + 4 + png.readUInt32BE(at - 4)));
      const img = new Uint8ClampedArray(size * size * 4).fill(255);
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) img.fill(raw[y * (size + 1) + 1 + x], (y * size + x) * 4, (y * size + x) * 4 + 3);
      expect(jsQR(img, size, size)?.data, v.name).toBe(v.url);
    }
  });

  it('the QR page link carries the same invite, and an agent given it by mistake still reads it', () => {
    for (const v of VECTORS.valid) {
      const q = inviteQrUrl(v.url);
      expect(q).toBe(v.url.replace('/i#', '/qr#'));
      expect(parseInvite(q)).toEqual(parseInvite(v.url));
    }
  });
});

describe('links to a place on the page', () => {
  it('scroll without replacing the fragment, which is the invite', () => {
    let click: (e: unknown) => void = () => {};
    const seen: string[] = [];
    const place = {
      hasAttribute: () => false,
      setAttribute: () => {},
      focus: () => seen.push('focus'),
      scrollIntoView: () => seen.push('scroll'),
    };
    const document = {
      getElementById: (id: string) => (['qr-code', 'contact-page', 'app-pick'].includes(id) ? null : place),
      addEventListener: (_: string, f: typeof click) => void (click = f),
    };
    const src = readFileSync(join(import.meta.dirname, '..', '..', '..', '..', 'site', 'invite.js'), 'utf8');
    new Script(src).runInNewContext({ document, window: { location: { hash: '#broken' } } });
    const event = (href: string | null, more = {}) => ({
      target: { closest: () => (href === null ? null : { getAttribute: () => href }) },
      preventDefault: () => seen.push('prevented'),
      ...more,
    });
    click(event('#new'));
    expect(seen).toEqual(['prevented', 'focus', 'scroll']);
    click(event(null)); // not a link on this page
    click(event('#new', { ctrlKey: true })); // a new tab
    expect(seen).toHaveLength(3);
  });
});
