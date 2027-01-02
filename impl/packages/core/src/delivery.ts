// SPEC §6.4.2: delivery receipts (`rdv/ack`). The receiver tells a contact the
// highest `seq` of its chain it holds without a gap, in an envelope outside
// every chain (`seq` 0); the sender keeps what is not confirmed and
// republishes it from the outbox, with a capped backoff, and after a relay
// comes back. Pure bookkeeping here; the agent sends and receives.
import type { AddressCard } from './card.js';

/** The receipt payload: "I hold every envelope of your chain to me up to `seq`". */
export const ACK_TYPE = 'rdv/ack';

/** On a card's `capabilities`: this agent sends receipts and expects them (NOTES 98). */
export const RECEIPTS_EXTENSION = 'https://rendezvous.nesher.co/ext/receipts/v1';

/** Timing of receipts and resends. The defaults are the reference implementation's; tests shorten them. */
export interface ReceiptTiming {
  /** Quiet period after an inbound envelope before its ack goes out: acks batch. */
  ackDelayMs: number;
  /** At most one ack per contact per this, however busy the channel. */
  ackMinIntervalMs: number;
  /** Up to this much more, at random, on each ack's quiet period: its timing says less about the message's. */
  ackJitterMs: number;
  /** First republish of an unconfirmed envelope; each later one waits twice as long. */
  retryAfterMs: number;
  /** Republishes per envelope; after the last one has had its wait, it is reported as not confirmed. */
  maxRetries: number;
  /** Receipts a contact's duplicates may earn per 24 h (issue #113); fresh envelopes are acked regardless. Default `REACK_DAILY_CAP`. */
  reackPerDay?: number;
}

/**
 * Duplicate-triggered receipts per contact per 24 h (issue #113). A lost
 * receipt costs the sender at most `maxRetries` (4) republishes, each of which
 * wants one re-ack, so 48 answers a dozen lost receipts per contact per day,
 * far more than a healthy link loses. Without the cap the `retryAfterMs / 2`
 * window alone lets someone replaying a contact's old envelopes make us
 * publish 2,880 receipts a day to that contact.
 */
export const REACK_DAILY_CAP = 48;
export const REACK_DAY_MS = 24 * 60 * 60_000;

/** After the quick retries, an envelope still not confirmed goes out again this often, until it is too late (issue #293, NOTES 197): relays need not keep it for longer. */
export const AGAIN_MS = 24 * 60 * 60_000;

/** 60 s, 2, 4, 8 min, then 16 min more: reported after about 31 minutes, far inside the ttl. */
export const RECEIPT_TIMING: Readonly<ReceiptTiming> = Object.freeze({
  ackDelayMs: 2_000,
  ackMinIntervalMs: 10_000,
  ackJitterMs: 3_000,
  retryAfterMs: 60_000,
  maxRetries: 4,
  reackPerDay: REACK_DAILY_CAP,
});

/** What a lost envelope was, for the human's words (NOTES 148). */
export const LOST_KINDS = ['message', 'task', 'file', 'contact-request', 'group-invite', 'group-message', 'group-change'] as const;
export type LostKind = (typeof LOST_KINDS)[number];

/** By payload type; null for the agents' own housekeeping, whose loss changes nothing for the human. */
export function lostKind(type: string): LostKind | null {
  if (type === 'rdv/contact-request') return 'contact-request';
  if (type === 'rdv/group-invite') return 'group-invite';
  if (type === 'rdv/group-msg') return 'group-message';
  if (type.startsWith('rdv/group-')) return 'group-change';
  if (type === 'rdv/transfer') return 'file';
  if (type.startsWith('a2a/')) return 'task';
  return type.startsWith('rdv/') ? null : 'message';
}

/** An envelope of ours the peer has not confirmed yet. */
export interface PendingEnvelope {
  seq: number;
  /** Its hash: the outbox entry to republish. */
  hash: string;
  /** When it was first sent (ISO). */
  sent: string;
  /** Republishes so far (a reconnect's flush does not count). */
  tries: number;
  /** When it was last republished (ISO): the next wait counts from here. */
  last?: string;
  /** Retries spent and still no receipt: the owner was told. A late receipt still clears it. */
  unconfirmed?: true;
  /** Not sent again on its own any more: too old (the owner was told), gone from the outbox, or the owner stopped it. */
  stopped?: true;
  /** Reconnects that republished it after it was reported (at most `maxRetries`; then once per `AGAIN_MS`). */
  flushes?: number;
  /** No relay ever took it, so it waits here and nowhere else. */
  unsent?: true;
  /** Our agent's own (a card, a resend request): its loss is not news for the human. */
  internal?: true;
  /** What it was, when not a plain message. */
  what?: LostKind;
}

/** Per contact: what we wait for, and what we owe it. */
export interface PeerDelivery {
  /** The first seq tracked here: an older one (sent before receipts, or by the copy a restore replaced) is not known. */
  from?: number;
  /** Highest seq of ours the peer confirmed (every one below it too). */
  acked: number;
  /** Envelopes not confirmed yet, by seq. */
  pending: PendingEnvelope[];
  /** Since when we owe the peer an ack (ISO): it goes out after the quiet period. */
  ack_owed?: string;
  /** Our last ack to the peer: when, and the seq it carried. */
  ack_sent?: { at: string; seq: number };
  /** When a duplicate last earned another receipt: at most one per `retryAfterMs / 2` (review of #112). */
  reack_at?: string;
  /** Duplicate-triggered receipts in the current 24 h window: since when (ISO) and how many (at most `reackPerDay`, issue #113). */
  reack_day?: { since: string; n: number };
  /**
   * The peer's receipts dated (`created`, its clock) at or before this are
   * replays from before it restored or before this contact began, and are
   * ignored (review of #112): such a receipt would vouch for envelopes the
   * peer, as it is now, never got. Never lower than our own receipt of the
   * stamp it came from minus `MAX_CLOCK_SKEW_MS`, so a contact whose clock is
   * far behind cannot lower it (issue #113).
   */
  ack_floor?: string;
  /** When a reconnect last republished to this peer (one per `retryAfterMs`). */
  flushed_at?: string;
  /** Envelopes of ours that expired before the peer got them, newest last (at most 64). A receipt covers their place in the chain, not their content (NOTES 147). */
  lost?: number[];
  /** Envelopes of the peer's that came too late: it is told before the receipt that covers them (NOTES 147). */
  lost_owed?: number[];
}

/**
 * Timing a caller set, made safe: any field that is not a finite number of
 * the right range falls back to the default, so a partial or bad timing can
 * neither throw nor make a host spin.
 */
export function receiptTimingOf(t: Partial<ReceiptTiming> | undefined): ReceiptTiming {
  const pick = (v: unknown, def: number, min: number) => (typeof v === 'number' && Number.isFinite(v) && v >= min ? v : def);
  return {
    ackDelayMs: pick(t?.ackDelayMs, RECEIPT_TIMING.ackDelayMs, 0),
    ackMinIntervalMs: pick(t?.ackMinIntervalMs, RECEIPT_TIMING.ackMinIntervalMs, 0),
    ackJitterMs: pick(t?.ackJitterMs, RECEIPT_TIMING.ackJitterMs, 0),
    retryAfterMs: pick(t?.retryAfterMs, RECEIPT_TIMING.retryAfterMs, 1),
    maxRetries: Math.floor(pick(t?.maxRetries, RECEIPT_TIMING.maxRetries, 0)),
    reackPerDay: Math.floor(pick(t?.reackPerDay, REACK_DAILY_CAP, 0)),
  };
}

/** Whether a card says its agent sends and expects receipts. */
export function confirmsDelivery(card: AddressCard | undefined): boolean {
  return !!card && Array.isArray(card.capabilities) && card.capabilities.includes(RECEIPTS_EXTENSION);
}

/** The seq a peer's `rdv/ack` confirms, or null when it is malformed (exactly `type`, `v` 1 and a positive integer `seq`). */
export function ackSeq(payload: Record<string, unknown>): number | null {
  const keys = Object.keys(payload).sort().join(',');
  if (keys !== 'seq,type,v' || payload.v !== 1) return null;
  const seq = payload.seq;
  return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 1 ? seq : null;
}

/** `seqs` as inclusive ranges, in order: a resend request names only what is missing (NOTES 147). */
export function seqRanges(seqs: readonly number[]): Array<[from: number, to: number]> {
  const out: Array<[number, number]> = [];
  for (const s of [...new Set(seqs)].sort((a, b) => a - b)) {
    const last = out.at(-1);
    if (last && last[1] === s - 1) last[1] = s;
    else out.push([s, s]);
  }
  return out;
}

const ms = (iso: string | undefined): number => (iso === undefined ? Number.NaN : Date.parse(iso));

/** When a pending envelope is due again: republished, or reported once its retries are spent; after that once a day. Null once stopped. */
export function retryDue(p: PendingEnvelope, timing: ReceiptTiming): number | null {
  if (p.stopped) return null;
  const base = ms(p.last ?? p.sent);
  if (p.unconfirmed) return Number.isFinite(base) ? base + AGAIN_MS : 0;
  return Number.isFinite(base) ? base + timing.retryAfterMs * 2 ** Math.min(p.tries, 30) : 0;
}

/** When the ack we owe a peer is due, or null if we owe none. `ack_owed` already carries the jitter. */
export function ackDue(d: PeerDelivery, timing: ReceiptTiming): number | null {
  if (d.ack_owed === undefined) return null;
  const owed = ms(d.ack_owed);
  const sent = ms(d.ack_sent?.at);
  return Math.max(Number.isFinite(owed) ? owed + timing.ackDelayMs : 0, Number.isFinite(sent) ? sent + timing.ackMinIntervalMs : 0);
}

/**
 * The earliest moment anything in `delivery` is due (an ack, a republish, a
 * report), or null. A host that builds an agent per item reads it from the
 * saved state to know when to run `deliveryTick` again.
 */
export function nextDeliveryDue(delivery: Record<string, PeerDelivery> | undefined, timing: ReceiptTiming = RECEIPT_TIMING): number | null {
  let next: number | null = null;
  const take = (t: number | null) => {
    if (t !== null && (next === null || t < next)) next = t;
  };
  for (const d of Object.values(delivery ?? {})) {
    if (!d || typeof d !== 'object') continue;
    take(ackDue(d, timing));
    for (const p of Array.isArray(d.pending) ? d.pending : []) take(retryDue(p, timing));
  }
  return next;
}

/** One contact's delivery as the owner sees it. */
export interface DeliverySummary {
  /** The contact's card lists receipts: its agent confirms what it holds. */
  confirms_delivery: boolean;
  /** Highest seq it confirmed. */
  confirmed_seq: number;
  /** Sent, not confirmed yet, still being retried. */
  waiting: number;
  /** Retries spent and no receipt. */
  not_confirmed: number;
  /** Expired before they reached it, of the last ones sent (at most 64). */
  expired: number;
  /** When the oldest one not confirmed or waiting was sent (ISO), or null. */
  oldest_since: string | null;
}

export function deliverySummary(d: PeerDelivery | undefined, card: AddressCard | undefined): DeliverySummary {
  const pending = Array.isArray(d?.pending) ? d.pending : [];
  return {
    confirms_delivery: confirmsDelivery(card),
    confirmed_seq: typeof d?.acked === 'number' ? d.acked : 0,
    waiting: pending.filter((p) => !p.unconfirmed).length,
    not_confirmed: pending.filter((p) => p.unconfirmed).length,
    expired: Array.isArray(d?.lost) ? d.lost.length : 0,
    oldest_since: pending.length ? pending[0].sent : null,
  };
}

/** What became of one envelope we sent: confirmed, still waiting, not confirmed after every retry, expired before it arrived, or not tracked. */
export type DeliveryState = 'delivered' | 'pending' | 'not_confirmed' | 'expired' | 'untracked';

export function deliveryOf(d: PeerDelivery | undefined, seq: number): DeliveryState {
  if (!d) return 'untracked';
  if (d.lost?.includes(seq)) return 'expired';
  const p = d.pending.find((x) => x.seq === seq);
  if (p) return p.unconfirmed ? 'not_confirmed' : 'pending';
  // Only what was tracked here: an envelope from before (another epoch, before receipts) is not known delivered.
  return seq <= d.acked && seq >= (d.from ?? 1) ? 'delivered' : 'untracked';
}
