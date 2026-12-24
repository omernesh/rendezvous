// Messages kept for someone who has not answered our contact request yet
// (issue #210, NOTES 144). A new user who accepts an invite wants to write at
// once, while the inviter's computer may be off for hours: `rdv send` and
// `rdv_send` keep the message in `waiting.json` in the home (mode 600), and
// it leaves when that agent becomes a contact.
//
// Only for an agent we asked ourselves, named by its agent ID: a name in an
// invite link is the inviter's own claim and never picks a recipient. Nothing
// leaves before the other human's yes, and the owner can drop what is kept.
import { randomBytes } from 'node:crypto';
import { type Agent, type ContactBookState, type DeliveryState, type Envelope, fingerprint, type Payload } from '@rendezvous/core';
import { CliError, type Home } from './home.js';
import { clean } from './output.js';

export interface WaitingMessage {
  id: string;
  payload: Payload;
  kept: string;
}

/** By agent ID, oldest first. */
export type WaitingMessages = Record<string, WaitingMessage[]>;

/** Enough to say hello and why; more belongs in the conversation, once there is one. */
export const WAITING_PER_PEER = 5;
export const WAITING_PEERS = 20;
/** As long as the longest invite: a message that leaves much later would surprise the one who wrote it. */
export const WAITING_MS = 30 * 24 * 3600_000;
const WAITING_BYTES = 8 * 1024;

const days = `${WAITING_MS / (24 * 3600_000)} days`;

/** Did we ask `peer` for contact, by its agent ID, with no answer so far? */
export function awaitsAnswer(agent: Agent, peer: string): boolean {
  return !agent.book.contact(peer) && !agent.book.isBlocked(peer) && agent.book.outstandingTargets().has(peer);
}

/** Keep `payload` for `peer`. Call under the home lock, after awaitsAnswer. */
export function keepMessage(home: Home, peer: string, payload: Payload, now = new Date()): number {
  const all = home.readWaiting();
  const list = all[peer] ?? [];
  if (Buffer.byteLength(JSON.stringify(payload)) > WAITING_BYTES) throw new CliError(`too long to keep until they answer (at most ${WAITING_BYTES / 1024} KB); send it once you are connected`);
  if (list.length >= WAITING_PER_PEER) throw new CliError(`${WAITING_PER_PEER} messages are kept for this agent already, the most until it answers`);
  if (!list.length && Object.keys(all).length >= WAITING_PEERS) throw new CliError(`messages are kept for ${WAITING_PEERS} agents already, the most until one of them answers`);
  all[peer] = [...list, { id: randomBytes(8).toString('hex'), payload, kept: now.toISOString() }];
  home.writeWaiting(all);
  return all[peer].length;
}

/** Drop what is kept for `peer`; how many it was. Call under the home lock. */
export function dropWaiting(home: Home, peer: string): number {
  const all = home.readWaiting();
  const n = Object.hasOwn(all, peer) ? all[peer].length : 0;
  if (n) {
    delete all[peer];
    home.writeWaiting(all);
  }
  return n;
}

export interface WaitingResult {
  event: 'kept-sent' | 'kept-dropped';
  peer: string;
  label?: string;
  messages: number;
  /** Dropped: too old, or the relays or the contact's grant refused it. */
  reason?: 'expired' | 'failed';
}

/**
 * Send what was kept for everyone who is a contact now, in order, and drop
 * what is too old. Call under the home lock. Each message leaves the file
 * right after its envelope is saved and before it is published: a crash
 * between the two writes sends it again rather than losing it.
 */
export async function sendWaiting(home: Home, agent: Agent, now = new Date()): Promise<WaitingResult[]> {
  const all = home.readWaiting();
  const out: WaitingResult[] = [];
  const remove = (peer: string, id: string) => {
    const w = home.readWaiting();
    const rest = (w[peer] ?? []).filter((m) => m.id !== id);
    if (rest.length) w[peer] = rest;
    else delete w[peer];
    home.writeWaiting(w);
  };
  for (const [peer, list] of Object.entries(all)) {
    const label = agent.book.state.contacts[peer]?.label;
    const count = { sent: 0, expired: 0, failed: 0 };
    for (const m of list) {
      if (Date.parse(m.kept) + WAITING_MS < now.getTime()) {
        remove(peer, m.id);
        count.expired++;
        continue;
      }
      if (!agent.book.contact(peer, now)) continue;
      const save = agent.beforeSend;
      let env: Envelope | undefined;
      const seen = (to: string, _p: Payload, e: Envelope) => void (to === peer && (env = e));
      agent.on('sent', seen);
      agent.beforeSend = async (a) => {
        await save?.(a);
        remove(peer, m.id);
      };
      try {
        await agent.send(peer, m.payload);
        count.sent++;
      } catch {
        remove(peer, m.id);
        // Saved and tracked: it is sent again on its own until the contact confirms it, like any message.
        const state: DeliveryState | undefined = env && agent.deliveryOf(peer, (env as Envelope).seq);
        count[state === 'pending' ? 'sent' : 'failed']++;
      } finally {
        agent.beforeSend = save;
        agent.off('sent', seen);
      }
    }
    const of = { peer, ...(label ? { label } : {}) };
    if (count.sent) out.push({ event: 'kept-sent', ...of, messages: count.sent });
    if (count.expired) out.push({ event: 'kept-dropped', ...of, messages: count.expired, reason: 'expired' });
    if (count.failed) out.push({ event: 'kept-dropped', ...of, messages: count.failed, reason: 'failed' });
  }
  return out;
}

export function waitingText(r: WaitingResult): string {
  const who = `${r.label ? clean(r.label) : clean(r.peer)} (${clean(fingerprint(r.peer))})`;
  const n = `${r.messages} message${r.messages === 1 ? '' : 's'}`;
  if (r.event === 'kept-sent') return `sent ${n} you wrote to ${who} before they answered`;
  return r.reason === 'expired' ? `dropped ${n} kept for ${who}: no answer in ${days}` : `could not send ${n} kept for ${who}; write again`;
}

/** Who has not answered our request yet, newest first, with how many messages are kept for them. */
export function unanswered(home: Home, book: ContactBookState, max = 10): Array<{ peer: string; asked: string; kept: number }> {
  const kept = home.readWaiting();
  const last = new Map<string, string>();
  for (const o of Object.values(book.outstanding)) {
    if (o.to && !Object.hasOwn(book.contacts, o.to) && !book.blocked.includes(o.to) && (last.get(o.to) ?? '') < o.sent) last.set(o.to, o.sent);
  }
  return [...last]
    .sort((a, b) => b[1].localeCompare(a[1]))
    .slice(0, max)
    .map(([peer, asked]) => ({ peer, asked, kept: kept[peer]?.length ?? 0 }));
}
