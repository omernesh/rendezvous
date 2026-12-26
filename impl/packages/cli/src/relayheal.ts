// Relays that replace themselves (issue #235, NOTES 160).
//
// The home's inbound consumer (`rdv listen`, rdv-mcp, rdv-gateway) looks at its
// listening relays once a minute. One that came as a default and has been down
// for a day while others work gets a replacement from the list on the
// project's site; a week later the dead one leaves the card. A relay the owner
// chose is never touched, and there is at most one change a day, so a bad list
// or a broken connection at home cannot move an agent all at once.
//
// The list is asked for only when a replacement is due. Only relay names in a
// strict form are taken from it. RDV_UPDATE_CHECK=off turns all of this off.
import { readFileSync } from 'node:fs';
import { agentIdFromPublicKey, DEFAULT_RELAYS, generateKey, NostrTransport, type RelayStatus } from '@rendezvous/core';
import { changeRelays } from './commands.js';
import { writeAtomic } from './fsutil.js';
import type { Home } from './home.js';
import { autoRelaysOf, MAX_RELAYS } from './transport.js';

export const RELAYS_URL = 'https://rendezvous.nesher.co/relays.json';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Down this long, by the clock... */
export const REPLACE_AFTER_MS = DAY;
/** ...and seen down this long by a running listener while another relay worked. A computer that slept saw nothing. */
export const SEEN_DOWN_MS = HOUR;
/** How long a dead relay stays on the card after it was replaced: contacts may still hold the old card. */
export const KEEP_DEAD_MS = 7 * DAY;
const ONE_CHANGE_PER_MS = DAY;
const ASK_AGAIN_MS = HOUR;
/** With this many working there is nothing to add. */
const ENOUGH = DEFAULT_RELAYS.length;
const MAX_LIST = 32;
const MAX_BYTES = 8 * 1024;
const PROBES = 3;
const PROBE_MS = 10_000;

export type RelayHealEvent =
  | { event: 'relay-replaced'; relay: string; replaces: string; down_since: string }
  | { event: 'relay-dropped'; relay: string; down_since: string };

export function relayHealText(e: RelayHealEvent): string {
  return e.event === 'relay-replaced'
    ? `relay ${e.replaces} has been down since ${e.down_since}, so this agent now also uses ${e.relay}`
    : `relay ${e.relay} has been down since ${e.down_since} and was replaced; it is off the card now`;
}

/** Public hosts only, by name, on the usual port: whoever controls the list must not point an agent into its own network. */
const LISTED = /^wss:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
const PRIVATE_NAME = /\.(?:local|localhost|internal|intranet|lan|home|corp|test|invalid|example|onion|arpa)$/;

/** The relays in a `relays.json`, in its order; anything not in the strict form is left out. */
export function parseRelayList(text: string): string[] {
  try {
    const v = JSON.parse(text) as { relays?: unknown } | null;
    if (!v || !Array.isArray(v.relays)) return [];
    const ok = v.relays.slice(0, MAX_LIST).filter((r): r is string => typeof r === 'string' && r.length <= 200 && LISTED.test(r) && !PRIVATE_NAME.test(r));
    return [...new Set(ok)];
  } catch {
    return [];
  }
}

async function askList(): Promise<string[]> {
  const res = await fetch(RELAYS_URL, { redirect: 'error', credentials: 'omit', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
  if (!res.ok || !res.body) return [];
  let text = '';
  const decoder = new TextDecoder();
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length > MAX_BYTES) return [];
  }
  return parseRelayList(text);
}

/** Does this relay answer a subscription? Asked with a throwaway key, so a relay we then do not use never hears of us. */
export async function relayAnswers(url: string, waitMs = PROBE_MS): Promise<boolean> {
  const key = generateKey();
  let t: NostrTransport | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), waitMs);
      t = new NostrTransport({ key, relays: [url], onRelayLink: (l) => resolve(l.up) });
      t.onEnvelopes(agentIdFromPublicKey(key.publicKey), () => {});
    });
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    t?.close();
  }
}

interface Down {
  /** First seen down without a return since. */
  since: number;
  seen_ms: number;
  /** Its replacement, once there is one. */
  replaced?: { at: number; by: string };
}
interface State {
  v: 1;
  /** Our last change of the relays. */
  changed_at?: number;
  /** The last time the list was asked for. */
  asked_at?: number;
  down: Record<string, Down>;
}

export interface RelayHealerOptions {
  /** TEST ONLY: replace the network and the clock. */
  list?: () => Promise<string[]>;
  answers?: (url: string) => Promise<boolean>;
  now?: () => number;
}

export class RelayHealer {
  private last?: number;
  private busy = false;
  private saved = '';

  constructor(
    private readonly home: Home,
    private readonly status: () => RelayStatus[],
    private readonly o: RelayHealerOptions = {},
  ) {}

  /** One look. Resolves to what was changed, if anything; a failure is tried again after an hour. */
  async check(): Promise<RelayHealEvent | undefined> {
    if (this.busy || !this.home.initialized()) return undefined;
    this.busy = true;
    try {
      return await this.look();
    } finally {
      this.busy = false;
    }
  }

  private async look(): Promise<RelayHealEvent | undefined> {
    const now = (this.o.now ?? Date.now)();
    // The first look only starts the clock. After a sleep, only a moment counts: nobody was looking.
    const step = this.last === undefined ? 0 : Math.min(Math.max(now - this.last, 0), 2 * MINUTE);
    const first = this.last === undefined;
    this.last = now;
    if (first) return undefined;

    const config = this.home.readConfig();
    const auto = autoRelaysOf(config);
    const s = this.read(now);
    const links = new Map(this.status().map((r) => [r.url, r.down_since]));
    const up = config.relays.filter((r) => links.get(r) === null);
    for (const r of Object.keys(s.down)) if (!auto.includes(r) || links.get(r) === null) delete s.down[r];
    for (const r of auto) {
      if (typeof links.get(r) !== 'string') continue;
      const d = (s.down[r] ??= { since: now, seen_ms: 0 });
      if (up.length > 0) d.seen_ms += step;
    }
    this.save(s);
    if (up.length === 0 || (s.changed_at !== undefined && now - s.changed_at < ONE_CHANGE_PER_MS)) return undefined;

    const dead = auto.filter((r) => s.down[r] && now - s.down[r].since >= REPLACE_AFTER_MS && s.down[r].seen_ms >= SEEN_DOWN_MS);
    const gone = dead.find((r) => {
      const { since, replaced } = s.down[r];
      const kept = now - (replaced?.at ?? since + REPLACE_AFTER_MS) >= KEEP_DEAD_MS;
      return kept && (up.length >= ENOUGH || (replaced !== undefined && up.includes(replaced.by)));
    });
    const since = (r: string) => new Date(s.down[r].since).toISOString();
    if (gone) {
      const e: RelayHealEvent = { event: 'relay-dropped', relay: gone, down_since: since(gone) };
      delete s.down[gone];
      await this.change(s, now, { remove: gone }, config.relays);
      return e;
    }

    const lost = dead.find((r) => !s.down[r].replaced);
    if (!lost || up.length >= ENOUGH || config.relays.length >= MAX_RELAYS) return undefined;
    if (s.asked_at !== undefined && now - s.asked_at < ASK_AGAIN_MS) return undefined;
    s.asked_at = now;
    this.save(s, true); // before asking, so a site that hangs causes no second request
    const avoid = [...config.relays, ...(config.avoid_relays ?? [])];
    const candidates = (await (this.o.list ?? askList)()).filter((r) => !avoid.includes(r)).slice(0, PROBES);
    for (const by of candidates) {
      if (!(await (this.o.answers ?? relayAnswers)(by))) continue;
      const e: RelayHealEvent = { event: 'relay-replaced', relay: by, replaces: lost, down_since: since(lost) };
      s.down[lost].replaced = { at: now, by };
      await this.change(s, now, { add: by }, config.relays);
      return e;
    }
    return undefined;
  }

  /** The change itself, as `rdv relays` makes it: new card signed, published and sent to the contacts. */
  private async change(s: State, now: number, op: { add: string } | { remove: string }, expectRelays: string[]): Promise<void> {
    const before = this.saved;
    s.changed_at = now;
    this.save(s, true); // first: if we stop in the middle, there is still only one change a day
    try {
      await changeRelays(this.home, op, 'listen', { expectRelays, auto: true });
    } catch (err) {
      // Nothing changed: what was known before, and an hour's wait.
      const was = JSON.parse(before) as State;
      this.save({ ...was, changed_at: now - ONE_CHANGE_PER_MS + ASK_AGAIN_MS }, true);
      throw err;
    }
  }

  private read(now: number): State {
    try {
      const text = readFileSync(this.home.relayHealPath, 'utf8').trim();
      this.saved = text; // so that a relay that came back while nobody listened is forgotten in the file too
      const v = JSON.parse(text) as State;
      // A clock that was set back must not block changes for years.
      const time = (t: unknown) => (typeof t === 'number' && Number.isFinite(t) ? Math.min(t, now) : undefined);
      const s: State = { v: 1, changed_at: time(v.changed_at), asked_at: time(v.asked_at), down: {} };
      for (const [r, d] of Object.entries(v.down ?? {})) {
        const at = time(d?.replaced?.at);
        s.down[r] = {
          since: time(d?.since) ?? now,
          seen_ms: typeof d?.seen_ms === 'number' && d.seen_ms >= 0 ? d.seen_ms : 0,
          ...(at !== undefined && typeof d.replaced?.by === 'string' ? { replaced: { at, by: d.replaced.by } } : {}),
        };
      }
      return s;
    } catch {
      return { v: 1, down: {} };
    }
  }

  /** Written only when something changed: once a minute while a default relay is down, else never. */
  private save(s: State, always = false): void {
    const text = JSON.stringify(s);
    if (text === this.saved || (this.saved === '' && Object.keys(s.down).length === 0 && !always)) return;
    this.saved = text;
    writeAtomic(this.home.relayHealPath, text + '\n', 0o600);
  }
}

/** The healer for a listener, looking once a minute; undefined when the owner turned the site's check off. */
export function healRelays(home: Home, status: () => RelayStatus[], on: { event: (e: RelayHealEvent) => void; error: (err: Error) => void }, env: NodeJS.ProcessEnv = process.env): (() => void) | undefined {
  if ((env.RDV_UPDATE_CHECK ?? '').trim().toLowerCase() === 'off') return undefined;
  const healer = new RelayHealer(home, status);
  const timer = setInterval(() => {
    healer.check().then((e) => e && on.event(e), on.error);
  }, MINUTE);
  timer.unref?.();
  return () => clearInterval(timer);
}
