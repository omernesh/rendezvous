// An agent ties the layers together: identity + card, contact book (consent),
// per-peer channels (ordering), and a transport. It holds no LLM and makes no
// judgment calls — the owner (human, CLI script, or MCP host) decides on
// pending requests through `grant` / `decline`.
import { EventEmitter } from 'node:events';
import { type AddressCard, type CardOptions, createCard, type DiscoveryAddress, missingCapabilities, newerCard, probeCard, reissueCard, reissueCardAgentName, reissueCardCapabilities, reissueCardRelays, verifyCard } from './card.js';
import {
  type Contact,
  ContactBook,
  type ContactBookState,
  type ContactRequest,
  type GrantCandidate,
  type GrantScope,
  type InviteStanding,
  type InviteView,
  type ProbeOverflow,
  type PendingRequest,
  type SendLimit,
  type SentCount,
  type TaskAbuse,
  type TaskAdmission,
  type Tier,
  createContactRequest,
  createGrant,
  createReverseGrant,
  createRevoke,
  defaultTier,
  regrantTier,
  grantScope,
  isReverseGrant,
  MEETING_CAPABILITIES,
  verifyContactRequest,
} from './contact.js';
import { checkInviteRelays, inviteRef, type Invite, INVITE_RELAYS_MAX, INVITE_TTL_MS, inviteExpired, inviteUrl } from './invite.js';
import type { LookupFunction } from 'node:net';
import { guardedLookup, type Resolver } from './filefetch.js';
import {
  ACK_TYPE,
  ackDue,
  ackSeq,
  confirmsDelivery,
  type DeliveryState,
  type DeliverySummary,
  deliveryOf,
  deliverySummary,
  AGAIN_MS,
  type PeerDelivery,
  type PendingEnvelope,
  REACK_DAILY_CAP,
  REACK_DAY_MS,
  RECEIPT_TIMING,
  type ReceiptTiming,
  receiptTimingOf,
  type LostKind,
  lostKind,
  retryDue,
  seqRanges,
} from './delivery.js';
import { type Binding, canonAgentId, dtopic, idtopic, normalizeAddresses, topicForHint } from './discovery.js';
import { b64decode, b64encode, canonicalBytes, parseTimestamp } from './encoding.js';
import {
  Channels,
  type ChannelState,
  countGone,
  type Envelope,
  type Payload,
  type RefusedChannel,
  EnvelopeTooLargeError,
  envelopeHash,
  GONE_SETTLE_MS,
  GONE_WAIT_MS,
  isExpired,
  tooLate,
  MAX_CLOCK_SKEW_MS,
  MAX_PLAINTEXT_BYTES,
  MAX_TTL_MS,
  openEnvelope,
  sealEnvelope,
} from './envelope.js';
import {
  GROUP_CONTROL_LIMIT,
  GROUP_INVITE_TYPE,
  GROUP_JOIN_TYPE,
  GROUP_MEMBERS_TYPE,
  GROUP_STATE_TYPE,
  GROUP_TYPES,
  GROUPS_EXTENSION,
  GroupBook,
  type GroupBookState,
  type GroupChange,
  type GroupContext,
  type GroupInvite,
  type GroupJoin,
  type GroupRecord,
  type GroupScope,
  memberIds,
  membersPayloads,
  type NewcomerPolicy,
  type ReceivedInvite,
} from './group.js';
import {
  GROUP_LEAVE_TYPE,
  GROUP_MSG_TYPE,
  GROUP_MSG_TYPES,
  GROUP_PROOF_TYPE,
  GROUP_REPORT_TYPE,
  type GroupBody,
  type GroupDelivery,
  type GroupEffects,
  type GroupEquivocation,
  type GroupGap,
  type GroupMsg,
  type GroupMute,
  type GroupReport,
  createGroupLeave,
  groupRecipients,
  groupResend,
  leaveRecipients,
  prepareGroupMessage,
  receiveGroupLeave,
  receiveGroupMessage,
  receiveGroupProof,
  receiveGroupReport,
  resyncMember,
  takeWaiting,
} from './groupmsg.js';
import { type AgentKey, generateKey, keyFromSecret } from './identity.js';
import { TRANSFER_TYPE } from './transfer.js';
import type { MirrorOptions, MirrorReport, Transport } from './transport/transport.js';

/**
 * What only a contact may send us. From somebody whose answer our human has not confirmed yet it waits for the yes
 * (NOTES 171, 173). A new `rdv/…` type for contacts must be added here: otherwise it is lost when it comes before the yes.
 */
function forContacts(p: Payload): boolean {
  if (p.type === 'rdv/contact-grant') return isReverseGrant(p);
  return !p.type.startsWith('rdv/') || p.type === TRANSFER_TYPE || p.type === CARD_UPDATE_TYPE || p.type === GROUP_INVITE_TYPE;
}

const OUTBOX_LIMIT = 64;
/** Messages kept from agents our human has not confirmed yet: per agent, and in all (NOTES 171). */
const EARLY_PER_PEER = 8;
const EARLY_LIMIT = 64;
/** Resend requests one new envelope behind a gap makes us send. */
const HOLES_ASKED = 4;
/** Gap buffer bounds: per peer (OUTBOX_LIMIT envelopes) and across peers. */
const BUFFER_PEER_LIMIT = 16;

/**
 * The floor for a contact's receipts set from a stamp of its own (`created`
 * of a restore notice, a request's `ts`, a grant's `created`): that stamp,
 * but never earlier than our own receipt of it minus `MAX_CLOCK_SKEW_MS`, so
 * a contact whose clock is far behind cannot lower it (issue #113).
 */
function receiptFloor(stamp: string, now = Date.now()): string {
  return new Date(Math.max(parseTimestamp(stamp) ?? Number.NEGATIVE_INFINITY, now - MAX_CLOCK_SKEW_MS)).toISOString();
}
/** The scope the owner grants when it doesn't pick one. */
/** The scope the owner grants when it doesn't pick one: meetings, and no other capability (§5.3). */
export const DEFAULT_GRANT_SCOPE: Readonly<GrantScope> = Object.freeze({
  may_initiate: true,
  may_propose_meetings: true,
  max_frequency: '100/day',
  invoke: Object.freeze(Object.fromEntries(MEETING_CAPABILITIES.map((u) => [u, Object.freeze({})]))) as GrantScope['invoke'],
});
/** `rdv/resend` requests we honor per contact (each can make us republish up to OUTBOX_LIMIT envelopes). */
export const RESEND_LIMIT = { count: 10, windowMs: 3_600_000 };
/** A resend request is not repeated sooner, or a burst behind one gap uses up what the peer answers in an hour (NOTES 149). */
const ASK_AGAIN_MS = 5 * 60_000;
/** A receipt is outside every chain, so only its `ttl` bounds its replays; a contact that missed one gets another. */
const ACK_TTL = '48h';
/** A relay may have dropped our notice by then, unread: it is said again (NOTES 149). */
const GONE_AGAIN_MS = 48 * 3_600_000;
/** Requests of ours that answer a peer's request behind a gap: enough to free both directions, never a loop (NOTES 147). */
export const RESEND_BACK_LIMIT = { count: 3, windowMs: 3_600_000 };
/** Reverse grants we process per contact (each one rewrites the contact; NOTES 60). */
export const REVERSE_GRANT_LIMIT = { count: 10, windowMs: 3_600_000 };
/** Card updates we apply per contact (each one rewrites the contact; NOTES 82). */
export const CARD_UPDATE_LIMIT = { count: 20, windowMs: 3_600_000 };
export const CARD_UPDATE_TYPE = 'rdv/card-update';
/** A restored agent's notice to a peer (SPEC §6.4.1, NOTES 91): my chain to you starts again here. */
export const RESTORED_TYPE = 'rdv/restored';
/** The peer's answer: my chain to you goes on at `from_seq`. */
export const RESTORED_ACK_TYPE = 'rdv/restored-ack';
/** `rdv/restored` notices we act on per peer: each one re-bases its chain, so a few a day at most. */
export const RESTORED_LIMIT = { count: 3, windowMs: 86_400_000 };
/** Free-standing asks: one that expired on its way is not put before the human any more; the sender asks again. */
const NOT_LATE = new Set<LostKind | null>([null, 'contact-request', 'group-invite']);
/**
 * Acted on even when the envelope expired on its way (NOTES 147): each is
 * signed and dated by itself and checked against what we hold, so a late one
 * is still true: a yes to our own request, the end of a contact, a newer card.
 */
const LATE_TYPES = new Set(['rdv/contact-grant', 'rdv/revoke', CARD_UPDATE_TYPE]);
const CONTROL_TYPES = new Set(['rdv/contact-request', 'rdv/contact-grant', 'rdv/revoke', 'rdv/resend', CARD_UPDATE_TYPE, RESTORED_TYPE, RESTORED_ACK_TYPE, ACK_TYPE, ...GROUP_TYPES, ...GROUP_MSG_TYPES]);

/**
 * The payload types a plain send (`rdv send`, `rdv_send`, `rdv group post`)
 * carries: free messages, which the receiver only shows its human (issue #133,
 * NOTES 108). An allow-list: every other type has, or may one day have, an
 * engine and an approval gate of its own, and goes out only through it.
 */
export const FREE_MESSAGE_TYPES: readonly string[] = Object.freeze(['note']);

/** Why a plain send refuses a type: whose flow it belongs to. */
export type ReservedFamily = 'control' | 'a2a' | 'transfer' | 'group' | 'other';

/** `free` for a free message; otherwise the flow that alone may send this type. */
export function plainSendFamily(type: unknown): 'free' | ReservedFamily {
  if (typeof type !== 'string') return 'other';
  if (FREE_MESSAGE_TYPES.includes(type)) return 'free';
  if (type.startsWith('rdv/group-') || GROUP_TYPES.includes(type) || GROUP_MSG_TYPES.includes(type)) return 'group';
  if (type === TRANSFER_TYPE) return 'transfer';
  if (type.startsWith('a2a/') || type.startsWith('meeting/')) return 'a2a';
  if (type.startsWith('rdv/') || CONTROL_TYPES.has(type)) return 'control';
  return 'other';
}

const FAMILY_FLOW: Record<ReservedFamily, string> = {
  control: 'the agent sends it itself',
  a2a: 'tasks and meetings go through their own engine and its approval gates',
  transfer: 'file transfers go through the files flow and its gates',
  group: 'group messages go through the groups flow',
  other: `a plain send carries only ${FREE_MESSAGE_TYPES.join(', ')} payloads`,
};

/** A plain send of a type that has its own gated flow (issue #133). */
export class PlainSendRefused extends Error {
  constructor(
    readonly payloadType: string,
    readonly family: ReservedFamily,
  ) {
    super(`"${payloadType}" is not a free message: ${FAMILY_FLOW[family]}`);
    this.name = 'PlainSendRefused';
  }
}

/** Envelopes of ours a contact did not confirm, by what happened to them (NOTES 98). */
export interface DeliveryNews {
  peer: string;
  seqs: number[];
}

/** Republished from the outbox: on the backoff (`retry`), because a relay came back (`reconnect`), or at a relay's first connection after a start (`start`), when nothing was missing. */
export interface DeliveryResent extends DeliveryNews {
  reason: 'retry' | 'reconnect' | 'start';
}

/** Still no receipt after every retry; `since`: when the oldest of them was sent. The owner is told. */
export interface DeliveryUnconfirmed extends DeliveryNews {
  since: string;
  /** How many of them no relay ever took. Absent: none. */
  unsent?: number;
  /** They are not sent again on their own any more: too old, or no longer held here (NOTES 197). */
  stopped?: true;
}
const unsentIn = (list: readonly PendingEnvelope[]): { unsent?: number } => {
  const unsent = list.filter((p) => p.unsent).length;
  return unsent ? { unsent } : {};
};

/** A peer restored its agent from a backup and re-based its chain to us (NOTES 91). */
export interface ContactRestored {
  peer: string;
  /** When the peer says its backup was made (its claim: a timestamp, or null). */
  backup_created: string | null;
  /** Its new chain's first seq, and the last one we had accepted of the old one. */
  seq: number;
  previous_seq: number;
  /** The old chain is refused after a fork or rollback. */
  was_refused?: 'fork' | 'rollback';
  /** True when the chain was refused: nothing was re-based, and the human re-syncs it after checking with them. */
  pending_resync?: true;
}

/** After our own restore: a peer acknowledged our notice; `skipped`: its envelopes we lost with the old copy. */
export interface RestoreConfirmed {
  peer: string;
  skipped: number;
}

/** What a contact's new card changed (NOTES 82): relays and capabilities, as lists. */
export interface CardChange {
  relays: { added: string[]; removed: string[] };
  capabilities: { added: string[]; removed: string[] };
  /** Whether the card's discovery addresses changed (its own claims, never a label). */
  addresses_changed: boolean;
}

/** A contact's card replaced by an `rdv/card-update`. */
export interface CardUpdate {
  contact: Contact;
  previous: AddressCard;
  change: CardChange;
}

/** What `sendCardUpdates` did: the contacts that got our current card, and the ones whose send failed (retried by the next one). */
export interface CardUpdateReport {
  sent: string[];
  failed: Array<{ peer: string; error: string }>;
}

export function cardChange(previous: AddressCard, next: AddressCard): CardChange {
  const diff = (a: string[], b: string[]) => ({ added: b.filter((x) => !a.includes(x)), removed: a.filter((x) => !b.includes(x)) });
  const caps = (c: AddressCard) => (Array.isArray(c.capabilities) ? c.capabilities : []);
  const addrs = (c: AddressCard) => JSON.stringify((c.discovery?.addresses ?? []).map((a) => `${a.type}:${a.value}`).sort());
  return {
    relays: diff(relaysOf(previous), relaysOf(next)),
    capabilities: diff(caps(previous), caps(next)),
    addresses_changed: addrs(previous) !== addrs(next),
  };
}

export interface AgentState {
  secretKey: string;
  card: AddressCard;
  book: ContactBookState;
  channels: Record<string, ChannelState>;
  outbox: Record<string, Envelope[]>;
  /** Out-of-order envelopes waiting for a gap to fill (kept so a restart doesn't lose them). */
  buffer?: Record<string, Envelope[]>;
  /**
   * Per contact, the `created` of our card it was last sent (in our grant or
   * an `rdv/card-update`), so `sendCardUpdates` sends each contact a newer
   * card once (NOTES 82). Absent for contacts made before it: they get one.
   */
  cardSent?: Record<string, string>;
  /** Groups (SPEC §7.8): their states, invites waiting for our human, our open invites. Absent until the first. */
  groups?: GroupBookState;
  /** Set by a restore from a backup (NOTES 91): when, and when the backup was made. */
  restored?: { at: string; backup_created: string };
  /** Delivery receipts per contact (NOTES 98): what it has not confirmed, and the ack we owe it. Absent until the first. */
  delivery?: Record<string, PeerDelivery>;
  /** Per contact, when our messages of its last window were sent (issue #225). Absent until the first. */
  sent?: Record<string, SentCount>;
  /** Per contact, oldest first, what waits because it would go over that contact's limit (`holdOverLimit`, NOTES 158). Absent until the first. */
  held?: Record<string, HeldMessage[]>;
  /** Per agent whose answer to our probe waits for our human, what it wrote meanwhile, still sealed (NOTES 171). Absent until the first. */
  early?: Record<string, Envelope[]>;
}

/** A message of ours held back, since one more would end the contact (NOTES 158). */
export interface HeldMessage {
  payload: Payload;
  held: string;
  /** The hash of the envelope it was sealed in, saved together with it: only that one is sent again, so nobody gets it twice. */
  sent_as?: string;
  /** No relay took it, or it could not be saved: not before this. */
  retry?: string;
}

/** Held for one contact at most; more is an error, so nothing piles up unseen. */
export const HELD_PER_PEER = 50;
/** As long as the kept messages of NOTES 144: later than this it would surprise the one who wrote it. */
const HELD_MS = 30 * 24 * 3_600_000;
const HELD_RETRY_MS = 60_000;

/** `send` or `sendGated` did not send: the message waits (`holdOverLimit`). It leaves by itself at `limit.frees_at`, or with `sendHeld`. */
export class SendHeldError extends Error {
  constructor(
    /** Null: there is room, but the ones before it have not left, since no relay took them. */
    readonly limit: SendLimit | null,
    /** How many wait for this contact now. */
    readonly held: number,
  ) {
    super(
      limit
        ? `one more message now would end this contact (its limit is ${limit.allowed} a ${limit.per}), so it waits until ${limit.frees_at}`
        : 'the relays did not take an earlier message to this contact yet, so this one waits behind it',
    );
    this.name = 'SendHeldError';
  }
}

/** When a host that builds an agent per item must run `sendHeld` (ms), or null. */
export function nextHeldDue(state: Pick<AgentState, 'book' | 'sent' | 'held'>, now = new Date()): number | null {
  const peers = Object.keys(state.held ?? {});
  if (!peers.length) return null;
  const book = new ContactBook(state.book);
  return Math.min(
    ...peers.map((peer) => {
      const m = state.held![peer][0];
      // One that is sealed was counted already: only the relays decide.
      const free = m?.sent_as ? undefined : book.overLimit(peer, state.sent ?? {}, now)?.frees_at;
      return Date.parse(free ?? m?.retry ?? '') || now.getTime();
    }),
  );
}

/** When a host that builds an agent per item must start one, since what a new contact wrote early waits for it (NOTES 171), or null. */
export function nextEarlyDue(state: Pick<AgentState, 'book' | 'early'>, now = new Date()): number | null {
  const peers = Object.keys(state.early ?? {});
  if (!peers.length) return null;
  const book = new ContactBook(state.book);
  return peers.some((peer) => book.contact(peer, now)) ? now.getTime() : null;
}

/** A failed send in a group fan-out (the others still went). */
export interface GroupSendFailure {
  peer: string;
  error: string;
}

/** What `sendGroup` did: the signed header, and who got it. */
export interface GroupSendReport {
  msg: GroupMsg;
  sent: string[];
  failed: GroupSendFailure[];
}

/** Someone redeemed one of our human's invite links (NOTES 101): they are now a contact, on the invite's terms. */
export interface InviteRedeemed {
  invite: InviteView;
  contact: Contact;
}

/** An invite link our human just made: shown once (only the secret's hash is kept). */
export interface CreatedInvite {
  invite: InviteView;
  link: Invite;
  url: string;
}

export interface MessageExpired {
  peer: string;
  messages: number;
  /** What it was; null when it never came at all. */
  what: LostKind | null;
  /** When the lost one was sent (its `created`), or null when it is not known. */
  sent: string | null;
}

export interface AgentEvents {
  /**
   * An envelope of ours, committed and saved, about to leave (a resend of it does not come again).
   * For the owner's reading copy; whoever listens must not throw.
   */
  sent: [peer: string, payload: Payload, env: Envelope];
  request: [PendingRequest];
  /** A contact request carried the secret of an open invite of ours: granted on the invite's terms, and the invite is used up. */
  'invite-redeemed': [InviteRedeemed];
  /** A request carrying the secret of an open invite of ours came on a public topic: the invite was revoked (anyone may have read it). */
  'invite-exposed': [{ invite: InviteView; from: string }];
  /** A grant answering one of our topic probes, waiting for our human (confirmCandidate / rejectCandidate). */
  candidate: [GrantCandidate];
  /** Answers to one of our probes were dropped (too many). Emitted on the first drop per probe; see probeOverflows(). */
  'probe-overflow': [ProbeOverflow];
  /** The pending list was full and a request was dropped; `total` counts all such drops (someone may be flooding us). */
  'pending-evicted': [total: number];
  contact: [Contact];
  /** A contact's human granted us rights towards it: `outboundScope` changed (NOTES 60). */
  'reverse-grant': [Contact];
  /** A contact sent its newer card (`rdv/card-update`): we now reach it on its relays and see its capabilities. Nothing the human approved changed. */
  'card-update': [CardUpdate];
  message:[peer: string, payload: Payload, envelope: Envelope];
  /** `label`: what our human called them; the contact itself is gone by now. `unsent`: messages to them that no relay ever took. */
  revoked: [peer: string, label?: string, unsent?: number];
  /**
   * We revoked a contact's grant for gross abuse of per-capability limits
   * (§5.3 (b)); an `rdv/revoke` went to the peer. Distinct from `revoked`
   * (the peer revoked us) and from the grant-wide `max_frequency` revoke.
   */
  'task-abuse': [TaskAbuse];
  /** A contact (an admin) invited us to a group: waiting for our human (`joinGroup` / `declineGroupInvite`). */
  'group-invite': [ReceivedInvite];
  /** The invite list was full and the oldest invite was dropped; `total` counts all such drops. */
  'group-invites-evicted': [total: number];
  /**
   * A group state was applied: members added or removed, newcomers now
   * waiting for our human (policy `ask`), the state that admitted us, or the
   * one that removed us. As admin, also after we added a joiner.
   */
  'group-state': [GroupChange];
  /** Two states at one epoch from one admin (§7.8.6): the group's membership is frozen until our human re-syncs it. */
  'group-fork': [GroupRecord];
  /** A member's group message (§7.8.3), in its chain's order. The body is that member's words (peer text). */
  'group-message': [GroupDelivery];
  /** A member signed two conflicting board messages (§7.8.6): its group messages are refused until our human re-syncs it. */
  'group-equivocation': [GroupEquivocation];
  /** A member's board messages never came (a group resend did not fill the gap): it may have left us out. The chain moved on. */
  'group-gap': [GroupGap];
  /** A member went over member_rate or our ceiling (§7.8.7): muted until our human re-syncs it; the admins were told. */
  'group-mute': [GroupMute];
  /** As admin: a member reported muting another (§7.8.7). Nothing was removed. */
  'group-report': [GroupReport];
  /** A member left a group (rdv/group-leave, §7.8.5): nothing more goes to it. */
  'group-left': [{ group: string; member: string }];
  /** A contact restored its agent from a backup: its chain to us starts again (`rdv/restored`, NOTES 91). Tell the human. */
  'contact-restored': [ContactRestored];
  /** After our own restore: a contact acknowledged our notice; its chain to us goes on. */
  'restore-confirmed': [RestoreConfirmed];
  /** Envelopes a contact has not confirmed were published again (NOTES 98). */
  'delivery-resent': [DeliveryResent];
  /** A contact never confirmed these envelopes, after every retry: tell the human ("not confirmed delivered"). */
  'delivery-unconfirmed': [DeliveryUnconfirmed];
  /** A contact confirmed envelopes we had reported as not confirmed: they arrived after all. */
  'delivery-confirmed': [DeliveryNews];
  /** Envelopes of ours expired before the contact got them, and it says so: tell the human they never arrived (NOTES 147). */
  'delivery-expired': [DeliveryNews & { what: LostKind }];
  /** Our messages come close to what a contact allows, or reached it; one more than that ends the contact: tell the human (issue #225). */
  'send-limit': [SendLimit];
  /** A message waits, since one more would end the contact (`holdOverLimit`): ask the human, or let it wait (NOTES 158). */
  'send-held': [SendLimit & { held: number }];
  /** Messages that waited have left. */
  'held-sent': [{ peer: string; messages: number }];
  /** Messages that waited will never leave: too old, the contact ended, or it no longer takes them. */
  'held-dropped': [{ peer: string; messages: number; reason: 'expired' | 'ended' | 'refused' }];
  /** Messages of a contact came too late or never: they are lost, and what it wrote after them goes on (NOTES 147). */
  'message-expired': [MessageExpired];
  dropped: [reason: string, detail?: unknown];
  error: [Error];
}

export class Agent extends EventEmitter<AgentEvents> {
  readonly book: ContactBook;
  readonly channels: Channels;
  readonly groups: GroupBook;
  private outbox: Record<string, Envelope[]>;
  private sent: Record<string, SentCount>;
  private held: Record<string, HeldMessage[]>;
  /**
   * Hold back a message that would go over the contact's limit, which ends the
   * contact there, instead of sending it (NOTES 158). The host's choice, not
   * saved with the state; off, a message always leaves. What waits leaves in
   * `deliveryTick`, once there is room (`nextHeldDue`).
   */
  holdOverLimit = false;
  private buffer: Record<string, Envelope[]>;
  private early: Record<string, Envelope[]>;
  private started = false;
  private cardSent: Record<string, string>;
  private delivery: Record<string, PeerDelivery>;
  private timing: ReceiptTiming = RECEIPT_TIMING;
  /** Receipt and resend timing (NOTES 98); a host may shorten it for tests. Fields that are missing or out of range get the default. */
  get receiptTiming(): ReceiptTiming {
    return this.timing;
  }
  set receiptTiming(t: Partial<ReceiptTiming>) {
    this.timing = receiptTimingOf(t);
  }
  /** Whether we confirm what contacts send (NOTES 98, the owner's opt-out). Their envelopes are still received and waited for. */
  sendReceipts = true;
  private tickQueued = false;
  private resendQueued = false;
  /** Our own restore from a backup, if this state came from one (NOTES 91). */
  restored?: { at: string; backup_created: string };
  private unsubscribers: Array<() => void> = [];
  /** The discovery-topic subscription, kept apart so `setAddresses` can replace it. */
  private topicUnsub?: () => void;
  private queue: Promise<void> = Promise.resolve();

  /**
   * Called after an outbound envelope is committed to the channel state and
   * the outbox, and before it leaves the process. Save `toJSON()` here: if the
   * process dies right after the send, the next start must not reuse the
   * envelope's `seq` (the peer would see a fork). If it throws, nothing is sent.
   */
  beforeSend?: (agent: Agent) => void | Promise<void>;

  constructor(
    readonly key: AgentKey,
    public card: AddressCard,
    readonly transport: Transport,
    state?: Partial<Pick<AgentState, 'book' | 'channels' | 'outbox' | 'buffer' | 'cardSent' | 'groups' | 'restored' | 'delivery' | 'sent' | 'held' | 'early'>>,
  ) {
    super();
    this.book = new ContactBook({ policy: card.policy.inbound, ...state?.book });
    this.channels = new Channels(state?.channels ?? {});
    this.outbox = state?.outbox ?? {};
    this.buffer = state?.buffer ?? {};
    this.early = state?.early && typeof state.early === 'object' ? { ...state.early } : {};
    this.cardSent = state?.cardSent && typeof state.cardSent === 'object' ? { ...state.cardSent } : {};
    this.delivery = {};
    for (const [peer, d] of Object.entries(state?.delivery && typeof state.delivery === 'object' ? state.delivery : {})) {
      if (d && typeof d === 'object' && typeof d.acked === 'number' && Array.isArray(d.pending)) this.delivery[peer] = d;
    }
    this.sent = state?.sent && typeof state.sent === 'object' ? { ...state.sent } : {};
    this.held = {};
    for (const [peer, list] of Object.entries(state?.held && typeof state.held === 'object' ? state.held : {})) if (Array.isArray(list) && list.length) this.held[peer] = list.map((m) => ({ ...m }));
    this.groups = new GroupBook(state?.groups && typeof state.groups === 'object' ? state.groups : undefined);
    const r = state?.restored;
    if (r && typeof r === 'object' && typeof r.at === 'string' && typeof r.backup_created === 'string') this.restored = { at: r.at, backup_created: r.backup_created };
    this.pruneChannels(); // state saved before NOTES 64 may hold strangers' channels
  }

  static create(transport: (key: AgentKey) => Transport, card: CardOptions, key: AgentKey = generateKey()): Agent {
    return new Agent(key, createCard(key, card), transport(key));
  }

  static fromJSON(state: AgentState, transport: (key: AgentKey) => Transport): Agent {
    const key = keyFromSecret(b64decode(state.secretKey));
    return new Agent(key, state.card, transport(key), state);
  }

  toJSON(): AgentState {
    return {
      secretKey: b64encode(this.key.secretKey),
      card: this.card,
      book: this.book.toJSON(),
      channels: this.channelsToPersist(),
      outbox: this.outbox,
      buffer: this.bufferToPersist(),
      cardSent: Object.fromEntries(Object.entries(this.cardSent).filter(([peer]) => Object.hasOwn(this.book.state.contacts, peer))),
      ...(this.groups.isEmpty() ? {} : { groups: this.groups.toJSON() }),
      ...(this.restored ? { restored: this.restored } : {}),
      ...this.deliveryToPersist(),
      ...this.sentToPersist(),
      ...(Object.keys(this.held).length ? { held: this.held } : {}),
      ...this.earlyToPersist(),
    };
  }

  /** Only contacts' counts are kept. */
  private sentToPersist(): { sent?: Record<string, SentCount> } {
    const kept = Object.entries(this.sent).filter(([peer]) => Object.hasOwn(this.book.state.contacts, peer));
    return kept.length ? { sent: Object.fromEntries(kept) } : {};
  }

  /** Only contacts' receipts are kept (a revoked or removed contact's go with it). */
  private deliveryToPersist(): { delivery?: Record<string, PeerDelivery> } {
    const kept = Object.entries(this.delivery).filter(([peer]) => Object.hasOwn(this.book.state.contacts, peer));
    return kept.length ? { delivery: Object.fromEntries(kept) } : {};
  }

  get id(): string {
    return this.key.id;
  }

  /**
   * Listen for envelopes and on our own discovery topics (listen mode, §4.4).
   * When a relay comes back, what contacts have not confirmed is published
   * again (NOTES 98). Unless `deliveryTimer: false`, a timer also sends the
   * receipts we owe and retries on the backoff; a host that builds an agent
   * per item turns it off and calls `deliveryTick` itself.
   */
  start(opts: { deliveryTimer?: boolean } = {}): void {
    this.unsubscribers.push(this.transport.onEnvelopes(this.id, (raw) => this.enqueue(() => this.handleEnvelope(raw))));
    // Only a contact's envelope proves the relay delivers (the echo check, NOTES 98).
    this.transport.setTrafficFilter?.((from) => !!this.book.contact(from));
    const again = (reason: 'reconnect' | 'start') => () => {
      // Several relays coming back at once make one pass.
      if (this.resendQueued) return;
      this.resendQueued = true;
      this.enqueue(async () => {
        this.resendQueued = false;
        await this.resendUnconfirmed(new Date(), reason);
      });
    };
    for (const off of [this.transport.onReconnect?.(again('reconnect')), this.transport.onFirstConnect?.(again('start'))]) if (off) this.unsubscribers.push(off);
    if (opts.deliveryTimer !== false) {
      const every = Math.max(20, Math.min(1000, this.receiptTiming.ackDelayMs));
      const timer = setInterval(() => {
        if (this.tickQueued) return;
        this.tickQueued = true;
        this.enqueue(async () => {
          this.tickQueued = false;
          await this.deliveryTick();
        });
      }, every);
      timer.unref?.();
      this.unsubscribers.push(() => clearInterval(timer));
    }
    this.subscribeTopics();
    this.started = true;
    if (Object.keys(this.early).length) this.enqueue(() => this.releaseEarly());
  }

  stop(): void {
    this.started = false;
    for (const u of this.unsubscribers.splice(0)) u();
    this.topicUnsub?.();
    this.topicUnsub = undefined;
  }

  /** The discovery topics we listen on: one per address listed on our card (§4.3, §4.4). */
  topics(): string[] {
    return (this.card.discovery?.addresses ?? []).map(dtopic);
  }

  private subscribeTopics(): void {
    this.topicUnsub?.();
    this.topicUnsub = this.transport.onTopics(this.topics(), (doc, topic) => this.enqueue(() => this.handleTopicDoc(doc, topic)));
  }

  /**
   * Replace the addresses listed on our card (the owner's own setup, never a
   * peer's): canonicalized, deduplicated, at most MAX_ADDRESSES. The card is
   * re-signed with a later `created`; if the agent is listening, it moves to
   * the new set of topics at once, and a probe on a dropped topic is refused
   * from now on. Contacts are untouched. Call `publishPointers(removed)`
   * afterwards to replace the card on the relays.
   */
  setAddresses(
    addresses: DiscoveryAddress[],
    opts: { publicPointer?: boolean; now?: Date } = {},
  ): { card: AddressCard; added: DiscoveryAddress[]; removed: DiscoveryAddress[] } {
    const next = normalizeAddresses(addresses);
    const prev = this.card.discovery?.addresses ?? [];
    const key = (a: DiscoveryAddress) => `${a.type}:${a.value}`;
    const added = next.filter((a) => !prev.some((p) => key(p) === key(a)));
    const removed = prev.filter((p) => !next.some((a) => key(p) === key(a)));
    const publicPointer = opts.publicPointer ?? this.card.discovery?.public_pointer ?? false;
    this.card = reissueCard(this.key, this.card, { addresses: next, public_pointer: publicPointer }, opts.now);
    if (this.topicUnsub) this.subscribeTopics();
    return { card: this.card, added, removed };
  }

  /**
   * Make the card advertise `capabilities`, what this software now routes
   * (§4.3; issue #43: a card signed by older code lacks tasks/v1). Re-signed
   * with a later `created` only when the card lacks one of them; identity,
   * contacts, addresses and hints are untouched. Returns whether it changed;
   * call `publishPointers()` afterwards to replace the card on the relays.
   */
  refreshCapabilities(capabilities: readonly string[], opts: { now?: Date; drop?: readonly string[] } = {}): boolean {
    const have = Array.isArray(this.card.capabilities) ? this.card.capabilities : [];
    const drop = (opts.drop ?? []).filter((c) => have.includes(c));
    const next = missingCapabilities(this.card, capabilities.filter((c) => !(opts.drop ?? []).includes(c))) ?? (drop.length ? have : null);
    if (!next) return false;
    // `drop`: what the owner turned off (receipts, NOTES 98) leaves the card, so contacts stop waiting for it.
    this.card = reissueCardCapabilities(this.key, this.card, next.filter((c) => !drop.includes(c)), opts.now);
    return true;
  }

  /**
   * Replace the relays on our card (the owner's own setup, `rdv relays`):
   * re-signed with a later `created`, the relays as its `nostr` hints in this
   * order. The transport moves to them if it can (`Transport.setRelays`).
   * Contacts keep the card they hold until they get a newer one. Call
   * `publishPointers()` afterwards to replace the card on the relays.
   */
  setRelays(relays: readonly string[], opts: { mirrorRelays?: readonly string[]; now?: Date } = {}): AddressCard {
    this.card = reissueCardRelays(this.key, this.card, relays, opts.now);
    this.transport.setRelays?.(relays, opts.mirrorRelays);
    return this.card;
  }

  /**
   * Set or clear (null) what the owner calls this agent ("Sammie"), the
   * card's unverified `agent_name` (NOTES 103). Re-signed with a later
   * `created` only when it changes; returns whether it did. Call
   * `publishPointers()` and `sendCardUpdates()` afterwards, as for addresses.
   */
  setAgentName(name: string | null, opts: { now?: Date } = {}): boolean {
    const next = reissueCardAgentName(this.key, this.card, name, opts.now);
    if ((next.agent_name ?? null) === (this.card.agent_name ?? null)) return false;
    this.card = next;
    return true;
  }

  /** Active contacts that have not been sent our current card yet (NOTES 82). */
  cardUpdatesDue(now = new Date()): string[] {
    return this.contacts()
      .filter((c) => this.book.contact(c.peer, now) && !this.book.isBlocked(c.peer))
      .filter((c) => this.cardSent[c.peer] !== this.card.created)
      .map((c) => c.peer);
  }

  /**
   * Send our current card to every active contact that has not had it
   * (`rdv/card-update`, SPEC §4.3, NOTES 82), so they reach us on our current
   * relays and see our current capabilities. Call it after re-signing the
   * card (`setRelays`, `setAddresses`, `refreshCapabilities`) and at a
   * listener's start (a contact made before this existed, or a send that
   * failed, gets it then). `alsoRelays` (our relays before a change) get the
   * envelopes too, besides our relays now and the contact's: a contact that
   * still sends to and reads from the old set is reached there. One failed
   * send does not stop the others; that contact stays due.
   */
  async sendCardUpdates(opts: { alsoRelays?: readonly string[] } = {}): Promise<CardUpdateReport> {
    const report: CardUpdateReport = { sent: [], failed: [] };
    const card = this.card;
    for (const peer of this.cardUpdatesDue()) {
      const c = this.book.contact(peer);
      if (!c) continue;
      try {
        await this.deliver(peer, { type: CARD_UPDATE_TYPE, card } as Payload, [...new Set([...relaysOf(c.card), ...(opts.alsoRelays ?? [])])]);
        this.cardSent[peer] = card.created;
        report.sent.push(peer);
      } catch (err) {
        report.failed.push({ peer, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return report;
  }

  /**
   * Our notice to `peer` went unanswered and can no longer arrive (NOTES 91):
   * it expired, or our outbox no longer holds it, or `covered` (a resend
   * range asking for it again) says the peer missed it. Such a notice is sent
   * afresh; the peer's checks (newer than all it accepted, 3 a day) keep a
   * repeat safe.
   */
  private restoreNoticeStale(peer: string, covered?: (seq: number) => boolean): boolean {
    const hash = this.channels.state[peer]?.restoreNotice;
    if (typeof hash !== 'string' || hash === 'due') return false;
    const env = (this.outbox[peer] ?? []).find((e) => envelopeHash(e) === hash);
    return !env || isExpired(env, new Date()) || covered?.(env.seq) === true;
  }

  /** The `rdv/restored` payload for `peer`: where our inbound chain from it stood in the backup (NOTES 91). */
  private restoredNotice(peer: string): Payload {
    return { type: RESTORED_TYPE, v: 1, in_seq: this.channels.state[peer]?.inSeq ?? 0, backup_created: this.restored?.backup_created ?? null };
  }

  /**
   * After a restore from a backup (NOTES 91): send our `rdv/restored` notice
   * to every contact and group co-member still owed one, so each re-bases our
   * chain instead of refusing it. A peer we cannot reach now gets it before
   * the next envelope we send it (deliver). One failed send does not stop the
   * others; that peer stays due. Call it at a listener's start.
   */
  async sendRestoredNotices(): Promise<CardUpdateReport> {
    const report: CardUpdateReport = { sent: [], failed: [] };
    for (const [peer, c] of Object.entries(this.channels.state)) {
      if (!(c.restoreNotice === 'due' || this.restoreNoticeStale(peer)) || !this.restorePeer(peer) || this.book.isBlocked(peer)) continue;
      try {
        await this.deliverTo(peer, this.restoredNotice(peer));
        report.sent.push(peer);
      } catch (err) {
        report.failed.push({ peer, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return report;
  }

  /** After our restore: the peers still owed our notice, and those whose acknowledgement has not come yet. Null if not restored. */
  restoreStatus(): { at: string; backup_created: string; notice_due: string[]; awaiting_ack: string[] } | null {
    if (!this.restored) return null;
    const due: string[] = [];
    const awaiting: string[] = [];
    for (const [peer, c] of Object.entries(this.channels.state)) {
      if (c.restoreNotice === 'due' || this.restoreNoticeStale(peer)) due.push(peer);
      else if (typeof c.restoreNotice === 'string') awaiting.push(peer);
    }
    return { ...this.restored, notice_due: due, awaiting_ack: awaiting };
  }

  close(): void {
    this.closed = true;
    this.stop();
    this.transport.close();
  }

  /** Resolves once every inbound event received so far has been processed. */
  idle(): Promise<void> {
    return this.queue;
  }

  /**
   * Public pointer mode: publish our card on each discovery topic (opt-in),
   * as a replaceable event, so it supersedes the card we published there
   * before. `alsoOn` are addresses we no longer list (just removed): the
   * current card goes there too, so a lookup for them finds a newer card that
   * no longer claims them (NOTES 63). `extraRelays` get it too besides ours
   * (a relay just dropped by `setRelays`, so it serves the newer card). Returns
   * the topics published on: the address topics, then our agent ID's topic
   * (`idtopic`, NOTES 83), where a requester holding only our ID finds it.
   */
  async publishPointers(alsoOn: DiscoveryAddress[] = [], extraRelays: string[] = []): Promise<string[]> {
    const topics = this.pointerTopics(alsoOn);
    if (topics.length === 0) return [];
    const createdAt = Math.floor((parseTimestamp(this.card.created) ?? 0) / 1000);
    for (const topic of topics) await this.transport.publishTopic(topic, this.card, extraRelays, { replaceable: true, createdAt });
    return topics;
  }

  /**
   * Mirror our card for discovery (NOTES 81): on each of our address topics
   * and our agent ID's topic (NOTES 83), to our relays and then to
   * `opts.relays`, one relay at a time (see `NostrTransport.mirrorTopics`).
   * Public pointer only, like
   * `publishPointers`. Throws if the transport cannot mirror.
   */
  async mirrorPointers(opts: MirrorOptions): Promise<MirrorReport> {
    if (!this.card.discovery?.public_pointer || !this.card.policy.public) throw new Error('public pointer is off for this agent');
    if (!this.transport.mirrorTopics) throw new Error('this transport cannot mirror cards');
    const createdAt = Math.floor((parseTimestamp(this.card.created) ?? 0) / 1000);
    return this.transport.mirrorTopics(this.pointerTopics().map((topic) => ({ topic, doc: this.card, createdAt })), opts);
  }

  /**
   * Where the public card goes (public pointer on, else nothing): the topic of
   * each listed address and of each of `alsoOn`, then the agent ID's topic.
   * The ID topic follows the same opt-in as the address topics: without the
   * public pointer the card (and the addresses it lists) is on no relay at
   * all, and publishing it by ID would put it there (NOTES 83).
   */
  private pointerTopics(alsoOn: DiscoveryAddress[] = []): string[] {
    if (!this.card.discovery?.public_pointer || !this.card.policy.public) return [];
    return [...new Set([...[...this.card.discovery.addresses, ...alsoOn].map(dtopic), idtopic(this.id)])];
  }

  /**
   * Look up public pointers for an address. Per agent only its newest valid
   * card counts, and it comes back only if it still claims the address: an
   * older card that did (replayed, or kept by a relay) loses to the newer one.
   */
  async lookup(address: string): Promise<AddressCard[]> {
    const topic = topicForHint(address);
    if (!topic) return [];
    const docs = await this.transport.fetchTopic(topic);
    const newest = new Map<string, AddressCard>();
    for (const d of docs) {
      const check = verifyCard(d);
      if (!check.ok || check.card.id === this.id) continue;
      const had = newest.get(check.card.id);
      newest.set(check.card.id, had ? newerCard(had, check.card) : check.card);
    }
    return [...newest.values()].filter((c) => c.discovery?.addresses.some((a) => topicForHint(a.value) === topic));
  }

  /**
   * Fetch an agent's public card by its agent ID (NOTES 83): from the ID's
   * topic on our relays and the discovery mirrors. Only a card that verifies
   * and whose `id` is the requested ID counts (anyone can post on any topic),
   * and of those the newest. Null when no relay serves one, and for our own
   * ID. Throws on a malformed ID. The card's address claims prove nothing.
   */
  async lookupById(agentId: string): Promise<AddressCard | null> {
    const id = canonAgentId(agentId);
    if (id === this.id) return null;
    let newest: AddressCard | null = null;
    for (const d of await this.transport.fetchTopic(idtopic(id))) {
      const check = verifyCard(d);
      if (!check.ok || check.card.id !== id) continue;
      newest = newest ? newerCard(newest, check.card) : check.card;
    }
    return newest;
  }

  /** Whether our relays serve our current card on our agent ID's topic (the read-back after publishing, like ownCardOn). */
  async ownCardById(): Promise<boolean> {
    let newest: AddressCard | undefined;
    for (const d of await this.transport.fetchTopic(idtopic(this.id), undefined, { mirrors: false })) {
      const check = verifyCard(d);
      if (!check.ok || check.card.id !== this.id) continue;
      newest = newest ? newerCard(newest, check.card) : check.card;
    }
    return !!newest && newest.created === this.card.created && newest.sig === this.card.sig;
  }

  /**
   * Whether the relays serve our own current card on an address's topic: the
   * check after publishing (lookup never returns our own card, so it can't be
   * used for that). True only if our newest valid card there is the one we
   * hold now and it still claims the address. Never a discovered peer.
   */
  async ownCardOn(address: string): Promise<boolean> {
    const topic = topicForHint(address);
    if (!topic) return false;
    let newest: AddressCard | undefined;
    // Our relays only: they are where publishPointers just put it (a mirror may hold an older copy, which loses anyway).
    for (const d of await this.transport.fetchTopic(topic, undefined, { mirrors: false })) {
      const check = verifyCard(d);
      if (!check.ok || check.card.id !== this.id) continue;
      newest = newest ? newerCard(newest, check.card) : check.card;
    }
    if (!newest || newest.created !== this.card.created || newest.sig !== this.card.sig) return false;
    return newest.discovery?.addresses.some((a) => topicForHint(a.value) === topic) === true;
  }

  /**
   * Ask for contact. With a card, the request goes straight to the peer in an
   * envelope; with only an address, it is posted on the address's discovery
   * topic for a listening agent to pick up.
   *
   * `binding` records how we got the peer's card (§4.4) and is stored on the
   * contact once the grant arrives. A topic probe is always `claimed`; a card
   * defaults to `claimed` unless the caller knows better (e.g. `in-person`
   * for a card scanned from a QR code).
   */
  async requestContact(
    target: AddressCard | string,
    greeting: string,
    opts: { binding?: Binding; label?: string; /** The chat code of the mark that named this agent: with a card only. */ chat?: string } = {},
  ): Promise<ContactRequest> {
    if (typeof target === 'string' && opts.chat !== undefined) throw new Error('a chat code goes only to the agent the mark names, never on a public topic');
    const toHint = typeof target === 'string' ? target : target.id;
    const binding: Binding = typeof target === 'string' ? 'claimed' : (opts.binding ?? 'claimed');
    // A topic is public: only the short card goes there. An envelope is sealed and carries the whole one.
    const req = createContactRequest(this.key, typeof target === 'string' ? probeCard(this.key, this.card) : this.card, { toHint, greeting, chat: opts.chat });
    this.book.trackOutstanding(req, binding, typeof target === 'string' ? undefined : target.id, opts.label, undefined, typeof target === 'string' ? undefined : relaysOf(target));
    if (typeof target === 'string') {
      const topic = topicForHint(target);
      if (!topic) throw new Error(`cannot derive a discovery topic from "${target}"`);
      await this.transport.publishTopic(topic, req);
    } else {
      const check = verifyCard(target);
      if (!check.ok) throw new Error(`refusing to contact an invalid card: ${check.reason}`);
      await this.deliver(target.id, req, relaysOf(target));
    }
    return req;
  }

  /**
   * Our human makes an invite link (NOTES 101): whoever redeems it first
   * becomes a contact on these terms, without asking again. Only the owner
   * calls this, after choosing the terms; nothing in the library does. The
   * link carries our agent ID, up to three of our relays, the secret, the
   * expiry (default 7 days, at most 30) and an optional display name.
   */
  createInvite(opts: { tier: Tier; scope?: GrantScope; expires?: string; name?: string; label?: string; baseUrl?: string; standing?: InviteStanding; via?: 'assistant'; suggestedLabel?: string }, now = new Date()): CreatedInvite {
    const relays = relaysOf(this.card).slice(0, INVITE_RELAYS_MAX);
    if (relays.length === 0) throw new Error('this agent has no relay to put in an invite');
    const expires = opts.expires ?? new Date(now.getTime() + INVITE_TTL_MS).toISOString();
    const { record, secret } = this.book.addInvite({ tier: opts.tier, scope: opts.scope ?? DEFAULT_GRANT_SCOPE, expires, name: opts.name, label: opts.label, standing: opts.standing, via: opts.via, suggestedLabel: opts.suggestedLabel }, now);
    const link: Invite = { agentId: this.id, relays, secret, expires: record.expires, ...(record.name !== undefined ? { name: record.name } : {}) };
    const { hash: _hash, ...view } = record;
    return { invite: { ...view, status: 'open' }, link, url: inviteUrl(link, opts.baseUrl) };
  }

  /**
   * Redeem an invite link our human was given: a contact request to the
   * inviter, in an envelope on the link's relays, carrying the secret. The
   * inviter's agent grants it if the invite is still open; otherwise it
   * waits there like any request. The grant makes the contact (`contact`
   * event), as for any request sent to a card.
   */
  async acceptInvite(
    invite: Invite,
    greeting: string,
    now = new Date(),
    /** `resolve` and `lookup` are TEST ONLY: a stub resolver, or the whole lookup the invite's connections use. */
    opts: { unsafeAllowRelays?: readonly string[]; resolve?: Resolver; lookup?: LookupFunction; /** Our human's name for the inviter (local, never sent): the contact gets it. */ label?: string; /** What our human allows the inviter once they are a contact, with a reverse grant (`allowInbound`). Only from their own answer. */ inbound?: GrantScope } = {},
  ): Promise<ContactRequest> {
    if (invite.agentId === this.id) throw new Error('that invite is your own');
    // Checked again here, whoever parsed the link: its relays are dialled at once (review of PR #120).
    checkInviteRelays(invite, opts.unsafeAllowRelays);
    if (inviteExpired(invite, now)) throw new Error(`that invite expired on ${invite.expires}: ask for a new one`);
    if (this.book.contact(invite.agentId, now)) throw new Error('that agent is already a contact');
    const isolated = this.transport.sendEnvelopeIsolated?.bind(this.transport);
    if (!isolated) throw new Error('this transport cannot send to an invite link\'s relays');
    const req = createContactRequest(this.key, this.card, { toHint: invite.agentId, greeting, invite: invite.secret, now });
    this.book.trackOutstanding(req, 'claimed', invite.agentId, opts.label, inviteRef(invite.secret), undefined, opts.inbound);
    // Only after every check, and only for this send: connections of its own to the link's relays, whose names
    // resolve only to public addresses (pinned), closed afterwards. Our own relay connections are never used or
    // changed, even when the link names one of our relays (re-review of PR #120).
    const lookup = opts.lookup ?? guardedLookup({ resolve: opts.resolve });
    await this.deliver(invite.agentId, req, invite.relays, (env) => isolated(env, invite.relays, { lookup }));
    return req;
  }

  pendingRequests(): PendingRequest[] {
    return Object.values(this.book.state.pending);
  }

  /** Owner approves a pending request. Tier defaults per binding (§4.4). */
  async grant(requestId: string, opts: { tier?: Tier; scope?: GrantScope; expires?: string | null; label?: string } = {}): Promise<Contact> {
    const pending = this.book.state.pending[requestId];
    if (!pending) throw new Error(`no pending request ${requestId}`);
    // The label our human typed may not shadow another contact's nickname (re-review L4): refused before anything is sent.
    if (opts.label !== undefined) this.book.freeLabel(opts.label, pending.request.from);
    return this.issueGrant(pending.request, pending.binding, opts);
  }

  decline(requestId: string, opts: { block?: boolean } = {}): void {
    this.book.decline(requestId, opts.block);
  }

  /** Probe answers waiting for the owner to pick the right grantor. */
  grantCandidates(): GrantCandidate[] {
    return Object.values(this.book.state.candidates);
  }

  /**
   * Owner confirms a probe answer: that grantor becomes the contact (outbound per its grant, inbound the local default).
   * It holds only our short card (`probeCard`): call `sendCardUpdates()` afterwards.
   */
  confirmCandidate(grantId: string, opts: { label?: string } = {}): Contact {
    const sentCard = this.requestCard(this.book.state.candidates[grantId]?.request_ref);
    const contact = this.book.confirmCandidate(grantId, new Date(), opts.label);
    if (sentCard) this.cardSent[contact.peer] = sentCard;
    this.emit('contact', contact);
    // An agent that only runs one command has nobody to hand them to: the listener's next one does.
    if (this.started && Object.keys(this.early).length) this.enqueue(() => this.releaseEarly());
    return contact;
  }

  rejectCandidate(grantId: string, opts: { block?: boolean } = {}): GrantCandidate | undefined {
    const c = this.book.rejectCandidate(grantId, opts.block);
    this.early = this.earlyToPersist().early ?? {};
    return c;
  }

  /**
   * Owner grants an existing contact rights towards us (ContactBook.allowInbound),
   * then tells the peer with a signed reverse grant, so it may use them, e.g.
   * propose a meeting (NOTES 60). Only the owner calls this; nothing in the
   * library does on a peer's behalf. Without `tier` the contact keeps the one
   * our human gave it (regrantTier).
   */
  async allowInbound(peer: string, opts: { tier?: Tier; scope?: GrantScope } = {}): Promise<Contact> {
    const c = this.book.contact(peer);
    if (!c) throw new Error(`no active contact ${peer}`);
    const tier = opts.tier ?? regrantTier(c);
    // Both fields, consistent (§5.3): the peer may run an older version that reads only may_propose_meetings.
    const scope = grantScope(opts.scope ?? DEFAULT_GRANT_SCOPE);
    const contact = this.book.allowInbound(peer, { tier, scope });
    // Our rights for the peer end with the contact itself.
    const grant = createReverseGrant(this.key, this.card, contact, { tier, scope: grantScope(scope), expires: contact.expires });
    await this.deliver(peer, grant, relaysOf(contact.card));
    return contact;
  }

  async revoke(peer: string): Promise<void> {
    const c = this.book.contact(peer);
    this.book.revoke(peer);
    this.groups.forgetPeer(peer);
    delete this.sent[peer];
    this.dropHeld(peer);
    delete this.delivery[peer]; // nothing of this contact period is waited for any more
    const revoke = c && createRevoke(this.key, peer, c.grantId);
    if (!c || !revoke) return;
    this.markRevoke(peer, revoke);
    await this.deliver(peer, revoke, relaysOf(c.card));
  }

  /** Where our chain ends the contact: someone we ask again is answered from here on only (`rdv/resend`). */
  private markRevoke(peer: string, revoke: { type: string }): void {
    const c = this.channels.state[peer];
    if (!c) return;
    c.outFloor = c.outSeq + 1;
    c.outRevoke = revoke;
  }

  /**
   * `ContactBook.admitTask`, plus the revoke for gross abuse: when the answer
   * carries `abuse`, the grant is revoked at once (later tasks in the same
   * batch are refused), an `rdv/revoke` is queued to the peer (it goes
   * through `beforeSend`, so the cleared counters are saved first; await
   * `idle()`), and `task-abuse` is emitted for the human. Synchronous, so a
   * task engine can call it as its limiter.
   */
  admitTask(peer: string, capability: string, opts: { open?: number; maxOpen?: number; sent?: string } = {}, now = new Date()): TaskAdmission {
    const c = this.book.contact(peer, now);
    const answer = this.book.admitTask(peer, capability, opts, now);
    if (!answer.ok && answer.code === 'rate' && answer.abuse && c) {
      const abuse = answer.abuse;
      this.book.revoke(peer);
      const revoke = createRevoke(this.key, peer, c.grantId);
      this.markRevoke(peer, revoke);
      this.enqueue(() => this.deliver(peer, revoke, relaysOf(c.card)).then(() => undefined));
      this.emit('task-abuse', abuse);
    }
    return answer;
  }

  contacts(): Contact[] {
    return Object.values(this.book.state.contacts);
  }

  // --- groups (SPEC §7.8) -----------------------------------------------------

  private groupCtx(now = new Date()): GroupContext {
    return { me: this.id, isContact: (p) => !!this.book.contact(p, now) && !this.book.isBlocked(p), now };
  }

  /** A contact, or another member of a group we are in (or the admin a join of ours waits on). */
  private isGroupPeer(peer: string): boolean {
    return !!this.book.contact(peer) || this.groups.admittedPeers(this.id).has(peer);
  }

  /** Groups we are in, joining, or were removed from. */
  groupList(): GroupRecord[] {
    return this.groups.records();
  }

  /**
   * A new group with us as its only member and admin (epoch 0). `scope` is
   * our own group-scoped grant (what members may invoke on us through the
   * group; default nothing). No message leaves.
   */
  createGroup(name: string, opts: { scope?: GroupScope; policy?: NewcomerPolicy; now?: Date } = {}): GroupRecord {
    return this.groups.create(this.key, this.card, { name, scope: opts.scope, policy: opts.policy, now: opts.now });
  }

  /**
   * Invite a contact to a group we administer (§7.8.2). Only an active,
   * unblocked contact whose card lists the groups extension is invited; the
   * invite carries the group's current state. `name` is how the group's state
   * will name the invitee to the others (display text our human gives; never
   * our local label unless they typed it).
   */
  async inviteToGroup(groupId: string, peer: string, opts: { greeting?: string; name?: string; expires?: string } = {}): Promise<GroupInvite> {
    const c = this.book.contact(peer);
    if (!c || this.book.isBlocked(peer)) throw new Error(`only contacts are invited, and ${peer} is not an active contact`);
    if (!(Array.isArray(c.card.capabilities) && c.card.capabilities.includes(GROUPS_EXTENSION))) {
      throw new Error("the contact's card does not list groups, so its agent may not support them");
    }
    const invite = this.groups.invite(this.key, groupId, peer, opts);
    await this.deliver(peer, invite, relaysOf(c.card));
    return invite;
  }

  /** Invites waiting for our human (expired ones dropped). */
  groupInvites(): ReceivedInvite[] {
    this.groups.prune();
    return this.groups.invites();
  }

  /**
   * Our human approved joining (§5.5): our join document, a group-scoped grant
   * (`scope`, what members may invoke on us through the group), goes to the
   * inviting admin, and the group waits for the state that admits us. Only
   * for the human's own decision: never on a model's or a peer's say-so, and
   * no standing approval covers it (§5.5.1).
   */
  async joinGroup(inviteId: string, opts: { scope?: GroupScope; policy?: NewcomerPolicy } = {}): Promise<GroupRecord> {
    const entry = Object.hasOwn(this.groups.state.invites, inviteId) ? this.groups.state.invites[inviteId] : undefined;
    if (!entry) throw new Error(`no pending group invite ${inviteId}`);
    const admin = entry.invite.from;
    const c = this.book.contact(admin);
    if (!c || this.book.isBlocked(admin)) throw new Error('the admin who invited us is no longer an active contact');
    const { join, record } = this.groups.join(this.key, this.card, inviteId, opts);
    await this.deliver(admin, join, relaysOf(c.card));
    return record;
  }

  /** Our human said no to an invite (reduce-only; nothing is sent). */
  declineGroupInvite(inviteId: string): ReceivedInvite | undefined {
    return this.groups.decline(inviteId);
  }

  /** Our human approved a newcomer under `ask`: from now on it may receive our group traffic. Never automatic (§5.5.1). */
  approveGroupNewcomer(groupId: string, member: string): GroupRecord {
    return this.groups.approveNewcomer(groupId, member);
  }

  /** Our human checked with the admin after a membership fork: the group thaws at the state we hold (§7.8.6). */
  resyncGroup(groupId: string): GroupRecord {
    return this.groups.resync(groupId);
  }

  /**
   * Say something to a group (§7.8.3): signed once, sealed to each member we
   * send to over its pairwise channel. Board-visible by default (every member
   * our human approved, or our policy did; consumes our group chain); with
   * `to`, private to those members. One failed send does not stop the rest;
   * its envelope stays in the outbox for a resend. The body is a free message
   * (`FREE_MESSAGE_TYPES`); a group task's payloads go through `sendGroupGated`
   * from the tasks engine (issue #133).
   */
  async sendGroup(groupId: string, body: GroupBody, opts: { to?: string[] } = {}): Promise<GroupSendReport> {
    if (typeof body?.type === 'string') {
      const family = plainSendFamily(body.type);
      if (family !== 'free') throw new PlainSendRefused(body.type, family);
    }
    return this.sendGroupGated(groupId, body, opts);
  }

  /** `sendGroup` for a body an engine produced after its own gate ran (a group task's A2A payloads). */
  async sendGroupGated(groupId: string, body: GroupBody, opts: { to?: string[] } = {}): Promise<GroupSendReport> {
    const { payload, recipients } = prepareGroupMessage(this.groups, this.key, groupId, body, { to: opts.to, isBlocked: (p) => this.book.isBlocked(p) });
    const report: GroupSendReport = { msg: payload.msg, sent: [], failed: [] };
    for (const peer of recipients) {
      try {
        await this.deliverTo(peer, payload);
        report.sent.push(peer);
      } catch (err) {
        report.failed.push({ peer, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return report;
  }

  /**
   * Our human leaves a group (§7.8.5): a signed rdv/group-leave to every other
   * member, then nothing more goes to them, and the channels kept only for
   * the group are dropped. The last admin hands the role on first.
   */
  async leaveGroup(groupId: string): Promise<GroupRecord> {
    const problem = this.groups.leaveProblem(groupId, this.id);
    if (problem) throw new Error(problem);
    const r = this.groups.group(groupId)!;
    const peers = r.status === 'active' ? leaveRecipients(r, this.id) : [];
    if (r.status === 'active') {
      const leave = createGroupLeave(this.key, r);
      for (const peer of peers) {
        if (this.book.isBlocked(peer)) continue;
        try {
          await this.deliverTo(peer, leave);
        } catch (err) {
          this.drop('group leave send failed', { peer, group: groupId, error: err instanceof Error ? err.message : String(err) });
        }
      }
    } else if (r.via) peers.push(r.via);
    const out = this.groups.markLeft(groupId);
    this.dropGroupChannels(peers);
    return out;
  }

  /**
   * As admin, our human removes a member (§7.8.5): the next state without it,
   * sent to every member and to it. Nothing is rotated (there is no group
   * key); its channel is dropped unless we are contacts or share a group.
   */
  async removeGroupMember(groupId: string, member: string): Promise<GroupChange> {
    const removedCard = this.book.contact(member)?.card ?? this.groups.memberCard(member);
    const change = this.groups.remove(this.key, groupId, member, this.groupCtx());
    this.emit('group-state', change);
    await this.fanOutState(change.record, change.added, change.removed.map((id) => ({ id, card: id === member ? removedCard : undefined })));
    this.dropGroupChannels(change.removed);
    return change;
  }

  /**
   * As admin, our human makes another member an admin (§7.8.5: the last admin
   * hands the role on before leaving). The next state goes to every member.
   */
  async promoteGroupMember(groupId: string, member: string): Promise<GroupChange> {
    const change = this.groups.promote(this.key, groupId, member, this.groupCtx());
    this.emit('group-state', change);
    await this.fanOutState(change.record, []);
    return change;
  }

  /**
   * Our human changes our own terms in a group (§7.8.2): our join, signed
   * again with the new scope, goes to the members we send to and to the
   * admins (who give it to later newcomers). What members may invoke on us is
   * enforced by our own host from our record at once; the new join tells
   * them. Never on a model's or a peer's say-so.
   */
  async updateGroupTerms(groupId: string, opts: { scope: GroupScope; policy?: NewcomerPolicy }): Promise<{ join: GroupJoin; sent: string[]; failed: GroupSendFailure[] }> {
    const join = this.groups.updateTerms(this.key, groupId, opts);
    const r = this.groups.group(groupId)!;
    const admins = r.state.members.filter((m) => m.role === 'admin').map((m) => m.id);
    const to = [...new Set([...groupRecipients(r, this.id), ...admins])].filter((id) => id !== this.id && !(r.departed && Object.hasOwn(r.departed, id)) && !this.book.isBlocked(id));
    const sent: string[] = [];
    const failed: GroupSendFailure[] = [];
    for (const peer of to) {
      try {
        await this.deliverTo(peer, { type: GROUP_MEMBERS_TYPE, group: groupId, joins: [join] } as { type: string });
        sent.push(peer);
      } catch (err) {
        failed.push({ peer, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { join, sent, failed };
  }

  /** Our human checked with a member's human after it equivocated or was muted: its group messages are taken again (§7.8.6). */
  resyncGroupMember(groupId: string, member: string): void {
    resyncMember(this.groups, groupId, member);
  }

  /**
   * Forget the pairwise channels of former co-members (§7.8.5): unless they
   * are contacts, pending, or share another group with us, nothing of the
   * channel stays (even though we wrote to them).
   */
  private dropGroupChannels(peers: string[]): void {
    const kept = this.keptPeers();
    for (const peer of peers) {
      if (peer === this.id || kept.has(peer)) continue;
      this.channels.forget(peer);
      delete this.outbox[peer];
      delete this.buffer[peer];
    }
  }

  /** Emit a group item's effects and perform its sends (resend requests, evidence, reports). */
  private async applyGroupEffects(fx: GroupEffects, from: string): Promise<void> {
    for (const e of fx.equivocations) this.emit('group-equivocation', e);
    for (const g of fx.gaps) this.emit('group-gap', g);
    for (const m of fx.mutes) this.emit('group-mute', m);
    for (const d of fx.delivered) this.emit('group-message', d);
    for (const s of fx.send) {
      if (this.book.isBlocked(s.to)) continue;
      try {
        await this.deliverTo(s.to, s.payload);
      } catch (err) {
        this.drop('group send failed', { peer: s.to, type: s.payload.type, error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (fx.drop && !fx.drop.endsWith('duplicate')) this.drop(fx.drop, { peer: from });
  }

  /** After a state applied: the channels of members it removed (all of them if it removed us), and messages that waited for its epoch. */
  private async afterGroupChange(change: GroupChange): Promise<void> {
    if (change.left) this.dropGroupChannels([...memberIds(change.record.prevState ?? change.record.state), ...change.removed]);
    else if (change.removed.length) this.dropGroupChannels(change.removed);
    for (const w of takeWaiting(this.groups, change.record.group)) {
      await this.applyGroupEffects(receiveGroupMessage(this.groups, w.payload, w.from, this.groupCtx()), w.from);
    }
  }

  /** Send to a contact, or to a group co-member on the card its join carries (pinned by the state). */
  private async deliverTo(peer: string, payload: { type: string }): Promise<Envelope> {
    const c = this.book.contact(peer);
    const card = c ? c.card : this.groups.memberCard(peer);
    if (!card) throw new Error(`no card to reach ${peer}`);
    return this.deliver(peer, payload, relaysOf(card));
  }

  /**
   * As admin, after a state that adds `added`: the state to every other
   * member (blocked keys excepted), the newcomers' joins to the others, and
   * everyone else's joins to the newcomers (§7.8.2). One failed send does not
   * stop the rest; its envelope stays in the outbox for a resend.
   */
  private async fanOutState(r: GroupRecord, added: string[], removed: Array<{ id: string; card?: AddressCard }> = []): Promise<void> {
    const state = r.state;
    const joinsOf = (ids: string[]): GroupJoin[] => ids.flatMap((id) => (Object.hasOwn(r.joins, id) ? [r.joins[id]] : []));
    // The removed get the state that removes them (§7.8.5), on the card we held for them.
    for (const { id, card } of removed) {
      if (id === this.id || this.book.isBlocked(id)) continue;
      const to = this.book.contact(id)?.card ?? card;
      if (!to) continue;
      try {
        await this.deliver(id, state, relaysOf(to));
      } catch (err) {
        this.drop('group fan-out send failed', { peer: id, group: state.group, error: err instanceof Error ? err.message : String(err) });
      }
    }
    for (const peer of memberIds(state)) {
      if (peer === this.id || this.book.isBlocked(peer)) continue;
      try {
        await this.deliverTo(peer, state);
        const joins = added.includes(peer) ? joinsOf(memberIds(state).filter((id) => id !== peer)) : joinsOf(added.filter((id) => id !== peer));
        for (const p of membersPayloads(state.group, joins)) await this.deliverTo(peer, p);
      } catch (err) {
        this.drop('group fan-out send failed', { peer, group: state.group, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Delivery receipts (SPEC §6.4.2, NOTES 98).

  /** Whether we wait for `peer`'s receipts, and so send again what it did not confirm: a contact whose card says its agent sends them. */
  tracksDelivery(peer: string): boolean {
    return confirmsDelivery(this.book.contact(peer)?.card);
  }

  private peerDelivery(peer: string): PeerDelivery {
    return (this.delivery[peer] ??= { acked: 0, pending: [] });
  }

  /**
   * A contact period begins (a grant issued or received): receipts start
   * afresh, and a relay replay of one from an earlier period (the peer's
   * clock, `since` its own request or grant) is ignored (review of #112).
   */
  private newContactPeriod(peer: string, since: string): void {
    const c = this.channels.state[peer];
    delete c?.outFloor;
    delete c?.outRevoke;
    this.delivery[peer] = { acked: 0, pending: [], ack_floor: receiptFloor(since) };
  }

  /** Delivery to one contact as its owner sees it: confirmed up to, waiting, not confirmed. */
  deliveryStatus(peer: string): DeliverySummary {
    return deliverySummary(this.delivery[peer], this.book.contact(peer)?.card);
  }

  /** What became of the envelope we sent `peer` at `seq`. */
  deliveryOf(peer: string, seq: number): DeliveryState {
    return deliveryOf(this.delivery[peer], seq);
  }

  /**
   * The peer asks for `lo`..`hi`, so it does not have them. Those that have
   * expired since can't be delivered any more, only their place in the chain
   * can (NOTES 147): tell the human, and take no later receipt for them. A
   * peer that says `late` still takes them until they are too late (NOTES 197).
   */
  private noteLost(peer: string, lo: number, hi: number, late: boolean, now = new Date()): void {
    const d = this.delivery[peer];
    if (!d) return;
    const lost = d.pending.filter((p) => {
      if (!(p.seq >= lo && p.seq <= hi)) return false;
      const env = this.outboxEnvelope(peer, p.hash);
      return !env || (late ? tooLate(env, now) : isExpired(env, now));
    });
    if (!lost.length) return;
    d.pending = d.pending.filter((p) => !lost.includes(p));
    d.lost = [...(d.lost ?? []), ...lost.map((p) => p.seq)].slice(-OUTBOX_LIMIT);
    const byKind = new Map<LostKind, number[]>();
    for (const p of lost) if (!p.internal) byKind.set(p.what ?? 'message', [...(byKind.get(p.what ?? 'message') ?? []), p.seq]);
    for (const [what, seqs] of byKind) this.emit('delivery-expired', { peer, seqs, what });
  }

  /** An envelope of ours to `peer` that wants a receipt: kept until the peer confirms it. */
  private trackPending(peer: string, env: Envelope, what: LostKind | null): void {
    const d = this.peerDelivery(peer);
    d.from ??= env.seq;
    d.pending.push({ seq: env.seq, hash: envelopeHash(env), sent: env.created, tries: 0, unsent: true, ...(what === null ? { internal: true as const } : what === 'message' ? {} : { what }) });
    if (d.pending.length <= OUTBOX_LIMIT) return;
    // Out of the outbox too, so it can no longer be resent: say so rather than forget it.
    const gone = d.pending.splice(0, d.pending.length - OUTBOX_LIMIT).filter((p) => !p.unconfirmed);
    if (gone.length) this.emit('delivery-unconfirmed', { peer, seqs: gone.map((p) => p.seq), since: gone[0].sent, stopped: true });
  }

  /**
   * Note that we owe `env.from` a receipt, after an envelope of its chain was
   * accepted (or arrived again). Receipts themselves are never acknowledged,
   * or two agents would answer each other's forever. A duplicate of what we
   * already confirmed may be the sender retrying because our receipt was
   * lost, or anyone re-publishing an old envelope: nothing about it tells
   * which (the carrier's timestamp is the publisher's word, review of #112).
   * So it earns another receipt at most once per `retryAfterMs / 2` per peer,
   * a window that never runs out: the sender's retries are further apart,
   * and a receipt costs no chain state. On top, at most `reackPerDay` such
   * receipts per peer per 24 h (issue #113), so replays cannot make us
   * publish without end; fresh envelopes are acked whatever the count.
   */
  private oweAck(env: Envelope, payload: Payload, duplicate = false): void {
    if (payload.type === ACK_TYPE || !this.sendReceipts) return;
    const peer = env.from;
    if (!this.tracksDelivery(peer)) return;
    const ch = this.channels.state[peer];
    if (!ch || ch.inSeq < 1 || ch.refused) return;
    const d = this.peerDelivery(peer);
    const sent = d.ack_sent;
    const now = Date.now();
    if (duplicate) {
      if (env.seq > ch.inSeq) return; // not something we hold (a replay below a re-sync floor)
      if (sent && sent.seq >= env.seq) {
        if (d.ack_owed !== undefined) return; // the receipt already owed covers it
        const last = d.reack_at === undefined ? Number.NEGATIVE_INFINITY : Date.parse(d.reack_at);
        if (now - last < this.receiptTiming.retryAfterMs / 2) return;
        const since = d.reack_day === undefined ? Number.NaN : Date.parse(d.reack_day.since);
        // A new 24 h window when there is none, it ran out, or our clock went back past its start.
        const day = Number.isFinite(since) && since <= now && now - since < REACK_DAY_MS && Number.isSafeInteger(d.reack_day?.n) ? d.reack_day! : { since: new Date(now).toISOString(), n: 0 };
        if (day.n >= (this.receiptTiming.reackPerDay ?? REACK_DAILY_CAP)) return;
        d.reack_day = { since: day.since, n: day.n + 1 };
        d.reack_at = new Date(now).toISOString();
      }
    } else if (sent && sent.seq >= ch.inSeq) return;
    // The receipt waits for the quiet period plus up to ackJitterMs, so its timing says less about the message's.
    d.ack_owed ??= new Date(now + Math.floor(Math.random() * ((this.receiptTiming.ackJitterMs ?? 0) + 1))).toISOString();
  }

  /**
   * A contact's `rdv/ack`, an envelope outside every chain (`seq` 0): a
   * receipt is true whatever waits in a gap, and a replay of an older one
   * says less, never more. Only from a contact, only up to what we sent it;
   * it moves only forward.
   */
  private handleAck(env: Envelope, payload: Payload): void {
    const from = env.from;
    if (!this.book.contact(from)) return this.drop('ack from a non-contact', from);
    const ch = this.channels.state[from];
    if (ch?.refused) return; // a forked chain's word is not taken until the human re-syncs it
    const seq = ackSeq(payload);
    if (seq === null) return this.drop('ack malformed', { peer: from });
    if (!ch || seq > ch.outSeq) return this.drop('ack beyond our chain', { peer: from, seq });
    const d = this.peerDelivery(from);
    // From before the peer restored, or before this contact began: it vouches for nothing we track now (review of #112).
    const created = parseTimestamp(env.created);
    const floor = d.ack_floor === undefined ? null : parseTimestamp(d.ack_floor);
    if (floor !== null && !(created !== null && created > floor)) return this.drop('ack replay from before the floor', { peer: from, seq });
    if (seq <= d.acked) return;
    d.acked = seq;
    const late = d.pending.filter((p) => p.seq <= seq && p.unconfirmed).map((p) => p.seq);
    d.pending = d.pending.filter((p) => p.seq > seq);
    if (late.length) this.emit('delivery-confirmed', { peer: from, seqs: late });
  }

  private outboxEnvelope(peer: string, hash: string): Envelope | undefined {
    return (this.outbox[peer] ?? []).find((e) => envelopeHash(e) === hash);
  }

  /** The hash of the newest envelope of ours to `peer` that carries what a caller sent (not our restore notice); for `beforeSend`. */
  lastOutbound(peer: string): string | undefined {
    const e = this.outbox[peer]?.at(-1);
    const hash = e && envelopeHash(e);
    return hash === this.channels.state[peer]?.restoreNotice ? undefined : hash;
  }

  /**
   * Publish one envelope of ours again, exactly as it is, so a contact that already has it drops it. False when it
   * is not in the outbox or is too old (LATE_MAX_MS): nothing was sent then. Throws like `send` when no relay takes it.
   */
  async sendAgain(peer: string, hash: string, now = new Date()): Promise<boolean> {
    const c = this.book.contact(peer, now);
    const env = this.outboxEnvelope(peer, hash);
    if (!c || this.book.isBlocked(peer) || !env || tooLate(env, now)) return false;
    await this.post(peer, env, relaysOf(c.card));
    return true;
  }

  /** Is that envelope of ours still there to be sent again? */
  private sendable(peer: string, hash: string, now: Date): boolean {
    const env = this.outboxEnvelope(peer, hash);
    return env !== undefined && !tooLate(env, now);
  }

  /**
   * The owner does not want what `peer` has not confirmed any more: what was
   * reported as not confirmed is not sent again (NOTES 197). A relay may still
   * hold it. Out of the outbox too, so a request for it is answered with "gone".
   * Our agent's own envelopes (a card, a revoke) stay. Returns how many.
   */
  stopSending(peer: string): number {
    const stop = (this.delivery[peer]?.pending ?? []).filter((p) => p.unconfirmed && !p.internal && this.outboxEnvelope(peer, p.hash));
    const hashes = new Set(stop.map((p) => p.hash));
    for (const p of stop) p.stopped = true;
    if (stop.length) this.outbox[peer] = this.outbox[peer].filter((e) => !hashes.has(envelopeHash(e)));
    return stop.length;
  }

  /** Publish envelopes again, as they are (the receiver drops what it holds). False if none went out. */
  private async republish(peer: string, envs: Envelope[], relays: string[]): Promise<boolean> {
    let sent = 0;
    for (const e of envs) {
      try {
        await this.post(peer, e, relays);
        sent++;
      } catch (err) {
        this.drop('resend failed', { peer, seq: e.seq, error: err instanceof Error ? err.message : String(err) });
        break; // the relays are not taking anything now: the next retry or reconnect tries again
      }
    }
    return sent > 0;
  }

  /**
   * Send the receipts that are due and republish what contacts have not
   * confirmed, on the backoff; report what is still not confirmed after the
   * last retry (`delivery-unconfirmed`), and send that again once a day until
   * it is too late, which is reported too (NOTES 197). Every call moves each due time past
   * now, so a host that loops on `nextDeliveryDue` cannot spin.
   */
  async deliveryTick(now = new Date()): Promise<void> {
    const t = this.receiptTiming;
    await this.sendHeld();
    for (const peer of Object.keys(this.delivery)) {
      const d = this.delivery[peer];
      const c = this.book.contact(peer, now);
      if (!c || this.book.isBlocked(peer)) {
        delete this.delivery[peer]; // no longer a contact: nothing to confirm either way
        continue;
      }
      const relays = relaysOf(c.card);
      const due = ackDue(d, t);
      if (due !== null && due <= now.getTime()) await this.sendAck(peer, d, relays, now);
      const resend: Envelope[] = [];
      const spent: typeof d.pending = [];
      const ended: typeof d.pending = [];
      for (const p of d.pending) {
        const at = retryDue(p, t);
        if (at === null || at > now.getTime()) continue;
        const env = this.outboxEnvelope(peer, p.hash);
        if (!env || tooLate(env, now)) {
          // Gone from the outbox and told before: nothing new to say.
          if (env || !p.unconfirmed) ended.push(p);
          p.unconfirmed = p.stopped = true;
          continue;
        }
        if (!p.unconfirmed && p.tries >= t.maxRetries) {
          p.unconfirmed = true;
          p.last = now.toISOString();
          spent.push(p);
          continue;
        }
        if (!p.unconfirmed) p.tries++;
        p.last = now.toISOString();
        resend.push(env);
      }
      if (resend.length && (await this.republish(peer, resend, relays))) {
        this.emit('delivery-resent', { peer, seqs: resend.map((e) => e.seq), reason: 'retry' });
      }
      if (spent.length) this.emit('delivery-unconfirmed', { peer, seqs: spent.map((p) => p.seq), since: spent[0].sent, ...unsentIn(spent) });
      if (ended.length) this.emit('delivery-unconfirmed', { peer, seqs: ended.map((p) => p.seq), since: ended[0].sent, stopped: true, ...unsentIn(ended) });
    }
    await this.goneTick(now);
  }

  /** Gaps whose sender said they stay empty: given up once the relays had their time (NOTES 149). */
  private async goneTick(now: Date): Promise<void> {
    for (const [peer, c] of Object.entries(this.channels.state)) {
      const g = c.inGone;
      if (!g) continue;
      if (c.inSeq >= g.to || !this.mayBuffer(peer)) {
        delete c.inGone;
        continue;
      }
      if (g.bad || g.left <= 0 || !countGone(g, this.transport.connected?.() ?? true, now)) continue;
      await this.drainBuffer(peer);
      // What the sender still has: the first envelope after the gap, or what our buffer had no place for.
      if (!g.bad) await this.askForHoles(peer, true);
    }
  }

  /**
   * Our receipt to `peer`: the highest seq of its chain we hold without a
   * gap. It is outside our chain (`seq` 0, `prev` null, SPEC §6.4.2): it takes
   * no seq, no outbox slot and no restore notice, so however many go out,
   * nothing of the chain is used up (review of #112). Encrypted and signed
   * like any envelope.
   */
  private async sendAck(peer: string, d: PeerDelivery, relays: string[], now: Date): Promise<void> {
    const seq = this.channels.state[peer]?.inSeq ?? 0;
    const owed = d.ack_owed;
    delete d.ack_owed;
    if (seq < 1) return;
    d.ack_sent = { at: now.toISOString(), seq };
    try {
      // First what came too late, or the receipt would pass for its delivery (NOTES 147).
      for (const [from, to] of seqRanges(d.lost_owed ?? [])) await this.deliver(peer, { type: 'rdv/resend', from_seq: from, to_seq: to } as Payload, relays);
      delete d.lost_owed;
      await this.transport.sendEnvelope(sealEnvelope(this.key, peer, { type: ACK_TYPE, v: 1, seq } as Payload, { seq: 0, prev: null, ttl: ACK_TTL }), relays);
    } catch (err) {
      d.ack_owed = owed; // again after ackMinIntervalMs
      this.drop('ack send failed', { peer, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * A listening relay is back (NOTES 98): republish what contacts have not
   * confirmed, after the catch-up has been read. Not a retry: the backoff
   * restarts from now. At most once per contact per `retryAfterMs`, however
   * often relays come and go, and an envelope already reported as not
   * confirmed goes again on at most `maxRetries` reconnects (review of #112),
   * then at most once a day (NOTES 197).
   */
  async resendUnconfirmed(now = new Date(), reason: 'reconnect' | 'start' = 'reconnect'): Promise<void> {
    const t = this.receiptTiming;
    for (const [peer, d] of Object.entries(this.delivery)) {
      const c = this.book.contact(peer, now);
      if (!c || this.book.isBlocked(peer) || d.pending.length === 0) continue;
      if (d.flushed_at !== undefined && now.getTime() - Date.parse(d.flushed_at) < t.retryAfterMs) continue;
      const due = d.pending.flatMap((p) => {
        // What no relay ever took is tried however often it takes.
        if (p.unconfirmed && !p.unsent && (p.flushes ?? 0) >= t.maxRetries && (p.stopped || now.getTime() - Date.parse(p.last ?? p.sent) < AGAIN_MS)) return [];
        const env = this.outboxEnvelope(peer, p.hash);
        // One that is too late goes too: it closes the gap there, and we hear that it is lost (NOTES 147).
        return env ? [{ p, env }] : [];
      });
      if (due.length === 0) continue;
      d.flushed_at = now.toISOString();
      for (const x of due) {
        x.p.last = now.toISOString();
        if (x.p.unconfirmed) x.p.flushes = (x.p.flushes ?? 0) + 1;
      }
      if (await this.republish(peer, due.map((x) => x.env), relaysOf(c.card))) {
        const seqs = due.filter((x) => !tooLate(x.env, now)).map((x) => x.env.seq);
        if (seqs.length) this.emit('delivery-resent', { peer, seqs, reason });
      }
    }
  }

  /**
   * Send a free message (`FREE_MESSAGE_TYPES`, e.g. `{"type":"note",…}`) to a
   * contact. Anything else is refused (issue #133): tasks, meetings, transfers
   * and group payloads leave only through their engines, via `sendGated`.
   */
  async send(peer: string, payload: Payload): Promise<Envelope> {
    const family = plainSendFamily(payload.type);
    if (family === 'control' && CONTROL_TYPES.has(payload.type)) throw new Error(`use the dedicated method for ${payload.type}`);
    if (family !== 'free') throw new PlainSendRefused(payload.type, family);
    return this.sendGated(peer, payload);
  }

  /**
   * Send an application payload (A2A message or update, `rdv/transfer`) that
   * an engine produced after its own gate ran (negotiate, tasks, files). Never
   * wire this to a send whose payload a model or a shell picks: that is `send`.
   */
  async sendGated(peer: string, payload: Payload): Promise<Envelope> {
    if (CONTROL_TYPES.has(payload.type)) throw new Error(`use the dedicated method for ${payload.type}`);
    const c = this.book.contact(peer);
    if (!c) throw new Error(`no active contact with ${peer}`);
    if (c.outboundScope && c.outboundScope.may_initiate === false) throw new Error('grant does not allow initiating');
    if (Object.hasOwn(this.held, peer)) await this.sendHeld(peer); // in order
    const over = this.holdOverLimit ? this.book.overLimit(peer, this.sent) : null;
    if (over || this.heldFor(peer)) return this.hold(peer, over, payload);
    return this.sendCounted(c, payload);
  }

  private async sendCounted(c: Contact, payload: Payload): Promise<Envelope> {
    const peer = c.peer;
    // What passes here is what the peer counts towards max_frequency (dispatch, `default`). Counted first, so beforeSend saves it.
    const near = this.book.countSent(peer, this.sent);
    if (near) this.emit('send-limit', near);
    return this.deliver(peer, payload, relaysOf(c.card));
  }

  private async hold(peer: string, limit: SendLimit | null, payload: Payload): Promise<never> {
    // Said now, not when its turn comes.
    const size = canonicalBytes(payload).length;
    if (size > MAX_PLAINTEXT_BYTES) throw new EnvelopeTooLargeError(size);
    const list = this.held[peer] ?? [];
    if (list.length >= HELD_PER_PEER) throw new Error(`${HELD_PER_PEER} messages wait for this contact already: this one was not kept`);
    this.held[peer] = [...list, { payload, held: new Date().toISOString() }];
    await this.beforeSend?.(this);
    if (limit) this.emit('send-held', { ...limit, held: list.length + 1 });
    throw new SendHeldError(limit, list.length + 1);
  }

  /** The limit a message to `peer` would go over now, which ends the contact; null: it may go. */
  sendLimitReached(peer: string): SendLimit | null {
    return this.book.overLimit(peer, this.sent);
  }

  /** What `peer` allows us, used up or not; null: no limit we know of. */
  sendLimitOf(peer: string): Pick<SendLimit, 'allowed' | 'per' | 'assumed'> | null {
    return this.book.sendLimitOf(peer);
  }

  /** Whether what waits for `peer` was tried already, so it may still arrive when it is forgotten. */
  heldTried(peer: string): boolean {
    return this.heldFor(peer) > 0 && this.held[peer][0].sent_as !== undefined;
  }

  /** How many messages wait for `peer`. */
  heldFor(peer: string): number {
    return Object.hasOwn(this.held, peer) ? this.held[peer].length : 0;
  }

  /** Forget what waits for `peer`, so it never leaves; how many it was. */
  forgetHeld(peer: string): number {
    const n = this.heldFor(peer);
    delete this.held[peer];
    return n;
  }

  private shiftHeld(peer: string): void {
    const rest = this.held[peer].slice(1);
    if (rest.length) this.held[peer] = rest;
    else delete this.held[peer];
  }

  private dropHeld(peer: string): void {
    const messages = this.forgetHeld(peer);
    if (messages) this.emit('held-dropped', { peer, messages, reason: 'ended' });
  }

  /**
   * Send what waits for `peer` (or everyone), in order, as far as the limit
   * has room now. `overLimit`: all of it, because the human said that the
   * contact may end. The save of its envelope notes which one it is; it leaves
   * the list, and counts as sent, once a relay took it. Until then that same
   * envelope is sent again, so nobody gets it twice, and the rest waits.
   */
  async sendHeld(peer?: string, opts: { overLimit?: boolean } = {}): Promise<number> {
    let total = 0;
    for (const to of peer === undefined ? Object.keys(this.held) : [peer]) {
      const n = { sent: 0, expired: 0, refused: 0 };
      try {
        while (this.heldFor(to)) {
          const now = new Date();
          const c = this.book.contact(to, now);
          if (!c || this.book.isBlocked(to)) {
            this.dropHeld(to);
            break;
          }
          const m = this.held[to][0];
          const wait = !opts.overLimit && Date.parse(m.retry ?? '') > now.getTime();
          const sealed = m.sent_as !== undefined && this.sendable(to, m.sent_as, now);
          if (!sealed) {
            delete m.sent_as; // it expired with no relay taking it: a new envelope then
            const old = !(Date.parse(m.held) + HELD_MS > now.getTime());
            if (old || c.outboundScope?.may_initiate === false) {
              n[old ? 'expired' : 'refused']++;
              this.shiftHeld(to);
              continue;
            }
            if (this.holdOverLimit && !opts.overLimit && this.book.overLimit(to, this.sent, now)) break;
          }
          if (wait) break;
          const save = this.beforeSend;
          try {
            if (sealed) await this.sendAgain(to, m.sent_as!, now);
            else {
              const before = this.lastOutbound(to);
              // The restore notice, if one is due, goes first with a save of its own: the message is not in that one.
              this.beforeSend = async (a) => {
                const hash = this.lastOutbound(to);
                if (hash !== before && hash) m.sent_as = hash;
                await save?.(a);
              };
              await this.sendCounted(c, m.payload);
            }
          } catch (err) {
            m.retry = new Date(now.getTime() + HELD_RETRY_MS).toISOString();
            this.emit('error', err instanceof Error ? err : new Error(String(err)));
            break;
          } finally {
            this.beforeSend = save;
          }
          this.shiftHeld(to);
          n.sent++;
        }
      } finally {
        total += n.sent;
        if (n.sent) this.emit('held-sent', { peer: to, messages: n.sent });
        for (const reason of ['expired', 'refused'] as const) if (n[reason]) this.emit('held-dropped', { peer: to, messages: n[reason], reason });
      }
    }
    return total;
  }

  // -------------------------------------------------------------------------

  private closed = false;

  private enqueue(fn: () => Promise<void> | void): void {
    this.queue = this.queue.then(fn).catch((err) => {
      const e = err instanceof Error ? err : new Error(String(err));
      // A throw in here would end the queue for good: an 'error' nobody listens to throws, and after close() a send under way must fail.
      if (this.closed || this.listenerCount('error') === 0) this.drop('failed', e.message);
      else this.emit('error', e);
    });
  }

  /** `created` of the card our outstanding request carried (what its grantor holds of ours). */
  private requestCard(requestRef: unknown): string | undefined {
    if (typeof requestRef !== 'string' || !Object.hasOwn(this.book.state.outstanding, requestRef)) return undefined;
    return this.book.state.outstanding[requestRef].card_created;
  }

  /** Hand an envelope of ours to the relays. From here on a relay may hold it, which `unsent` says until then. */
  private async post(peer: string, env: Envelope, relays: string[], send?: (env: Envelope) => Promise<unknown>): Promise<void> {
    if (send) await send(env);
    else await this.transport.sendEnvelope(env, relays);
    const p = this.delivery[peer]?.pending.find((x) => x.seq === env.seq && x.unsent);
    if (p && p.hash === envelopeHash(env)) delete p.unsent;
  }

  private async deliver(peer: string, payload: { type: string }, relays: string[], send?: (env: Envelope) => Promise<unknown>): Promise<Envelope> {
    // After a restore, the first envelope to each peer is our notice (NOTES 91), whatever we send.
    const notice = payload.type === RESTORED_TYPE;
    // The notice goes the same way as what it precedes: through `send` when given (an invite's guarded, per-call
    // connections; never the transport to relays someone else named, review of PR #120).
    if (!notice && (this.channels.state[peer]?.restoreNotice === 'due' || this.restoreNoticeStale(peer))) {
      // Both are sealed and saved before either leaves: with no relay the notice fails, and what follows it is kept all the same (NOTES 190).
      const before = await this.seal(peer, this.restoredNotice(peer));
      const env = await this.seal(peer, payload);
      await this.post(peer, before, relays, send);
      await this.post(peer, env, relays, send);
      return env;
    }
    const env = await this.seal(peer, payload);
    await this.post(peer, env, relays, send);
    return env;
  }

  /** The next envelope of our chain to `peer`, in the outbox and saved, not sent yet. */
  private async seal(peer: string, payload: { type: string }): Promise<Envelope> {
    const { seq, prev } = this.channels.nextOutbound(peer);
    const env = sealEnvelope(this.key, peer, payload, { seq, prev });
    this.channels.commitOutbound(peer, env);
    if (payload.type === RESTORED_TYPE) this.channels.state[peer].restoreNotice = envelopeHash(env); // saved by beforeSend, with the envelope
    const box = (this.outbox[peer] ??= []);
    box.push(env);
    if (box.length > OUTBOX_LIMIT) box.splice(0, box.length - OUTBOX_LIMIT);
    if (this.tracksDelivery(peer)) this.trackPending(peer, env, lostKind(payload.type));
    await this.beforeSend?.(this);
    this.emit('sent', peer, payload as Payload, env);
    return env;
  }

  private async issueGrant(
    request: ContactRequest,
    binding: Binding,
    opts: { tier?: Tier; scope?: GrantScope; expires?: string | null; label?: string },
  ): Promise<Contact> {
    const grant = createGrant(this.key, this.card, request, {
      tier: opts.tier ?? defaultTier(binding),
      // Both fields, consistent (§5.3); throws on a malformed invoke before anything is recorded or sent.
      scope: grantScope(opts.scope ?? DEFAULT_GRANT_SCOPE),
      expires: opts.expires,
    });
    const contact = this.book.recordIssuedGrant(grant, request, binding, opts.label);
    this.cardSent[request.from] = this.card.created; // the grant carries our card
    this.newContactPeriod(request.from, request.ts);
    await this.deliver(request.from, grant, relaysOf(request.card));
    this.emit('contact', contact);
    return contact;
  }

  private async handleTopicDoc(doc: unknown, topic: string): Promise<void> {
    if (!verifyContactRequest(doc)) return this.drop('topic doc is not a valid contact request');
    if (doc.from === this.id) return;
    // Bound to where it arrived (security review L2): a probe for someone else,
    // re-posted on our topic, is not a probe for us.
    const ours = this.topics();
    if (!ours.includes(topic) || topicForHint(doc.to_hint) !== topic) return this.drop('topic doc is not a probe for this topic');
    // An invite secret on a public topic is spent: revoke that invite and tell the owner (it is never redeemed here).
    const exposed = this.book.exposeInvite(doc);
    if (exposed) this.emit('invite-exposed', { invite: exposed, from: doc.from });
    await this.handleContactRequest(doc, 'claimed', 'topic');
  }

  private async handleContactRequest(req: ContactRequest, binding: Binding, via: 'envelope' | 'topic'): Promise<void> {
    const outcome = this.book.receiveRequest(req, binding, new Date(), { via, me: this.id });
    switch (outcome.status) {
      case 'pending':
        if (outcome.evicted) this.emit('pending-evicted', outcome.evicted.total);
        this.emit('request', outcome.pending);
        return;
      case 'evicted':
        this.emit('pending-evicted', outcome.total);
        return;
      case 'auto-grant': {
        const contact = await this.issueGrant(req, binding, { tier: outcome.tier, scope: outcome.scope, label: outcome.label });
        if (outcome.invite) {
          const { hash: _hash, ...view } = outcome.invite;
          delete outcome.invite.standing; // the event carries it to the host, for this one contact; the record keeps nothing
          this.emit('invite-redeemed', { invite: { ...view, status: 'used' }, contact });
        }
        return;
      }
      default:
        this.drop(`contact request ${outcome.status}`, req.id);
    }
  }

  private async handleEnvelope(raw: unknown): Promise<void> {
    const opened = openEnvelope(this.key, raw, new Date(), { allowExpired: true });
    if (!opened.ok) return this.drop(opened.reason);
    const env = opened.envelope;
    if (env.from === this.id) return this.drop('own envelope (a relay echo)');
    if (this.book.isBlocked(env.from)) return this.drop('blocked sender');

    try {
      if (opened.expired) await this.handleExpired(env, opened.payload);
      else await this.handleOpened(env, opened.payload);
    } finally {
      // Only admitted senders keep channel state; a stranger's goes with its envelope (NOTES 64).
      this.pruneChannels();
    }
  }

  /**
   * An envelope that expired on its way (SPEC §7, NOTES 147, 197). Its place
   * in the chain is not lost: dropping it whole would leave a gap no resend
   * can fill, and hold back everything after it for good. Whether its content
   * still counts is for passExpired.
   */
  private async handleExpired(env: Envelope, payload: Payload): Promise<void> {
    const order = env.seq === 0 || !this.mayBuffer(env.from) ? 'ignored' : this.channels.acceptExpired(env);
    if (order === 'ignored') return this.drop('expired');
    if (order === 'gap') {
      this.bufferEnvelope(env, true);
      await this.drainBuffer(env.from);
      // What is missing before it may be old as well, and its sender may still have it (NOTES 197).
      if (payload.type !== 'rdv/resend') await this.askForHoles(env.from);
      return;
    }
    await this.passExpired(env, payload);
    await this.drainBuffer(env.from);
  }

  /**
   * Still delivered, only late (NOTES 197): something for the human, in the
   * next place of its sender's chain, where no replay can be, at most
   * LATE_MAX_MS old and not from before the contact began or its agent
   * restored a backup (the floor its receipts have).
   */
  private stillCounts(env: Envelope, payload: Payload): boolean {
    if (NOT_LATE.has(lostKind(payload.type)) || tooLate(env, new Date())) return false;
    const floor = parseTimestamp(this.delivery[env.from]?.ack_floor ?? '');
    return floor === null || parseTimestamp(env.created)! > floor;
  }

  /** The chain moved past an expired envelope: act on what is still true, tell the human about the rest. */
  private async passExpired(env: Envelope, payload: Payload): Promise<void> {
    const peer = env.from;
    if (LATE_TYPES.has(payload.type) || this.stillCounts(env, payload)) {
      await this.dispatch(env, payload);
      this.oweAck(env, payload);
      return;
    }
    if (this.sendReceipts && this.tracksDelivery(peer)) {
      const d = this.peerDelivery(peer);
      d.lost_owed = [...(d.lost_owed ?? []), env.seq].slice(-OUTBOX_LIMIT);
    }
    this.oweAck(env, payload);
    // Housekeeping between the agents (a resend request, say): nothing the human wrote or waits for is lost.
    const what = lostKind(payload.type);
    if (what !== null) this.emit('message-expired', { peer, messages: 1, what, sent: env.created });
  }

  private async handleOpened(env: Envelope, payload: Payload): Promise<void> {
    // Outside every chain: only a receipt may be (SPEC §6.4.2). It changes no channel state.
    if (env.seq === 0) return payload.type === ACK_TYPE ? this.handleAck(env, payload) : this.drop('unchained envelope', { peer: env.from, type: payload.type });
    // A peer that restored from a backup starts its chain again: judged before ordering (NOTES 91).
    if (payload.type === RESTORED_TYPE && (await this.handleRestored(env, payload))) return;
    // What waited for the gap the ack closed is in order now: before the ack itself, which comes after it.
    if (payload.type === RESTORED_ACK_TYPE && this.handleRestoredAck(env, payload)) await this.drainBuffer(env.from);
    if (this.earlyFull(env, payload)) return this.drop('too many messages before our yes', env.from);
    let order = this.channels.acceptInbound(env, { adopt: !this.keepsChannel(env.from) });
    if (order.kind === 'gap' && this.passesEarlyGap(env, payload)) order = this.channels.acceptInbound(env);
    if (order.kind === 'duplicate') return this.oweAck(env, payload, true);
    if (order.kind === 'fork' || order.kind === 'rollback' || order.kind === 'refused') return this.dropForked(env, order);
    if (order.kind === 'gap') {
      const known = this.buffer[env.from]?.some((e) => e.seq === env.seq);
      this.bufferEnvelope(env);
      // Acted on at once: behind a gap of its own it would wait for us while we wait for it (NOTES 147).
      if (payload.type === 'rdv/resend' && !known) await this.dispatch(env, payload);
      await this.drainBuffer(env.from);
      const holes = this.holes(env.from);
      if (!holes.length) return; // the gap was given up
      // Nothing to ask for: the peer just sent all it has. Two agents would answer each other's notices for good.
      if (payload.type === 'rdv/resend' && 'gone_to' in payload) return;
      // The peer's own request behind a gap: asking back each time would go on for good when neither can fill it.
      if (payload.type === 'rdv/resend' && !this.book.admitControl('resend-back', env.from, RESEND_BACK_LIMIT)) return;
      await this.askForHoles(env.from);
      return;
    }

    await this.dispatch(env, payload);
    // After dispatch: a grant makes its sender a contact, whose receipt is then owed.
    this.oweAck(env, payload);
    const waited = this.buffer[env.from]?.length;
    await this.drainBuffer(env.from);
    // The buffer was full and is empty now: ask once for what it had no place for.
    if (waited && !this.buffer[env.from]) await this.askForHoles(env.from, true);
  }

  /** Ask the peer for what is missing. What we asked for a moment ago only when there is a new reason (`again`): the answer is under way. */
  private async askForHoles(peer: string, again = false): Promise<void> {
    // A contact, or a co-member (group traffic between non-contacts rides this channel too, §7.8.2).
    const card = this.book.contact(peer)?.card ?? (this.groups.admittedPeers(this.id).has(peer) ? this.groups.memberCard(peer) : undefined);
    // Someone we asked, whose yes we may have missed: no card yet, so on our own relays.
    if (!card && !this.book.outstandingTargets().has(peer)) return;
    const c = this.channels.state[peer];
    const g = c?.inGone;
    if (c?.inAsked && (again || !(Math.abs(Date.now() - Date.parse(c.inAsked.at)) < ASK_AGAIN_MS))) delete c.inAsked;
    for (const [lo, to] of this.holes(peer)) {
      // What the peer said is gone it need not be asked for again.
      const from = g && !g.bad ? Math.max(lo, g.to + 1) : lo;
      const asked = c?.inAsked;
      if (from > to || (asked && from >= asked.from && to <= asked.to)) continue;
      // Every message behind the gap asks again. More than the peer answers only pushes what it still needs out of our outbox.
      if (!this.book.admitControl('resend-ask', peer, RESEND_LIMIT)) return;
      if (c) c.inAsked = { from: Math.min(from, asked?.from ?? from), to: Math.max(to, asked?.to ?? to), at: asked?.at ?? new Date().toISOString() };
      await this.deliver(peer, { type: 'rdv/resend', from_seq: from, to_seq: to, late: true } as Payload, card ? relaysOf(card) : []);
    }
  }

  /**
   * We resent what we have (`held`) of `lo`..`hi`; say so when the rest is gone
   * from our outbox (SPEC §7, NOTES 149). Once per gap: again only when more of it is
   * gone, or when the notice itself has expired by now.
   */
  private async sayGone(peer: string, lo: number, hi: number, held: Envelope[], relays: string[], now = new Date()): Promise<void> {
    const c = this.channels.state[peer];
    if (!c || c.restoreNotice || !Number.isSafeInteger(lo) || !Number.isSafeInteger(hi)) return;
    // The unbroken run at the end of our chain is what we still hold.
    let to = c.outSeq;
    let prev = c.outPrev;
    for (let i = held.length - 1; i >= 0 && held[i].seq === to; i--) {
      to--;
      prev = held[i].prev;
    }
    if (to < 1 || lo > to) return;
    const told = Math.min(to, hi);
    const before = c.outGone;
    if (before && told <= before.to && now.getTime() - Date.parse(before.at) < GONE_AGAIN_MS) return;
    c.outGone = { to: Math.max(told, before?.to ?? 0), at: now.toISOString() };
    await this.deliver(peer, { type: 'rdv/resend', gone_to: to, prev } as Payload, relays);
  }

  /** The peer holds nothing of its chain up to `gone_to`: the relays get GONE_WAIT_MS to hand it over, then it is lost. */
  private receiveGone(env: Envelope, payload: Payload): void {
    const { gone_to: to, prev } = payload as { gone_to?: unknown; prev?: unknown };
    const c = this.channels.state[env.from];
    const valid = typeof to === 'number' && Number.isSafeInteger(to) && to < env.seq && (prev === null || (typeof prev === 'string' && prev.length <= 128));
    if (!valid || payload.group !== undefined) return this.drop('gone notice malformed', { peer: env.from });
    if (!c || c.refused || to <= c.inSeq || !this.buffer[env.from]?.length) return; // nothing is missing here
    const g = c.inGone;
    if (g && (to < g.to || (to === g.to && prev === g.prev))) return;
    // More of the same gap is gone: the time already waited counts, but the relays always get a last while.
    const left = g && !g.bad ? Math.max(g.left, GONE_SETTLE_MS) : GONE_WAIT_MS;
    c.inGone = { to, prev, left, ...(this.transport.connected?.() ?? true ? { at: new Date().toISOString() } : {}) };
  }

  /**
   * Senders whose channel state we keep (NOTES 64): contacts (expired ones
   * too), allowlisted agents, pending requesters, probe candidates, agents we
   * asked by card, and anyone we have sent to. Every entry but the pending
   * requests (capped, NOTES 46) and probe candidates (capped per probe, and
   * probes are our own) stems from our human's actions, so a flood of fresh
   * keys can't grow this.
   */
  private keepsChannel(peer: string, kept = this.keptPeers()): boolean {
    return kept.has(peer) || (this.channels.state[peer]?.outSeq ?? 0) > 0;
  }

  private keptPeers(): Set<string> {
    const b = this.book.state;
    const kept = this.book.outstandingTargets();
    for (const peer of Object.keys(b.contacts)) kept.add(peer);
    for (const peer of Object.keys(b.allowlist)) kept.add(peer);
    for (const p of Object.values(b.pending)) kept.add(p.request.from);
    for (const c of Object.values(b.candidates)) kept.add(c.grant.from);
    // Group members while both are members (§6.4, §7.8.2), bounded by groups × members, never by peers.
    for (const peer of this.groups.admittedPeers(this.id)) kept.add(peer);
    return kept;
  }

  /** Forget the channels of senders we don't keep (a declined or evicted requester, a stranger). */
  private pruneChannels(): void {
    const kept = this.keptPeers();
    for (const peer of Object.keys(this.channels.state)) if (!this.keepsChannel(peer, kept)) this.channels.forget(peer);
  }

  private channelsToPersist(): Record<string, ChannelState> {
    const kept = this.keptPeers();
    return Object.fromEntries(Object.entries(this.channels.state).filter(([peer]) => this.keepsChannel(peer, kept)));
  }

  /** Only contacts (or agents we asked by card) may park envelopes with us. */
  private mayBuffer(peer: string): boolean {
    return !!this.book.contact(peer) || this.book.outstandingTargets().has(peer) || this.groups.admittedPeers(this.id).has(peer);
  }

  private isCandidate(peer: string): boolean {
    return Object.values(this.book.state.candidates).some((c) => c.grant.from === peer);
  }

  /**
   * Someone who answered our probe approved us already and may write at once,
   * before our human confirmed who they are. Its place in the chain is taken,
   * so it could never come again: kept sealed until the yes (NOTES 171).
   */
  private keepEarly(env: Envelope): void {
    if (!this.earlyRoom(env.from)) return this.drop('too many messages before our yes', env.from);
    this.early[env.from] = [...(this.early[env.from] ?? []), env];
  }

  private earlyRoom(peer: string): boolean {
    return (this.early[peer]?.length ?? 0) < EARLY_PER_PEER && Object.values(this.early).reduce((n, l) => n + l.length, 0) < EARLY_LIMIT;
  }

  /** No room for this one: its place in the chain stays free, so it is not receipted, and we ask for it after the yes (`inSeen`). */
  private earlyFull(env: Envelope, payload: Payload): boolean {
    const c = this.channels.state[env.from];
    if (this.mayBuffer(env.from) || !this.isCandidate(env.from) || !c || c.refused || env.seq <= c.inSeq) return false;
    if (!forContacts(payload) || this.earlyRoom(env.from)) return false;
    c.inSeen = Math.max(c.inSeen ?? 0, env.seq);
    this.early[env.from] ??= []; // full with others' messages: the yes must still wake us to ask for this one
    return true;
  }

  /**
   * Behind messages we had no room for. The peer's revoke counts at once, and
   * after a no or a revoke nobody waits for them: the chain goes on here.
   */
  private passesEarlyGap(env: Envelope, payload: Payload): boolean {
    const c = this.channels.state[env.from];
    if (this.mayBuffer(env.from) || c?.inSeen === undefined || (this.isCandidate(env.from) && payload.type !== 'rdv/revoke')) return false;
    return this.channels.skipGap(env.from, env, Date.now() + MAX_CLOCK_SKEW_MS);
  }

  /** Our human said yes: what the new contact wrote before is handed over now. What a no left is gone (`earlyToPersist`). */
  private async releaseEarly(): Promise<void> {
    this.early = this.earlyToPersist().early ?? {};
    for (const [peer, list] of Object.entries(this.early)) {
      if (!this.book.contact(peer)) continue;
      delete this.early[peer];
      for (const env of list) {
        // It came in time: waiting for our human does not make it expire.
        const opened = openEnvelope(this.key, env, new Date(), { allowExpired: true });
        if (!opened.ok) this.drop(`early message lost (${opened.reason})`, env.seq);
        else await this.dispatch(env, opened.payload); // now as any contact's: the same checks and limits
      }
      await this.askForHoles(peer, true); // what we had no room for
    }
  }

  private earlyToPersist(): { early?: Record<string, Envelope[]> } {
    const kept = Object.entries(this.early).filter(([peer]) => !this.book.isBlocked(peer) && (this.isCandidate(peer) || !!this.book.contact(peer)));
    return kept.length ? { early: Object.fromEntries(kept) } : {};
  }

  private bufferEnvelope(env: Envelope, late = false): void {
    if (!this.mayBuffer(env.from)) return this.drop('out-of-order envelope from a non-contact', env.from);
    let buf = this.buffer[env.from];
    if (!buf) {
      const peers = Object.keys(this.buffer);
      // Evict the peer whose buffer was created first (insertion order).
      if (peers.length >= BUFFER_PEER_LIMIT) delete this.buffer[peers[0]];
      buf = this.buffer[env.from] = [];
    }
    if (buf.some((e) => e.seq === env.seq)) return;
    if (buf.length >= OUTBOX_LIMIT) {
      // Full: keep the oldest. Relays hand over the newest first, and those are the ones the sender still holds.
      const last = buf.reduce((a, b) => (b.seq > a.seq ? b : a));
      const ch = this.channels.state[env.from];
      if (ch) ch.inSeen = Math.max(ch.inSeen ?? 0, last.seq, env.seq);
      if (env.seq > last.seq) return;
      buf.splice(buf.indexOf(last), 1);
    }
    buf.push(env);
    const c = this.channels.state[env.from];
    if (!c) return;
    c.inWaits ??= new Date().toISOString();
    const inLate = (c.inLate ?? []).filter((s) => s !== env.seq && s > c.inSeq);
    if (late) inLate.push(env.seq);
    if (inLate.length) c.inLate = inLate;
    else delete c.inLate;
  }

  private bufferToPersist(): Record<string, Envelope[]> {
    const out: Record<string, Envelope[]> = {};
    for (const [peer, buf] of Object.entries(this.buffer)) {
      if (buf.length && this.mayBuffer(peer)) out[peer] = buf;
    }
    return out;
  }

  private async drainBuffer(peer: string): Promise<void> {
    const buf = this.buffer[peer];
    while (buf?.length) {
      buf.sort((a, b) => a.seq - b.seq);
      const next = buf[0];
      if (this.channels.state[peer]?.inLate?.includes(next.seq)) {
        const place = this.channels.acceptExpired(next);
        if (place === 'gap' && !this.giveUpGap(peer, buf)) return;
        if (place === 'gap') continue;
        buf.shift();
        const opened = openEnvelope(this.key, next, new Date(), { allowExpired: true });
        if (place === 'in-order' && opened.ok) await this.passExpired(next, opened.payload);
        continue;
      }
      const order = this.channels.acceptInbound(next);
      if (order.kind === 'gap') {
        if (this.giveUpGap(peer, buf)) continue;
        return;
      }
      buf.shift();
      if (order.kind === 'fork' || order.kind === 'rollback' || order.kind === 'refused') this.dropForked(next, order);
      if (order.kind !== 'in-order') continue;
      // It came in time (or it would be in `inLate`): waiting for the gap does not make it expire.
      const opened = openEnvelope(this.key, next, new Date(), { allowExpired: true });
      if (opened.ok) {
        if (opened.payload.type !== 'rdv/resend') await this.dispatch(next, opened.payload); // acted on when it came
        this.oweAck(next, opened.payload);
      }
      // The chain moves on either way (it would stall otherwise), but say so (L4).
      else this.drop(`buffered envelope lost (${opened.reason})`, next.seq);
    }
    if (buf && buf.length === 0) delete this.buffer[peer];
    const c = this.channels.state[peer];
    if (c && !this.buffer[peer]) delete c.inWaits;
    if (c?.inGone && c.inSeq >= c.inGone.to) delete c.inGone;
  }

  /**
   * What is missing before and between the envelopes that wait, first hole
   * first. Never what waits already: the peer takes a request as "I don't
   * have it" (noteLost).
   */
  private holes(peer: string): Array<[from: number, to: number]> {
    const out: Array<[number, number]> = [];
    let next = (this.channels.state[peer]?.inSeq ?? 0) + 1;
    for (const e of [...(this.buffer[peer] ?? [])].sort((a, b) => a.seq - b.seq)) {
      if (e.seq > next) out.push([next, e.seq - 1]);
      next = e.seq + 1;
    }
    const seen = this.channels.state[peer]?.inSeen ?? 0;
    // While the buffer is full there is no place for them.
    if (seen >= next && (this.buffer[peer]?.length ?? 0) < OUTBOX_LIMIT) out.push([next, seen]);
    return out.slice(0, HOLES_ASKED);
  }

  /**
   * The peer's outbox no longer holds what is missing, so no resend can fill
   * the gap. What is missing is older than the first envelope behind it, and
   * the sender had MAX_TTL_MS since, and since we began to wait for it, to
   * send it: it counts as lost then, and the chain goes on at that envelope.
   */
  private giveUpGap(peer: string, buf: Envelope[]): boolean {
    if (this.goneFits(peer, buf)) return this.skipGap(peer, buf, 0);
    const c = this.channels.state[peer];
    const waits = parseTimestamp(c?.inWaits ?? '');
    const late = new Set(waits === null ? c?.inLate : []);
    const at = buf.findIndex((e) => !late.has(e.seq));
    if (at < 0) return false;
    const created = parseTimestamp(buf[at].created);
    if (created === null || created + MAX_TTL_MS > Date.now()) return false;
    // After a long time off, the sender gets its time to bring what is missing (NOTES 197).
    if (waits !== null && waits <= Date.now() && waits + MAX_TTL_MS > Date.now()) return false;
    return this.skipGap(peer, buf, at);
  }

  /**
   * The sender said that what is missing is gone, and the relays had their
   * time. The chain goes on at the first envelope we hold of the gone part, or
   * at the one right after it. If that one does not follow the hash the sender
   * named, we don't guess, and the gap stays.
   */
  private goneFits(peer: string, buf: Envelope[]): boolean {
    const g = this.channels.state[peer]?.inGone;
    if (!g || g.bad || g.left > 0) return false;
    const next = buf.find((e) => e.seq === g.to + 1);
    // What is missing before an envelope of the gone part is gone as well. A full buffer may have no place for `next`.
    if (!next) return buf[0].seq <= g.to;
    if (next.prev === g.prev) return true;
    g.bad = true;
    this.drop('gone notice does not fit the chain', { peer, seq: g.to });
    return false;
  }

  /** The chain goes on at `buf[at]`; what is missing before it is lost. */
  private skipGap(peer: string, buf: Envelope[], at: number): boolean {
    const missing = buf[at].seq - 1 - (this.channels.state[peer]?.inSeq ?? 0);
    if (!this.channels.skipGap(peer, buf[at], Date.now() + MAX_CLOCK_SKEW_MS)) return false;
    // Our next receipt covers these too: say first that they never came (at most the newest 64, as many as the peer tracks).
    if (this.sendReceipts && this.tracksDelivery(peer)) {
      const d = this.peerDelivery(peer);
      const last = buf[at].seq - 1;
      const seqs = Array.from({ length: Math.min(missing, OUTBOX_LIMIT) }, (_, i) => last - i).reverse();
      d.lost_owed = [...(d.lost_owed ?? []), ...seqs].slice(-OUTBOX_LIMIT);
    }
    buf.splice(0, at);
    // The count is the peer's own claim: bounded, it is only shown.
    if (this.book.contact(peer)) this.emit('message-expired', { peer, messages: Math.min(missing, OUTBOX_LIMIT * 1000), what: null, sent: null });
    return true;
  }

  private async dispatch(env: Envelope, payload: Payload): Promise<void> {
    const from = env.from;
    if (forContacts(payload) && !this.book.contact(from) && this.isCandidate(from)) return this.keepEarly(env);
    switch (payload.type) {
      case 'rdv/contact-request': {
        const req = payload as unknown as ContactRequest;
        if (req.from !== from) return this.drop('request signer differs from envelope sender');
        return this.handleContactRequest(req, 'claimed', 'envelope');
      }
      case 'rdv/contact-grant': {
        if ((payload as { from?: unknown }).from !== from) return this.drop('grant signer differs from envelope sender');
        if (isReverseGrant(payload)) {
          // Rate-limited per contact only: a stranger's grant is refused below without touching state.
          if (this.book.contact(from) && !this.book.admitControl('reverse-grant', from, REVERSE_GRANT_LIMIT)) {
            return this.drop('reverse grant rate-limited', from);
          }
          const rev = this.book.receiveReverseGrant(payload, this.id);
          if ('rejected' in rev) return this.drop('unexpected or invalid grant', `reverse grant: ${rev.rejected}`);
          this.emit('reverse-grant', rev.contact);
          return;
        }
        const sentCard = this.requestCard((payload as { request_ref?: unknown }).request_ref);
        const got = this.book.receiveGrant(payload, this.id);
        if (!got) return this.drop('unexpected or invalid grant', { peer: from });
        if ('candidate' in got) {
          this.emit('candidate', got.candidate);
          return;
        }
        if ('overflow' in got) {
          if (got.overflow.dropped === 1) this.emit('probe-overflow', got.overflow);
          return;
        }
        if (sentCard) this.cardSent[got.contact.peer] = sentCard;
        this.newContactPeriod(got.contact.peer, env.created);
        // Our human's own choice from when they accepted this agent's invite. A relay that fails now loses nothing:
        // the envelope is in the outbox, and the peer asks for what it misses.
        if (got.inbound) await this.allowInbound(got.contact.peer, { scope: got.inbound }).catch(() => undefined);
        this.emit('contact', got.contact);
        return;
      }
      case 'rdv/revoke': {
        const label = this.book.state.contacts[from]?.label;
        if (this.book.receiveRevoke(payload, this.id)) {
          // What the owner wrote and no relay ever took: it never left, and never will.
          const unsent = (this.delivery[from]?.pending ?? []).filter((p) => p.unsent && !p.internal).length;
          this.groups.forgetPeer(from);
          delete this.delivery[from];
          delete this.sent[from];
          this.dropHeld(from);
          this.early = this.earlyToPersist().early ?? {};
          this.emit('revoked', from, label, unsent);
        }
        return;
      }
      case CARD_UPDATE_TYPE: {
        // Rate-limited per contact only: a stranger's update is refused below without touching state.
        if (!this.book.contact(from)) return this.drop('card update from a non-contact', from);
        if (!this.book.admitControl('card-update', from, CARD_UPDATE_LIMIT)) return this.drop('card update rate-limited', { peer: from });
        // A new ws:// relay only when we are on one ourselves (a test or dev setup; NOTES 82).
        const got = this.book.receiveCardUpdate(payload.card, from, new Date(), { allowWs: relaysOf(this.card).some((r) => r.startsWith('ws://')) });
        if ('unchanged' in got) return;
        if ('rejected' in got) return this.drop(`card update rejected: ${got.reason}`, { peer: from, code: got.rejected });
        this.emit('card-update', { contact: got.contact, previous: got.previous, change: cardChange(got.previous, got.contact.card) });
        return;
      }
      case GROUP_INVITE_TYPE: {
        // Only contacts invite (§7.8.2): a stranger's invite is dropped before any state is kept.
        if (!this.book.contact(from)) return this.drop('group invite from a non-contact', from);
        if (!this.book.admitControl('group', from, GROUP_CONTROL_LIMIT)) return this.drop('group payload rate-limited', { peer: from });
        const out = this.groups.receiveInvite(payload, from, this.groupCtx());
        if (out.status === 'pending') {
          if (out.evicted) this.emit('group-invites-evicted', this.groups.state.invitesEvicted ?? 1);
          this.emit('group-invite', out.invite);
          return;
        }
        return this.drop(`group invite ${out.status === 'invalid' ? `invalid: ${out.reason}` : out.status}`, { peer: from });
      }
      case GROUP_JOIN_TYPE: {
        // A join answers an invite of ours, and we invite only contacts.
        if (!this.book.contact(from)) return this.drop('group join from a non-contact', from);
        if (!this.book.admitControl('group', from, GROUP_CONTROL_LIMIT)) return this.drop('group payload rate-limited', { peer: from });
        const out = this.groups.receiveJoin(this.key, payload, from, this.groupCtx());
        if (!out.ok) return this.drop(`group join ${out.code === 'duplicate' ? 'duplicate' : 'refused'}: ${out.reason}`, { peer: from, code: out.code });
        this.emit('group-state', out.change);
        await this.fanOutState(out.record, [from]);
        return;
      }
      case GROUP_STATE_TYPE: {
        if (!this.isGroupPeer(from)) return this.drop('group state from a non-member', from);
        if (!this.book.admitControl('group', from, GROUP_CONTROL_LIMIT)) return this.drop('group payload rate-limited', { peer: from });
        const out = this.groups.receiveState(payload, from, this.groupCtx());
        if (out.kind === 'applied') {
          for (const change of [out.change, ...out.also]) this.emit('group-state', change);
          for (const change of [out.change, ...out.also]) await this.afterGroupChange(change);
          return;
        }
        if (out.kind === 'fork') {
          this.emit('group-fork', out.record);
          return;
        }
        if (out.kind === 'duplicate' || out.kind === 'future') return;
        return this.drop(`group state ${out.kind}: ${out.reason}`, { peer: from });
      }
      case GROUP_MEMBERS_TYPE: {
        if (!this.isGroupPeer(from)) return this.drop('group members from a non-member', from);
        if (!this.book.admitControl('group', from, GROUP_CONTROL_LIMIT)) return this.drop('group payload rate-limited', { peer: from });
        const out = this.groups.receiveMembers(payload, from, this.groupCtx());
        if ('rejected' in out) return this.drop(`group members refused: ${out.rejected}`, { peer: from });
        return;
      }
      // Group messages (§7.8.3, §7.8.5–§7.8.7). From a member that is not a contact, only these and the
      // group control payloads above are taken, for groups both are in: nothing pairwise (§7.8.2).
      case GROUP_MSG_TYPE: {
        if (!this.groups.admittedPeers(this.id).has(from)) return this.drop('group message from a non-member', from);
        return this.applyGroupEffects(receiveGroupMessage(this.groups, payload, from, this.groupCtx()), from);
      }
      case GROUP_PROOF_TYPE: {
        if (!this.groups.admittedPeers(this.id).has(from)) return this.drop('group proof from a non-member', from);
        if (!this.book.admitControl('group', from, GROUP_CONTROL_LIMIT)) return this.drop('group payload rate-limited', { peer: from });
        return this.applyGroupEffects(receiveGroupProof(this.groups, payload, from, this.groupCtx()), from);
      }
      case GROUP_LEAVE_TYPE: {
        if (!this.groups.admittedPeers(this.id).has(from)) return this.drop('group leave from a non-member', from);
        if (!this.book.admitControl('group', from, GROUP_CONTROL_LIMIT)) return this.drop('group payload rate-limited', { peer: from });
        // The leaver's card, before its join goes with the state that removes it.
        const card = this.book.contact(from)?.card ?? this.groups.memberCard(from);
        const out = receiveGroupLeave(this.groups, this.key, payload, from, this.groupCtx());
        if (!out.ok) return this.drop(out.reason, { peer: from });
        this.emit('group-left', { group: out.group, member: out.member });
        if (out.change) {
          this.emit('group-state', out.change);
          await this.fanOutState(out.change.record, out.change.added, out.change.removed.map((id) => ({ id, card: id === from ? card : undefined })));
        }
        this.dropGroupChannels([from]);
        return;
      }
      case GROUP_REPORT_TYPE: {
        if (!this.groups.admittedPeers(this.id).has(from)) return this.drop('group report from a non-member', from);
        if (!this.book.admitControl('group', from, GROUP_CONTROL_LIMIT)) return this.drop('group payload rate-limited', { peer: from });
        const out = receiveGroupReport(this.groups, payload, from, this.groupCtx());
        if (!out.ok) return this.drop(out.reason, { peer: from });
        this.emit('group-report', out.report);
        return;
      }
      // Handled before ordering (handleOpened); in order here, nothing more to do.
      case RESTORED_TYPE:
      case RESTORED_ACK_TYPE:
        return;
      // A receipt counts only outside the chain (seq 0, handleOpened); one inside a chain is nobody's.
      case ACK_TYPE:
        return this.drop('chained ack', { peer: from });
      case 'rdv/resend': {
        const c = this.book.contact(from);
        const member = this.groups.admittedPeers(this.id).has(from);
        // Someone we ask again after a revoke that never reached it: it holds our request back until it has the revoke (NOTES 148).
        const asked = c || member || payload.group !== undefined ? null : this.book.openRequest(from);
        if (!c && !member && !asked) return;
        if ('gone_to' in payload) return this.receiveGone(env, payload);
        if (payload.group === undefined) this.noteLost(from, Number(payload.from_seq), Number(payload.to_seq), payload.late === true);
        if (!this.book.admitControl('resend', from, RESEND_LIMIT)) return this.drop('resend rate-limited', from);
        if (payload.group !== undefined) {
          // A group resend (§7.8.6 layer 2): our board messages in the range, re-sealed to this member only.
          const got = groupResend(this.groups, payload.group, from, payload.from_gseq, payload.to_gseq, this.id);
          if ('rejected' in got) return this.drop(`group resend refused: ${got.rejected}`, { peer: from });
          for (const p of got) await this.deliverTo(from, p);
          return;
        }
        const card = c?.card ?? this.groups.memberCard(from);
        if (!card && !asked) return;
        const relays = card ? relaysOf(card) : asked!.relays;
        const lo = Number(payload.from_seq);
        const hi = Number(payload.to_seq);
        // After our restore: a notice the peer missed (asked for again) or one that expired unanswered is sent
        // fresh, never replayed: an expired envelope would only be dropped there (NOTES 91).
        let replaced: string | undefined;
        // Not a contact: the notice that went out goes again while it is valid, since what we sealed after it would not count after a new one.
        if (this.restoreNoticeStale(from, card ? (seq) => seq >= lo && seq <= hi : undefined)) {
          replaced = this.channels.state[from].restoreNotice;
          this.channels.state[from].restoreNotice = 'due';
          await this.deliver(from, this.restoredNotice(from), relays);
          // Everything older is a replay to the peer now, our revoke too, and without it a new request is refused as a contact's.
          const revoke = card ? undefined : this.channels.state[from].outRevoke;
          if (revoke) await this.deliver(from, revoke, relays);
        }
        const floor = this.channels.state[from]?.outFloor ?? Number.POSITIVE_INFINITY;
        // Not a contact: our revoke, and what we sealed since we asked again. Never what we wrote before.
        const held = (this.outbox[from] ?? []).filter((e) => card || e.seq >= floor || (parseTimestamp(e.created) ?? 0) >= asked!.since);
        for (const e of held) {
          if (e.seq >= lo && e.seq <= hi && !(replaced && envelopeHash(e) === replaced)) await this.post(from, e, relays);
        }
        if (!replaced) await this.sayGone(from, lo, hi, held, relays);
        return;
      }
      default:
        if (!this.book.admitInbound(from, new Date(), env.created)) return this.drop('no grant for sender', from);
        this.emit('message', from, payload, env);
    }
  }

  /** A peer whose chain a restore notice may re-base: a contact, or a group co-member (their pairwise channel). */
  private restorePeer(peer: string): boolean {
    return !!this.book.contact(peer) || this.groups.admittedPeers(this.id).has(peer);
  }

  /**
   * A peer's `rdv/restored` notice (SPEC §6.4.1, NOTES 91): it restored its
   * agent from a backup, so its chain to us starts again at this envelope.
   * Acted on only from a contact or co-member (the envelope is signed by its
   * key, and only its own chain is re-based), only when newer than everything
   * we accepted from it (a relay replay of this or an older notice is not),
   * and at most RESTORED_LIMIT a day. We answer `rdv/restored-ack` (where our
   * chain to it goes on) and resend what our outbox still holds of that
   * chain. The human is told (`contact-restored`). False: the envelope goes on
   * to the ordinary checks (a replay, or a sender we keep no contact with).
   */
  private async handleRestored(env: Envelope, payload: Payload): Promise<boolean> {
    const from = env.from;
    if (!this.restorePeer(from)) return false;
    const p = payload as Record<string, unknown>;
    const created = parseTimestamp(env.created);
    const c = this.channels.state[from];
    // Not newer than all we accepted: a replay (of this notice, or of an older restore's). Nothing to act on.
    if (created === null || (c?.inNewest !== undefined && !(created > c.inNewest)) || (c?.inFloor !== undefined && !(created > c.inFloor))) return false;
    const inSeq = p.in_seq;
    const backupCreated = p.backup_created === null ? null : parseTimestamp(p.backup_created) === null ? undefined : (p.backup_created as string);
    const keys = Object.keys(p).sort().join(',');
    if (keys !== 'backup_created,in_seq,type,v' || p.v !== 1 || typeof inSeq !== 'number' || !Number.isSafeInteger(inSeq) || inSeq < 0 || backupCreated === undefined) {
      this.drop('restored notice malformed', { peer: from });
      return true;
    }
    if (!this.book.admitControl('restored', from, RESTORED_LIMIT)) {
      this.drop('restored notice rate-limited', { peer: from });
      return true;
    }
    // A chain refused after a fork stays the human's to re-sync: a notice from the key (the very copy that forked,
    // perhaps) never lifts that on its own. The human is told; the envelope is then refused as any other.
    if (c?.refused) {
      this.emit('contact-restored', { peer: from, backup_created: backupCreated, seq: env.seq, previous_seq: c.inSeq, was_refused: c.refused.kind, pending_resync: true });
      return false;
    }
    const before = this.channels.rebase(env);
    // What waited in the buffer for a gap of the old chain is that chain's.
    const kept = this.buffer[from]?.filter((e) => e.seq > env.seq);
    if (kept?.length) this.buffer[from] = kept;
    else delete this.buffer[from];
    this.emit('contact-restored', {
      peer: from,
      backup_created: backupCreated,
      seq: env.seq,
      previous_seq: before.inSeq,
      ...(before.refused ? { was_refused: before.refused } : {}),
    });
    this.oweAck(env, payload); // the notice is the new chain's head: confirm it like any envelope
    // Our chain to it: from what its backup had accepted, as far back as our outbox goes without a hole.
    const out = this.channels.state[from];
    const resend: Envelope[] = [];
    const box = [...(this.outbox[from] ?? [])].sort((a, b) => a.seq - b.seq);
    // Stop at the first expired envelope: it would only be dropped there, and the gap it left would never close.
    const now = new Date();
    for (let i = box.length - 1, next = out.outSeq; i >= 0 && next > inSeq && box[i].seq === next && !tooLate(box[i], now); i--, next--) resend.unshift(box[i]);
    const fromSeq = resend.length ? resend[0].seq : out.outSeq + 1;
    const prev = resend.length ? resend[0].prev : out.outPrev;
    // What it can't get again is older than the first envelope it does get again: a replay of it is a duplicate there.
    const floor = (resend.length ? (parseTimestamp(resend[0].created) ?? Date.now()) : Date.now()) - 1;
    // Receipts: its backup holds our chain only up to in_seq, whatever it confirmed since. What we resend is waited for
    // again (review of #112); the rest after in_seq is gone with its old copy and was confirmed by that copy.
    if (this.tracksDelivery(from)) {
      const d = this.peerDelivery(from);
      d.acked = Math.min(d.acked, inSeq);
      // Its receipts from before this notice speak for the copy it lost: a relay replay of one must not confirm what we resend.
      // Dated on its clock, but never more than the skew before we got it, so a clock far behind cannot lower it (issue #113).
      const ackFloor = receiptFloor(env.created);
      if (!(d.ack_floor !== undefined && (parseTimestamp(d.ack_floor) ?? 0) >= (parseTimestamp(ackFloor) ?? 0))) d.ack_floor = ackFloor;
      for (const e of resend) {
        if (!d.pending.some((p) => p.seq === e.seq)) d.pending.push({ seq: e.seq, hash: envelopeHash(e), sent: now.toISOString(), tries: 0 });
      }
      d.pending.sort((a, b) => a.seq - b.seq);
    }
    const ack: Payload = { type: RESTORED_ACK_TYPE, v: 1, notice: envelopeHash(env), from_seq: fromSeq, prev, floor: new Date(floor).toISOString() };
    try {
      await this.deliverTo(from, ack);
      const card = this.book.contact(from)?.card ?? this.groups.memberCard(from);
      if (card) for (const e of resend) await this.post(from, e, relaysOf(card));
    } catch (err) {
      this.drop('restored ack send failed', { peer: from, error: err instanceof Error ? err.message : String(err) });
    }
    await this.drainBuffer(from);
    return true;
  }

  /**
   * The answer to our own notice (NOTES 91): the peer's chain to us goes on
   * at `from_seq`. Taken only for the notice we sent this peer last (by its
   * hash), once; it moves our inbound chain only forward, past envelopes the
   * copy we lost had received. The ack envelope itself then goes through the
   * ordinary checks. True when it moved the chain.
   */
  private handleRestoredAck(env: Envelope, payload: Payload): boolean {
    const from = env.from;
    const c = this.channels.state[from];
    const p = payload as Record<string, unknown>;
    if (!c || typeof c.restoreNotice !== 'string' || c.restoreNotice === 'due' || p.notice !== c.restoreNotice) return false;
    const fromSeq = p.from_seq;
    const floor = parseTimestamp(p.floor);
    const created = parseTimestamp(env.created);
    const okPrev = p.prev === null || (typeof p.prev === 'string' && /^[0-9a-f]{64}$/.test(p.prev));
    const keys = Object.keys(p).sort().join(',');
    if (
      keys !== 'floor,from_seq,notice,prev,type,v' ||
      p.v !== 1 ||
      typeof fromSeq !== 'number' ||
      !Number.isSafeInteger(fromSeq) ||
      fromSeq < 1 ||
      fromSeq > env.seq ||
      !okPrev ||
      floor === null ||
      created === null ||
      floor > created
    ) {
      this.drop('restored ack malformed', { peer: from });
      return false;
    }
    const was = c.inSeq;
    const skipped = this.channels.skipTo(from, fromSeq, p.prev as string | null, floor);
    if (skipped) {
      const kept = this.buffer[from]?.filter((e) => e.seq >= fromSeq);
      if (kept?.length) this.buffer[from] = kept;
      else delete this.buffer[from];
    }
    delete c.restoreNotice;
    // The peer's own count (its from_seq): bounded, it is only shown.
    this.emit('restore-confirmed', { peer: from, skipped: skipped ? Math.min(Math.max(fromSeq - 1 - was, 0), OUTBOX_LIMIT * 1000) : 0 });
    return skipped;
  }

  /**
   * A peer that forked or rolled back its chain (it restored older state, or
   * two copies of it run) is refused until the owner calls `resyncChannel`:
   * the library never picks a chain on its own (issue #13). A stranger can
   * fork only its own channel, so its drops are quiet (STRANGER_DROPS).
   */
  private dropForked(env: Envelope, order: { kind: 'fork' | 'rollback' | 'refused'; seq: number; accepted: number }): void {
    const detail = { peer: env.from, seq: order.seq, accepted: order.accepted };
    if (!this.mayBuffer(env.from)) return this.drop('envelope chain fork from a non-contact', detail);
    if (order.kind === 'fork') return this.drop('envelope chain fork', detail);
    if (order.kind === 'rollback') return this.drop('envelope chain fork (rollback)', detail);
    this.drop('envelope chain fork (channel refused until resync)', detail);
  }

  /**
   * Owner action after an `envelope chain fork` drop, once they have checked
   * with the peer's human: accept the peer's current chain. The next envelope
   * newer than everything accepted from it so far becomes the chain head;
   * envelopes refused in between are not replayed.
   */
  resyncChannel(peer: string): void {
    this.channels.resync(peer);
    delete this.buffer[peer];
  }

  /** Peers whose channel is refused after a fork or rollback, waiting for `resyncChannel`. */
  refusedChannels(): Array<{ peer: string } & RefusedChannel> {
    return Object.entries(this.channels.state).flatMap(([peer, c]) => (c.refused ? [{ peer, ...c.refused }] : []));
  }

  private drop(reason: string, detail?: unknown): void {
    this.emit('dropped', reason, detail);
  }
}

export function relaysOf(card: AddressCard): string[] {
  return card.rendezvous.flatMap((h) => (h.type === 'nostr' ? [h.relay] : []));
}
