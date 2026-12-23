import { describe, expect, it } from 'vitest';
import {
  type A2APayload,
  agreedSnapshot,
  awaitingHuman,
  cancel,
  cancelMeeting,
  cardCapabilities,
  CONFIRM_GRACE_MS,
  EXTENSIONS,
  confirmMeeting,
  type Effect,
  type Ctx,
  emptyState,
  expire,
  FINISHED_REPLIES,
  SEEN_PER_TASK,
  type MeetingScope,
  MAX_TASKS_PER_PEER,
  MeetingChangedError,
  meetingsAllowed,
  meetingSnapshot,
  MemoryCalendar,
  type NegotiationEvent,
  type NegotiationState,
  NegotiationError,
  type Outgoing,
  parsePayload,
  parseWindow,
  peerAdvertises,
  propose,
  receive,
  sameMeeting,
  type Slot,
  type Span,
  sameSpan,
  SUPPORTED_EXTENSIONS,
  toSpan,
  UNSUPPORTED_KEY,
  type Verb,
  VERB_EXTENSION,
} from '../src/index.js';

const ALEX = 'rdv1:alex';
const JOHN = 'rdv1:john';
const MALLORY = 'rdv1:mallory';
// Sunday 25 Oct 2026, 12:00 at +02:00; "next week" = Mon 26 Oct – Sun 1 Nov.
const NOW = new Date('2026-10-25T10:00:00Z');
const TZ = 120;
const SCOPE: MeetingScope = { may_initiate: true, may_propose_meetings: true, may_access_calendar: 'free_busy' };
const BUSY_RANGE: Slot = { start: '2026-10-01T00:00:00Z', end: '2027-01-01T00:00:00Z' };

/** Evening 19:00–23:00 (+02:00) of day `d` of next week (0 = Monday 26 Oct). */
const evening = (d: number, from = 19, to = 23): Slot => {
  const day = String(26 + d > 31 ? 26 + d - 31 : 26 + d).padStart(2, '0');
  const month = 26 + d > 31 ? '11' : '10';
  return { start: `2026-${month}-${day}T${from}:00:00+02:00`, end: `2026-${month}-${day}T${to}:00:00+02:00` };
};

function ids(prefix: number) {
  let n = 0;
  return () => `00000000-0000-4000-8${prefix.toString(16).padStart(3, '0')}-${String(++n).padStart(12, '0')}`;
}

interface Side {
  id: string;
  state: NegotiationState;
  busy: Slot[];
  window: Span[];
  offset: number;
  scope: MeetingScope;
  holds: Slot[];
  events: NegotiationEvent[];
  newId: () => string;
  autoConfirm: boolean;
}

function side(id: string, n: number, opts: Partial<Pick<Side, 'busy' | 'window' | 'offset' | 'scope' | 'autoConfirm'>> = {}): Side {
  const offset = opts.offset ?? TZ;
  return {
    id,
    state: emptyState(),
    busy: opts.busy ?? [],
    window: opts.window ?? parseWindow('next week evenings', { now: NOW, offsetMinutes: offset }),
    offset,
    scope: opts.scope ?? SCOPE,
    holds: [],
    events: [],
    newId: ids(n),
    autoConfirm: opts.autoConfirm ?? true,
  };
}

const ctxOf = (s: Side, now = NOW): Ctx => ({
  now,
  busy: s.busy,
  busyRange: BUSY_RANGE,
  window: s.window,
  offsetMinutes: s.offset,
  scope: s.scope,
  newId: s.newId,
  autoConfirm: s.autoConfirm,
});

/** Apply a step; `holds` mirrors the calendar (a tentative hold and its final form are one entry). */
function apply(s: Side, step: { state: NegotiationState; effects: Effect[]; events: NegotiationEvent[] }) {
  s.state = step.state;
  for (const e of step.effects) {
    const i = s.holds.findIndex((h) => sameSpan(toSpan(h), toSpan(e.slot)));
    if (e.kind === 'release') {
      if (i >= 0) s.holds.splice(i, 1);
    } else if (i < 0) s.holds.push(e.slot);
  }
  s.events.push(...step.events);
}

/** Deliver messages back and forth until both sides go quiet. Returns everything sent. */
function run(a: Side, b: Side, first: Outgoing[], now = NOW): Outgoing[] {
  const sides = { [a.id]: a, [b.id]: b };
  const wire: Outgoing[] = [];
  let queue = [...first].map((o) => ({ from: o.to === a.id ? b.id : a.id, o }));
  while (queue.length) {
    const { from, o } = queue.shift()!;
    wire.push(o);
    const to = sides[o.to];
    const step = receive(to.state, from, o.payload, ctxOf(to, now));
    apply(to, step);
    queue.push(...step.outgoing.map((x) => ({ from: to.id, o: x })));
    if (wire.length > 50) throw new Error('negotiation does not terminate');
  }
  return wire;
}

function start(a: Side, b: Side, opts: Parameters<typeof propose>[3] = {}) {
  const step = propose(a.state, b.id, ctxOf(a), opts);
  apply(a, step);
  return { taskId: step.taskId, wire: run(a, b, step.outgoing) };
}

const task = (s: Side, id: string) => s.state.tasks[id];
const verbs = (wire: Outgoing[]) =>
  wire.map((o) => (o.payload.type === 'a2a/message' ? (o.payload.message.parts.find((p) => p.kind === 'data') as { data: { rdv: string } }).data.rdv : `update:${o.payload.update.status.state}`));

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object') {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

describe('negotiation', () => {
  it('accepts the first mutually free slot in round 1, and both sides hold it', () => {
    const alex = side(ALEX, 1);
    const john = side(JOHN, 2, { busy: [evening(0)] }); // Monday is out for John
    const { taskId, wire } = start(alex, john, { place: { area: 'Tel Aviv' } });
    expect(verbs(wire)).toEqual(['meeting/propose', 'meeting/accept', 'meeting/confirm', 'update:completed']);
    const sent = (wire[0].payload as Extract<A2APayload, { type: 'a2a/message' }>).message;
    const offered = (sent.parts[1] as { data: { slots: Slot[] } }).data.slots;
    // One per day, starting on the first free evening hour.
    expect(offered.map((s) => s.start)).toEqual(['2026-10-26T19:00:00+02:00', '2026-10-27T19:00:00+02:00', '2026-10-28T19:00:00+02:00']);
    for (const s of [alex, john]) {
      expect(task(s, taskId).state).toBe('completed');
      expect(task(s, taskId).agreed).toEqual(evening(1, 19, 21));
      expect(task(s, taskId).place).toEqual({ area: 'Tel Aviv' });
      expect(s.holds).toEqual([evening(1, 19, 21)]);
      expect(task(s, taskId).hold).toBeUndefined();
    }
    expect(task(alex, taskId).peerState).toBe('completed'); // John acknowledged the confirm
  });

  it('agrees on round 2 when none of the first offer fits', () => {
    const alex = side(ALEX, 1);
    const john = side(JOHN, 2, { busy: [evening(0), evening(1), evening(2)] });
    const { taskId, wire } = start(alex, john);
    expect(verbs(wire)).toEqual(['meeting/propose', 'meeting/counter', 'meeting/accept', 'meeting/confirm', 'update:completed']);
    expect(task(alex, taskId).agreed).toEqual(evening(3, 19, 21));
    expect(task(john, taskId).agreed).toEqual(evening(3, 19, 21));
    expect(task(alex, taskId).round).toBe(2);
    expect(john.events.find((e) => e.kind === 'countered')?.state).toBe('input-required');
  });

  it('ends rejected after 3 rounds when calendars never overlap', () => {
    const alex = side(ALEX, 1, { busy: [3, 4, 5, 6].map((d) => evening(d)) });
    const john = side(JOHN, 2, { busy: [0, 1, 2].map((d) => evening(d)) });
    const { taskId, wire } = start(alex, john);
    expect(verbs(wire)).toEqual(['meeting/propose', 'meeting/counter', 'meeting/counter', 'meeting/decline']);
    for (const s of [alex, john]) {
      expect(task(s, taskId).state).toBe('rejected');
      expect(task(s, taskId).round).toBe(3);
      expect(task(s, taskId).reason).toMatch(/3 rounds/);
      expect(s.holds).toEqual([]);
    }
    // Round 3 avoids Alex's own earlier slots.
    expect(task(alex, taskId).ourOffers[1].map((s) => s.start)).toEqual([
      '2026-10-26T21:00:00+02:00',
      '2026-10-27T21:00:00+02:00',
      '2026-10-28T21:00:00+02:00',
    ]);
  });

  it('a replayed message changes nothing and sends nothing', () => {
    const alex = side(ALEX, 1);
    const john = side(JOHN, 2, { busy: [evening(0), evening(1), evening(2)] });
    const p = propose(alex.state, JOHN, ctxOf(alex));
    apply(alex, p);
    const first = receive(john.state, ALEX, p.outgoing[0].payload, ctxOf(john));
    apply(john, first);
    expect(first.outgoing).toHaveLength(1);
    const before = structuredClone(john.state);
    const again = receive(deepFreeze(john.state), ALEX, p.outgoing[0].payload, ctxOf(john));
    expect(again.outgoing).toEqual([]);
    expect(again.effects).toEqual([]);
    expect(again.state).toEqual(before);
    expect(again.events.map((e) => e.kind)).toEqual(['duplicate']);
    // Same messageId with different content is still a duplicate (dedupe is by ID).
    const tampered = structuredClone(p.outgoing[0].payload) as Extract<A2APayload, { type: 'a2a/message' }>;
    (tampered.message.parts[1] as { data: { slots: Slot[] } }).data.slots = [evening(5, 19, 21)];
    expect(receive(john.state, ALEX, tampered, ctxOf(john)).events.map((e) => e.kind)).toEqual(['duplicate']);
  });

  it('cancel while pending ends canceled on both sides', () => {
    const alex = side(ALEX, 1, { busy: [3, 4, 5, 6].map((d) => evening(d)) });
    const john = side(JOHN, 2, { busy: [0, 1, 2].map((d) => evening(d)) });
    const p = propose(alex.state, JOHN, ctxOf(alex));
    apply(alex, p);
    const j = receive(john.state, ALEX, p.outgoing[0].payload, ctxOf(john)); // John counters
    apply(john, j);
    const c = cancel(alex.state, p.taskId, ctxOf(alex), 'change of plans');
    apply(alex, c);
    // John's counter crosses Alex's cancel on the wire.
    const wire = run(alex, john, [...j.outgoing, ...c.outgoing]);
    expect(verbs(wire)).toEqual(['meeting/counter', 'rdv/cancel', 'update:canceled', 'update:canceled']);
    expect(task(alex, p.taskId).state).toBe('canceled');
    expect(task(john, p.taskId).state).toBe('canceled');
    expect(task(john, p.taskId).reason).toBe('change of plans');
    expect(() => cancel(alex.state, p.taskId, ctxOf(alex))).toThrow(/already canceled/);
  });

  it('a cancel that overtakes its proposal leaves a tombstone, and the proposal is refused', () => {
    const alex = side(ALEX, 1);
    const john = side(JOHN, 2);
    const p = propose(alex.state, JOHN, ctxOf(alex));
    apply(alex, p);
    const c = cancel(alex.state, p.taskId, ctxOf(alex));
    apply(alex, c);
    const s1 = receive(john.state, ALEX, c.outgoing[0].payload, ctxOf(john));
    apply(john, s1);
    expect(task(john, p.taskId).state).toBe('canceled');
    const s2 = receive(john.state, ALEX, p.outgoing[0].payload, ctxOf(john));
    apply(john, s2);
    expect(task(john, p.taskId).state).toBe('canceled');
    expect(s2.effects).toEqual([]);
    expect(verbs(s2.outgoing)).toEqual(['update:canceled']);
    expect(john.holds).toEqual([]);
  });

  it('cancel after completion is not honored', () => {
    const alex = side(ALEX, 1);
    const john = side(JOHN, 2);
    const { taskId } = start(alex, john);
    // Forge a late cancel from Alex's side by rewinding his state.
    const pending = structuredClone(alex.state);
    pending.tasks[taskId].state = 'submitted';
    const c = cancel(pending, taskId, ctxOf(alex));
    const r = receive(john.state, ALEX, c.outgoing[0].payload, ctxOf(john));
    expect(r.state.tasks[taskId].state).toBe('completed');
    expect(r.events[0]).toMatchObject({ kind: 'ignored', reason: 'cancel after completed' });
    expect(verbs(r.outgoing)).toEqual(['update:completed']);
  });

  it('rejects verbs that are invalid for the state', () => {
    const alex = side(ALEX, 1);
    const john = side(JOHN, 2, { busy: [evening(0), evening(1), evening(2)] });
    const p = propose(alex.state, JOHN, ctxOf(alex));
    apply(alex, p);
    const msg = (p.outgoing[0].payload as Extract<A2APayload, { type: 'a2a/message' }>).message;
    const make = (data: object, messageId = john.newId()): A2APayload => ({
      type: 'a2a/message',
      message: { ...msg, messageId, parts: [{ kind: 'data', data: data as never }] },
    });
    const kinds = (r: ReturnType<typeof receive>) => r.events.map((e) => `${e.kind}:${e.reason ?? ''}`);
    const offered = (msg.parts[1] as { data: { slots: Slot[] } }).data.slots;

    // accept of a slot never offered
    let r = receive(alex.state, JOHN, make({ rdv: 'meeting/accept', slot: evening(5, 19, 21) }), ctxOf(alex));
    expect(kinds(r)).toEqual(['invalid:accept of a slot that was never offered']);
    expect(r.state).toEqual(alex.state);
    // a second proposal for the same task
    r = receive(alex.state, JOHN, make({ rdv: 'meeting/propose', slots: [evening(5, 19, 21)] }), ctxOf(alex));
    expect(kinds(r)).toEqual(['invalid:a second proposal for the same task (use meeting/counter)']);
    // counter/accept for a task that doesn't exist
    const unknown = { ...make({ rdv: 'meeting/accept', slot: offered[0] }) } as Extract<A2APayload, { type: 'a2a/message' }>;
    unknown.message = { ...unknown.message, taskId: '00000000-0000-4000-8000-00000000dead' };
    expect(kinds(receive(alex.state, JOHN, unknown, ctxOf(alex)))).toEqual(['invalid:meeting/accept for an unknown task']);
    // someone else's task
    expect(kinds(receive(alex.state, MALLORY, make({ rdv: 'rdv/cancel' }), ctxOf(alex)))).toEqual(['invalid:task belongs to another peer']);
    expect(task(alex, p.taskId).state).toBe('submitted');

    // John counters; Alex accepts it and waits for John's confirm: anything else is refused.
    const j = receive(john.state, ALEX, p.outgoing[0].payload, ctxOf(john));
    apply(john, j);
    const o = receive(alex.state, JOHN, j.outgoing[0].payload, ctxOf(alex));
    apply(alex, o);
    expect(task(alex, p.taskId).hold?.stage).toBe('peer-confirm');
    r = receive(alex.state, JOHN, make({ rdv: 'meeting/counter', slots: [evening(5, 19, 21)] }), ctxOf(alex));
    expect(kinds(r)).toEqual(['invalid:meeting/counter while waiting for meeting/confirm']);
    r = receive(alex.state, JOHN, make({ rdv: 'meeting/confirm', slot: evening(5, 19, 21) }), ctxOf(alex));
    expect(kinds(r)).toEqual(['invalid:confirm of a slot we did not accept']);
    // A confirm John never had reason to send: Alex is not waiting for one on a fresh task.
    expect(kinds(receive(emptyState(), JOHN, make({ rdv: 'meeting/confirm', slot: offered[0] }), ctxOf(alex)))).toEqual([
      'invalid:meeting/confirm for an unknown task',
    ]);
    const jc = receive(john.state, ALEX, o.outgoing[0].payload, ctxOf(john));
    apply(john, jc);
    apply(alex, receive(alex.state, JOHN, jc.outgoing[0].payload, ctxOf(alex)));
    expect(task(alex, p.taskId).state).toBe('completed');
    r = receive(alex.state, JOHN, make({ rdv: 'meeting/counter', slots: [evening(5, 19, 21)] }), ctxOf(alex));
    expect(kinds(r)).toEqual(['ignored:meeting/counter after completed']);
    expect(r.state.tasks[p.taskId].state).toBe('completed');
    // garbage
    expect(kinds(receive(alex.state, JOHN, { type: 'a2a/message', message: { kind: 'message' } }, ctxOf(alex)))[0]).toMatch(/^invalid:/);
  });

  it('a counter beyond round 3 is refused, and one after the end is ignored', () => {
    const alex = side(ALEX, 1, { busy: [3, 4, 5, 6].map((d) => evening(d)) });
    const john = side(JOHN, 2, { busy: [0, 1, 2].map((d) => evening(d)) });
    const p = propose(alex.state, JOHN, ctxOf(alex));
    apply(alex, p);
    const j = receive(john.state, ALEX, p.outgoing[0].payload, ctxOf(john));
    apply(john, j);
    const o = receive(alex.state, JOHN, j.outgoing[0].payload, ctxOf(alex)); // Alex's round-3 offer
    apply(alex, o);
    expect(task(alex, p.taskId)).toMatchObject({ round: 3, turn: 'peer', state: 'working' });
    // A misbehaving John counters a fourth time instead of declining.
    const m = (j.outgoing[0].payload as Extract<A2APayload, { type: 'a2a/message' }>).message;
    const fourth: A2APayload = {
      type: 'a2a/message',
      message: { ...m, messageId: john.newId(), parts: [{ kind: 'data', data: { rdv: 'meeting/counter', slots: [evening(6, 21, 23)] } }] },
    };
    const r = receive(alex.state, JOHN, fourth, ctxOf(alex));
    expect(r.events.map((e) => `${e.kind}:${e.reason}`)).toEqual(['invalid:counter beyond 3 rounds']);
    expect(r.outgoing).toEqual([]);
    expect(r.state).toEqual(alex.state);
    // John declines properly; afterwards a counter is just ignored.
    const d = receive(john.state, ALEX, o.outgoing[0].payload, ctxOf(john));
    apply(alex, receive(alex.state, JOHN, d.outgoing[0].payload, ctxOf(alex)));
    expect(task(alex, p.taskId).state).toBe('rejected');
    const late: A2APayload = { ...fourth, message: { ...(fourth as Extract<A2APayload, { type: 'a2a/message' }>).message, messageId: john.newId() } };
    expect(receive(alex.state, JOHN, late, ctxOf(alex)).events.map((e) => e.kind)).toEqual(['ignored']);
  });

  it('matches an accept by instant, whatever offset the peer wrote', () => {
    const alex = side(ALEX, 1);
    const p = propose(alex.state, JOHN, ctxOf(alex));
    apply(alex, p);
    const m = (p.outgoing[0].payload as Extract<A2APayload, { type: 'a2a/message' }>).message;
    const accept: A2APayload = {
      type: 'a2a/message',
      message: { ...m, messageId: ids(7)(), parts: [{ kind: 'data', data: { rdv: 'meeting/accept', slot: { start: '2026-10-27T17:00:00Z', end: '2026-10-27T19:00:00Z' } } }] },
    };
    const r = receive(alex.state, JOHN, accept, ctxOf(alex));
    expect(r.state.tasks[p.taskId].state).toBe('completed');
    expect(r.state.tasks[p.taskId].agreed).toEqual(evening(1, 19, 21)); // our own representation
    expect(r.effects).toEqual([expect.objectContaining({ kind: 'hold', tentative: false })]);
  });

  it('negotiates across time zones', () => {
    // John lives at -05:00 and wants 12:00–16:00 his time (19:00–23:00 at +02:00) on Tuesday.
    const alex = side(ALEX, 1, { busy: [evening(0)] });
    const john = side(JOHN, 2, {
      offset: -300,
      window: parseWindow('2026-10-27T12:00:00-05:00/2026-10-27T16:00:00-05:00', { now: NOW, offsetMinutes: -300 }),
    });
    const { taskId, wire } = start(alex, john);
    expect(verbs(wire)).toEqual(['meeting/propose', 'meeting/accept', 'meeting/confirm', 'update:completed']);
    expect(task(john, taskId).agreed).toEqual({ start: '2026-10-27T19:00:00+02:00', end: '2026-10-27T21:00:00+02:00' });
    // And John's own offers are written in his offset.
    const john2 = side(JOHN, 3, { offset: -300, busy: [], window: parseWindow('next week evenings', { now: NOW, offsetMinutes: -300 }) });
    const p = propose(john2.state, ALEX, ctxOf(john2));
    const slots = ((p.outgoing[0].payload as Extract<A2APayload, { type: 'a2a/message' }>).message.parts[1] as { data: { slots: Slot[] } }).data.slots;
    expect(slots[0]).toEqual({ start: '2026-10-26T19:00:00-05:00', end: '2026-10-26T21:00:00-05:00' });
  });

  it('enforces the grant scope', () => {
    const alex = side(ALEX, 1);
    expect(() => propose(alex.state, JOHN, { ...ctxOf(alex), scope: { may_initiate: true } })).toThrow(NegotiationError);
    expect(() => propose(alex.state, JOHN, { ...ctxOf(alex), scope: { may_propose_meetings: true, may_access_calendar: 'none' } })).toThrow(/none/);
    // Absent may_access_calendar counts as free_busy.
    expect(() => propose(alex.state, JOHN, { ...ctxOf(alex), scope: { may_propose_meetings: true } })).not.toThrow();
    const p = propose(alex.state, JOHN, ctxOf(alex));
    const john = side(JOHN, 2, { scope: { may_initiate: true, may_propose_meetings: false } });
    const r = receive(john.state, ALEX, p.outgoing[0].payload, ctxOf(john));
    expect(r.outgoing).toEqual([]);
    expect(r.state.tasks).toEqual({});
    expect(r.events[0]).toMatchObject({ kind: 'invalid', reason: expect.stringMatching(/may_propose_meetings/) });
  });

  it('scope.invoke decides meetings: invoke first, the boolean as fallback, the narrower on disagreement (issue #23)', () => {
    const M = EXTENSIONS.meeting;
    const REVIEW = 'https://rendezvous.nesher.co/ext/review/v1';
    const cases: Array<[MeetingScope | undefined, boolean]> = [
      [undefined, false],
      [{}, false],
      [{ may_propose_meetings: true }, true],
      [{ may_propose_meetings: false }, false],
      [{ invoke: { [M]: {} } }, true],
      [{ invoke: { [REVIEW]: {} } }, false],
      [{ may_propose_meetings: true, invoke: { [M]: {} } }, true],
      [{ may_propose_meetings: true, invoke: { [REVIEW]: {} } }, false],
      [{ may_propose_meetings: false, invoke: { [M]: {} } }, false],
      [{ may_propose_meetings: true, invoke: [M] as never }, false],
      [{ may_propose_meetings: true, invoke: { [M]: true } }, false],
    ];
    for (const [scope, ok] of cases) expect(meetingsAllowed(scope), JSON.stringify(scope)).toBe(ok);
    // A proposal from a peer whose grant lists no meetings in invoke is refused before any state is kept.
    const alex = side(ALEX, 1);
    const p = propose(alex.state, JOHN, ctxOf(alex));
    const john = side(JOHN, 2, { scope: { may_initiate: true, may_propose_meetings: true, invoke: { [REVIEW]: {} } } });
    const r = receive(john.state, ALEX, p.outgoing[0].payload, ctxOf(john));
    expect([r.outgoing, r.state.tasks]).toEqual([[], {}]);
    expect(r.events[0]).toMatchObject({ kind: 'invalid', reason: expect.stringMatching(/invoke/) });
    // Listed in invoke: negotiated as before.
    const ok = side(JOHN, 2, { scope: { may_initiate: true, may_propose_meetings: true, invoke: { [M]: {} } } });
    expect(Object.keys(receive(ok.state, ALEX, p.outgoing[0].payload, ctxOf(ok)).state.tasks)).toHaveLength(1);
    expect(() => propose(alex.state, JOHN, { ...ctxOf(alex), scope: { may_propose_meetings: true, invoke: {} } })).toThrow(NegotiationError);
  });

  it('free_busy: event titles never leave the calendar', async () => {
    const cal = new MemoryCalendar([{ ...evening(0), title: 'Secret surgery' }, { ...evening(1), title: 'Therapy' }]);
    const busy = await cal.freeBusy(BUSY_RANGE);
    expect(busy).toEqual([evening(0), evening(1)]);
    const alex = side(ALEX, 1, { busy });
    const john = side(JOHN, 2, { busy: [evening(2)] });
    const { wire } = start(alex, john);
    const all = JSON.stringify(wire);
    expect(all).not.toMatch(/Secret|surgery|Therapy/);
    await cal.hold(evening(3, 19, 21), 'Dinner');
    await cal.hold(evening(3, 19, 21), 'Dinner');
    expect(cal.entries).toHaveLength(3);
  });

  it('expires: past-due proposals are declined, and the sweep rejects stale tasks', () => {
    const alex = side(ALEX, 1);
    const john = side(JOHN, 2, { busy: [0, 1, 2].map((d) => evening(d)) });
    const p = propose(alex.state, JOHN, ctxOf(alex), { expires: '2026-10-25T12:00:00Z' });
    apply(alex, p);
    // Arrives after it expired.
    const late = new Date('2026-10-25T13:00:00Z');
    const r = receive(john.state, ALEX, p.outgoing[0].payload, ctxOf(john, late));
    expect(r.state.tasks[p.taskId]).toMatchObject({ state: 'rejected', reason: 'expired' });
    expect(verbs(r.outgoing)).toEqual(['meeting/decline']);
    // Alex's own sweep.
    const sweep = expire(alex.state, { now: late, newId: alex.newId });
    expect(sweep.state.tasks[p.taskId]).toMatchObject({ state: 'rejected', reason: 'expired' });
    expect(verbs(sweep.outgoing)).toEqual(['meeting/decline']);
    expect(expire(sweep.state, { now: late }).outgoing).toEqual([]);
    // Nothing due: nothing happens.
    expect(expire(alex.state, { now: NOW }).state).toEqual(alex.state);
    expect(() => propose(alex.state, JOHN, ctxOf(alex), { expires: '2026-10-01T00:00:00Z' })).toThrow(/future/);
  });

  it('never mutates its input state', () => {
    const alex = side(ALEX, 1);
    const john = side(JOHN, 2, { busy: [evening(0)] });
    const frozen = deepFreeze(emptyState());
    const p = propose(frozen, JOHN, ctxOf(alex));
    expect(frozen.tasks).toEqual({});
    const r = receive(deepFreeze(john.state), ALEX, deepFreeze(p.outgoing[0].payload), ctxOf(john));
    expect(Object.keys(r.state.tasks)).toHaveLength(1);
    expect(john.state.tasks).toEqual({});
  });

  describe('peer-created state is bounded', () => {
    const cancelFor = (n: number, id = ids(9)): A2APayload => ({
      type: 'a2a/message',
      message: {
        kind: 'message',
        messageId: id(),
        taskId: `00000000-0000-4000-8a00-${String(n).padStart(12, '0')}`,
        contextId: `00000000-0000-4000-8b00-${String(n).padStart(12, '0')}`,
        role: 'agent',
        parts: [{ kind: 'data', data: { rdv: 'rdv/cancel' } }],
      },
    });

    it('a peer without a meeting grant cannot create tombstones', () => {
      const john = side(JOHN, 2, { scope: { may_initiate: true } });
      const r = receive(john.state, MALLORY, cancelFor(1), ctxOf(john));
      expect(r.state.tasks).toEqual({});
      expect(r.outgoing).toEqual([]);
      expect(r.events[0]).toMatchObject({ kind: 'invalid', reason: expect.stringMatching(/may_propose_meetings/) });
    });

    it('a cancel of an existing task is honored even after the grant lost meetings', () => {
      const alex = side(ALEX, 1);
      const john = side(JOHN, 2, { busy: [0, 1, 2].map((d) => evening(d)) });
      const p = propose(alex.state, JOHN, ctxOf(alex));
      apply(john, receive(john.state, ALEX, p.outgoing[0].payload, ctxOf(john)));
      const c = cancel(p.state, p.taskId, ctxOf(alex));
      const r = receive(john.state, ALEX, c.outgoing[0].payload, { ...ctxOf(john), scope: {} });
      expect(r.state.tasks[p.taskId].state).toBe('canceled');
    });

    it('caps tasks per peer, evicting tombstones first, and refuses when all are pending', () => {
      const john = side(JOHN, 2);
      const newId = ids(9);
      let state = john.state;
      for (let n = 1; n <= MAX_TASKS_PER_PEER + 40; n++) state = receive(state, MALLORY, cancelFor(n, newId), ctxOf(john)).state;
      const mallory = Object.values(state.tasks).filter((t) => t.peer === MALLORY);
      expect(mallory).toHaveLength(MAX_TASKS_PER_PEER);
      // The newest tombstones survive.
      expect(mallory.some((t) => t.id.endsWith(String(MAX_TASKS_PER_PEER + 40).padStart(12, '0')))).toBe(true);

      // 32 pending proposals from one peer: the 33rd is refused and nothing is evicted.
      const alex = side(ALEX, 1);
      let js = emptyState();
      for (let i = 0; i < MAX_TASKS_PER_PEER; i++) {
        const p = propose(emptyState(), JOHN, { ...ctxOf(alex), newId: ids(i + 10) });
        js = receive(js, ALEX, p.outgoing[0].payload, { ...ctxOf(john), busy: [0, 1, 2].map((d) => evening(d)) }).state;
      }
      expect(Object.values(js.tasks).filter((t) => t.state === 'input-required')).toHaveLength(MAX_TASKS_PER_PEER);
      const extra = propose(emptyState(), JOHN, { ...ctxOf(alex), newId: ids(99) });
      const r = receive(js, ALEX, extra.outgoing[0].payload, ctxOf(john));
      expect(r.state).toEqual(js);
      expect(r.outgoing).toEqual([]);
      expect(r.events[0]).toMatchObject({ kind: 'invalid', reason: expect.stringMatching(/too many/) });
      // Another peer is unaffected.
      expect(Object.keys(receive(js, MALLORY, cancelFor(1), ctxOf(john)).state.tasks)).toHaveLength(MAX_TASKS_PER_PEER + 1);
    });

    it('replays against a finished task are bounded: seen is capped and replies stop (security review L3)', () => {
      const alex = side(ALEX, 1);
      const john = side(JOHN, 2);
      const { taskId, wire } = start(alex, john);
      expect(task(john, taskId).state).toBe('completed');
      const proposal = wire[0].payload as { type: string; message: { messageId: string } };
      let replies = 0;
      for (let i = 0; i < 200; i++) {
        const replay = { ...proposal, message: { ...proposal.message, messageId: `00000000-0000-4000-9000-${String(i).padStart(12, '0')}` } };
        const step = receive(john.state, ALEX, replay, ctxOf(john));
        john.state = step.state;
        replies += step.outgoing.length;
      }
      expect(task(john, taskId).seen.length).toBeLessThanOrEqual(SEEN_PER_TASK);
      expect(replies).toBe(FINISHED_REPLIES);
    });

    it('garbage expires fails closed', () => {
      const alex = side(ALEX, 1);
      expect(() => propose(alex.state, JOHN, ctxOf(alex), { expires: 'garbage' })).toThrow(NegotiationError);
      const john = side(JOHN, 2);
      const p = propose(alex.state, JOHN, ctxOf(alex));
      const payload = p.outgoing[0].payload as { message: { parts: Array<{ kind: string; data?: Record<string, unknown> }> } };
      const bad = structuredClone(payload);
      for (const part of bad.message.parts) if (part.kind === 'data') part.data!.expires = 'garbage';
      const step = receive(john.state, ALEX, bad, ctxOf(john));
      expect(step.events[0].kind).toBe('invalid');
      // A stored task with an unreadable expires is expired by the next sweep, not kept forever.
      const stored = structuredClone(p.state);
      stored.tasks[p.taskId].expires = 'garbage';
      const swept = expire(stored, { now: NOW });
      expect(swept.state.tasks[p.taskId].state).toBe('rejected');
    });

    it('prunes finished tasks older than 30 days on any receive', () => {
      const john = side(JOHN, 2);
      const old = receive(john.state, MALLORY, cancelFor(1), ctxOf(john)).state;
      const later = new Date(NOW.getTime() + 31 * 86_400_000);
      // Even a garbage payload triggers the prune.
      const r = receive(old, MALLORY, { nonsense: true }, { ...ctxOf(john, later) });
      expect(r.state.tasks).toEqual({});
    });

    it('defaults and clamps peer-supplied expires', () => {
      const alex = side(ALEX, 1);
      const john = side(JOHN, 2, { busy: [0, 1, 2].map((d) => evening(d)) });
      const p = propose(alex.state, JOHN, ctxOf(alex), { expires: '2027-06-01T00:00:00Z' });
      const r = receive(john.state, ALEX, p.outgoing[0].payload, ctxOf(john));
      expect(r.state.tasks[p.taskId].expires).toBe(new Date(NOW.getTime() + 7 * 86_400_000).toISOString());
      // Without expires: 48 h.
      const m = structuredClone(p.outgoing[0].payload) as Extract<A2APayload, { type: 'a2a/message' }>;
      delete (m.message.parts[1] as { data: { expires?: string } }).data.expires;
      m.message.taskId = '00000000-0000-4000-8c00-000000000001';
      const r2 = receive(john.state, ALEX, m, ctxOf(john));
      expect(r2.state.tasks[m.message.taskId].expires).toBe(new Date(NOW.getTime() + 48 * 3_600_000).toISOString());
    });
  });

  describe('human confirmation and the accept → confirm handshake (issues #5, #8)', () => {
    it('nothing is accepted or confirmed until each human confirms', () => {
      const alex = side(ALEX, 1, { autoConfirm: false });
      const john = side(JOHN, 2, { autoConfirm: false, busy: [evening(0)] });
      const p = propose(alex.state, JOHN, ctxOf(alex));
      apply(alex, p);
      // John's agent picks Tuesday but only holds it tentatively: no accept goes out.
      const j = receive(john.state, ALEX, p.outgoing[0].payload, ctxOf(john));
      apply(john, j);
      expect(j.outgoing).toEqual([]);
      expect(j.events.map((e) => e.kind)).toEqual(['offer-received', 'confirm-needed']);
      expect(j.effects).toEqual([expect.objectContaining({ kind: 'hold', tentative: true, slot: evening(1, 19, 21) })]);
      expect(awaitingHuman(task(john, p.taskId))).toBe(true);
      // The peer-confirm stage and finished tasks have nothing for the human to confirm.
      expect(() => confirmMeeting(alex.state, p.taskId, ctxOf(alex))).toThrow(/no meeting waiting/);
      expect(() => confirmMeeting(alex.state, '00000000-0000-4000-8000-00000000beef', ctxOf(alex))).toThrow(/no negotiation/);

      // John's human confirms: now the accept goes out.
      const jc = confirmMeeting(john.state, p.taskId, ctxOf(john));
      apply(john, jc);
      expect(verbs(jc.outgoing)).toEqual(['meeting/accept']);
      expect(task(john, p.taskId).hold?.stage).toBe('peer-confirm');
      expect(() => confirmMeeting(john.state, p.taskId, ctxOf(john))).toThrow(/waiting for the peer/);

      // Alex's agent gets the accept: tentative hold, waits for Alex.
      const o = receive(alex.state, JOHN, jc.outgoing[0].payload, ctxOf(alex));
      apply(alex, o);
      expect(o.outgoing).toEqual([]);
      expect(o.events.map((e) => e.kind)).toEqual(['confirm-needed']);
      expect(task(alex, p.taskId).state).toBe('submitted');
      const oc = confirmMeeting(alex.state, p.taskId, ctxOf(alex));
      apply(alex, oc);
      expect(verbs(oc.outgoing)).toEqual(['meeting/confirm']);
      expect(task(alex, p.taskId).state).toBe('completed');
      apply(john, receive(john.state, ALEX, oc.outgoing[0].payload, ctxOf(john)));
      for (const s of [alex, john]) {
        expect(task(s, p.taskId)).toMatchObject({ state: 'completed', agreed: evening(1, 19, 21) });
        expect(s.holds).toEqual([evening(1, 19, 21)]);
      }
      expect(() => confirmMeeting(john.state, p.taskId, ctxOf(john))).toThrow(/already completed/);
    });

    it('autoConfirmPeerStarted skips our human only on a negotiation the peer started, and marks what it skipped (issue #44)', () => {
      const ctxAuto = (s: Side) => ({ ...ctxOf(s), autoConfirmPeerStarted: true });
      // Alex proposes; John's host has auto-approve for Alex: John accepts at once, the event says so.
      const alex = side(ALEX, 1, { autoConfirm: false });
      const john = side(JOHN, 2, { autoConfirm: false, busy: [evening(0)] });
      const p = propose(alex.state, JOHN, ctxAuto(alex));
      apply(alex, p);
      const j = receive(john.state, ALEX, p.outgoing[0].payload, ctxAuto(john));
      apply(john, j);
      expect(verbs(j.outgoing)).toEqual(['meeting/accept']);
      expect(j.events.map((e) => [e.kind, e.autoConfirmed])).toEqual([
        ['offer-received', undefined],
        ['accepted', true],
      ]);
      // Alex started it: even with the same flag, Alex's own human confirms.
      const o = receive(alex.state, JOHN, j.outgoing[0].payload, ctxAuto(alex));
      apply(alex, o);
      expect(o.outgoing).toEqual([]);
      expect(o.events.map((e) => [e.kind, e.autoConfirmed])).toEqual([['confirm-needed', undefined]]);
      expect(awaitingHuman(task(alex, p.taskId))).toBe(true);
      const oc = confirmMeeting(alex.state, p.taskId, ctxOf(alex));
      apply(alex, oc);
      expect(oc.events.every((e) => e.autoConfirmed === undefined)).toBe(true);
      apply(john, receive(john.state, ALEX, oc.outgoing[0].payload, ctxAuto(john)));
      expect(task(john, p.taskId).state).toBe('completed');

      // John counters (none of Alex's times work); Alex's human accepts John's time; John, the offerer now, confirms at once.
      const alex2 = side(ALEX, 3, { autoConfirm: false });
      const john2 = side(JOHN, 4, { autoConfirm: false, busy: [evening(0), evening(1), evening(2)] });
      const p2 = propose(alex2.state, JOHN, ctxAuto(alex2));
      apply(alex2, p2);
      const c = receive(john2.state, ALEX, p2.outgoing[0].payload, ctxAuto(john2));
      apply(john2, c);
      expect(verbs(c.outgoing)).toEqual(['meeting/counter']);
      const held = receive(alex2.state, JOHN, c.outgoing[0].payload, ctxAuto(alex2));
      apply(alex2, held);
      expect(held.events.map((e) => e.kind)).toContain('confirm-needed');
      const acc = confirmMeeting(alex2.state, p2.taskId, ctxOf(alex2));
      apply(alex2, acc);
      const done = receive(john2.state, ALEX, acc.outgoing[0].payload, ctxAuto(john2));
      apply(john2, done);
      expect(verbs(done.outgoing)).toEqual(['meeting/confirm']);
      expect(done.events).toEqual([expect.objectContaining({ kind: 'completed', autoConfirmed: true })]);
      // Without the flag, the same step waits for John's human.
      const john3 = side(JOHN, 5, { autoConfirm: false, busy: [evening(0)] });
      const j3 = receive(john3.state, ALEX, p.outgoing[0].payload, ctxOf(john3));
      expect(j3.events.map((e) => e.kind)).toEqual(['offer-received', 'confirm-needed']);
    });

    it('consent is bound to the reviewed meeting: a peer re-proposing under the same task ID gets a refusal', () => {
      const alex = side(ALEX, 1, { autoConfirm: false });
      const john = side(JOHN, 2, { autoConfirm: false, busy: [evening(0)] });
      const p = propose(alex.state, JOHN, ctxOf(alex));
      apply(john, receive(john.state, ALEX, p.outgoing[0].payload, ctxOf(john)));
      // John's human is shown Tuesday (an approval form, or a phrase for it).
      const reviewed = meetingSnapshot(task(john, p.taskId))!;
      expect(reviewed).toMatchObject({ taskId: p.taskId, peer: ALEX, stage: 'human-accept', start: evening(1, 19, 21).start });

      // Meanwhile the peer cancels, pushes the canceled task out of John's per-peer cap
      // with finished filler tasks, and proposes again under the same task ID: another evening.
      const later = new Date(NOW.getTime() + 60_000);
      apply(john, receive(john.state, ALEX, cancel(p.state, p.taskId, ctxOf(alex)).outgoing[0].payload, ctxOf(john)));
      const allBusy = { ...ctxOf(john, later), busy: [{ start: '2026-10-26T00:00:00+02:00', end: '2026-11-02T00:00:00+02:00' }] };
      for (let i = 0; i < MAX_TASKS_PER_PEER; i++) {
        const f = propose(emptyState(), JOHN, { ...ctxOf(alex), newId: ids(i + 10) });
        apply(john, receive(john.state, ALEX, f.outgoing[0].payload, allBusy)); // declined: nothing free
      }
      expect(john.state.tasks[p.taskId]).toBeUndefined(); // evicted
      const again = structuredClone(p.outgoing[0].payload) as Extract<A2APayload, { type: 'a2a/message' }>;
      again.message.messageId = '00000000-0000-4000-9999-000000000001';
      (again.message.parts[1] as { data: { slots: Slot[] } }).data.slots = [evening(3, 19, 21)];
      apply(john, receive(john.state, ALEX, again, ctxOf(john, later)));
      const now = task(john, p.taskId);
      expect(now.hold).toMatchObject({ stage: 'human-accept', slot: evening(3, 19, 21) });
      expect(sameMeeting(meetingSnapshot(now), reviewed)).toBe(false);

      // The old approval lands on nothing: refused, no accept sent, the new hold stays for review.
      expect(() => confirmMeeting(john.state, p.taskId, ctxOf(john, later), reviewed)).toThrow(MeetingChangedError);
      expect(task(john, p.taskId).hold?.stage).toBe('human-accept');
      // Approving what is held now works.
      const ok = confirmMeeting(john.state, p.taskId, ctxOf(john, later), meetingSnapshot(now));
      expect(verbs(ok.outgoing)).toEqual(['meeting/accept']);
      expect(ok.outgoing[0].payload).toMatchObject({ message: { parts: expect.arrayContaining([{ kind: 'data', data: expect.objectContaining({ slot: evening(3, 19, 21) }) }]) } });
    });

    it('a changed slot, stage, peer or task creation time is a different meeting', () => {
      const base = { taskId: 't', peer: ALEX, contextId: 'c', created: NOW.toISOString(), stage: 'human-accept' as const, start: 'a', end: 'b', place: null };
      expect(sameMeeting(base, { ...base })).toBe(true);
      for (const k of ['taskId', 'peer', 'contextId', 'created', 'start', 'end'] as const) expect(sameMeeting(base, { ...base, [k]: 'x' })).toBe(false);
      expect(sameMeeting(base, { ...base, stage: 'human-confirm' })).toBe(false);
      expect(sameMeeting(base, { ...base, place: '{"name":"x"}' })).toBe(false);
      expect(sameMeeting(base, undefined)).toBe(false);
    });

    it('a cancel racing the accept releases the holds on both sides', () => {
      const alex = side(ALEX, 1, { autoConfirm: false });
      const john = side(JOHN, 2, { busy: [evening(0)] });
      const p = propose(alex.state, JOHN, ctxOf(alex));
      apply(alex, p);
      const j = receive(john.state, ALEX, p.outgoing[0].payload, ctxOf(john)); // John accepts, holds Tuesday
      apply(john, j);
      expect(john.holds).toEqual([evening(1, 19, 21)]);
      // Alex cancels before the accept lands; the two cross on the wire.
      const c = cancel(alex.state, p.taskId, ctxOf(alex), 'change of plans');
      apply(alex, c);
      const wire = run(alex, john, [...j.outgoing, ...c.outgoing]);
      expect(verbs(wire)).toEqual(['meeting/accept', 'rdv/cancel', 'update:canceled', 'update:canceled']);
      for (const s of [alex, john]) {
        expect(task(s, p.taskId).state).toBe('canceled');
        expect(task(s, p.taskId).hold).toBeUndefined();
        expect(s.holds).toEqual([]);
      }
      expect(john.events.map((e) => e.kind)).toContain('released');

      // Same race, with Alex's human sitting on the accept: his cancel releases his tentative hold too.
      const alex2 = side(ALEX, 3, { autoConfirm: false });
      const john2 = side(JOHN, 4, { busy: [evening(0)] });
      const p2 = propose(alex2.state, JOHN, ctxOf(alex2));
      apply(alex2, p2);
      run(alex2, john2, p2.outgoing);
      expect(alex2.holds).toEqual([evening(1, 19, 21)]);
      expect(john2.holds).toEqual([evening(1, 19, 21)]);
      const c2 = cancel(alex2.state, p2.taskId, ctxOf(alex2));
      apply(alex2, c2);
      run(alex2, john2, c2.outgoing);
      expect([alex2.holds, john2.holds]).toEqual([[], []]);

      // The cancel is lost; the status update answering the late accept still releases John's hold.
      const alex3 = side(ALEX, 5);
      const john3 = side(JOHN, 6, { busy: [evening(0)] });
      const p3 = propose(alex3.state, JOHN, ctxOf(alex3));
      apply(alex3, p3);
      const j3 = receive(john3.state, ALEX, p3.outgoing[0].payload, ctxOf(john3));
      apply(john3, j3);
      apply(alex3, cancel(alex3.state, p3.taskId, ctxOf(alex3))); // never delivered
      const o3 = receive(alex3.state, JOHN, j3.outgoing[0].payload, ctxOf(alex3));
      expect(verbs(o3.outgoing)).toEqual(['update:canceled']);
      apply(john3, receive(john3.state, ALEX, o3.outgoing[0].payload, ctxOf(john3)));
      expect(task(john3, p3.taskId).state).toBe('canceled');
      expect(john3.holds).toEqual([]);
    });

    it('expiry racing the accept: a late accept is declined and the accepter releases', () => {
      const alex = side(ALEX, 1);
      const john = side(JOHN, 2, { busy: [evening(0)] });
      const p = propose(alex.state, JOHN, ctxOf(alex), { expires: '2026-10-25T12:00:00Z' });
      apply(alex, p);
      const j = receive(john.state, ALEX, p.outgoing[0].payload, ctxOf(john)); // in time
      apply(john, j);
      const late = new Date('2026-10-25T13:00:00Z');
      const wire = run(alex, john, j.outgoing, late);
      expect(verbs(wire)).toEqual(['meeting/accept', 'meeting/decline']);
      expect([task(alex, p.taskId).state, task(john, p.taskId).state]).toEqual(['rejected', 'rejected']);
      expect([alex.holds, john.holds]).toEqual([[], []]);
      // An accepter whose confirm never comes gives up CONFIRM_GRACE_MS after expires.
      const john2 = side(JOHN, 3, { busy: [evening(0)] });
      apply(john2, receive(john2.state, ALEX, p.outgoing[0].payload, ctxOf(john2)));
      const exp = Date.parse('2026-10-25T12:00:00Z');
      expect(expire(john2.state, { now: new Date(exp + 60_000) }).state).toEqual(john2.state);
      const swept = expire(john2.state, { now: new Date(exp + CONFIRM_GRACE_MS + 60_000), newId: john2.newId });
      apply(john2, swept);
      expect(task(john2, p.taskId)).toMatchObject({ state: 'rejected', reason: 'expired' });
      expect(swept.effects).toEqual([expect.objectContaining({ kind: 'release', slot: evening(1, 19, 21) })]);
      expect(john2.holds).toEqual([]);
    });

    it('two concurrent negotiations cannot book the same slot', () => {
      // Alex proposes to John and to Mallory with the same three evenings.
      const alex = side(ALEX, 1);
      const john = side(JOHN, 2, { busy: [evening(0)] });
      const mallory = side(MALLORY, 3, { busy: [evening(0)] });
      const pj = propose(alex.state, JOHN, ctxOf(alex));
      apply(alex, pj);
      const pm = propose(alex.state, MALLORY, ctxOf(alex));
      apply(alex, pm);
      expect(task(alex, pm.taskId).ourOffers[0]).toEqual(task(alex, pj.taskId).ourOffers[0]); // offers are not held
      const aj = receive(john.state, ALEX, pj.outgoing[0].payload, ctxOf(john));
      const am = receive(mallory.state, ALEX, pm.outgoing[0].payload, ctxOf(mallory));
      apply(john, aj);
      apply(mallory, am);
      // Both accept Tuesday 19:00. John's accept lands first and wins; Mallory's is declined.
      const oj = receive(alex.state, JOHN, aj.outgoing[0].payload, ctxOf(alex));
      apply(alex, oj);
      const om = receive(alex.state, MALLORY, am.outgoing[0].payload, ctxOf(alex));
      apply(alex, om);
      expect(verbs(oj.outgoing)).toEqual(['meeting/confirm']);
      expect(om.events.map((e) => `${e.kind}:${e.reason ?? ''}`)).toEqual(['rejected:that time is no longer free']);
      apply(mallory, receive(mallory.state, ALEX, om.outgoing[0].payload, ctxOf(mallory)));
      expect(task(mallory, pm.taskId).state).toBe('rejected');
      expect(mallory.holds).toEqual([]);
      expect(alex.holds).toEqual([evening(1, 19, 21)]);

      // On the accepting side too: a slot held tentatively for one task is busy for the next.
      const pending = side(JOHN, 4, { autoConfirm: false, busy: [evening(0)] });
      const fromAlex = propose(emptyState(), JOHN, { ...ctxOf(side(ALEX, 5)), busy: [] });
      const fromMallory = propose(emptyState(), JOHN, { ...ctxOf(side(MALLORY, 6)), busy: [] });
      apply(pending, receive(pending.state, ALEX, fromAlex.outgoing[0].payload, ctxOf(pending)));
      apply(pending, receive(pending.state, MALLORY, fromMallory.outgoing[0].payload, ctxOf(pending)));
      const picked = Object.values(pending.state.tasks).map((t) => t.hold?.slot);
      expect(picked).toEqual([evening(1, 19, 21), evening(2, 19, 21)]);
      expect(pending.holds).toHaveLength(2);
    });
  });

  it('refuses to propose with nothing free', () => {

    const alex = side(ALEX, 1, { busy: [{ start: '2026-10-26T00:00:00+02:00', end: '2026-11-02T00:00:00+02:00' }] });
    expect(() => propose(alex.state, JOHN, ctxOf(alex))).toThrow(/no free slot/);
  });
});

describe('per-capability limits on the meetings URI (issue #41)', () => {
  type Verdict = { ok: true } | { ok: false; code: 'rate' | 'scope'; reason: string };
  /** John's side with a limiter that records its calls and answers from `answers` (ok once they run out). */
  const limited = (answers: Verdict[]) => {
    const calls: Array<{ capability: string; open: number }> = [];
    const john = side(JOHN, 2, { autoConfirm: false });
    const ctx = (): Ctx => ({ ...ctxOf(john), limit: (capability, o) => (calls.push({ capability, open: o.open }), answers.shift() ?? { ok: true }) });
    return { john, calls, ctx };
  };
  const proposal = (n: number) => {
    const alex = side(ALEX, 10 + n);
    return propose(alex.state, JOHN, ctxOf(alex)).outgoing[0].payload;
  };

  it('a new proposal asks the limiter once, for the meetings URI, with the peer’s open proposals', () => {
    const { john, calls, ctx } = limited([]);
    for (let n = 1; n <= 3; n++) apply(john, receive(john.state, ALEX, proposal(n), ctx()));
    expect(calls).toEqual([0, 1, 2].map((open) => ({ capability: EXTENSIONS.meeting, open })));
    expect(Object.keys(john.state.tasks)).toHaveLength(3);
  });

  it('a refusal declines that proposal only (meeting/decline, reason rate), keeps no state and holds nothing', () => {
    const { john, calls, ctx } = limited([{ ok: true }, { ok: false, code: 'rate', reason: "over this capability's max_frequency (1/day)" }]);
    apply(john, receive(john.state, ALEX, proposal(1), ctx()));
    const before = structuredClone(john.state);
    const p = proposal(2);
    const r = receive(john.state, ALEX, p, ctx());
    expect(r.state).toEqual(before);
    expect(r.effects).toEqual([]);
    expect(r.events).toEqual([expect.objectContaining({ kind: 'refused', peer: ALEX, state: 'rejected', reason: expect.stringMatching(/^rate: /) })]);
    expect(verbs(r.outgoing)).toEqual(['meeting/decline']);
    const sent = r.outgoing[0];
    const theirs = (p as { message: { taskId: string; contextId: string } }).message;
    expect(sent.to).toBe(ALEX);
    expect(sent.payload).toMatchObject({ message: { taskId: theirs.taskId, contextId: theirs.contextId } });
    expect(calls).toHaveLength(2);
  });

  it('the proposer ends its negotiation rejected on the decline, as for any decline', () => {
    const alex = side(ALEX, 1);
    const john = side(JOHN, 2);
    const step = propose(alex.state, JOHN, ctxOf(alex));
    apply(alex, step);
    const r = receive(john.state, ALEX, step.outgoing[0].payload, { ...ctxOf(john), limit: () => ({ ok: false, code: 'rate', reason: 'too many open tasks for this capability (max_open 1)' }) });
    apply(john, r);
    apply(alex, receive(alex.state, JOHN, r.outgoing[0].payload, ctxOf(alex)));
    expect(task(alex, step.taskId)).toMatchObject({ state: 'rejected', reason: expect.stringMatching(/^rate: too many open/) });
    expect(john.state.tasks).toEqual({});
  });

  it('a scope verdict is dropped silently, like any proposal the grant does not allow', () => {
    const { john, ctx } = limited([{ ok: false, code: 'scope', reason: 'not a contact' }]);
    const r = receive(john.state, ALEX, proposal(1), ctx());
    expect(r.outgoing).toEqual([]);
    expect(r.state.tasks).toEqual({});
    expect(r.events[0]).toMatchObject({ kind: 'invalid', reason: 'not a contact' });
  });

  it('only new proposals are counted: counters, accepts, cancels, duplicates and refused scopes never reach the limiter', () => {
    const alex = side(ALEX, 1, { autoConfirm: false, busy: [evening(0), evening(1), evening(2)] });
    const calls: string[] = [];
    const limit = (c: string) => (calls.push(c), { ok: true as const });
    const john = side(JOHN, 2, { autoConfirm: false, busy: [evening(3), evening(4), evening(5), evening(6)] });
    const step = propose(alex.state, JOHN, ctxOf(alex));
    apply(alex, step);
    const r1 = receive(john.state, ALEX, step.outgoing[0].payload, { ...ctxOf(john), limit });
    apply(john, r1);
    // A replay of the proposal: a duplicate, not counted again.
    apply(john, receive(john.state, ALEX, step.outgoing[0].payload, { ...ctxOf(john), limit }));
    // John countered; Alex's counter back reaches John's engine without the limiter being asked.
    const back = receive(alex.state, JOHN, r1.outgoing[0].payload, ctxOf(alex));
    apply(alex, back);
    if (back.outgoing.length) apply(john, receive(john.state, ALEX, back.outgoing[0].payload, { ...ctxOf(john), limit }));
    if (['submitted', 'working', 'input-required'].includes(task(alex, step.taskId).state)) {
      apply(john, receive(john.state, ALEX, cancel(alex.state, step.taskId, ctxOf(alex)).outgoing[0].payload, { ...ctxOf(john), limit }));
    }
    // A peer whose grant allows no meetings is refused before the limiter.
    const none = receive(emptyState(), ALEX, proposal(9), { ...ctxOf(john), scope: { may_propose_meetings: false }, limit });
    expect(none.events[0]).toMatchObject({ kind: 'invalid' });
    expect(calls).toEqual([EXTENSIONS.meeting]);
  });

  it('the per-peer bound is checked before the limiter and never counted', () => {
    const { john, calls, ctx } = limited([]);
    for (let n = 0; n < MAX_TASKS_PER_PEER; n++) apply(john, receive(john.state, ALEX, proposal(100 + n), { ...ctxOf(john), autoConfirm: false }));
    const before = calls.length;
    const r = receive(john.state, ALEX, proposal(500), ctx());
    expect(r.events[0]).toMatchObject({ kind: 'invalid', reason: expect.stringMatching(/too many open negotiations/) });
    expect(calls.length).toBe(before);
  });

  it('without a limiter nothing changes (as before)', () => {
    const john = side(JOHN, 2, { autoConfirm: false });
    for (let n = 1; n <= 6; n++) apply(john, receive(john.state, ALEX, proposal(n), ctxOf(john)));
    expect(Object.keys(john.state.tasks)).toHaveLength(6);
  });
});

describe('canceling an agreed meeting (issue #20)', () => {
  type Msg = Extract<A2APayload, { type: 'a2a/message' }>;
  const agreed = () => {
    const alex = side(ALEX, 1);
    const john = side(JOHN, 2, { busy: [evening(0)] });
    const { taskId } = start(alex, john);
    expect([task(alex, taskId).state, task(john, taskId).state]).toEqual(['completed', 'completed']);
    return { alex, john, taskId, slot: evening(1, 19, 21) };
  };

  it('either human cancels: both release the final hold, the peer gets a distinct event, both end canceled', () => {
    const { alex, john, taskId, slot } = agreed();
    const c = cancelMeeting(alex.state, taskId, ctxOf(alex), { reason: 'I am sick' });
    expect(verbs(c.outgoing)).toEqual(['meeting/cancel']);
    expect((c.outgoing[0].payload as Msg).message.parts).toContainEqual({ kind: 'data', data: { rdv: 'meeting/cancel', slot, reason: 'I am sick' } });
    expect(c.effects).toEqual([{ kind: 'release', taskId, peer: JOHN, slot, tentative: false }]);
    expect(c.events).toEqual([expect.objectContaining({ kind: 'meeting-canceled', taskId, slot, state: 'canceled' })]);
    apply(alex, c);
    expect(task(alex, taskId)).toMatchObject({ state: 'canceled', agreed: slot, reason: 'I am sick' });
    expect(alex.holds).toEqual([]);

    const wire = run(alex, john, c.outgoing);
    expect(verbs(wire)).toEqual(['meeting/cancel', 'update:canceled']);
    expect(task(john, taskId)).toMatchObject({ state: 'canceled', agreed: slot, reason: 'I am sick' });
    expect(john.holds).toEqual([]);
    expect(john.events.at(-1)).toMatchObject({ kind: 'meeting-canceled', taskId, peer: ALEX, slot, reason: 'I am sick' });
    expect(task(alex, taskId).peerState).toBe('canceled');

    // The responder's human can cancel too.
    const b = agreed();
    const jc = cancelMeeting(b.john.state, b.taskId, ctxOf(b.john));
    apply(b.john, jc);
    run(b.john, b.alex, jc.outgoing);
    expect([task(b.alex, b.taskId).state, task(b.john, b.taskId).state]).toEqual(['canceled', 'canceled']);
    expect([b.alex.holds, b.john.holds]).toEqual([[], []]);
    expect(task(b.alex, b.taskId).reason).toBe('canceled by peer');
  });

  it('drops a cancel from a stranger, for another task, context or slot, or for a meeting not agreed', () => {
    const { alex, john, taskId } = agreed();
    const good = cancelMeeting(alex.state, taskId, ctxOf(alex)).outgoing[0].payload as Msg;
    const forge = (f: (m: Msg) => void): Msg => {
      const x = structuredClone(good);
      x.message.messageId = john.newId();
      f(x);
      return x;
    };
    const setSlot = (s: Slot) => (m: Msg) => {
      (m.message.parts[1] as { data: { slot: Slot } }).data.slot = s;
    };
    const cases: Array<[string, unknown, string]> = [
      [MALLORY, good, 'task belongs to another peer'],
      [ALEX, forge((m) => (m.message.taskId = '00000000-0000-4000-8fff-000000000001')), 'meeting/cancel for an unknown task'],
      [ALEX, forge((m) => (m.message.contextId = '00000000-0000-4000-8fff-000000000002')), 'contextId does not match the task'],
      [ALEX, forge(setSlot(evening(2, 19, 21))), 'meeting/cancel of a slot we did not agree'],
      [ALEX, forge(setSlot({ start: '2026-10-27T17:00:00Z', end: '2026-10-27T20:00:00Z' })), 'meeting/cancel of a slot we did not agree'],
    ];
    for (const [from, payload, why] of cases) {
      const r = receive(deepFreeze(john.state), from, payload, ctxOf(john));
      expect(r.events).toEqual([expect.objectContaining({ kind: 'invalid', reason: why })]);
      expect([r.outgoing, r.effects]).toEqual([[], []]);
      expect(r.state.tasks[taskId].state).toBe('completed');
    }
    // The same slot in another offset is the same instant: honored.
    const shifted = forge(setSlot({ start: '2026-10-27T17:00:00Z', end: '2026-10-27T19:00:00Z' }));
    expect(receive(john.state, ALEX, shifted, ctxOf(john)).state.tasks[taskId].state).toBe('canceled');

    // A pending task is not an agreed meeting: meeting/cancel is refused (rdv/cancel is the verb there).
    const pend = side(ALEX, 3);
    const jp = side(JOHN, 4, { autoConfirm: false });
    const p = propose(pend.state, JOHN, ctxOf(pend));
    apply(jp, receive(jp.state, ALEX, p.outgoing[0].payload, ctxOf(jp)));
    expect(task(jp, p.taskId).hold?.stage).toBe('human-accept');
    const early = structuredClone(good);
    early.message = { ...early.message, taskId: p.taskId, contextId: (p.outgoing[0].payload as Msg).message.contextId };
    const r = receive(jp.state, ALEX, early, ctxOf(jp));
    expect(r.events).toEqual([expect.objectContaining({ kind: 'invalid', reason: 'meeting/cancel for a meeting that is not agreed (use rdv/cancel)' })]);
    expect(r.state.tasks[p.taskId].hold?.stage).toBe('human-accept');
  });

  it('is idempotent and replay-safe: a duplicate is a no-op, and an old cancel never touches a later meeting in the same slot', () => {
    const { alex, john, taskId, slot } = agreed();
    const c = cancelMeeting(alex.state, taskId, ctxOf(alex));
    apply(alex, c);
    run(alex, john, c.outgoing);
    expect(john.holds).toEqual([]);

    // Renegotiated: a new task agrees on the same evening.
    const again = start(alex, john);
    expect(again.taskId).not.toBe(taskId);
    expect(task(john, again.taskId)).toMatchObject({ state: 'completed', agreed: slot });
    expect(john.holds).toEqual([slot]);

    // The old cancel re-sent as is (same messageId): a duplicate.
    const dup = receive(deepFreeze(john.state), ALEX, c.outgoing[0].payload, ctxOf(john));
    expect(dup.events.map((e) => e.kind)).toEqual(['duplicate']);
    expect([dup.outgoing, dup.effects]).toEqual([[], []]);
    // ...and with a fresh messageId: the old task is already canceled, so nothing to undo; it says so once.
    const fresh = structuredClone(c.outgoing[0].payload) as Msg;
    fresh.message.messageId = '00000000-0000-4000-9999-000000000003';
    const re = receive(deepFreeze(john.state), ALEX, fresh, ctxOf(john));
    expect(re.events).toEqual([expect.objectContaining({ kind: 'ignored', reason: 'meeting/cancel after canceled' })]);
    expect(re.effects).toEqual([]);
    expect(verbs(re.outgoing)).toEqual(['update:canceled']);
    expect(re.state.tasks[again.taskId]).toEqual(john.state.tasks[again.taskId]);
    // Our own second cancel is refused before anything is sent.
    expect(() => cancelMeeting(alex.state, taskId, ctxOf(alex))).toThrow(/already canceled/);
  });

  it('cancel before completion still goes through rdv/cancel; meeting/cancel needs an agreement', () => {
    const alex = side(ALEX, 1);
    const john = side(JOHN, 2, { autoConfirm: false, busy: [evening(0)] });
    const p = propose(alex.state, JOHN, ctxOf(alex));
    apply(alex, p);
    apply(john, receive(john.state, ALEX, p.outgoing[0].payload, ctxOf(john)));
    expect(() => cancelMeeting(alex.state, p.taskId, ctxOf(alex))).toThrow(/no agreed meeting to cancel/);
    expect(() => cancelMeeting(john.state, p.taskId, ctxOf(john))).toThrow(/no agreed meeting to cancel/);
    expect(() => cancelMeeting(alex.state, '00000000-0000-4000-8fff-000000000009', ctxOf(alex))).toThrow(/no negotiation/);
    const c = cancel(john.state, p.taskId, ctxOf(john));
    expect(verbs(c.outgoing)).toEqual(['rdv/cancel']);
    expect(c.effects).toEqual([expect.objectContaining({ kind: 'release', tentative: true })]);
    // And rdv/cancel still does not end an agreed meeting.
    const { alex: o2, taskId } = agreed();
    expect(() => cancel(o2.state, taskId, ctxOf(o2))).toThrow(/already completed/);
  });

  it('is honored after the grant lost meetings (it only frees time), and binds to the agreement the human reviewed', () => {
    const { alex, john, taskId } = agreed();
    const reviewed = agreedSnapshot(task(alex, taskId))!;
    expect(reviewed).toMatchObject({ taskId, peer: JOHN, stage: 'agreed', start: evening(1, 19, 21).start });
    expect(meetingSnapshot(task(alex, taskId))).toBeUndefined(); // nothing to confirm
    expect(() => cancelMeeting(alex.state, taskId, ctxOf(alex), { expected: { ...reviewed, start: evening(2, 19, 21).start } })).toThrow(MeetingChangedError);
    expect(() => cancelMeeting(alex.state, taskId, ctxOf(alex), { expected: { ...reviewed, stage: 'human-confirm' } })).toThrow(MeetingChangedError);
    const c = cancelMeeting(alex.state, taskId, ctxOf(alex), { expected: reviewed });
    apply(alex, c);
    expect(agreedSnapshot(task(alex, taskId))).toBeUndefined();
    const r = receive(john.state, ALEX, c.outgoing[0].payload, { ...ctxOf(john), scope: { may_propose_meetings: false } });
    expect(r.state.tasks[taskId].state).toBe('canceled');
  });

  it('a peer reporting canceled for a meeting we completed releases it (the confirm crossed its owner’s cancel)', () => {
    const alex = side(ALEX, 1, { autoConfirm: false });
    const john = side(JOHN, 2, { busy: [evening(0)] });
    const p = propose(alex.state, JOHN, ctxOf(alex));
    apply(alex, p);
    const j = receive(john.state, ALEX, p.outgoing[0].payload, ctxOf(john)); // accept: John holds, waits for the confirm
    apply(john, j);
    apply(alex, receive(alex.state, JOHN, j.outgoing[0].payload, ctxOf(alex)));
    const cm = confirmMeeting(alex.state, p.taskId, ctxOf(alex)); // Alex's human confirms...
    apply(alex, cm);
    const jc = cancel(john.state, p.taskId, ctxOf(john)); // ...while John's cancels
    apply(john, jc);
    const wire = run(alex, john, [...cm.outgoing, ...jc.outgoing]);
    expect(verbs(wire)).toEqual(['meeting/confirm', 'rdv/cancel', 'update:canceled', 'update:completed']);
    expect([task(alex, p.taskId).state, task(john, p.taskId).state]).toEqual(['canceled', 'canceled']);
    expect([alex.holds, john.holds]).toEqual([[], []]);
    expect(alex.events.find((e) => e.kind === 'meeting-canceled')).toMatchObject({ reason: 'peer reports canceled' });
  });
});

describe('extensions (SPEC §7.5, issue #4)', () => {
  type Msg = Extract<A2APayload, { type: 'a2a/message' }>;
  type Upd = Extract<A2APayload, { type: 'a2a/task-update' }>;
  const agreed = () => {
    const alex = side(ALEX, 1);
    const john = side(JOHN, 2, { busy: [evening(0)] });
    const { taskId, wire } = start(alex, john);
    expect([task(alex, taskId).state, task(john, taskId).state]).toEqual(['completed', 'completed']);
    return { alex, john, taskId, wire };
  };
  /** A message as a peer running some later version would send it. */
  const future = (data: Record<string, unknown>, ids: { taskId: string; contextId: string; messageId?: string }): Msg => ({
    type: 'a2a/message',
    message: {
      kind: 'message',
      messageId: ids.messageId ?? '00000000-0000-4000-8eee-000000000001',
      taskId: ids.taskId,
      contextId: ids.contextId,
      role: 'agent',
      parts: [
        { kind: 'text', text: 'Can we move it?' },
        { kind: 'data', data: data as never },
      ],
      extensions: ['https://rendezvous.nesher.co/ext/meeting-reschedule/v1'],
    },
  });

  it('every message names the extension of its verb', () => {
    const { wire } = agreed();
    for (const o of wire) {
      if (o.payload.type !== 'a2a/message') continue;
      const verb = (o.payload.message.parts.find((p) => p.kind === 'data') as { data: { rdv: Verb } }).data.rdv;
      expect(o.payload.message.extensions).toEqual([VERB_EXTENSION[verb]]);
    }
    const { alex, taskId } = agreed();
    const c = cancelMeeting(alex.state, taskId, ctxOf(alex));
    expect((c.outgoing[0].payload as Msg).message.extensions).toEqual([EXTENSIONS.meetingCancel]);
  });

  it('an old-style peer gets meeting/cancel, answers unsupported, and the sender learns it (NOTES 61 open item)', () => {
    const { alex, john, taskId } = agreed();
    // John's agent predates meeting/cancel: it supports only the base meeting extension.
    const oldJohn = { ...ctxOf(john), extensions: [EXTENSIONS.meeting] };
    const c = cancelMeeting(alex.state, taskId, ctxOf(alex));
    apply(alex, c);
    const r = receive(john.state, ALEX, c.outgoing[0].payload, oldJohn);
    apply(john, r);
    // John keeps the meeting (he cannot honor the verb), but says so instead of dropping it.
    expect(task(john, taskId).state).toBe('completed');
    expect(r.effects).toEqual([]);
    expect(r.events).toEqual([expect.objectContaining({ kind: 'invalid', taskId, reason: expect.stringMatching(/unsupported verb "meeting\/cancel"/) })]);
    expect(r.outgoing).toHaveLength(1);
    const reply = r.outgoing[0].payload as Upd;
    expect(reply.update).toMatchObject({ taskId, contextId: task(john, taskId).contextId, status: { state: 'completed' }, final: true });
    expect(reply.update.metadata).toEqual({ [UNSUPPORTED_KEY]: { messageId: (c.outgoing[0].payload as Msg).message.messageId, verb: 'meeting/cancel' } });
    // A pre-§7.5 parser accepts the reply too: metadata is free-form there.
    expect(parsePayload(reply, { extensions: [EXTENSIONS.meeting] }).ok).toBe(true);

    const back = receive(alex.state, JOHN, reply, ctxOf(alex));
    apply(alex, back);
    expect(back.events).toContainEqual(
      expect.objectContaining({ kind: 'unsupported', taskId, peer: JOHN, reason: "the peer's agent does not support meeting/cancel" }),
    );
    expect(task(alex, taskId)).toMatchObject({ state: 'canceled', peerState: 'completed' });
    expect(back.outgoing).toEqual([]); // updates are never answered: no loop
  });

  it('capability discovery: the peer card says up front whether meeting/cancel will be understood', () => {
    expect(cardCapabilities()).toEqual(['rdv/v1', 'a2a/0.3', EXTENSIONS.meeting, EXTENSIONS.meetingCancel]);
    expect(SUPPORTED_EXTENSIONS).toEqual([EXTENSIONS.meeting, EXTENSIONS.meetingCancel]);
    expect(peerAdvertises(cardCapabilities(), 'meeting/cancel')).toBe(true);
    expect(peerAdvertises(cardCapabilities([EXTENSIONS.meeting]), 'meeting/cancel')).toBe(false);
    expect(peerAdvertises(cardCapabilities([EXTENSIONS.meeting]), 'meeting/propose')).toBe(true);
    expect(peerAdvertises(['rdv/v1', 'a2a/0.3'], 'meeting/propose')).toBe(false); // a card from before §7.5 advertises nothing
    expect(peerAdvertises(undefined, 'meeting/cancel')).toBe(false);

    const { alex, taskId } = agreed();
    const legacy = cancelMeeting(alex.state, taskId, ctxOf(alex), { peerCapabilities: ['rdv/v1', 'a2a/0.3'] });
    expect(legacy.events.map((e) => e.kind)).toEqual(['meeting-canceled', 'unsupported']);
    expect(legacy.events[1]).toMatchObject({ taskId, peer: JOHN, state: 'canceled', reason: expect.stringMatching(/does not advertise meeting\/cancel/) });
    expect(verbs(legacy.outgoing)).toEqual(['meeting/cancel']); // still sent: harmless, and a newer agent honors it
    for (const peerCapabilities of [cardCapabilities(), undefined]) {
      expect(cancelMeeting(alex.state, taskId, ctxOf(alex), { peerCapabilities }).events.map((e) => e.kind)).toEqual(['meeting-canceled']);
    }
  });

  it('a verb from the future is answered unsupported, only to its own peer and bounded', () => {
    const { alex, john, taskId } = agreed();
    const contextId = task(john, taskId).contextId;
    const m = future({ rdv: 'meeting/reschedule', slot: evening(2, 19, 21) }, { taskId, contextId });
    const r = receive(john.state, ALEX, m, ctxOf(john));
    expect(r.outgoing).toHaveLength(1);
    expect((r.outgoing[0].payload as Upd).update).toMatchObject({ status: { state: 'completed' }, metadata: { [UNSUPPORTED_KEY]: { verb: 'meeting/reschedule' } } });
    expect(r.state.tasks[taskId].state).toBe('completed');
    // The sender's notice names only verbs it knows; an echo of another verb gets a generic reason.
    const back = receive(alex.state, JOHN, r.outgoing[0].payload, ctxOf(alex));
    expect(back.events).toContainEqual(expect.objectContaining({ kind: 'unsupported', reason: "the peer's agent does not support one of our messages" }));

    // Another peer naming this task, or the right peer with another context: no reply.
    expect(receive(john.state, MALLORY, m, ctxOf(john)).outgoing).toEqual([]);
    expect(receive(john.state, ALEX, future({ rdv: 'meeting/reschedule' }, { taskId, contextId: john.newId() }), ctxOf(john)).outgoing).toEqual([]);
    // A task we do not have: `rejected`, but only within a meeting-capable grant.
    const fresh = { taskId: john.newId(), contextId: john.newId() };
    const u = receive(john.state, ALEX, future({ rdv: 'meeting/poll', options: [] }, fresh), ctxOf(john));
    expect((u.outgoing[0].payload as Upd).update).toMatchObject({ ...fresh, status: { state: 'rejected' }, final: true });
    expect(u.state.tasks[fresh.taskId]).toBeUndefined(); // no state for a stranger's task
    expect(receive(john.state, ALEX, future({ rdv: 'meeting/poll' }, fresh), { ...ctxOf(john), scope: { may_propose_meetings: false } }).outgoing).toEqual([]);
    // Replays are capped per task.
    let s = john.state;
    let sent = 0;
    for (let i = 0; i < FINISHED_REPLIES + 5; i++) {
      const step = receive(s, ALEX, future({ rdv: 'meeting/reschedule' }, { taskId, contextId, messageId: john.newId() }), ctxOf(john));
      s = step.state;
      sent += step.outgoing.length;
    }
    expect(sent).toBe(FINISHED_REPLIES);
  });

  it('unknown critical fields reject as unsupported; malformed input is still dropped silently', () => {
    const alex = side(ALEX, 1);
    const john = side(JOHN, 2);
    const p = propose(alex.state, JOHN, ctxOf(alex));
    const good = p.outgoing[0].payload as Msg;
    const withData = (f: (d: Record<string, unknown>) => void): Msg => {
      const x = structuredClone(good);
      f((x.message.parts.find((q) => q.kind === 'data') as { data: Record<string, unknown> }).data);
      return x;
    };
    // An unknown key in `data` changes the meaning, so it is critical: refused, and the sender is told.
    for (const m of [
      withData((d) => (d.recurrence = 'weekly')),
      withData((d) => (d.place = { name: 'Cafe', address: 'Main St 1' })),
      withData((d) => ((d.slots as Record<string, unknown>[])[0].tz = 'Asia/Jerusalem')),
    ]) {
      const r = receive(john.state, ALEX, m, ctxOf(john));
      expect(r.events).toEqual([expect.objectContaining({ kind: 'invalid', reason: expect.stringMatching(/unknown field/) })]);
      expect(r.state.tasks).toEqual({});
      expect(r.outgoing).toEqual([expect.objectContaining({ payload: expect.objectContaining({ type: 'a2a/task-update' }) })]);
      expect((r.outgoing[0].payload as Upd).update.metadata).toEqual({ [UNSUPPORTED_KEY]: { messageId: good.message.messageId, verb: 'meeting/propose' } });
    }
    // Malformed (a missing field, a bad slot, a bad id): no reply, as before.
    for (const m of [
      withData((d) => delete d.slots),
      withData((d) => (d.expires = 'tomorrow')),
      { ...good, message: { ...good.message, taskId: 'not-a-uuid' } },
    ]) {
      const r = receive(john.state, ALEX, m, ctxOf(john));
      expect(r.events.map((e) => e.kind)).toEqual(['invalid']);
      expect(r.outgoing).toEqual([]);
    }
  });

  it('unknown ignorable fields are accepted: metadata anywhere and unknown extension URIs', () => {
    const alex = side(ALEX, 1);
    const john = side(JOHN, 2, { busy: [evening(0)] });
    const p = propose(alex.state, JOHN, ctxOf(alex));
    apply(alex, p);
    const m = structuredClone(p.outgoing[0].payload as Msg);
    const ext = 'https://rendezvous.nesher.co/ext/dress-code/v1';
    m.message.extensions = [...(m.message.extensions ?? []), ext];
    m.message.metadata = { [ext]: { code: 'smart casual' } };
    for (const part of m.message.parts) part.metadata = { [`${ext}/hint`]: [1, 2, 3] };
    const r = receive(john.state, ALEX, m, ctxOf(john));
    apply(john, r);
    expect(r.events.map((e) => e.kind)).toEqual(['offer-received', 'accepted']);
    // The rest of the negotiation runs as usual, and update metadata we do not know is ignored too.
    const back = r.outgoing.map((o) => o.payload);
    const confirm = receive(alex.state, JOHN, back[0], ctxOf(alex));
    apply(alex, confirm);
    const done = receive(john.state, ALEX, confirm.outgoing[0].payload, ctxOf(john));
    apply(john, done);
    const ack = structuredClone(done.outgoing[0].payload as Upd);
    ack.update.metadata = { [ext]: { seen: true }, [UNSUPPORTED_KEY]: 'not a notice' };
    const last = receive(alex.state, JOHN, ack, ctxOf(alex));
    expect(last.events.map((e) => e.kind)).toEqual(['status']);
    expect([task(alex, p.taskId).state, task(john, p.taskId).state]).toEqual(['completed', 'completed']);
  });
});

// Property-style: random calendars, both sides end in the same terminal state,
// and an agreement is free for both and inside both windows.
describe('negotiation invariants over random calendars', () => {
  function rng(seed: number) {
    return () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
  }
  const randomBusy = (r: () => number): Slot[] => {
    const out: Slot[] = [];
    for (let d = 0; d < 7; d++) for (const h of [19, 20, 21, 22]) if (r() < 0.55) out.push(evening(d, h, h + 1));
    return out;
  };

  it('holds for 300 random pairs', () => {
    const r = rng(42);
    const outcomes = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const alex = side(ALEX, 1, { busy: randomBusy(r) });
      const john = side(JOHN, 2, { busy: randomBusy(r) });
      let started;
      try {
        started = start(alex, john);
      } catch (err) {
        expect(err).toBeInstanceOf(NegotiationError);
        continue;
      }
      const { taskId, wire } = started;
      const a = task(alex, taskId);
      const b = task(john, taskId);
      expect(a.state).toBe(b.state);
      expect(['completed', 'rejected']).toContain(a.state);
      expect(a.round).toBeLessThanOrEqual(3);
      outcomes.add(`${a.state}@${a.round}`);
      for (const o of wire) {
        if (o.payload.type !== 'a2a/message') continue;
        const data = (o.payload.message.parts.find((p) => p.kind === 'data') as { data: { slots?: Slot[] } }).data;
        if (data.slots) expect(data.slots.length).toBeLessThanOrEqual(3);
      }
      if (a.state === 'completed') {
        const s = toSpan(a.agreed!);
        expect(toSpan(b.agreed!)).toEqual(s);
        for (const x of [alex, john]) {
          expect(x.busy.some((bz) => toSpan(bz).start < s.end && s.start < toSpan(bz).end)).toBe(false);
          expect(x.window.some((w) => w.start <= s.start && s.end <= w.end)).toBe(true);
          expect(x.holds).toHaveLength(1);
        }
      } else {
        expect(alex.holds).toEqual([]);
        expect(john.holds).toEqual([]);
      }
    }
    // The generator exercises every path.
    expect([...outcomes].some((o) => o.startsWith('completed@1'))).toBe(true);
    expect([...outcomes].some((o) => o.startsWith('completed@2') || o.startsWith('completed@3'))).toBe(true);
  });
});
