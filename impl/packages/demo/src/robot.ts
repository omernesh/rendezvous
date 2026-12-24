// The public demo robot (issue #172, NOTES 134): someone to talk to in the
// first minute. It is a host of its own on core and the task engine, never a
// mode of `rdv`: it accepts every request for contact, because no person or
// private data is behind it, and a normal agent must never do that.
//
// What keeps that safe:
// - every word it sends is in texts.ts; what visitors send is not kept, quoted or interpreted
// - it connects only to relays on a fixed list, whatever a visitor's card names
// - contacts end after a day; how many it takes, and how much each may ask, is capped
// - it logs counts, never who or what
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CapabilityRegistry,
  emptyTaskState,
  expireTasks,
  finishTask,
  receiveTask,
  REQUEST_CAPABILITY,
  REQUEST_URI,
  requestTask,
  routeA2A,
  sendArtifact,
  startTask,
  type TaskCtx,
  type TaskEngineState,
  TASKS_URI,
  type TaskStep,
} from '@rendezvous/a2a';
import {
  type AddressCard,
  Agent,
  type AgentKey,
  type AgentState,
  contactLink,
  DEFAULT_RELAYS,
  effectiveInvoke,
  type Envelope,
  type GrantScope,
  NoRelayAcceptedError,
  NostrTransport,
  type NostrTransportOptions,
  type Payload,
  type PendingRequest,
  RECEIPTS_EXTENSION,
  scopeAllows,
} from '@rendezvous/core';
import { DECLINED, FACTS, GREETING, QUESTION, REPLIES, ROBOT_NAME, THANKS } from './texts.js';

export interface RobotLimits {
  /** How long a visitor stays a contact. */
  contactMs: number;
  /** Contacts at one time, and new ones per hour, over all visitors. */
  contacts: number;
  newPerHour: number;
  /** Former visitors whose message counters are kept, so a returning one is understood. */
  counters: number;
}
export const LIMITS: RobotLimits = { contactMs: 24 * 3_600_000, contacts: 200, newPerHour: 60, counters: 5000 };

/** What a visitor may do: write to it, and ask for a fact. */
export const VISITOR_SCOPE: Readonly<GrantScope> = Object.freeze({
  may_initiate: true,
  may_propose_meetings: false,
  may_access_calendar: 'none',
  max_frequency: '60/day',
  invoke: { [REQUEST_URI]: { max_open: 1, max_frequency: '10/day' } },
});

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
  random?: () => number;
}

interface Visit {
  replies: number;
  /** The task that holds our one question. */
  question?: string;
}
interface RobotState {
  v: 1;
  agent: AgentState;
  tasks: TaskEngineState;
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
  private tasks: TaskEngineState;
  private visits: Record<string, Visit>;
  private readonly registry = new CapabilityRegistry([REQUEST_CAPABILITY]);
  private readonly file: string;
  private readonly log: (line: string) => void;
  private readonly random: () => number;
  private recent: number[] = [];
  private published = 0;
  private work: Promise<void> = Promise.resolve();
  private timers: NodeJS.Timeout[] = [];

  constructor(opts: RobotOptions) {
    this.file = join(opts.dir, 'robot.json');
    this.limits = { ...LIMITS, ...opts.limits };
    this.log = opts.log ?? (() => {});
    this.random = opts.random ?? Math.random;
    const relays = [...new Set(opts.relays?.length ? opts.relays : DEFAULT_RELAYS)];
    const listed = new Set([...relays, ...DEFAULT_RELAYS].map(relayKey));
    // More time to connect than an agent takes: a name lookup alone can take seconds on a small host, and nobody waits here.
    const transport = (key: AgentKey) => (this.transport = new ListedRelays({ connectTimeoutMs: 10_000, ...opts.transport, key, relays }, listed));
    if (existsSync(this.file)) {
      const s = JSON.parse(readFileSync(this.file, 'utf8')) as RobotState;
      if (s.v !== 1) throw new Error(`${this.file} was written by another version`);
      this.agent = Agent.fromJSON(s.agent, transport);
      this.tasks = s.tasks;
      this.visits = s.visits;
      if (JSON.stringify(relaysIn(this.agent.card).sort()) !== JSON.stringify([...relays].sort())) this.agent.setRelays(relays);
    } else {
      this.agent = Agent.create(transport, {
        rendezvous: relays.map((relay, i) => ({ type: 'nostr', relay, pref: i + 1 })),
        capabilities: ['rdv/v1', 'a2a/0.3', RECEIPTS_EXTENSION, TASKS_URI, REQUEST_URI],
        agentName: ROBOT_NAME,
        discovery: { public_pointer: true, addresses: [] },
        policy: { inbound: 'prompt', public: true },
      });
      this.tasks = emptyTaskState();
      this.visits = {};
    }
    this.agent.beforeSend = () => this.save();
    this.agent.on('request', (p) => this.do('a request', () => this.accept(p)));
    this.agent.on('message', (peer, payload) => this.do('a message', () => this.answer(peer, payload)));
    this.agent.on('reverse-grant', (c) => this.do('a grant', () => this.ask(c.peer)));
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
    every(3_600_000, () => this.log(`${this.contacts()} contacts, ${this.recent.length} new in the last hour`));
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

  private async accept(p: PendingRequest): Promise<void> {
    const now = Date.now();
    this.recent = this.recent.filter((t) => now - t < 3_600_000);
    const full = this.contacts() >= this.limits.contacts || this.recent.length >= this.limits.newPerHour;
    if (full || this.transport.usable(relaysIn(p.request.card)).length === 0) {
      this.agent.decline(p.request.id);
      this.log(full ? 'turned a visitor away: full' : 'turned a visitor away: none of their relays is on the list');
      return;
    }
    this.recent.push(now);
    const peer = p.request.from;
    await this.agent.grant(p.request.id, { tier: 'stranger', scope: { ...VISITOR_SCOPE }, expires: new Date(now + this.limits.contactMs).toISOString() });
    this.visits[peer] = { replies: 0 };
    await this.say(peer, GREETING);
    this.log(`a new contact, ${this.contacts()} now`);
  }

  private async say(peer: string, text: string): Promise<void> {
    await this.agent.send(peer, { type: 'note', text });
  }

  private async answer(peer: string, payload: Payload): Promise<void> {
    const visit = this.visits[peer];
    if (!visit || !this.agent.book.contact(peer)) return;
    if (routeA2A(payload, this.tasks) === 'tasks') return this.task(peer, visit, payload);
    // Notes only: whatever else it is, there is nothing to say to it.
    if (payload.type !== 'note' || visit.replies >= REPLIES.length) return;
    await this.say(peer, REPLIES[visit.replies++]);
  }

  private ctx(peer: string, outbound = false): TaskCtx {
    const now = new Date();
    const c = this.agent.book.contact(peer, now);
    return {
      now,
      registry: this.registry,
      invoke: effectiveInvoke(outbound ? c?.outboundScope : c?.inboundScope),
      tier: 'stranger',
      limit: (capability, open) => this.agent.admitTask(peer, capability, open, now),
    };
  }

  private async send(step: TaskStep): Promise<void> {
    this.tasks = step.state;
    for (const o of step.outgoing) await this.agent.sendGated(o.to, o.payload as unknown as Payload);
  }

  private async task(peer: string, visit: Visit, payload: Payload): Promise<void> {
    const got = receiveTask(this.tasks, peer, payload, this.ctx(peer));
    await this.send(got);
    for (const e of got.effects) {
      // The owner's gates, passed here in code: what leaves is a fact from texts.ts, whatever was asked.
      if (e.kind !== 'start-gate') continue;
      await this.send(startTask(this.tasks, e.taskId, this.ctx(peer)));
      const text = FACTS[Math.floor(this.random() * FACTS.length) % FACTS.length];
      await this.send(sendArtifact(this.tasks, e.taskId, this.ctx(peer), { name: 'A fact', parts: [{ kind: 'text', text }], lastChunk: true }, { released: true }));
      await this.send(finishTask(this.tasks, e.taskId, this.ctx(peer), 'completed'));
      this.log('answered a task');
    }
    for (const e of got.events) {
      if (e.taskId === null || e.taskId !== visit.question) continue;
      if (e.kind === 'completed') await this.say(peer, THANKS);
      if (e.kind === 'rejected' || e.kind === 'failed') await this.say(peer, DECLINED);
    }
  }

  /** The visitor's owner lets us ask for things: one question, once, so they see what approving looks like. */
  private async ask(peer: string): Promise<void> {
    const visit = this.visits[peer];
    const c = this.agent.book.contact(peer);
    if (!visit || visit.question || !c || !scopeAllows(c.outboundScope, REQUEST_URI)) return;
    const step = requestTask(this.tasks, peer, REQUEST_URI, this.ctx(peer, true), { text: [QUESTION], peerCapabilities: c.card.capabilities });
    visit.question = step.taskId;
    await this.send(step);
    this.log('asked a visitor the question');
  }

  /** Contacts whose day is over go, and with them all we hold but their message counters. */
  sweep(now = new Date()): void {
    for (const peer of Object.keys(this.agent.book.state.contacts)) if (!this.agent.book.contact(peer, now)) this.forget(peer);
    this.tasks = expireTasks(this.tasks, { now }).state;
    const kept = this.agent.book.state.contacts;
    const old = Object.entries(this.agent.channels.state).filter(([peer]) => !Object.hasOwn(kept, peer));
    old.sort((a, b) => (b[1].inNewest ?? 0) - (a[1].inNewest ?? 0));
    for (const [peer] of old.slice(this.limits.counters)) this.agent.channels.forget(peer);
  }

  private forget(peer: string): void {
    this.agent.book.revoke(peer);
    for (const k of Object.keys(this.agent.book.state.rate)) if (k === peer || k.endsWith(`:${peer}`)) delete this.agent.book.state.rate[k];
    delete this.visits[peer];
    for (const [id, t] of Object.entries(this.tasks.tasks)) if (t.peer === peer) delete this.tasks.tasks[id];
    if (this.tasks.sent) delete this.tasks.sent[peer];
    delete this.agent.toJSON().outbox[peer]; // the live object: our own texts, sealed for them
  }

  private save(): void {
    // `buffer` is a visitor's messages that came out of order: never written down.
    const state: RobotState = { v: 1, agent: { ...this.agent.toJSON(), buffer: {} }, tasks: this.tasks, visits: this.visits };
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }
}
