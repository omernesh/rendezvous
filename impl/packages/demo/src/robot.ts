// The public welcome agent (issues #172 and #292, NOTES 134 and 196): someone who
// always answers, so a new person sees it work before a friend has joined. It is a host of its own on core and the task engine, never a
// mode of `rdv`: it accepts every request for contact, because no person or
// private data is behind it, and a normal agent must never do that.
//
// What keeps that safe:
// - every word it sends is in texts.ts; what visitors send is not kept, quoted or interpreted
// - it connects only to relays on a fixed list, whatever a visitor's card names
// - a visitor may write to it and nothing else, and it asks for nothing
// - contacts end after a day; how many it takes, how often one may come back and how much each may write is capped
// - it logs counts, never who or what
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type AddressCard,
  Agent,
  type AgentKey,
  type AgentState,
  contactLink,
  DEFAULT_RELAYS,
  type Envelope,
  type GrantScope,
  NoRelayAcceptedError,
  NostrTransport,
  type NostrTransportOptions,
  type Payload,
  type PendingRequest,
  RECEIPTS_EXTENSION,
} from '@rendezvous/core';
import { GREETING, REPLIES, ROBOT_NAME } from './texts.js';

export interface RobotLimits {
  /** How long a visitor stays a contact. */
  contactMs: number;
  /** Contacts at one time, and new ones per hour, over all visitors. */
  contacts: number;
  newPerHour: number;
  /** How often the same agent may ask for contact in a day. */
  perVisitor: number;
  /** Former visitors whose message counters are kept, so a returning one is understood. */
  counters: number;
}
export const LIMITS: RobotLimits = { contactMs: 24 * 3_600_000, contacts: 1000, newPerHour: 120, perVisitor: 5, counters: 5000 };

/** What a visitor may do: write to it. */
export const VISITOR_SCOPE: Readonly<GrantScope> = Object.freeze({
  may_initiate: true,
  may_propose_meetings: false,
  may_access_calendar: 'none',
  max_frequency: '30/day',
  invoke: {},
});

const CAPABILITIES: readonly string[] = ['rdv/v1', RECEIPTS_EXTENSION];

export interface RobotOptions {
  /** Holds robot.json (its key too: mode 600). */
  dir: string;
  /** The relays it listens on; the first run puts them on its card, later runs update the card. Default: the public set. */
  relays?: readonly string[];
  limits?: Partial<RobotLimits>;
  /** One line per event, with counts only. */
  log?: (line: string) => void;
  /** Tests. */
  transport?: Partial<NostrTransportOptions>;
}

interface Visit {
  replies: number;
}
interface RobotState {
  v: 1;
  agent: AgentState;
  visits: Record<string, Visit>;
}

const relayKey = (url: string): string => {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
};

const relaysIn = (card: AddressCard): string[] => card.rendezvous.flatMap((r) => (r.type === 'nostr' ? [r.relay] : []));

/** Sends only to relays on its list. A card's relays are a stranger's words, and no person here checks them first. */
class ListedRelays extends NostrTransport {
  constructor(
    opts: NostrTransportOptions,
    private readonly listed: ReadonlySet<string>,
  ) {
    super(opts);
  }
  usable(relays: readonly string[]): string[] {
    return relays.filter((r) => this.listed.has(relayKey(r)));
  }
  override async sendEnvelope(e: Envelope, relays: string[] = []) {
    const usable = this.usable(relays);
    if (usable.length === 0) throw new Error('none of the visitor\'s relays is on the list');
    return super.sendEnvelope(e, usable);
  }
}

/** A relay's text for one line of the log. */
const oneLine = (s: string) => s.replace(/[^\x20-\x7e]+/g, ' ').slice(0, 200);

export class DemoRobot {
  readonly agent: Agent;
  readonly limits: RobotLimits;
  private transport!: ListedRelays;
  private visits: Record<string, Visit>;
  private readonly file: string;
  private readonly log: (line: string) => void;
  /** Who came when, for the last day, in memory only. */
  private came: Array<{ at: number; peer: string }> = [];
  private readonly sending = new Set<Promise<void>>();
  private published = 0;
  private work: Promise<void> = Promise.resolve();
  private timers: NodeJS.Timeout[] = [];

  constructor(opts: RobotOptions) {
    this.file = join(opts.dir, 'robot.json');
    this.limits = { ...LIMITS, ...opts.limits };
    this.log = opts.log ?? (() => {});
    const relays = [...new Set(opts.relays?.length ? opts.relays : DEFAULT_RELAYS)];
    const listed = new Set([...relays, ...DEFAULT_RELAYS].map(relayKey));
    // More time to connect than an agent takes: a name lookup alone can take seconds on a small host, and nobody waits here.
    const transport = (key: AgentKey) => (this.transport = new ListedRelays({ connectTimeoutMs: 10_000, ...opts.transport, key, relays }, listed));
    if (existsSync(this.file)) {
      const s = JSON.parse(readFileSync(this.file, 'utf8')) as RobotState;
      if (s.v !== 1) throw new Error(`${this.file} was written by another version`);
      this.agent = Agent.fromJSON(s.agent, transport);
      this.visits = s.visits;
      if (JSON.stringify(relaysIn(this.agent.card).sort()) !== JSON.stringify([...relays].sort())) this.agent.setRelays(relays);
      // A card from before it was the welcome agent, when it still took tasks.
      this.agent.setAgentName(ROBOT_NAME);
      this.agent.refreshCapabilities(CAPABILITIES, { drop: this.agent.card.capabilities.filter((c) => !CAPABILITIES.includes(c)) });
    } else {
      this.agent = Agent.create(transport, {
        rendezvous: relays.map((relay, i) => ({ type: 'nostr', relay, pref: i + 1 })),
        capabilities: [...CAPABILITIES],
        agentName: ROBOT_NAME,
        discovery: { public_pointer: true, addresses: [] },
        policy: { inbound: 'prompt', public: true },
      });
      this.visits = {};
    }
    this.agent.beforeSend = () => this.save();
    this.agent.on('request', (p) => this.do('a request', () => this.accept(p)));
    this.agent.on('message', (peer, payload) => this.do('a message', () => this.answer(peer, payload)));
    this.agent.on('revoked', (peer) => this.do('a goodbye', async () => this.forget(peer)));
    this.agent.on('error', () => this.log('error: a visitor\'s message could not be handled'));
  }

  /** The link that names it, for the site and the onboarding. */
  get link(): string {
    return contactLink(this.agent.id);
  }

  async start(): Promise<void> {
    this.sweep();
    this.save();
    this.agent.start();
    await this.publish();
    const every = (ms: number, fn: () => Promise<unknown> | void) => this.timers.push(setInterval(() => this.do('a timer', async () => void (await fn())), ms));
    every(60_000, () => this.sweep());
    every(60_000, () => (Date.now() - this.published > 6 * 3_600_000 ? this.publish() : undefined));
    every(3_600_000, () => this.log(`${this.contacts()} contacts, ${this.newSince(3_600_000)} new in the last hour`));
  }

  /** Relays drop what is old, so the card goes there again every six hours; when none answers, again in a minute. */
  private async publish(): Promise<void> {
    try {
      await this.agent.publishPointers();
      this.published = Date.now();
    } catch (err) {
      // Each relay's reason: a host with a slow name server looked healthy otherwise. Nothing of a visitor's is in a card.
      const why = err instanceof NoRelayAcceptedError ? err.report.rejected.map((r) => `${r.url}: ${oneLine(r.message || r.kind)}`) : [];
      this.log(['error: no relay took the card, so nobody new can find the robot; trying again', ...why].join('; '));
    }
  }

  async stop(): Promise<void> {
    for (const t of this.timers.splice(0)) clearInterval(t);
    this.agent.stop();
    await this.idle();
    this.save();
    this.agent.close();
  }

  /** Resolves when everything received so far was handled (tests, stop). */
  async idle(): Promise<void> {
    await this.agent.idle();
    await this.work;
    await Promise.all(this.sending);
    await this.agent.idle();
  }

  contacts(): number {
    return Object.keys(this.agent.book.state.contacts).length;
  }

  /** One thing at a time; a failure ends that thing only, and is logged without its message (it may name a visitor). */
  private do(what: string, fn: () => Promise<void>): void {
    this.work = this.work.then(fn).then(
      () => this.save(),
      () => this.log(`error: ${what} could not be handled`),
    );
  }

  private newSince(ms: number, peer?: string): number {
    const from = Date.now() - ms;
    return this.came.filter((c) => c.at > from && (peer === undefined || c.peer === peer)).length;
  }

  /**
   * What goes out is sealed and saved at once; the relays' answers are not waited for. A slow relay would otherwise
   * hold up the greeting after the yes, and every visitor behind this one.
   */
  private post(send: Promise<unknown>): void {
    const done = send.then(
      () => undefined,
      () => this.log('error: no relay took an answer'),
    );
    this.sending.add(done);
    void done.then(() => this.sending.delete(done));
  }

  private async accept(p: PendingRequest): Promise<void> {
    const now = Date.now();
    const peer = p.request.from;
    this.came = this.came.filter((c) => now - c.at < 24 * 3_600_000);
    const no =
      this.contacts() >= this.limits.contacts || this.newSince(3_600_000) >= this.limits.newPerHour
        ? 'full'
        : this.newSince(24 * 3_600_000, peer) >= this.limits.perVisitor
          ? 'asked too often'
          : this.transport.usable(relaysIn(p.request.card)).length === 0
            ? 'none of their relays is on the list'
            : null;
    if (no) {
      this.agent.decline(p.request.id);
      this.log(`turned a visitor away: ${no}`);
      return;
    }
    this.came.push({ at: now, peer });
    this.visits[peer] = { replies: 0 };
    this.post(this.agent.grant(p.request.id, { tier: 'stranger', scope: { ...VISITOR_SCOPE }, expires: new Date(now + this.limits.contactMs).toISOString() }));
    this.say(peer, GREETING);
    this.log(`a new contact, ${this.contacts()} now`);
  }

  private say(peer: string, text: string): void {
    this.post(this.agent.send(peer, { type: 'note', text }));
  }

  /** Notes only: whatever else it is, there is nothing to say to it. */
  private async answer(peer: string, payload: Payload): Promise<void> {
    const visit = this.visits[peer];
    if (!visit || !this.agent.book.contact(peer) || payload.type !== 'note' || visit.replies >= REPLIES.length) return;
    this.say(peer, REPLIES[visit.replies++]!);
  }

  /** Contacts whose day is over go, and with them all we hold but their message counters. */
  sweep(now = new Date()): void {
    for (const peer of Object.keys(this.agent.book.state.contacts)) if (!this.agent.book.contact(peer, now)) this.forget(peer);
    const kept = this.agent.book.state.contacts;
    const old = Object.entries(this.agent.channels.state).filter(([peer]) => !Object.hasOwn(kept, peer));
    old.sort((a, b) => (b[1].inNewest ?? 0) - (a[1].inNewest ?? 0));
    for (const [peer] of old.slice(this.limits.counters)) this.agent.channels.forget(peer);
  }

  private forget(peer: string): void {
    this.agent.book.revoke(peer);
    for (const k of Object.keys(this.agent.book.state.rate)) if (k === peer || k.endsWith(`:${peer}`)) delete this.agent.book.state.rate[k];
    delete this.visits[peer];
    delete this.agent.toJSON().outbox[peer]; // the live object: our own texts, sealed for them
  }

  private save(): void {
    // `buffer` is a visitor's messages that came out of order: never written down.
    const state: RobotState = { v: 1, agent: { ...this.agent.toJSON(), buffer: {} }, visits: this.visits };
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }
}
