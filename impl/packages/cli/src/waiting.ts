// Messages kept for someone who has not answered our contact request yet
// (issue #210, NOTES 144). A new user who accepts an invite wants to write at
// once, while the inviter's computer may be off for hours: `rdv send` and
// `rdv_send` keep the message in `waiting.json` in the home (mode 600), and
// it leaves when that agent becomes a contact.
//
// Only for an agent we asked ourselves, named by its agent ID: a name in an
// invite link is the inviter's own claim and never picks a recipient. Nothing
// leaves before the other human's yes, and the owner can list and drop what
// is kept (`rdv kept`). It ends with the contact: revoke and block drop it.
import { randomBytes } from 'node:crypto';
import { type Agent, type ContactBookState, fingerprint, type Payload, SendHeldError } from '@rendezvous/core';
import { CliError, type Home } from './home.js';
import { clean } from './output.js';

export interface WaitingMessage {
  id: string;
  payload: Payload;
  kept: string;
  /** The hash of the envelope it was sealed in, from right before that is saved: sent again as it is, so nobody gets it twice. */
  sent_as?: string;
  /** No relay took that envelope: how often, and when the next try is due. */
  tries?: number;
  retry?: string;
}

/** By agent ID, oldest first. */
export type WaitingMessages = Record<string, WaitingMessage[]>;

/** Enough to say hello and why; more belongs in the conversation, once there is one. */
export const WAITING_PER_PEER = 5;
export const WAITING_PEERS = 20;
/** As long as the longest invite: a message that leaves much later would surprise the one who wrote it. */
export const WAITING_MS = 30 * 24 * 3600_000;
const WAITING_BYTES = 8 * 1024;
const RETRY_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;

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
  /** Dropped: too old, the contact or our request ended (revoked, blocked), or the contact's grant refuses it. */
  reason?: 'expired' | 'ended' | 'refused';
}

/**
 * Send what was kept for everyone who is a contact now, in order; drop what
 * is too old, and what is kept for someone who is neither a contact nor asked
 * any more. Call under the home lock, and report every result.
 *
 * A message stays in the file until a relay took it. Before its envelope is
 * saved, the file notes that envelope's hash: after a crash or with every
 * relay down, the next try publishes the same envelope, which the receiver
 * drops if it has it already.
 */
export async function sendWaiting(home: Home, agent: Agent, now = new Date()): Promise<WaitingResult[]> {
  const out: WaitingResult[] = [];
  const change = (peer: string, id: string, f?: (m: WaitingMessage) => WaitingMessage) => {
    const w = home.readWaiting();
    const list = (w[peer] ?? []).flatMap((m) => (m.id !== id ? [m] : f ? [f(m)] : []));
    if (list.length) w[peer] = list;
    else delete w[peer];
    home.writeWaiting(w);
  };
  for (const [peer, list] of Object.entries(home.readWaiting())) {
    const label = agent.book.state.contacts[peer]?.label;
    const count = { sent: 0, expired: 0, ended: 0, refused: 0 };
    const contact = !!agent.book.contact(peer, now) && !agent.book.isBlocked(peer);
    if (!contact && !awaitsAnswer(agent, peer)) count.ended = dropWaiting(home, peer);
    else {
      for (const m of list) {
        if (Date.parse(m.kept) + WAITING_MS < now.getTime()) {
          change(peer, m.id);
          count.expired++;
          continue;
        }
        if (!contact) {
          // The contact ran out before a relay took it, and we asked again: a new contact gets a new envelope.
          if (m.sent_as) change(peer, m.id, ({ id, payload, kept }) => ({ id, payload, kept }));
          continue;
        }
        if (m.retry && Date.parse(m.retry) > now.getTime()) break; // in order: the ones after it wait too
        const got = await sendOne(home, agent, peer, m, change, now);
        if (got === 'held') break;
        if (got !== 'limit') count[got]++; // it waits with the agent now, for the contact's limit (NOTES 158)
        change(peer, m.id);
      }
    }
    const of = { peer, ...(label ? { label } : {}) };
    if (count.sent) out.push({ event: 'kept-sent', ...of, messages: count.sent });
    for (const reason of ['expired', 'ended', 'refused'] as const) if (count[reason]) out.push({ event: 'kept-dropped', ...of, messages: count[reason], reason });
  }
  return out;
}

async function sendOne(
  home: Home,
  agent: Agent,
  peer: string,
  m: WaitingMessage,
  change: (peer: string, id: string, f: (m: WaitingMessage) => WaitingMessage) => void,
  now: Date,
): Promise<'sent' | 'refused' | 'held' | 'limit'> {
  let as = m.sent_as;
  const save = agent.beforeSend;
  try {
    // False: a crash came before the envelope was saved, or it expired with no relay taking it. Then a new one.
    if (as && (await agent.sendAgain(peer, as, now))) return 'sent';
    as = undefined;
    agent.beforeSend = async (a) => {
      const hash = a.lastOutbound(peer);
      if (hash) {
        as = hash;
        change(peer, m.id, (x) => ({ ...x, sent_as: hash }));
      }
      await save?.(a);
    };
    await agent.send(peer, m.payload);
    return 'sent';
  } catch (err) {
    if (err instanceof SendHeldError) return 'limit';
    if (!as) return 'refused'; // never sealed: this contact's grant does not take it
    // A contact that confirms delivery: the envelope is tracked and sent again on its own, like any message.
    if (agent.toJSON().delivery?.[peer]?.pending.some((p) => p.hash === as)) return 'sent';
    const tries = (m.tries ?? 0) + 1;
    const retry = new Date(now.getTime() + Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (tries - 1))).toISOString();
    change(peer, m.id, (x) => ({ ...x, sent_as: as, tries, retry }));
    return 'held';
  } finally {
    agent.beforeSend = save;
  }
}

/** When a message no relay took is due again (ms), or null; for the consumer's clock. */
export function nextWaitingDue(home: Home): number | null {
  const at = Object.values(home.readWaiting()).flatMap(([m]) => (m?.sent_as ? [m.retry ? Date.parse(m.retry) : 0] : []));
  return at.length ? Math.min(...at) : null;
}

const messages = (n: number) => `${n} message${n === 1 ? '' : 's'}`;

export function waitingText(r: WaitingResult): string {
  const who = `${r.label ? clean(r.label) : clean(r.peer)} (${clean(fingerprint(r.peer))})`;
  if (r.event === 'kept-sent') return `sent ${messages(r.messages)} you wrote to ${who} before they answered`;
  const why = { expired: `no answer in ${days}`, ended: 'they are not a contact, and no request of yours to them is open', refused: 'they do not accept messages from you' }[r.reason!];
  return `dropped ${messages(r.messages)} kept for ${who}: ${why}`;
}

/** Everyone something is kept for, and the newest `max` others who have not answered our request yet. */
export function unanswered(home: Home, book: ContactBookState, max = 10): Array<{ peer: string; asked: string; kept: number }> {
  const kept = home.readWaiting();
  const last = new Map<string, string>();
  for (const o of Object.values(book.outstanding)) {
    if (o.to && !Object.hasOwn(book.contacts, o.to) && !book.blocked.includes(o.to) && (last.get(o.to) ?? '') < o.sent) last.set(o.to, o.sent);
  }
  let others = 0;
  return [...last]
    .sort((a, b) => b[1].localeCompare(a[1]))
    .map(([peer, asked]) => ({ peer, asked, kept: Object.hasOwn(kept, peer) ? kept[peer].length : 0 }))
    .filter((x) => x.kept > 0 || others++ < max);
}
