// PLAN.md §5.3: two `rdv` bots negotiate dinner on their own.
//
//   setup  Alex and John init, both listen; Alex requests contact by email,
//          John's listener auto-grants (demo only); Alex confirms the answer.
//   then, by variant:
//     overlap     John is busy Monday evening. Alex offers Mon/Tue/Wed; John's
//                 agent holds Tuesday 19:00 tentatively until John confirms
//                 (`rdv dinner confirm`), then accepts; Alex's agent holds it
//                 until Alex confirms, then sends meeting/confirm; both end
//                 `completed` holding that slot (issues #5, #8).
//     cancel-hold overlap, but Alex cancels while John's agent holds Tuesday
//                 for John: John's agent releases the hold; both `canceled`.
//     no-overlap  Alex is busy Thu–Sun evenings, John Mon–Wed: three offers,
//                 then John declines; both end `rejected` in round 3.
//     cancel      John is offline; Alex proposes and cancels. John comes back,
//                 counters the proposal, then honors the cancel: both `canceled`.
//     duplicate   overlap with `--auto-confirm` (bots confirm on their own),
//                 then every envelope is delivered again (re-wrapped
//                 in new Nostr events, plus a full relay replay on listener
//                 restart) and one negotiation message is re-sent in a new
//                 envelope: nothing changes on either side.
//     reverse     the grantor proposes (issue #14). John's propose is refused
//                 until Alex's human runs `rdv contact grant <john>`, which
//                 sends John a reverse grant; then John offers, Alex's agent
//                 holds Tuesday 19:00 for Alex, each human confirms, and both
//                 end `completed` holding that slot.
//     cancel-agreed  overlap with `--auto-confirm`; once both are `completed`,
//                 John runs `rdv dinner cancel`: meeting/cancel frees the
//                 evening in both calendars, Alex's agent tells him
//                 (`meeting-canceled`), both end `canceled` (issue #20).
//
//   node packages/cli/dist/scenarios/dinner.js --relay ws://… [--variant overlap] [--timeout ms] [--keep]
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseWindow, type Slot, toSlot, toSpan } from '@rendezvous/a2a';
import { type AgentState, generateKey, NostrTransport } from '@rendezvous/core';
import { Home } from '../src/home.js';
import { relaysFromEnv } from './contact.js';
import { assert, type Line, Listener, rawSend, rdv } from './harness.js';

export type DinnerVariant = 'overlap' | 'no-overlap' | 'cancel' | 'cancel-hold' | 'duplicate' | 'reverse' | 'cancel-agreed';
export const DINNER_VARIANTS: DinnerVariant[] = ['overlap', 'no-overlap', 'cancel', 'cancel-hold', 'duplicate', 'reverse', 'cancel-agreed'];

export interface DinnerScenarioOptions {
  relays: string[];
  variant: DinnerVariant;
  stepTimeoutMs?: number;
  /** How long to let replayed envelopes arrive before comparing state. */
  settleMs?: number;
  tag?: string;
  keepDirs?: boolean;
  log?: (line: string) => void;
}

export interface DinnerScenarioResult {
  variant: DinnerVariant;
  taskId: string;
  alex: Line;
  john: Line;
  steps: Array<{ step: string; ms: number }>;
}

const TZ = '+02:00';
const WINDOW = 'next week evenings';

export async function runDinnerScenario(opts: DinnerScenarioOptions): Promise<DinnerScenarioResult> {
  if (opts.relays.length === 0) throw new Error('no relays given');
  const timeout = opts.stepTimeoutMs ?? 20_000;
  const log = opts.log ?? (() => {});
  const tag = opts.tag ?? randomBytes(4).toString('hex');
  const v = opts.variant;
  const root = mkdtempSync(join(tmpdir(), 'rdv-dinner-'));
  const dirs = { alex: join(root, 'alex'), john: join(root, 'john') };
  const cal = { alex: join(root, 'alex-cal.json'), john: join(root, 'john-cal.json') };
  const relayArgs = opts.relays.flatMap((r) => ['--relay', r]);
  // Only duplicate and cancel-agreed let the bots confirm on their own; elsewhere each human confirms.
  const negotiate = (calendar: string) => [
    '--negotiate',
    '--calendar',
    calendar,
    '--window',
    WINDOW,
    '--tz',
    TZ,
    ...(v === 'duplicate' || v === 'cancel-agreed' ? ['--auto-confirm'] : []),
  ];
  const listeners: Listener[] = [];
  const steps: DinnerScenarioResult['steps'] = [];
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = Date.now();
    log(`- ${name}`);
    const r = await fn();
    steps.push({ step: name, ms: Date.now() - t0 });
    return r;
  };
  const listen = async (name: 'alex' | 'john', extra: string[]) => {
    const l = new Listener(name, dirs[name], extra);
    listeners.push(l);
    await l.waitFor((x) => x.event === 'ready', `${name} ready`, timeout);
    return l;
  };
  const dinner = (task: string, kind: string) => (l: Line) => l.event === 'dinner' && l.task === task && l.kind === kind;
  const tasks = async (who: 'alex' | 'john') => (await rdv(['dinner', 'list'], dirs[who])).lines;

  // Next week's evenings at +02:00; day 0 is Monday.
  const evenings = parseWindow(WINDOW, { now: new Date(), offsetMinutes: 120 }).map((s) => toSlot(s, 120));
  const evening = (d: number, from = 19, to = 23): Slot => ({
    start: evenings[d].start.replace('T19:', `T${String(from).padStart(2, '0')}:`),
    end: evenings[d].end.replace('T23:', `T${String(to).padStart(2, '0')}:`),
  });
  const writeCal = (path: string, busy: Array<Slot & { title?: string }>) =>
    writeFileSync(path, JSON.stringify({ timezone: TZ, busy }, null, 2));
  // Both sides completed on Tuesday 19:00, each calendar holds it once, and no titles crossed over.
  const checkAgreed = (o: Line, j: Line, taskId: string) => {
    assert(o.state === 'completed' && j.state === 'completed', `both completed (alex ${o.state}, john ${j.state})`);
    const want = toSpan(evening(1, 19, 21));
    for (const t of [o, j]) {
      const got = toSpan(t.agreed as Slot);
      assert(got.start === want.start && got.end === want.end, `agreed on Tuesday 19:00 (${JSON.stringify(t.agreed)})`);
    }
    for (const path of [cal.alex, cal.john]) {
      const holds = JSON.parse(readFileSync(path, 'utf8')).busy.filter((b: { title?: string }) => b.title?.includes(taskId));
      assert(holds.length === 1 && holds[0].title === `Dinner (rdv ${taskId})`, `one final hold in ${path}`);
    }

    // free_busy: no calendar titles crossed over.
    assert(!readFileSync(join(dirs.alex, 'inbox.jsonl'), 'utf8').includes('John private'), "John's titles stay private");
    assert(!readFileSync(join(dirs.john, 'inbox.jsonl'), 'utf8').includes('Alex private'), "Alex's titles stay private");
  };

  try {
    const [alex, john] = await step('init both agents and calendars', async () => {
      await rdv(['init', '--profile', 'alex', '--email', `alex+${tag}@example.com`, ...relayArgs], dirs.alex);
      await rdv(['init', '--profile', 'john', '--email', `john+${tag}@doe.com`, ...relayArgs], dirs.john);
      const o = (await rdv(['whoami'], dirs.alex)).lines[0].id as string;
      const j = (await rdv(['whoami'], dirs.john)).lines[0].id as string;
      if (v === 'overlap' || v === 'duplicate' || v === 'cancel-hold' || v === 'reverse' || v === 'cancel-agreed') {
        writeCal(cal.alex, [{ start: evening(0, 8, 9).start, end: evening(0, 8, 9).end, title: 'Alex private dentist' }]);
        writeCal(cal.john, [{ ...evening(0), title: 'John private thing' }]);
      } else {
        writeCal(cal.alex, [3, 4, 5, 6].map((d) => ({ ...evening(d), title: 'Alex private' })));
        writeCal(cal.john, [0, 1, 2].map((d) => ({ ...evening(d), title: 'John private' })));
      }
      return [o, j];
    });

    let johnL = await step('start listeners', async () => {
      const jl = await listen('john', ['--auto-grant', 'friend', '--auto-grant-any-tier', ...(v === 'cancel' ? [] : negotiate(cal.john))]);
      await listen('alex', negotiate(cal.alex));
      return jl;
    });
    let alexL = listeners[1];

    await step('alex requests contact, john auto-grants, alex confirms', async () => {
      await rdv(['contact', 'request', `john+${tag}@doe.com`, '--greeting', 'Dinner?'], dirs.alex, { timeoutMs: timeout });
      // Alex's human confirms the probe answer (anyone who saw the probe could have answered it).
      const cand = await alexL.waitFor((l) => l.event === 'candidate' && l.from === john, 'alex sees the grant candidate', timeout);
      await rdv(['contact', 'confirm', cand.grant_id], dirs.alex, { timeoutMs: timeout });
    });

    if (v === 'reverse') {
      await step('john cannot propose yet: alex has not granted him meetings', async () => {
        const c = (await rdv(['contact', 'list'], dirs.john)).lines.find((l) => l.peer === alex);
        assert(c?.outbound_meetings === false, `john's contact for alex allows no meetings yet (${JSON.stringify(c)})`);
        const p = await rdv(['dinner', 'propose', alex, '--calendar', cal.john, '--window', WINDOW, '--tz', TZ], dirs.john, { check: false });
        assert(p.code === 1 && p.stderr.includes('may_propose_meetings'), `propose is refused (${p.stderr})`);
      });
      await step("alex grants john back; john's agent learns it may propose", async () => {
        const g = await rdv(['contact', 'grant', john, '--tier', 'friend'], dirs.alex, { timeoutMs: timeout });
        assert(g.lines.some((l) => l.event === 'granted' && l.peer === john && l.inbound === 'granted'), 'alex granted john');
        await johnL.waitFor((l) => l.event === 'reverse-grant' && l.peer === alex && l.outbound_meetings === true, 'john gets the reverse grant', timeout);
        // It set only what John may do towards Alex: Alex's rights towards John are still John's own grant.
        const c = (await rdv(['contact', 'list'], dirs.john)).lines.find((l) => l.peer === alex);
        assert(c?.outbound_meetings === true && c.tier === 'friend' && c.inbound === 'granted', `john's contact for alex (${JSON.stringify(c)})`);
      });
      const taskId = await step('john proposes dinner', async () => {
        const p = await rdv(['dinner', 'propose', alex, '--calendar', cal.john, '--window', WINDOW, '--tz', TZ, '--area', 'Tel Aviv'], dirs.john, {
          timeoutMs: timeout,
        });
        const proposed = p.lines.find((l) => l.kind === 'proposed');
        assert(proposed?.task && proposed.slots?.length === 3, 'proposal with 3 slots');
        return proposed.task as string;
      });
      await step("alex's agent holds Tuesday tentatively and waits for alex", async () => {
        await alexL.waitFor(dinner(taskId, 'confirm-needed'), 'alex is asked to confirm', timeout);
        const t = (await tasks('alex')).find((x) => x.id === taskId);
        assert(t?.hold?.stage === 'human-accept', `alex's task waits for him (${JSON.stringify(t?.hold)})`);
      });
      await step('alex confirms, then john confirms', async () => {
        const hold = async (who: 'alex' | 'john') => (await tasks(who)).find((x) => x.id === taskId)?.hold_code as string;
        const oc = await rdv(['dinner', 'confirm', taskId, '--hold', await hold('alex')], dirs.alex, { timeoutMs: timeout });
        assert(oc.lines.some((l) => l.kind === 'accepted' && l.task === taskId), 'alex’s confirm sends the accept');
        await johnL.waitFor(dinner(taskId, 'confirm-needed'), 'john is asked to confirm', timeout);
        const jc = await rdv(['dinner', 'confirm', taskId, '--hold', await hold('john')], dirs.john, { timeoutMs: timeout });
        assert(jc.lines.some((l) => l.kind === 'completed' && l.task === taskId), 'john’s confirm completes it');
      });
      const [o, j] = await step('both sides complete', async () => {
        await alexL.waitFor(dinner(taskId, 'completed'), 'alex gets the confirm', timeout);
        await johnL.waitFor((l) => dinner(taskId, 'status')(l) && String(l.reason).includes('completed'), 'john gets the acknowledgement', timeout);
        return [(await tasks('alex')).find((t) => t.id === taskId)!, (await tasks('john')).find((t) => t.id === taskId)!];
      });
      await step('check both sides', async () => checkAgreed(o, j, taskId));
      return { variant: v, taskId, alex: o, john: j, steps };
    }

    if (v === 'cancel') {
      const taskId = await step('john goes offline; alex proposes, then cancels', async () => {
        await johnL.stop();
        const p = await rdv(['dinner', 'propose', john, '--calendar', cal.alex, '--window', WINDOW, '--tz', TZ], dirs.alex, { timeoutMs: timeout });
        const id = p.lines.find((l) => l.kind === 'proposed')?.task as string;
        assert(id, 'propose prints the task id');
        const c = await rdv(['dinner', 'cancel', id, '--reason', 'change of plans'], dirs.alex, { timeoutMs: timeout });
        assert(c.lines.some((l) => l.kind === 'canceled' && l.task === id), 'cancel prints canceled');
        return id;
      });
      await step('john comes back: counters, then honors the cancel', async () => {
        johnL = await listen('john', negotiate(cal.john));
        await johnL.waitFor(dinner(taskId, 'countered'), 'john counters', timeout);
        await johnL.waitFor(dinner(taskId, 'canceled'), 'john honors the cancel', timeout);
        await alexL.waitFor((l) => dinner(taskId, 'status')(l) && String(l.reason).includes('canceled'), 'alex gets the ack', timeout);
      });
      return await step('both sides end canceled', async () => {
        const o = (await tasks('alex')).find((t) => t.id === taskId)!;
        const j = (await tasks('john')).find((t) => t.id === taskId)!;
        assert(o?.state === 'canceled' && j?.state === 'canceled', `both canceled (alex ${o?.state}, john ${j?.state})`);
        assert(j.reason === 'change of plans', 'john recorded the reason');
        return { variant: v, taskId, alex: o, john: j, steps };
      });
    }

    const taskId = await step('alex proposes dinner', async () => {
      const p = await rdv(['dinner', 'propose', john, '--calendar', cal.alex, '--window', WINDOW, '--tz', TZ, '--area', 'Tel Aviv'], dirs.alex, {
        timeoutMs: timeout,
      });
      const proposed = p.lines.find((l) => l.kind === 'proposed');
      assert(proposed?.task && proposed.slots?.length === 3, 'proposal with 3 slots');
      return proposed.task as string;
    });

    const johnHolds = () => JSON.parse(readFileSync(cal.john, 'utf8')).busy.filter((b: { title?: string }) => b.title?.includes(taskId));
    if (v === 'overlap' || v === 'cancel-hold') {
      await step("john's agent holds Tuesday tentatively and waits for john", async () => {
        await johnL.waitFor(dinner(taskId, 'confirm-needed'), 'john is asked to confirm', timeout);
        const t = (await tasks('john')).find((x) => x.id === taskId);
        assert(t?.hold?.stage === 'human-accept', `john's task waits for him (${JSON.stringify(t?.hold)})`);
        const held = johnHolds();
        assert(held.length === 1 && held[0].title === `Dinner (tentative, rdv ${taskId})`, 'a tentative hold in john’s calendar');
        const alexInbox = join(dirs.alex, 'inbox.jsonl');
        assert(!existsSync(alexInbox) || !readFileSync(alexInbox, 'utf8').includes('meeting/accept'), 'no accept before john confirms');
      });
    }

    if (v === 'cancel-hold') {
      await step('alex cancels: john releases the hold, and confirming is too late', async () => {
        await rdv(['dinner', 'cancel', taskId], dirs.alex, { timeoutMs: timeout });
        await johnL.waitFor(dinner(taskId, 'released'), 'john releases the hold', timeout);
        assert(johnHolds().length === 0, 'john’s calendar has no hold left');
        const late = await rdv(['dinner', 'confirm', taskId, '--hold', 'abcdef012345'], dirs.john, { check: false });
        assert(late.code === 1 && late.stderr.includes('already canceled'), `confirm after cancel fails (${late.stderr})`);
      });
      return await step('both sides end canceled', async () => {
        const o = (await tasks('alex')).find((t) => t.id === taskId)!;
        const j = (await tasks('john')).find((t) => t.id === taskId)!;
        assert(o?.state === 'canceled' && j?.state === 'canceled', `both canceled (alex ${o?.state}, john ${j?.state})`);
        return { variant: v, taskId, alex: o, john: j, steps };
      });
    }

    if (v === 'overlap') {
      await step('a confirm is refused once the held meeting changed since john listed it', async () => {
        const code = (await tasks('john')).find((x) => x.id === taskId)?.hold_code as string;
        assert(/^[0-9a-f]{12}$/.test(code), `rdv dinner list shows a hold code (${code})`);
        const noCode = await rdv(['dinner', 'confirm', taskId], dirs.john, { check: false });
        assert(noCode.code === 2 && noCode.stderr.includes('--hold'), `confirm without --hold is refused (${noCode.stderr})`);
        // Stand-in for a peer that changed the task under the same ID after john reviewed it: another slot.
        const home = new Home(dirs.john);
        let reviewed: Slot | undefined;
        const setHold = (slot?: Slot) =>
          home.locked(async () => {
            const state = home.readNegotiations();
            const h = state.tasks[taskId].hold!;
            reviewed ??= h.slot;
            const day = toSpan(h.slot);
            h.slot = slot ?? toSlot({ start: day.start + 86_400_000, end: day.end + 86_400_000 }, 120);
            home.writeNegotiations(state);
          });
        await setHold();
        const stale = await rdv(['dinner', 'confirm', taskId, '--hold', code], dirs.john, { check: false });
        assert(stale.code === 1 && stale.stderr.includes('not the meeting you reviewed'), `stale --hold is refused (${stale.stderr})`);
        const after = (await tasks('john')).find((x) => x.id === taskId);
        assert(after?.hold?.stage === 'human-accept' && !stale.lines.some((l) => l.kind === 'accepted'), 'nothing was accepted');
        await setHold(reviewed); // back to what john reviewed, so the code is valid again
      });
      await step('john confirms, then alex confirms', async () => {
        const hold = async (who: 'alex' | 'john') => (await tasks(who)).find((x) => x.id === taskId)?.hold_code as string;
        const jc = await rdv(['dinner', 'confirm', taskId, '--hold', await hold('john')], dirs.john, { timeoutMs: timeout });
        assert(jc.lines.some((l) => l.kind === 'accepted' && l.task === taskId), 'john’s confirm sends the accept');
        await alexL.waitFor(dinner(taskId, 'confirm-needed'), 'alex is asked to confirm', timeout);
        const oc = await rdv(['dinner', 'confirm', taskId, '--hold', await hold('alex')], dirs.alex, { timeoutMs: timeout });
        assert(oc.lines.some((l) => l.kind === 'completed' && l.task === taskId), 'alex’s confirm completes it');
      });
    }

    const [o, j] = await step(v === 'no-overlap' ? 'bots go 3 rounds and give up' : 'both sides complete', async () => {
      if (v === 'no-overlap') {
        await alexL.waitFor(dinner(taskId, 'rejected'), 'alex sees the decline', timeout);
      } else {
        if (v === 'duplicate' || v === 'cancel-agreed') await alexL.waitFor(dinner(taskId, 'completed'), 'alex confirms the accept', timeout);
        await johnL.waitFor(dinner(taskId, 'completed'), 'john gets the confirm', timeout);
        await alexL.waitFor((l) => dinner(taskId, 'status')(l) && String(l.reason).includes('completed'), 'alex gets the acknowledgement', timeout);
      }
      const ot = (await tasks('alex')).find((t) => t.id === taskId)!;
      const jt = (await tasks('john')).find((t) => t.id === taskId)!;
      return [ot, jt];
    });

    await step('check both sides', async () => {
      if (v === 'no-overlap') {
        assert(o.state === 'rejected' && j.state === 'rejected', `both rejected (alex ${o.state}, john ${j.state})`);
        assert(o.round === 3 && j.round === 3, 'after 3 rounds');
        return;
      }
      checkAgreed(o, j, taskId);
    });

    if (v === 'cancel-agreed') {
      const held = (path: string) => JSON.parse(readFileSync(path, 'utf8')).busy.filter((b: { title?: string }) => b.title?.includes(taskId));
      await step('john cancels the agreed dinner: both calendars free it, and alex is told', async () => {
        const c = await rdv(['dinner', 'cancel', taskId, '--reason', 'sick'], dirs.john, { timeoutMs: timeout });
        assert(c.lines.some((l) => l.kind === 'meeting-canceled' && l.task === taskId), 'cancel prints meeting-canceled');
        assert(held(cal.john).length === 0, 'john’s calendar entry is gone');
        await alexL.waitFor(dinner(taskId, 'meeting-canceled'), 'alex is told', timeout);
        await johnL.waitFor((l) => dinner(taskId, 'status')(l) && String(l.reason).includes('canceled'), 'john gets the ack', timeout);
        assert(held(cal.alex).length === 0, 'alex’s calendar entry is gone');
        const priv = JSON.parse(readFileSync(cal.john, 'utf8')).busy.filter((b: { title?: string }) => b.title === 'John private thing');
        assert(priv.length === 1, 'other calendar entries stay');
        const again = await rdv(['dinner', 'cancel', taskId], dirs.john, { check: false });
        assert(again.code === 1 && again.stderr.includes('already canceled'), `a second cancel is refused (${again.stderr})`);
      });
      return await step('both sides end canceled, keeping the agreed slot as the record', async () => {
        const ot = (await tasks('alex')).find((t) => t.id === taskId)!;
        const jt = (await tasks('john')).find((t) => t.id === taskId)!;
        assert(ot?.state === 'canceled' && jt?.state === 'canceled', `both canceled (alex ${ot?.state}, john ${jt?.state})`);
        assert(ot.reason === 'sick' && !!ot.agreed && !!jt.agreed, 'alex recorded the reason; the agreement stays as the record');
        return { variant: v, taskId, alex: ot, john: jt, steps };
      });
    }

    if (v === 'duplicate') {
      const snapshot = () => {
        const agent = (who: 'alex' | 'john') => JSON.parse(readFileSync(join(dirs[who], 'agent.json'), 'utf8')) as AgentState;
        const files = [
          join(dirs.alex, 'negotiations.json'),
          join(dirs.john, 'negotiations.json'),
          cal.alex,
          cal.john,
        ].map((p) => readFileSync(p, 'utf8'));
        const lines = (who: 'alex' | 'john') => readFileSync(join(dirs[who], 'inbox.jsonl'), 'utf8').split('\n').length;
        const a = agent('alex');
        const b = agent('john');
        return JSON.stringify({ files, chan: [a.channels, b.channels], out: [a.outbox, b.outbox], inbox: [lines('alex'), lines('john')] });
      };
      const settle = () => new Promise((r) => setTimeout(r, opts.settleMs ?? 2_000));

      await step('replay every envelope (new Nostr events) and restart both listeners', async () => {
        await settle();
        const before = snapshot();
        const replayer = new NostrTransport({ key: generateKey(), relays: opts.relays });
        try {
          for (const who of ['alex', 'john'] as const) {
            const state = JSON.parse(readFileSync(join(dirs[who], 'agent.json'), 'utf8')) as AgentState;
            for (const envs of Object.values(state.outbox)) for (const e of envs) await replayer.sendEnvelope(e, opts.relays);
          }
        } finally {
          replayer.close();
        }
        await settle();
        await Promise.all(listeners.splice(0).map((l) => l.stop()));
        johnL = await listen('john', negotiate(cal.john));
        alexL = await listen('alex', negotiate(cal.alex));
        await settle();
        assert(snapshot() === before, 'replayed envelopes changed nothing');
      });

      await step('re-send a negotiation message in a new envelope', async () => {
        const inbox = readFileSync(join(dirs.john, 'inbox.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
        const proposal = inbox.find((e) => e.payload?.type === 'a2a/message' && e.payload.message.taskId === taskId)!.payload;
        const negBefore = [readFileSync(join(dirs.john, 'negotiations.json'), 'utf8'), readFileSync(cal.john, 'utf8')];
        const johnOutbox = () => Object.values((JSON.parse(readFileSync(join(dirs.john, 'agent.json'), 'utf8')) as AgentState).outbox).flat().length;
        const sentBefore = johnOutbox();
        await rawSend(dirs.alex, john, proposal); // past alex's engine: rdv send refuses a2a payloads (issue #133)
        await johnL.waitFor(dinner(taskId, 'duplicate'), 'john sees a duplicate', timeout);
        await settle();
        const negAfter = [readFileSync(join(dirs.john, 'negotiations.json'), 'utf8'), readFileSync(cal.john, 'utf8')];
        assert(JSON.stringify(negAfter) === JSON.stringify(negBefore), 'john state unchanged');
        assert(johnOutbox() === sentBefore, 'john sent nothing');
      });
    }

    return { variant: v, taskId, alex: o, john: j, steps };
  } finally {
    await Promise.all(listeners.map((l) => l.stop()));
    if (!opts.keepDirs) rmSync(root, { recursive: true, force: true });
  }
}

// `node dist/scenarios/dinner.js --relay ws://… [--variant overlap]`
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      relay: { type: 'string', multiple: true },
      variant: { type: 'string', multiple: true },
      timeout: { type: 'string' },
      keep: { type: 'boolean' },
    },
  });
  const relays = values.relay?.length ? values.relay : relaysFromEnv();
  const variants = (values.variant?.length ? values.variant : ['overlap']) as DinnerVariant[];
  if (relays.length === 0 || variants.some((x) => !DINNER_VARIANTS.includes(x))) {
    console.error(`usage: node dist/scenarios/dinner.js --relay ws://… [--variant ${DINNER_VARIANTS.join('|')}] [--timeout ms] [--keep]`);
    process.exit(2);
  }
  (async () => {
    for (const variant of variants) {
      const r = await runDinnerScenario({
        relays,
        variant,
        stepTimeoutMs: values.timeout ? Number(values.timeout) : 30_000,
        settleMs: 5_000,
        keepDirs: values.keep,
        log: (l) => console.log(l),
      });
      for (const s of r.steps) console.log(`  ok  ${s.step} (${s.ms} ms)`);
      console.log(`PASS dinner ${variant} on ${relays.join(', ')}: ${r.alex.state}${r.alex.agreed ? ` ${JSON.stringify(r.alex.agreed)}` : ''}`);
    }
  })().then(
    () => process.exit(0),
    (err: Error) => {
      console.error(`FAIL ${err.message}`);
      process.exit(1);
    },
  );
}
