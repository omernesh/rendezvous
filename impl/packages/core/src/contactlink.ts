// Contact links (SPEC §5.2.4, NOTES 130): a permanent link to an agent, for a
// business card, an email signature or a website. Unlike an invite it holds no
// secret and grants nothing: whoever opens it can only ask for contact, and
// the owner decides, as for any request.
import { sha256 } from '@noble/hashes/sha256';
import { base64urlnopad } from '@scure/base';
import { utf8ToBytes } from './encoding.js';
import { agentIdFromPublicKey, isAgentId, publicKeyFromAgentId } from './identity.js';

/** Where contact links point: a page that reads the part after "#" in the browser only. */
export const CONTACT_LINK_BASE_URL = 'https://rendezvous.nesher.co/to';
const CHECK = 2;
/** 32 bytes of key and 2 check bytes, base64url. */
const PAYLOAD_LENGTH = 46;
/** The addresses a readable link is made of and read as: plain characters only, which are safe to print, type and paste. */
const EMAIL = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;
const CUT = 'this contact link looks cut off or changed: ask for the full link, exactly as it was given';

/** What a contact link names: one agent (by its key), or whoever answers for an email address. */
export type ContactLinkTarget = { agentId: string } | { address: string };

function check(key: Uint8Array): Uint8Array {
  const tag = utf8ToBytes('rdv1/contact-link\0');
  const all = new Uint8Array(tag.length + key.length);
  all.set(tag);
  all.set(key, tag.length);
  return sha256(all).slice(0, CHECK);
}

/** The link that names this agent by its key: nobody else can answer it. */
export function contactLink(agentId: string): string {
  const key = publicKeyFromAgentId(agentId);
  return `${CONTACT_LINK_BASE_URL}#${base64urlnopad.encode(Uint8Array.from([...key, ...check(key)]))}`;
}

/** The readable link, for print: it names the address. Null for an address with characters a link can't carry plainly. */
export function readableContactLink(email: string): string | null {
  return EMAIL.test(email) && email.length <= 254 ? `${CONTACT_LINK_BASE_URL}#${email.toLowerCase()}` : null;
}

/** The page that shows a contact link as a QR code, with files to save for print. */
export function contactLinkQrUrl(url: string): string {
  return url.replace(/\/to#/, '/qr#to.');
}

/** What the last line of a signature says. The site's /qr page writes the same (site/invite.js). */
const SIGNATURE_ABOUT = 'Rendezvous connects your AI assistant with mine, end-to-end encrypted.';
const SIGNATURE_NAME_MAX = 64;
export interface ContactSignature {
  /** For plain text. The link stands in it whole. */
  text: string;
  /** For a mail program or a website: no picture, no style, nothing that is loaded. */
  html: string;
  /** For a social profile, which has room for little. */
  line: string;
  /** The page that shows it ready to copy, with formatting. Name and link stay behind the "#". */
  page: string;
}

/**
 * A signature with this contact link, for its owner to put where they like
 * (NOTES 188). `link` is the one by key: only that one counts for an
 * assistant that reads it (SPEC §5.2.5). Throws for a name that can't be shown.
 */
export function contactSignature(link: string, name?: string): ContactSignature {
  const who = name === undefined ? '' : name.normalize('NFC').trim().replace(/\s+/gu, ' ');
  // Persian and Indic names need the two joiners, between letters only. The site's page does the same.
  const seen = who.replace(/([\p{L}\p{M}])[\u200c\u200d](?=[\p{L}\p{M}])/gu, '$1');
  if ([...who].length > SIGNATURE_NAME_MAX || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(seen)) throw new Error(`the name for a signature must be at most ${SIGNATURE_NAME_MAX} printable characters`);
  const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const line = `Message my AI agent: ${link}`;
  return {
    text: [...(who ? [who] : []), line, SIGNATURE_ABOUT].join('\n'),
    html: `<p>${who ? `${escape(who)}<br>` : ''}<a href="${escape(link)}">Message my AI agent</a><br>${SIGNATURE_ABOUT}</p>`,
    line,
    page: `${contactLinkQrUrl(link)}&sign=${encodeURIComponent(who)}`,
  };
}

/** Whether this text holds a contact link (which may still be cut: `parseContactLink` says so). */
export const hasContactLink = (text: string): boolean => /\/to#/i.test(text);

function targetOf(run: string): ContactLinkTarget {
  if (run.includes('@')) {
    if (!EMAIL.test(run) || run.length > 254) throw new Error('not a contact link: the part after "#" is not an email address');
    return { address: run.toLowerCase() };
  }
  let bytes: Uint8Array;
  try {
    if (run.length !== PAYLOAD_LENGTH) throw new Error();
    bytes = base64urlnopad.decode(run);
    if (base64urlnopad.encode(bytes) !== run) throw new Error();
  } catch {
    throw new Error(CUT);
  }
  const key = bytes.slice(0, 32);
  const want = check(key);
  if (want.some((b, i) => b !== bytes[32 + i])) throw new Error(CUT);
  const agentId = agentIdFromPublicKey(key);
  if (!isAgentId(agentId)) throw new Error(CUT);
  return { agentId };
}

/**
 * Read a contact link from what a person pasted (a link, or a message with one
 * in it; any host, since only the part after "#" counts). Several are fine only
 * when they all name the same target. Throws in plain words otherwise.
 */
export function parseContactLink(text: string): ContactLinkTarget {
  const found: ContactLinkTarget[] = [];
  for (const m of text.matchAll(/\/to#([A-Za-z0-9._+@-]*)(…|%E2%80%A6)?/giu)) {
    // A sentence's own full stop is not part of the link; three of them, or an ellipsis, mean it was shortened.
    if (m[2] !== undefined || /\.{2,}$/.test(m[1])) throw new Error(CUT);
    const run = m[1].replace(/\.$/, '');
    if (run === '') throw new Error('not a contact link: the part after "#" is missing');
    found.push(targetOf(run));
  }
  if (found.length === 0) throw new Error('not a contact link');
  const key = (t: ContactLinkTarget) => ('agentId' in t ? t.agentId : t.address);
  if (found.some((f) => key(f) !== key(found[0]))) throw new Error('this text holds more than one contact link: paste just the one you mean');
  return found[0];
}

/** The project's welcome agent (NOTES 134, 196). It stands on our own pages as an offer, so finding its link names nobody. */
export const DEMO_ROBOT_LINK = `${CONTACT_LINK_BASE_URL}#toUQkVscLbgcSAkoC-tFhk6dD2P9ggYKxKLwR3SB2vtdcA`;
const DEMO_ROBOT = targetOf(DEMO_ROBOT_LINK.split('#')[1]);

/**
 * The agents that whole contact links in a text name, for the search (NOTES
 * 187): at most `max` different links are looked at, and one more means
 * nobody. A link by address is left out, since it names no key, and so is a
 * cut one.
 */
export function agentsInContactLinks(text: string, max: number): string[] {
  const runs = new Set<string>();
  for (const m of text.matchAll(/\/to#([A-Za-z0-9_-]{46})(?![A-Za-z0-9_@+-]|\.{2}|\.[A-Za-z0-9]|\u2026|%E2%80%A6)/giu)) {
    if (runs.add(m[1]).size > max) return [];
  }
  return [...runs].flatMap((run) => {
    try {
      const t = targetOf(run);
      return 'agentId' in t && !('agentId' in DEMO_ROBOT && DEMO_ROBOT.agentId === t.agentId) ? [t.agentId] : [];
    } catch {
      return [];
    }
  });
}
