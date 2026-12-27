// Contact links (SPEC §5.2.4, NOTES 130): the library and the site's page read the same links, and neither takes one for an invite.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Script } from 'node:vm';
import jsQRModule from 'jsqr';
import { describe, expect, it } from 'vitest';
import { contactLink, contactLinkQrUrl, contactSignature, generateKey, inviteUrl, keyFromSecret, newInviteSecret, parseContactLink, parseInvite, qrModules, qrSvg, readableContactLink, readNamed } from '../src/index.js';

const g = globalThis as unknown as { rdvContactDecode: (p: string) => { agent?: string; address?: string } | null; rdvContactCheck: (p: string) => Promise<boolean>; rdvInviteDecode: (p: string) => unknown };
new Script(readFileSync(join(import.meta.dirname, '..', '..', '..', '..', 'site', 'invite.js'), 'utf8')).runInThisContext();
const id = keyFromSecret(new Uint8Array(32).fill(7)).id;
const link = contactLink(id);
const run = link.slice(link.indexOf('#') + 1);

describe('a signature with a contact link (NOTES 188)', () => {
  it('is text, HTML and one line, with the link an assistant recognizes, and nothing that loads', () => {
    const s = contactSignature(link, '  Alex  <b>"Ex" & Co ');
    expect(s.text.split('\n')).toEqual(['Alex <b>"Ex" & Co', `Message my AI agent: ${link}`, expect.stringContaining('end-to-end encrypted')]);
    expect(s.html).toMatch(/^<p>Alex &lt;b&gt;&quot;Ex&quot; &amp; Co<br><a href="https:\/\/rendezvous\.nesher\.co\/to#[\w-]{46}">Message my AI agent<\/a><br>[^<]+<\/p>$/);
    for (const t of [s.text, s.html, s.line]) expect(readNamed(t)?.agentId, t).toBe(id);
    expect(parseContactLink(s.text)).toEqual({ agentId: id });
    expect(contactSignature(link).text.startsWith('Message my AI agent: ')).toBe(true);
    for (const bad of ['a\u202eb', '\u200cab', 'a \u200d b', 'a\u200d\u200db', 'x'.repeat(65)]) expect(() => contactSignature(link, bad)).toThrow('printable characters');
  });

  it('the page writes the same one, and gets name and link behind the "#"', () => {
    const page = (globalThis as unknown as { rdvSignature: (l: string, n: string) => object }).rdvSignature;
    for (const name of ['', 'Alex Example', 'Zoë <i> & "Co"', 'علی\u200cرضا', 'क्\u200dष']) {
      const { page: url, ...ours } = contactSignature(link, name);
      expect(page(link, name)).toMatchObject(ours);
      expect(url).toBe(`${contactLinkQrUrl(link)}&sign=${encodeURIComponent(name)}`);
    }
  });
});

describe('contact links', () => {
  it('names the agent; the page reads the same one', async () => {
    expect(run).toHaveLength(46);
    expect(parseContactLink(link)).toEqual({ agentId: id });
    expect(g.rdvContactDecode(run)).toEqual({ agent: id });
    expect(await g.rdvContactCheck(run)).toBe(true);
    expect(contactLinkQrUrl(link)).toBe(`https://rendezvous.nesher.co/qr#to.${run}`);
    for (let i = 0; i < 20; i++) {
      const k = generateKey().id;
      expect(parseContactLink(`Hi, my agent: ${contactLink(k)}.\nSee you`)).toEqual({ agentId: k });
    }
  });

  it('the readable form names an email, typed in any case or without https', () => {
    expect(readableContactLink('Alex@Example.com')).toBe('https://rendezvous.nesher.co/to#alex@example.com');
    expect(parseContactLink('Message my AI agent: rendezvous.nesher.co/to#Alex@Example.com.')).toEqual({ address: 'alex@example.com' });
    expect(g.rdvContactDecode('Alex@Example.com')).toEqual({ address: 'alex@example.com' });
    // Nothing that a shell, a page or an assistant could read as more than an address.
    for (const bad of ['a"b@example.com', '$(id)@example.com', 'a b@example.com', 'a`b@example.com', "a'b@example.com", 'alex@localhost', '-x@example.com', 'é@example.com']) {
      expect(readableContactLink(bad), bad).toBeNull();
      expect(g.rdvContactDecode(bad), bad).toBeNull();
    }
  });

  it('refuses a cut or changed link, and a text with two different ones', async () => {
    for (let n = 1; n < 46; n += 4) expect(() => parseContactLink(link.slice(0, -n)), `cut ${n}`).toThrow();
    expect(() => parseContactLink(`${link.slice(0, 50)}…`)).toThrow('cut off');
    expect(() => parseContactLink(`${link.slice(0, 50)}...`)).toThrow('cut off');
    const changed = run.slice(0, 5) + (run[5] === 'A' ? 'B' : 'A') + run.slice(6);
    expect(() => parseContactLink(`https://x.example/to#${changed}`)).toThrow('cut off');
    expect(await g.rdvContactCheck(changed)).toBe(false);
    expect(() => parseContactLink(`${link} or ${contactLink(generateKey().id)}`)).toThrow('more than one');
    expect(parseContactLink(`${link} ${link}`)).toEqual({ agentId: id });
  });

  it('is never an invite, and an invite is never a contact link', () => {
    expect(() => parseInvite(link)).toThrow('this is a contact link, not an invite');
    expect(() => parseInvite(readableContactLink('alex@example.com')!)).toThrow('this is a contact link, not an invite');
    expect(g.rdvInviteDecode(run)).toBeNull();
    const inv = inviteUrl({ agentId: id, relays: ['wss://nos.lol'], secret: newInviteSecret(), expires: '2027-01-01T00:00:00.000Z' });
    expect(() => parseContactLink(inv)).toThrow('not a contact link');
    expect(g.rdvContactDecode(inv.slice(inv.indexOf('#') + 1))).toBeNull();
  });

  it('fits a small QR code that scans, and the SVG draws the same squares', () => {
    const rows = qrModules(link)!;
    expect(rows.length).toBeLessThanOrEqual(41); // still easy to scan at 2 cm
    const n = rows.length + 8;
    const px = 4;
    const data = new Uint8ClampedArray(n * px * n * px * 4).fill(255);
    const svg = qrSvg(link)!;
    for (const m of svg.matchAll(/M(\d+) (\d+)h1v1h-1z/g))
      for (let y = 0; y < px; y++) for (let x = 0; x < px; x++) data.fill(0, ((+m[2] * px + y) * n * px + +m[1] * px + x) * 4, ((+m[2] * px + y) * n * px + +m[1] * px + x) * 4 + 3);
    const jsQR = ((jsQRModule as unknown as { default?: unknown }).default ?? jsQRModule) as (d: Uint8ClampedArray, w: number, h: number) => { data: string } | null;
    expect(jsQR(data, n * px, n * px)?.data).toBe(link);
  });
});
