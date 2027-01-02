// `rdv listen`: the only long-running command.
//
// It keeps one set of relay subscriptions open but does NOT hold the state
// lock while idle, so other `rdv` commands (e.g. a bot running
// `rdv contact grant` in reaction to a `request` event) can run against the
// same home. Each inbound item is handled in its own short critical section:
// take the lock, load state fresh from disk, feed the item to an Agent built
// on that state, save, release. Events are printed only after the state that
// produced them is on disk, so a reaction to an event always sees it.
//
// It is the home's one inbound consumer: it holds `listener.lock` while it
// runs (a second `rdv listen`, or an `rdv-mcp` that would consume, is
// refused or attaches), and appends what it handles to `events.jsonl`.
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import type { LookupFunction } from 'node:net';
import { type CapabilityRegistry, expire, isA2APayload, isTerminal, receive, type Step } from '@rendezvous/a2a';
import {
  Agent,
  type AgentKey,
  defaultTier,
  dtopic,
  type Envelope,
  openEnvelope,
  type Tier,
  TIERS,
  type MirrorOptions,
  type RelayStatus,
  type TopicPublishOptions,
  type Transport,
  verifyContactRequest,
} from '@rendezvous/core';
import { cardSyncText, cardUpdateText, cardUpdateView, contactRestoredText, contactRestoredView, restoredSyncText, sendRestoredNotices, syncContactCards } from './cardupdate.js';
import { confirmedText, confirmedView, contactFilter, DeliveryClock, heldDroppedText, heldDroppedView, heldSentText, heldSentView, holdPolicy, messageExpiredText, messageExpiredView, neverArrivedText, neverArrivedView, receiptsOff, receiptTiming, resentText, resentView, sendHeldText, sendHeldView, sendLimitText, sendLimitView, unconfirmedText, unconfirmedView } from './delivery.js';
import { recordChat } from './chat.js';
import { appendEvents } from './events.js';
import { LockTimeoutError, tryLongLock } from './fsutil.js';
import { type AuditEntry, CliError, type Home, type InboxEntry } from './home.js';
import { buildCtx, carryOut, dinnerText, dinnerView, inboundMeetingScope, meetingAuditLine, type NegotiateOptions, peerStarted } from './negotiate.js';
import {
  candidateText,
  candidateView,
  clean,
  contactText,
  contactView,
  inboxText,
  type Output,
  overflowText,
  overflowView,
  abuseText,
  requestText,
  requestView,
  lateSince,
} from './output.js';
import { noNameText } from './invites.js';
import { applyInviteStanding, meetingAutoApproved, subjectOf, sweepAutoApprove } from './autoapprove.js';
import {
  changeText,
  changeView,
  describeInvite,
  equivocationText,
  equivocationView,
  forkText,
  gapText,
  gapView,
  groupMessageText,
  groupMessageView,
  groupView,
  inviteView,
  leftText,
  leftView,
  muteText,
  muteView,
  reportText,
  reportView,
} from './groups.js';
import { sendWaiting, waitingText } from './waiting.js';
import { isTransferPayload, transferEventText, transfersInbound } from './files.js';
import { cardRefreshText, hostCardCapabilities, hostRegistry, refreshHostCard, taskEventText, taskEventView, tasksExpiring, tasksInbound, tasksRoute } from './tasks.js';
import { boardEventText, boardEventView, type GroupInbound, groupTaskEventText, groupTaskEventView, groupTasksInbound, isGroupTaskBody } from './grouptasks.js';
import { healRelays, relayHealText } from './relayheal.js';
import { RelayLinkMonitor, relayWatchText } from './relaywatch.js';
import { relaySets, relayTransport } from './transport.js';

/** How often `listen --negotiate` checks pending negotiations for expiry. */
export const SWEEP_MS = 30_000;

/** How often a listener checks the saved agent state for a new card (an address added or removed). */
export const ADDRESS_POLL_MS = 1000;

export interface TopicChange {
  topics: string[];
  added: string[];
  removed: string[];
}

/**
 * Follow the card on disk: when `rdv address` (or rdv-mcp) changes the
 * addresses it lists, call `onChange` with the new discovery topics, so the
 * listener re-subscribes without a restart. A cheap stat per tick; the state
 * is read only when it changed. The listener needs no lock for it: the state
 * file is replaced atomically, and every inbound item is still judged against
 * the card loaded under the lock (a probe on a removed address is refused
 * even before the re-subscribe).
 */
export function watchTopics(home: Home, initial: string[], onChange: (c: TopicChange) => void, everyMs = ADDRESS_POLL_MS): () => void {
  let topics = initial;
  const stamp = () => {
    try {
      const st = statSync(home.agentPath);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return '';
    }
  };
  let seen = stamp();
  const timer = setInterval(() => {
    const now = stamp();
    if (!now || now === seen) return;
    seen = now;
    let next: string[];
    try {
      next = (home.readAgentState().card.discovery?.addresses ?? []).map(dtopic);
    } catch {
      return; // unreadable for a moment: the next change retries
    }
    const added = next.filter((t) => !topics.includes(t));
    const removed = topics.filter((t) => !next.includes(t));
    if (added.length === 0 && removed.length === 0) return;
    topics = next;
    onChange({ topics, added, removed });
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export interface RelaySets {
  relays: string[];
  mirror: string[];
}

/**
 * Follow config.json: when `rdv relays` (or rdv-mcp) changes the listening or
 * mirror relays, call `onChange` with the new sets, so a running listener
 * moves its transport there (`setRelays`) without a restart. A stat per tick.
 */
export function watchRelays(home: Home, initial: RelaySets, onChange: (r: RelaySets) => void, everyMs = ADDRESS_POLL_MS): () => void {
  let key = JSON.stringify(initial);
  const stamp = () => {
    try {
      const st = statSync(home.configPath);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return '';
    }
  };
  let seen = stamp();
  const timer = setInterval(() => {
    const now = stamp();
    if (!now || now === seen) return;
    seen = now;
    let next: RelaySets;
    try {
      next = relaySets(home.readConfig());
    } catch {
      return; // unreadable for a moment: the next change retries
    }
    const k = JSON.stringify(next);
    if (k === key || next.relays.length === 0) return;
    key = k;
    onChange(next);
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Passes sends through to the real transport; inbound items are fed in by hand. */
export class FeedTransport implements Transport {
  private envHandler?: (e: unknown) => void;
  private topicHandler?: (doc: unknown, topic: string) => void;
  private reconnectHandler?: (relay: string) => void;
  private firstConnectHandler?: (relay: string) => void;

  constructor(private readonly real: Transport) {}

  sendEnvelope(e: Envelope, relays?: string[]) {
    return this.real.sendEnvelope(e, relays);
  }
  /** An invite link's relays (NOTES 101): the real transport's own, short-lived connections, never its pool. */
  sendEnvelopeIsolated(e: Envelope, relays: string[], opts: { lookup: LookupFunction }) {
    if (!this.real.sendEnvelopeIsolated) throw new Error('this transport cannot send to an invite link\'s relays');
    return this.real.sendEnvelopeIsolated(e, relays, opts);
  }
  publishTopic(topic: string, doc: object, extra?: string[], opts?: TopicPublishOptions) {
    return this.real.publishTopic(topic, doc, extra, opts);
  }
  fetchTopic(topic: string, maxWaitMs?: number, opts?: { mirrors?: boolean }) {
    return this.real.fetchTopic(topic, maxWaitMs, opts);
  }
  mirrorTopics(docs: Array<{ topic: string; doc: object; createdAt?: number }>, opts: MirrorOptions) {
    if (!this.real.mirrorTopics) throw new Error('this transport cannot mirror cards');
    return this.real.mirrorTopics(docs, opts);
  }
  setRelays(relays: readonly string[], mirrorRelays?: readonly string[]) {
    this.real.setRelays?.(relays, mirrorRelays);
  }
  onEnvelopes(_me: string, handler: (e: unknown) => void) {
    this.envHandler = handler;
    return () => (this.envHandler = undefined);
  }
  connected() {
    return this.real.connected?.() ?? true;
  }
  onReconnect(handler: (relay: string) => void) {
    this.reconnectHandler = handler;
    return () => (this.reconnectHandler = undefined);
  }
  onFirstConnect(handler: (relay: string) => void) {
    this.firstConnectHandler = handler;
    return () => (this.firstConnectHandler = undefined);
  }
  onTopics(_topics: string[], handler: (doc: unknown, topic: string) => void) {
    this.topicHandler = handler;
    return () => (this.topicHandler = undefined);
  }
  feedEnvelope(raw: unknown) {
    this.envHandler?.(raw);
  }
  /** A listening relay came back (NOTES 98): the agent republishes what contacts have not confirmed. */
  feedReconnect(relay = '') {
    this.reconnectHandler?.(relay);
  }
  /** A relay's first connection after a start: the same, but nothing was missing, so nobody is told. */
  feedFirstConnect(relay = '') {
    this.firstConnectHandler?.(relay);
  }
  feedTopic(doc: unknown, topic: string) {
    this.topicHandler?.(doc, topic);
  }
  close() {}
}

/**
 * Items that can't change state, judged without state: envelopes that don't
 * open for us (bad signature, wrong recipient, expired) and topic docs that
 * aren't valid contact requests from someone else. Callers drop them before
 * taking the lock, so junk from strangers costs no lock and no state write
 * (security review M1).
 */
export function isJunk(key: AgentKey, item: { envelope: unknown } | { doc: unknown }): boolean {
  if ('envelope' in item) return !openEnvelope(key, item.envelope).ok;
  return !verifyContactRequest(item.doc) || item.doc.from === key.id;
}

export interface Emitted {
  obj: { event: string } & Record<string, unknown>;
  human?: string;
}

export interface ListenOptions {
  autoGrant?: Tier;
  /** Without it, auto-grant never goes above the binding's default tier (`stranger` for `claimed`). */
  autoGrantAnyTier?: boolean;
  exec?: string;
  /** Run the dinner negotiation engine on inbound a2a/* payloads (PLAN §5.3). */
  negotiate?: NegotiateOptions;
  /** The capabilities tasks/v1 payloads are routed to (always on; default: hostRegistry()). */
  tasks?: { registry: CapabilityRegistry };
  /** Who holds listener.lock (default "rdv listen"): the background service names itself (rdv service, issue #102). */
  role?: string;
}

/**
 * Handle one inbound item in its own critical section: take the lock, load
 * state fresh, feed the item to an Agent built on that state, save, release.
 * Returns the events it produced; the caller prints them after the save.
 *
 * Crash safety (issue #4): before any envelope leaves, the inbox entries so
 * far and then the agent state are saved, and negotiation state is saved
 * before its replies go out. A crash therefore never reuses a `seq`; at worst
 * an inbox entry is delivered twice.
 *
 * The MCP server runs the same loop in-process.
 */
export async function handleInbound(
  home: Home,
  real: Transport,
  feed: (t: FeedTransport) => void,
  opts: Pick<ListenOptions, 'autoGrant' | 'autoGrantAnyTier' | 'negotiate' | 'tasks'>,
  sweep = false,
  lock: { timeoutMs: number; attempts: number } = INBOUND_LOCK,
): Promise<Emitted[]> {
  const events: Emitted[] = [];
  // A busy lock is not a reason to lose the item (security review L8): keep
  // trying past the 10-minute stale-lock threshold, then give up loudly.
  for (let attempt = 1; ; attempt++) {
    try {
      await handleLocked(home, real, feed, opts, sweep, events, lock.timeoutMs);
      return events;
    } catch (err) {
      if (!(err instanceof LockTimeoutError) || attempt >= lock.attempts) throw err;
    }
  }
}

/** Per attempt 60 s, 12 attempts: longer than acquireLock's 10-minute stale threshold. */
export const INBOUND_LOCK = { timeoutMs: 60_000, attempts: 12 };

async function handleLocked(
  home: Home,
  real: Transport,
  feed: (t: FeedTransport) => void,
  opts: Pick<ListenOptions, 'autoGrant' | 'autoGrantAnyTier' | 'negotiate' | 'tasks'>,
  sweep: boolean,
  events: Emitted[],
  timeoutMs: number,
): Promise<void> {
  await home.locked(
    async () => {
      const t = new FeedTransport(real);
      const agent = Agent.fromJSON(home.readAgentState(), () => t);
      const loaded = JSON.stringify(agent.toJSON());
      const grants: Promise<unknown>[] = [];
      const inbox: InboxEntry[] = [];
      const messageEvents = new Map<InboxEntry, Emitted>();
      const sentAt = new Map<InboxEntry, string>();
      const groupIn: GroupInbound = { deliveries: [], departures: [] };
      let flushed = 0;
      // Inbox first, then state: a crash in between re-delivers rather than loses.
      const save = () => {
        for (; flushed < inbox.length; flushed++) home.appendInbox(inbox[flushed]);
        home.writeAgentState(agent.toJSON());
      };
      agent.beforeSend = save;
      recordChat(home, agent);
      agent.receiptTiming = receiptTiming();
      agent.sendReceipts = !receiptsOff(home);
      agent.on('request', (p) => {
        events.push({ obj: { event: 'request', ...requestView(p) }, human: `request ${requestText(p)}` });
        // Demo only: a human should normally decide (`rdv contact grant`).
        if (opts.autoGrant) {
          const cap = defaultTier(p.binding);
          const tier = opts.autoGrantAnyTier || TIERS.indexOf(opts.autoGrant) >= TIERS.indexOf(cap) ? opts.autoGrant : cap;
          grants.push(agent.grant(p.request.id, { tier }));
        }
      });
      agent.on('candidate', (c) => events.push({ obj: candidateView(c), human: `candidate ${candidateText(c)}` }));
      agent.on('pending-evicted', (total) =>
        events.push({
          obj: { event: 'pending-evicted', total },
          human: `pending requests full: dropped one (${total} so far). Someone may be flooding you; a dropped requester's retry is accepted.`,
        }),
      );
      agent.on('probe-overflow', (o) => events.push({ obj: overflowView(o), human: overflowText(o) }));
      agent.on('contact', (c) => events.push({ obj: { event: 'contact', ...contactView(c) }, human: `contact ${contactText(c)}${noNameText(c, home.readConfig().profile)}` }));
      // One of our human's invite links was used (NOTES 101): tell them who it was, so they can revoke if it was not who they meant.
      // Its secret came on a public topic: revoked, so whoever read it can't use it (review of PR #120).
      agent.on('invite-exposed', (x) =>
        events.push({
          obj: { event: 'invite-exposed', invite_id: x.invite.id, ...(x.invite.label ? { invite_label: x.invite.label } : {}), from: x.from },
          human: `invite ${x.invite.id}${x.invite.label ? ` (for ${clean(x.invite.label)})` : ''} was sent in the clear by ${clean(x.from)}, so it was revoked; make a new one if you still want to invite them.`,
        }),
      );
      agent.on('invite-redeemed', (r) => {
        events.push({
          obj: {
            event: 'invite-redeemed',
            invite_id: r.invite.id,
            ...(r.invite.label ? { invite_label: r.invite.label } : {}),
            // Made by the assistant under the owner's setting (NOTES 113): the note is the assistant's, and names nobody.
            ...(r.invite.via ? { via: r.invite.via } : {}),
            ...(r.invite.suggestedLabel !== undefined ? { suggested_label: r.invite.suggestedLabel } : {}),
            ...contactView(r.contact),
          },
          human: `invite ${r.invite.id}${r.invite.label ? ` (for ${clean(r.invite.label)})` : ''}${r.invite.via ? ', made by your assistant,' : ''} was used: ${contactText(r.contact)}. Not who you meant? Revoke the contact.`,
        });
        // What our human chose on the invite's form (NOTES 112): now, for this contact only.
        if (!r.invite.standing) return;
        const peer = r.contact.peer;
        const s = applyInviteStanding(home, subjectOf(agent), r.invite.standing, peer);
        events.push(
          s.on
            ? {
                obj: { event: 'auto-approve-on', peer, covers: s.capabilities, until: s.until, invite_id: r.invite.id },
                human: `auto-approve is on for ${clean(peer)}, as you chose on invite ${r.invite.id}: ${s.capabilities.map((u) => clean(u)).join(', ')}, until you turn it off`,
              }
            : {
                obj: { event: 'auto-approve-off', peer, reason: s.reason, invite_id: r.invite.id },
                human: `auto-approve was NOT turned on for ${clean(peer)}, though you chose it on invite ${r.invite.id} (${s.reason}); it asks you as usual`,
              },
        );
      });
      agent.on('reverse-grant', (c) =>
        events.push({ obj: { event: 'reverse-grant', ...contactView(c) }, human: `reverse grant: ${contactText(c)}` }),
      );
      // A contact's newer card (NOTES 82): only how we reach it and what it supports changed, never consent.
      agent.on('card-update', (u) => events.push({ obj: cardUpdateView(u), human: cardUpdateText(u) }));
      // A contact restored its agent from a backup (issue #88): its chain to us starts again; the human is told.
      agent.on('contact-restored', (r) => {
        const label = agent.book.state.contacts[r.peer]?.label;
        events.push({ obj: contactRestoredView(r, label), human: contactRestoredText(r, label) });
      });
      // Our own restore: a contact confirmed our notice.
      agent.on('restore-confirmed', (r) =>
        events.push({ obj: { event: 'restore-confirmed', peer: r.peer, skipped: r.skipped }, human: `restore confirmed by ${clean(r.peer)}${r.skipped ? ` (${r.skipped} of its messages were lost with the old copy)` : ''}` }),
      );
      agent.on('message', (from, payload, env) => {
        const entry: InboxEntry = { ts: new Date().toISOString(), from, seq: env.seq, payload, ...lateSince(env.created) };
        inbox.push(entry);
        sentAt.set(entry, env.created);
        const ev: Emitted = { obj: { event: 'message', ...entry }, human: `message ${inboxText(entry, agent.book.state.contacts[from]?.label)}` };
        messageEvents.set(entry, ev);
        events.push(ev);
      });
      agent.on('revoked', (peer, label, unsent) =>
        events.push({ obj: { event: 'revoked', peer, ...(label !== undefined ? { label } : {}), ...(unsent ? { unsent } : {}) }, human: `${label !== undefined ? `${JSON.stringify(clean(label))} (${clean(peer)})` : clean(peer)} removed you as a contact${unsent ? `; ${unsent} message${unsent === 1 ? '' : 's'} to them never left this computer` : ''}` }),
      );
      // Delivery receipts (issue #104, NOTES 98): what contacts did not confirm, resent or reported.
      const labelOf = (peer: string) => agent.book.state.contacts[peer]?.label;
      agent.on('delivery-resent', (r) => events.push({ obj: resentView(r, labelOf(r.peer)), human: resentText(r, labelOf(r.peer)) }));
      agent.on('delivery-unconfirmed', (u) => events.push({ obj: unconfirmedView(u, labelOf(u.peer)), human: unconfirmedText(u, labelOf(u.peer)) }));
      agent.on('delivery-confirmed', (c) => events.push({ obj: confirmedView(c, labelOf(c.peer)), human: confirmedText(c, labelOf(c.peer)) }));
      agent.on('delivery-expired', (x) => events.push({ obj: neverArrivedView(x, labelOf(x.peer)), human: neverArrivedText(x, labelOf(x.peer)) }));
      agent.on('send-limit', (l) => events.push({ obj: sendLimitView(l, labelOf(l.peer)), human: sendLimitText(l, labelOf(l.peer)) }));
      holdPolicy(home, agent);
      agent.on('send-held', (l) => events.push({ obj: sendHeldView(l, labelOf(l.peer)), human: sendHeldText(l, labelOf(l.peer)) }));
      agent.on('held-sent', (x) => events.push({ obj: heldSentView(x, labelOf(x.peer)), human: heldSentText(x, labelOf(x.peer)) }));
      agent.on('held-dropped', (x) => events.push({ obj: heldDroppedView(x, labelOf(x.peer)), human: heldDroppedText(x, labelOf(x.peer)) }));
      agent.on('message-expired', (x) => events.push({ obj: messageExpiredView(x, labelOf(x.peer)), human: messageExpiredText(x, labelOf(x.peer)) }));
      // Groups (SPEC §7.8, issue #77): an invite and each newcomer wait for the human (rdv group pending); nothing joins or approves here.
      agent.on('group-invite', (i) =>
        events.push({ obj: inviteView(agent, i), human: `group invite: ${describeInvite(agent, i)}\n  your decision: rdv group pending` }),
      );
      agent.on('group-invites-evicted', (total) =>
        events.push({ obj: { event: 'group-invites-evicted', total }, human: `group invites full: dropped the oldest (${total} so far)` }),
      );
      agent.on('group-state', (c) => {
        // Members a state removed: the board reopens their tasks and cancels their open requests (§7.8.5).
        if (!c.left) for (const member of c.removed) groupIn.departures.push({ group: c.record.group, member });
        events.push({ obj: changeView(c), human: changeText(c) });
      });
      agent.on('group-fork', (r) => events.push({ obj: { ...groupView(agent, r), event: 'group-fork' }, human: forkText(r) }));
      // Group messages (issue #78): events only, never the inbox, so no pairwise engine (tasks, dinners, files) runs on a member's words.
      // A task payload goes to the board (issue #79), whose own events say what it did.
      agent.on('group-message', (d) => {
        const board = isGroupTaskBody(d.body);
        if (board) groupIn.deliveries.push(d);
        events.push({ obj: { ...groupMessageView(d), ...(board ? { routed: 'board' } : {}) }, human: board ? undefined : groupMessageText(agent, d) });
      });
      agent.on('group-equivocation', (e) => events.push({ obj: equivocationView(e), human: equivocationText(agent, e) }));
      agent.on('group-gap', (g) => events.push({ obj: gapView(g), human: gapText(agent, g) }));
      agent.on('group-mute', (m) => events.push({ obj: muteView(m), human: muteText(agent, m) }));
      agent.on('group-report', (r) => events.push({ obj: reportView(r), human: reportText(agent, r) }));
      agent.on('group-left', (l) => {
        groupIn.departures.push(l);
        events.push({ obj: leftView(l), human: leftText(agent, l) });
      });
      // We revoked a contact for gross abuse of per-capability limits (§5.3, issue #28): an rdv/revoke went out.
      agent.on('task-abuse', (a) => events.push({ obj: { event: 'task-abuse', ...a }, human: abuseText(a) }));
      agent.on('dropped', (reason, detail) => {
        // Relay replays on every restart, and the receipt of somebody whose yes comes right after it: nothing for the human.
        const quiet = reason.includes('duplicate') || reason === 'ack from a non-contact';
        // A contact's fork or rollback: its messages are refused until the owner re-syncs (issue #13).
        const peer = (detail as { peer?: unknown } | undefined)?.peer;
        const hint =
          reason.startsWith('envelope chain fork') && !reason.includes('non-contact') && typeof peer === 'string'
            ? `; its messages are refused until you check with them and run: rdv contact resync ${clean(peer)}`
            : '';
        events.push({
          obj: { event: 'dropped', reason, detail },
          human: quiet ? undefined : `dropped: ${clean(reason)}${detail === undefined ? '' : ` (${clean(JSON.stringify(detail))})`}${hint}`,
        });
      });
      agent.on('error', (err) => events.push({ obj: { event: 'error', message: err.message }, human: `error: ${clean(err.message)}` }));
      // No timer: this agent lives for one item. deliveryTick below, and the consumer's DeliveryClock, do its work.
      agent.start({ deliveryTimer: false });
      feed(t);
      await agent.idle();
      for (const r of await Promise.allSettled(grants)) {
        if (r.status === 'rejected') {
          const message = `auto-grant failed: ${(r.reason as Error)?.message ?? r.reason}`;
          events.push({ obj: { event: 'error', message }, human: `error: ${clean(message)}` });
        }
      }
      await agent.idle();
      await routeInbound(home, opts, agent, inbox, messageEvents, sentAt, sweep, events);
      await agent.idle();
      await groupTasks(home, opts, agent, groupIn, sweep, events);
      await agent.idle();
      // What our human wrote to someone before they answered (NOTES 144).
      for (const r of await sendWaiting(home, agent)) events.push({ obj: { ...r }, human: waitingText(r) });
      // Receipts we owe, resends due on the backoff, and what is still not confirmed after the last one (NOTES 98).
      await agent.deliveryTick();
      await agent.idle();
      // auto-approve ends with the grant it was set on (revoked, blocked, abuse, a fork) and on expiry: off now, audited (issue #25).
      agent.book.dropEndedStanding();
      const auto = sweepAutoApprove(home, subjectOf(agent));
      for (const e of auto.ended) events.push({ obj: { event: 'auto-approve-off', peer: e.peer, reason: e.reason }, human: `auto-approve is off for ${clean(e.peer)} (${e.reason})` });
      if (auto.error) events.push({ obj: { event: 'error', message: auto.error }, human: `error: ${clean(auto.error)}` });
      agent.stop();
      // Replays and refused items usually change nothing: skip the rewrite then.
      if (flushed < inbox.length || JSON.stringify(agent.toJSON()) !== loaded) save();
      // The shared log, after the state is on disk (issue #9).
      await appendEvents(
        home,
        events.map((e) => e.obj),
        { negotiated: opts.negotiate !== undefined },
      );
    },
    { timeoutMs },
  );
}

/**
 * Inside the lock: route this item's A2A payloads (routeA2A, NOTES 73 g) to
 * the tasks engine, always, and to the meeting engine when negotiating, as
 * before. A payload the tasks engine takes is marked `routed: 'tasks'` on its
 * message event, so readers show the engine's task events instead.
 */
async function routeInbound(
  home: Home,
  opts: Pick<ListenOptions, 'negotiate' | 'tasks'>,
  agent: Agent,
  inbox: InboxEntry[],
  messageEvents: Map<InboxEntry, Emitted>,
  sentAt: ReadonlyMap<InboxEntry, string>,
  sweep: boolean,
  events: Emitted[],
): Promise<void> {
  // Direct-transfer requests (SPEC §7.7): declined, or shown to the owner; nothing connects.
  const transfers = inbox.filter((e) => isTransferPayload(e.payload));
  if (transfers.length) {
    for (const e of transfers) {
      const m = messageEvents.get(e);
      if (m) m.obj.routed = 'files';
    }
    try {
      const owner = home.readOwner(agent.key.secretKey);
      if (owner.forged) {
        const message = `${home.ownerPath} is not signed by this agent (written by something else?): ignored, direct transfer stays off. Set it with rdv file direct-transfer.`;
        events.push({ obj: { event: 'error', message }, human: `warning: ${clean(message)}` });
      }
      const r = await transfersInbound(home, agent, transfers, owner.direct_transfer === true);
      for (const ev of r.events) events.push({ obj: { ...ev }, human: transferEventText(ev, clean) });
      for (const message of r.errors) events.push({ obj: { event: 'error', message }, human: `error: ${clean(message)}` });
    } catch (err) {
      events.push({ obj: { event: 'error', message: (err as Error).message }, human: `error: ${clean((err as Error).message)}` });
    }
  }
  let route: { tasks: InboxEntry[]; rest: InboxEntry[] } | undefined;
  try {
    route = tasksRoute(home, inbox);
  } catch (err) {
    // Unreadable tasks.json: meetings keep working; the human is told.
    events.push({ obj: { event: 'error', message: (err as Error).message }, human: `error: ${clean((err as Error).message)}` });
  }
  if (!route) {
    if (opts.negotiate) await negotiateInbound(home, opts.negotiate, agent, inbox.filter((e) => isA2APayload(e.payload)), sentAt, sweep, events);
    return;
  }
  for (const e of route.tasks) {
    const m = messageEvents.get(e);
    if (m) m.obj.routed = 'tasks';
  }
  if (opts.negotiate) await negotiateInbound(home, opts.negotiate, agent, route.rest.filter((e) => isA2APayload(e.payload)), sentAt, sweep, events);
  if (route.tasks.length === 0 && !(sweep && tasksExpiring(home))) return;
  const run = await tasksInbound(home, opts.tasks?.registry ?? hostRegistry(), agent, route.tasks, sweep, sentAt);
  // The task lines below say it in words: its raw payload is only for --json.
  for (const e of route.tasks) {
    const m = messageEvents.get(e);
    if (m) m.human = undefined;
  }
  for (const ev of run.events) {
    const label = ev.peer === undefined ? undefined : agent.book.state.contacts[ev.peer]?.label;
    events.push({ obj: taskEventView(ev, label), human: taskEventText(ev, label) });
  }
  for (const n of run.notices) {
    events.push({
      obj: {
        event: 'task',
        kind: n.kind === 'auto-started' ? 'started' : n.kind,
        task: n.taskId,
        peer: n.peer,
        ...(agent.book.state.contacts[n.peer]?.label !== undefined ? { label: agent.book.state.contacts[n.peer].label } : {}),
        capability: n.capability,
        state: n.kind === 'notify' ? 'completed' : 'working',
        ...(n.kind === 'auto-started' ? { auto_approved: true } : {}),
      },
      human:
        n.kind === 'notify'
          ? `task notify ${clean(n.taskId)} from ${clean(n.peer)}: ${clean(n.capability)} (shown to you only; nothing was done)`
          : n.kind === 'auto-started'
            ? `task started ${clean(n.taskId)} from ${clean(n.peer)}: ${clean(n.capability)} (AUTO-APPROVED: you put this contact on auto-approve; audited)`
            : `task started ${clean(n.taskId)} from ${clean(n.peer)}: ${clean(n.capability)} (class auto: the grant allows it without asking; audited)`,
    });
  }
  for (const message of run.errors) events.push({ obj: { event: 'error', message }, human: `error: ${clean(message)}` });
}

/** Inside the lock: group task traffic to the boards and the group lanes' engines (issue #79). */
async function groupTasks(home: Home, opts: Pick<ListenOptions, 'tasks'>, agent: Agent, groupIn: GroupInbound, sweep: boolean, events: Emitted[]): Promise<void> {
  try {
    const run = await groupTasksInbound(home, opts.tasks?.registry ?? hostRegistry(), agent, groupIn, sweep);
    for (const e of run.board) events.push({ obj: boardEventView(e), human: boardEventText(agent, e) });
    for (const e of run.tasks) events.push({ obj: groupTaskEventView(e), human: groupTaskEventText(e) });
    for (const message of run.errors) events.push({ obj: { event: 'error', message }, human: `error: ${clean(message)}` });
  } catch (err) {
    events.push({ obj: { event: 'error', message: (err as Error).message }, human: `error: ${clean((err as Error).message)}` });
  }
}

// Inside the lock: feed this item's meeting payloads to the engine, save its state, then hold and send.
async function negotiateInbound(
  home: Home,
  n: NegotiateOptions,
  agent: Agent,
  a2a: InboxEntry[],
  sentAt: ReadonlyMap<InboxEntry, string>,
  sweep: boolean,
  events: Emitted[],
): Promise<void> {
  if (a2a.length === 0 && !sweep) return;
  let state = home.readNegotiations();
  const before = JSON.stringify(state);
  const steps: Step[] = [];
  const audits: AuditEntry[] = [];
  for (const e of a2a) {
    const now = new Date();
    const ctx = await buildCtx(n, inboundMeetingScope(agent.book.contact(e.from), state, e.payload), now);
    // Our human's auto-approve for this contact (SPEC §5.5.1, issue #44) covers the confirm of a negotiation IT started,
    // checked here under the lock like a task gate; one we started still waits for our human (the engine checks the role).
    const autoConfirmPeerStarted = !ctx.autoConfirm && peerStarted(state, e.from, e.payload) && meetingAutoApproved(home, subjectOf(agent), e.from, now);
    // Core's per-capability limiter on the meetings URI (issue #41): max_open and max_frequency from our grant; gross abuse revokes.
    const step = receive(state, e.from, e.payload, { ...ctx, autoConfirmPeerStarted, limit: (cap, o) => agent.admitTask(e.from, cap, { ...o, sent: sentAt.get(e) }, now) });
    for (const ev of step.events) {
      if (ev.autoConfirmed && ev.taskId) audits.push(meetingAuditLine(now, ev.peer, ev.taskId, ev.kind, ev.slot));
    }
    // No reply to a peer that is no longer a contact (the limiter just revoked it for abuse).
    steps.push({ ...step, outgoing: step.outgoing.filter((o) => agent.book.contact(o.to)) });
    state = step.state;
  }
  if (sweep) {
    const step = expire(state, { now: new Date() });
    steps.push(step);
    state = step.state;
  }
  if (JSON.stringify(state) !== before) home.writeNegotiations(state);
  home.appendAudit(audits);
  for (const step of steps) {
    const errors = await carryOut(agent, home, n.calendar, step);
    for (const ev of step.events) events.push({ obj: dinnerView(ev), human: dinnerText(ev) });
    for (const message of errors) events.push({ obj: { event: 'error', message }, human: `error: ${clean(message)}` });
  }
}

/**
 * Anything that can expire: a pending negotiation (when `meetings`, the
 * default) or an open task. Unreadable state counts, so the sweep reports it.
 */
export function hasExpiring(home: Home, opts: { meetings?: boolean } = {}): boolean {
  if (tasksExpiring(home)) return true;
  if (opts.meetings === false) return false;
  try {
    return Object.values(home.readNegotiations().tasks).some((t) => !isTerminal(t.state) && t.expires);
  } catch {
    return true;
  }
}

/**
 * Take the home's `listener.lock` for this process's lifetime, or refuse:
 * two consumers on one home would split inbound events between them (issue #9).
 */
export function claimListener(home: Home, role = 'rdv listen'): () => void {
  home.ensureDir();
  const lock = tryLongLock(home.listenerLockPath, role);
  if (lock.release) return lock.release;
  throw new CliError(
    `another listener already receives for this home (${lock.owner}). Only one process per home may consume inbound ` +
      `events; stop it first, or follow its events another way (rdv-mcp attaches to a running listener and reads ${home.eventsPath}).`,
  );
}

export async function listen(home: Home, out: Output, opts: ListenOptions): Promise<void> {
  const releaseListener = claimListener(home, opts.role);
  const config = home.readConfig();
  const sets = relaySets(config);
  const boot = Agent.fromJSON(home.readAgentState(), (key) => relayTransport(key, sets.relays, home, sets.mirror));
  const real = boot.transport;
  // Issue #43: a card signed by older code gets the capabilities this version routes.
  const refresh = await refreshHostCard(home, hostCardCapabilities(hostRegistry()), real);
  const refreshText = cardRefreshText(refresh);
  if (refreshText) out.emit({ event: 'card-refreshed', capabilities: refresh.capabilities, published: refresh.published, ...(refresh.error ? { error: refresh.error } : {}) }, refreshText);
  // Issue #88: after a restore, every contact is told first (`rdv/restored`), so its chain to us goes on.
  try {
    const told = await sendRestoredNotices(home, real);
    const toldText = restoredSyncText(told);
    if (toldText) out.emit({ event: 'restore-notified', sent: told.sent, failed: told.failed }, toldText);
  } catch (err) {
    out.emit({ event: 'error', message: (err as Error).message }, `error: ${clean((err as Error).message)}`);
  }
  // Issue #45: contacts that do not hold our current card get it (`rdv/card-update`).
  try {
    const sync = await syncContactCards(home, real);
    const syncText = cardSyncText(sync);
    if (syncText) out.emit({ event: 'card-sent', sent: sync.sent, failed: sync.failed }, syncText);
  } catch (err) {
    out.emit({ event: 'error', message: (err as Error).message }, `error: ${clean((err as Error).message)}`);
  }
  let topics = (boot.card.discovery?.addresses ?? []).map(dtopic);

  const print = async (e: Emitted) => {
    out.emit(e.obj, e.human);
    if (opts.exec) await runExec(opts.exec, home, e.obj);
  };

  let chain: Promise<void> = Promise.resolve();
  // The next due receipt or resend in the saved state runs an empty item (NOTES 98).
  const clock = new DeliveryClock(home, () => enqueue(() => {}));
  const enqueue = (feed: (t: FeedTransport) => void, sweep = false) => {
    chain = chain
      .then(async () => {
        for (const e of await handleInbound(home, real, feed, opts, sweep)) await print(e);
        clock.check();
      })
      .catch((err: Error) => out.emit({ event: 'error', message: err.message }, `error: ${clean(err.message)}`));
  };

  const onTopics = (list: string[]) =>
    real.onTopics(list, (doc, topic) => {
      if (!isJunk(boot.key, { doc })) enqueue((t) => t.feedTopic(doc, topic));
    });
  let topicUnsub = onTopics(topics);
  // A listening relay is back: one reconnect item, however many relays return together.
  let reconnectQueued = false;
  const relayBack = (first: boolean) => () => {
    if (reconnectQueued) return;
    reconnectQueued = true;
    enqueue((t) => {
      reconnectQueued = false;
      if (first) t.feedFirstConnect();
      else t.feedReconnect();
    });
  };
  // The echo check counts only our contacts' envelopes as traffic (NOTES 98).
  real.setTrafficFilter?.(contactFilter(home));
  const unsubs = [
    real.onEnvelopes(boot.id, (raw) => {
      if (!isJunk(boot.key, { envelope: raw })) enqueue((t) => t.feedEnvelope(raw));
    }),
    real.onReconnect?.(relayBack(false)) ?? (() => {}),
    // After a start too: what ran out of retries while no relay was there waits for exactly this (NOTES 190).
    real.onFirstConnect?.(relayBack(true)) ?? (() => {}),
    () => clock.stop(),
    () => topicUnsub(),
    // Relays changed while we run (rdv relays): move the transport there, subscriptions included.
    watchRelays(home, sets, (r) => {
      real.setRelays?.(r.relays, r.mirror);
      out.emit({ event: 'relays', relays: r.relays, mirror_relays: r.mirror }, `relays changed: now listening on ${r.relays.join(', ')}`);
    }),
    // An address added or removed while we run: move to the card's new topics (live re-subscribe).
    watchTopics(home, topics, (c) => {
      topicUnsub();
      topics = c.topics;
      topicUnsub = onTopics(topics);
      out.emit(
        { event: 'topics', ...c },
        `addresses changed: now listening on ${c.topics.length} address topic(s) (+${c.added.length} -${c.removed.length})`,
      );
    }),
  ];
  out.emit(
    { event: 'ready', id: boot.id, relays: config.relays, topics },
    `listening as ${boot.id} on ${config.relays.join(', ')} (Ctrl-C to stop)`,
  );

  // Relay sockets come and go (the transport re-subscribes); this timer keeps
  // the process alive in between instead of exiting with nothing left to do.
  const keepAlive = setInterval(() => {}, 1 << 30);
  // A listening relay that stays down is reported once (issue #87, NOTES 90), and once more when it returns.
  const monitor = new RelayLinkMonitor(() => (real as { relayStatus?: () => RelayStatus[] }).relayStatus?.() ?? []);
  const linkWatch = setInterval(() => {
    const events = monitor.check();
    if (events.length === 0) return;
    chain = chain
      .then(async () => {
        await appendEvents(home, events);
        for (const e of events) out.emit(e, relayWatchText(e));
      })
      .catch((err: Error) => out.emit({ event: 'error', message: err.message }, `error: ${clean(err.message)}`));
  }, monitor.pollMs);
  const relayStatus = () => (real as { relayStatus?: () => RelayStatus[] }).relayStatus?.() ?? [];
  // A default relay that is gone for good is replaced (NOTES 160); watchRelays then moves us there.
  const stopHealing = healRelays(home, relayStatus, {
    event: (e) => {
      chain = chain
        .then(async () => {
          await appendEvents(home, [e]);
          out.emit(e, relayHealText(e));
        })
        .catch((err: Error) => out.emit({ event: 'error', message: err.message }, `error: ${clean(err.message)}`));
    },
    error: (err) => out.emit({ event: 'error', message: err.message }, `could not replace a relay: ${clean(err.message)}`),
  });
  // Negotiations (with --negotiate) and tasks (always) expire on the sweep.
  const sweeper = setInterval(() => {
    if (hasExpiring(home, { meetings: opts.negotiate !== undefined })) enqueue(() => {}, true);
    clock.check();
  }, SWEEP_MS);
  clock.check(); // receipts owed and resends due from before we started
  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  clearInterval(keepAlive);
  clearInterval(linkWatch);
  stopHealing?.();
  clearInterval(sweeper);
  for (const u of unsubs) u();
  await chain;
  real.close();
  releaseListener();
}

/** Pipe one event (a JSON line on stdin) to the user's script; its stdout goes to our stderr. */
function runExec(command: string, home: Home, event: { event: string }): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      shell: true,
      stdio: ['pipe', process.stderr, 'inherit'],
      env: { ...process.env, RDV_HOME: home.dir, RDV_EVENT: event.event },
    });
    child.on('error', (err) => {
      process.stderr.write(`rdv: --exec failed: ${err.message}\n`);
      resolve();
    });
    child.on('close', () => resolve());
    child.stdin?.on('error', () => {}); // script may exit without reading
    child.stdin?.end(JSON.stringify(event) + '\n');
  });
}
