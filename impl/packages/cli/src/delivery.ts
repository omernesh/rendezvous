// Delivery receipts in the hosts (issue #104, NOTES 98).
//
// The hosts build an Agent per inbound item, so no agent lives long enough to
// keep a timer. The home's inbound consumer (`rdv listen` or `rdv-mcp`)
// instead reads the saved state for the next due receipt or resend
// (`nextDeliveryDue`) and runs an empty item then: `handleInbound` ends every
// item with `deliveryTick`. A relay that comes back runs a reconnect item
// (`FeedTransport.feedReconnect`), which republishes what is unconfirmed.
import { type Agent, type AgentEvents, type DeliveryNews, type DeliveryResent, type DeliveryUnconfirmed, fingerprint, LOST_KINDS, type LostKind, type MessageExpired, nextDeliveryDue, nextEarlyDue, nextGoneDue, nextHeldDue, type Payload, RECEIPT_TIMING, type ReceiptTiming, SendHeldError, type SendLimit } from '@rendezvous/core';
import type { Home } from './home.js';
import { clean } from './output.js';
import { nextWaitingDue } from './waiting.js';

/**
 * `RDV_ACK_DELAY_MS` and `RDV_RECEIPT_RETRY_MS` shorten the receipt timing
 * (tests); anything that is not a positive number is ignored. The minimum
 * interval between two acks follows the delay.
 */
export function receiptTiming(env: NodeJS.ProcessEnv = process.env): ReceiptTiming {
  const num = (v: string | undefined) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const delay = num(env.RDV_ACK_DELAY_MS);
  const retry = num(env.RDV_RECEIPT_RETRY_MS);
  return {
    ...RECEIPT_TIMING,
    ...(delay ? { ackDelayMs: delay, ackMinIntervalMs: delay * 2, ackJitterMs: 0 } : {}),
    ...(retry ? { retryAfterMs: retry } : {}),
  };
}

/**
 * For the echo check (NOTES 98): whether `from` is one of the home's contacts,
 * from the saved state (the transport asks at most about once a second per
 * relay). Unreadable state counts as no, which only makes an echo go out.
 */
export function contactFilter(home: Home): (from: string) => boolean {
  return (from) => {
    try {
      return Object.hasOwn(home.readAgentState().book.contacts ?? {}, from);
    } catch {
      return false;
    }
  };
}

/** The owner turned receipts off (config.json `"receipts": false`). An unreadable config leaves them on. */
export function receiptsOff(home: Home): boolean {
  try {
    return home.readConfig().receipts === false;
  } catch {
    return false;
  }
}

/**
 * Arms one timer for the next due receipt or resend in the saved state. The
 * consumer calls `check()` after each item it handled and on its sweep (a
 * one-shot `rdv send` from a terminal changes the state behind its back).
 */
export class DeliveryClock {
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(
    private readonly home: Home,
    private readonly fire: () => void,
    private readonly timing: ReceiptTiming = receiptTiming(),
  ) {}

  check(): void {
    if (this.stopped) return;
    let due: number | null;
    try {
      const state = this.home.readAgentState();
      const dues = [nextDeliveryDue(state.delivery, this.timing), nextGoneDue(state.channels), nextWaitingDue(this.home), nextHeldDue(state), nextEarlyDue(state)].filter((x) => x !== null);
      due = dues.length ? Math.min(...dues) : null;
    } catch {
      return; // mid-write: the next check looks again
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (due === null) return;
    // Never sooner than 250 ms: the tick moves every due time past now, this only keeps a slow disk from spinning us.
    const wait = Math.min(Math.max(250, due - Date.now()), 2 ** 31 - 1);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.fire();
    }, wait);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

const who = (peer: string, label?: string) => `${label ? clean(label) : clean(peer)} (${clean(fingerprint(peer))})`;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

export function resentView(r: DeliveryResent, label?: string) {
  return { event: 'delivery-resent', peer: r.peer, label, seqs: r.seqs, reason: r.reason };
}

/** Only a reconnect's resend is worth a line; the backoff's are routine. */
export function resentText(r: DeliveryResent, label?: string): string | undefined {
  if (r.reason !== 'reconnect') return undefined;
  return `relay back: resent ${plural(r.seqs.length, 'message')} that ${who(r.peer, label)} had not confirmed yet`;
}

export function unconfirmedView(u: DeliveryUnconfirmed, label?: string) {
  return { event: 'delivery-unconfirmed', peer: u.peer, label, seqs: u.seqs, since: u.since, ...(u.unsent ? { unsent: u.unsent } : {}), ...(u.stopped ? { stopped: true } : {}) };
}

export function unconfirmedText(u: DeliveryUnconfirmed, label?: string): string {
  if (u.stopped) return `still not confirmed: ${plural(u.seqs.length, 'message')} to ${who(u.peer, label)} (first sent ${clean(u.since)}). Your agent does not send ${u.seqs.length === 1 ? 'it' : 'them'} again by itself any more. ${lostNext('message', true)}`;
  return (
    `not confirmed delivered: ${plural(u.seqs.length, 'message')} to ${who(u.peer, label)} (first sent ${clean(u.since)}), after every retry. ` +
    (u.unsent
      ? `${u.unsent === u.seqs.length ? 'No relay could be reached, so it has' : `No relay could be reached for ${u.unsent} of them, so they have`} not left this computer yet: it leaves once one can be reached, while rdv listen runs.`
      : 'Their agent may be offline: your agent sends it again every day for 30 days, and tells you when it arrives. Stop that: rdv kept drop <agent-id>')
  );
}

export function confirmedView(c: DeliveryNews, label?: string) {
  return { event: 'delivery-confirmed', peer: c.peer, label, seqs: c.seqs };
}

export function confirmedText(c: DeliveryNews, label?: string): string {
  return `delivered after all: ${who(c.peer, label)} confirmed ${plural(c.seqs.length, 'message')} reported as not confirmed`;
}

/** One and many, in the human's words. */
const LOST_WORDS: Record<LostKind, [string, string]> = {
  message: ['message', 'messages'],
  task: ['task or meeting message', 'task or meeting messages'],
  file: ['file transfer message', 'file transfer messages'],
  'contact-request': ['contact request', 'contact requests'],
  'group-invite': ['group invite', 'group invites'],
  'group-message': ['group message', 'group messages'],
  'group-change': ['notice about a group (a member or a change)', 'notices about a group (members or changes)'],
};

export function lostWords(what: unknown, n: number): string {
  const w = LOST_WORDS[(LOST_KINDS as readonly unknown[]).includes(what) ? (what as LostKind) : 'message'];
  // Never seen (a gap that was given up): some of them may have been the agents' own housekeeping.
  return `${what === null ? 'up to ' : ''}${n} ${w[n === 1 ? 0 : 1]}`;
}

/** What helps, for the one who lost it (`mine`: we sent it). Only a group's task board is asked for again by itself (SPEC §7.8.6). */
export function lostNext(what: unknown, mine: boolean): string {
  if (what === 'group-message') return `If it was about a task on the group's board, it comes again by itself; otherwise ${mine ? 'send it again if it still matters' : 'ask them to send it again'}.`;
  if (what === 'group-change') return "If the group now looks different to the two of you, ask the group's admin.";
  if (what === 'contact-request' || what === 'group-invite') return mine ? 'Ask again if you still want to.' : 'Ask them to try again.';
  return mine ? 'Send it again if it still matters.' : 'Ask them to send it again.';
}

export function neverArrivedView(x: AgentEvents['delivery-expired'][0], label?: string) {
  return { event: 'delivery-expired', peer: x.peer, label, seqs: x.seqs, what: x.what };
}

export function neverArrivedText(x: AgentEvents['delivery-expired'][0], label?: string): string {
  return `never arrived: ${lostWords(x.what, x.seqs.length)} to ${who(x.peer, label)} expired before their agent was back. ${lostNext(x.what, true)}`;
}

/** Our messages come close to the most a contact allows (issue #225, NOTES 156): for events.jsonl and `rdv listen --json`. */
export function sendLimitView(l: SendLimit, label?: string) {
  return { event: 'send-limit', peer: l.peer, label, sent: l.sent, allowed: l.allowed, per: l.per, assumed: l.assumed, frees_at: l.frees_at };
}

/** How much of the limit is used, and what that means now: some left, none left, or already over. For every place that tells it. */
export function sendLimitWords(l: { sent: number; allowed: number; per: unknown; assumed?: unknown }): { used: string; means: string } {
  const per = l.per === 'minute' ? 'a minute' : l.per === 'hour' ? 'an hour' : 'a day';
  const about = l.assumed === true ? 'about ' : '';
  const left = l.allowed - l.sent;
  return {
    used: `${l.sent} of ${about}${l.allowed} messages ${per}`,
    means: left > 0 ? `${about}${left} left; going over ends the contact` : left === 0 ? 'none left; one more ends the contact' : 'over the limit, which ends the contact',
  };
}

export function sendLimitText(l: SendLimit, label?: string): string {
  const w = sendLimitWords(l);
  const next = l.sent === l.allowed ? ` The next one is free at ${localTime(l.frees_at)}.` : l.sent > l.allowed ? ' If they no longer answer, connect again.' : '';
  return `message limit: ${w.used} to ${who(l.peer, label)}, ${w.means}.${next}`;
}

/** A message waits, since one more now would end the contact (NOTES 158). */
export function sendHeldView(l: SendLimit & { held: number }, label?: string) {
  return { ...sendLimitView(l, label), event: 'send-held', held: l.held };
}

const localTime = (iso: string): string => {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

export function sendHeldText(l: SendLimit & { held: number }, label?: string): string {
  return (
    `not sent yet: one more message now would end the contact with ${who(l.peer, label)} (${sendLimitWords(l).used}). ${l.held === 1 ? 'It waits' : `${l.held} messages wait`} and ${l.held === 1 ? 'leaves' : 'leave'} by ${l.held === 1 ? 'itself' : 'themselves'} from ${localTime(l.frees_at)} on.\n` +
    `  to send now, even if the contact ends: rdv kept send ${clean(l.peer)}`
  );
}

export function heldSentView(x: AgentEvents['held-sent'][0], label?: string) {
  return { event: 'held-sent', peer: x.peer, label, messages: x.messages };
}

export function heldSentText(x: AgentEvents['held-sent'][0], label?: string): string {
  return `sent ${plural(x.messages, 'message')} to ${who(x.peer, label)} that waited for the message limit`;
}

export function heldDroppedView(x: AgentEvents['held-dropped'][0], label?: string) {
  return { event: 'held-dropped', peer: x.peer, label, messages: x.messages, reason: x.reason };
}

/** Why what waited never leaves. */
export const heldDroppedWhy = (reason: unknown): string =>
  reason === 'expired' ? 'it waited more than 30 days' : reason === 'refused' ? 'they do not accept messages from you now' : 'they are not a contact any more';

export function heldDroppedText(x: AgentEvents['held-dropped'][0], label?: string): string {
  return `dropped ${plural(x.messages, 'message')} to ${who(x.peer, label)} that waited for the message limit: ${heldDroppedWhy(x.reason)}`;
}

/** Hold back what would end a contact, unless the owner said "never ask me again". For every agent built from a home. */
export function holdPolicy(home: Home, agent: Agent): void {
  agent.holdOverLimit = home.readOwner(agent.key.secretKey).end_contacts !== true;
}

/** An engine's message: sent, or waiting (false): for the limit (`send-held` told it), or behind one that no relay took. Anything else throws. */
export async function sendOrHold(agent: Agent, to: string, payload: Payload): Promise<boolean> {
  try {
    await agent.sendGated(to, payload);
    return true;
  } catch (err) {
    if (err instanceof SendHeldError) return false;
    throw err;
  }
}

/** Set the owner's choice, and collect what an agent says about limits while it sends, as events for the shared log. */
export function collectSendLimits(home: Home, agent: Agent): Array<{ event: string } & Record<string, unknown>> {
  holdPolicy(home, agent);
  const found: Array<{ event: string } & Record<string, unknown>> = [];
  const label = (peer: string) => agent.book.state.contacts[peer]?.label;
  agent.on('send-limit', (l) => found.push(sendLimitView(l, label(l.peer))));
  agent.on('send-held', (l) => found.push(sendHeldView(l, label(l.peer))));
  agent.on('held-sent', (x) => found.push(heldSentView(x, label(x.peer))));
  agent.on('held-dropped', (x) => found.push(heldDroppedView(x, label(x.peer))));
  return found;
}

export function messageExpiredView(x: MessageExpired, label?: string) {
  return { event: 'message-expired', peer: x.peer, label, messages: x.messages, what: x.what, sent: x.sent };
}

export function messageExpiredText(x: MessageExpired, label?: string): string {
  return `lost: ${lostWords(x.what, x.messages)} from ${who(x.peer, label)}${x.sent ? ` (sent ${clean(x.sent)})` : ''} came too late to be used. ${lostNext(x.what, false)}`;
}
