// The owner's table of chat codes (SPEC §5.2.5, NOTES 180): which chat each
// code in our marks stands for. Local only. A request that brings a code back
// says "from your chat with …" on the approval form: context for the human,
// never a reason to approve, name or rank anything.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isChatCode, newChatCode, type PendingRequest } from '@rendezvous/core';
import { writeAtomic } from './fsutil.js';
import type { Home } from './home.js';
import { clean } from './output.js';

export interface MarkedChat {
  /** The app, as the owner knows it ("WhatsApp"). */
  app: string;
  /** What the app calls the chat. Often a name the other person chose: always shown quoted. */
  name: string;
  created: string;
}

/** The oldest go first beyond this; their codes then mean nothing. */
export const MARKED_CHATS_MAX = 5000;
const NAME_MAX = 80;
const APP_RE = /^[A-Za-z][A-Za-z0-9 ]{0,19}$/;

const pathOf = (home: Home) => join(home.dir, 'marks.json');

const isChat = (c: unknown): c is MarkedChat => {
  const x = c as MarkedChat;
  return typeof x === 'object' && x !== null && typeof x.app === 'string' && APP_RE.test(x.app) && typeof x.name === 'string' && typeof x.created === 'string';
};

/** The table. A missing or damaged file is an empty one: it may never stand in the way of an approval form. */
export function readMarkedChats(home: Home): Record<string, MarkedChat> {
  const out: Record<string, MarkedChat> = {};
  if (!existsSync(pathOf(home))) return out;
  try {
    const s = JSON.parse(readFileSync(pathOf(home), 'utf8'));
    for (const [code, c] of Object.entries(s?.v === 1 && s.chats ? s.chats : {})) if (isChatCode(code) && isChat(c)) out[code] = c;
  } catch {
    // damaged
  }
  return out;
}

/** A new code for this chat, remembered. Call it inside `home.locked`. */
export function rememberChat(home: Home, app: string, name: string, now = new Date()): string {
  if (!APP_RE.test(app)) throw new Error('not an app name');
  const chats = Object.entries(readMarkedChats(home));
  let code = newChatCode();
  while (chats.some(([c]) => c === code)) code = newChatCode();
  chats.push([code, { app, name: [...clean(name).trim()].slice(0, NAME_MAX).join(''), created: now.toISOString() }]);
  chats.sort((a, b) => a[1].created.localeCompare(b[1].created));
  writeAtomic(pathOf(home), JSON.stringify({ v: 1, chats: Object.fromEntries(chats.slice(-MARKED_CHATS_MAX)) }, null, 2) + '\n', 0o600);
  return code;
}

/** Forget every code: requests from old marks then come without a chat. */
export const forgetChats = (home: Home): void => rmSync(pathOf(home), { force: true });

/** The line for the human who decides about this request, or null. An unknown or malformed code is not mentioned. */
export function chatLine(home: Home, p: PendingRequest): string | null {
  // Only from an envelope to us: what comes on a public topic never carries a code.
  if (p.direct !== true || !isChatCode(p.request.chat)) return null;
  const chat = readMarkedChats(home)[p.request.chat];
  if (!chat) return null;
  return `This request says it comes from your ${chat.app} chat with ${JSON.stringify(clean(chat.name))}. Anyone who got that message could say so.`;
}
