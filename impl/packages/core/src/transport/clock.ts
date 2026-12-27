// Is this computer's clock right? (NOTES 190) An envelope from more than five minutes in the future is dropped, and so is
// a request (SPEC §6.4): with a wrong clock nothing arrives and nobody is told why. A relay's answer when a connection
// opens has the time in it anyway, so nothing is asked and nothing is sent for this.
import { MAX_CLOCK_SKEW_MS } from '../envelope.js';

interface Seen {
  /** Our clock minus the relay's, when it answered. */
  skew: number;
  wall: number;
  /** A clock nobody can set: when it and the wall clock went different ways, the clock was set or the computer slept. */
  steady: number;
}
const seen = new Map<string, Seen>();
const HOSTS = 256;
/** Two relays "agree" within this. */
const AGREE_MS = 60_000;

/** The `Date` header of a relay's answer. */
export function noteRelayDate(host: string, date: unknown, wall = Date.now(), steady = performance.now()): void {
  const at = typeof date === 'string' ? Date.parse(date) : Number.NaN;
  if (!Number.isFinite(at)) return;
  seen.delete(host);
  seen.set(host, { skew: wall - at, wall, steady });
  if (seen.size > HOSTS) seen.delete(seen.keys().next().value!);
}

/**
 * How far this computer's clock is off by the owner's own `relays`: those a contact's card names are asked too, and have no
 * say here. In ms, positive: ahead; only when it is off by more than envelopes may be and more than
 * half of them, at least two, say the same. One relay with a wrong clock says nothing.
 */
export function clockSkew(relays: readonly string[], wall = Date.now(), steady = performance.now()): number | undefined {
  const now = [...new Set(relays.map((r) => new URL(r).host))].flatMap((h) => seen.get(h) ?? []).filter((s) => Math.abs(wall - s.wall - (steady - s.steady)) < AGREE_MS).map((s) => s.skew).sort((a, b) => a - b);
  if (now.length < 2) return undefined;
  const middle = now[Math.floor(now.length / 2)];
  const agree = now.filter((s) => Math.abs(s - middle) < AGREE_MS).length;
  return agree >= 2 && agree * 2 > now.length && Math.abs(middle) > MAX_CLOCK_SKEW_MS ? middle : undefined;
}

/** TEST ONLY. */
export const forgetRelayDates = (): void => seen.clear();
