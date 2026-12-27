// Tells the user when a listening relay is down (issue #87, NOTES 90).
//
// The transport records each listening relay's `down_since` (core nostr.ts).
// This monitor, run by the home's inbound consumer on a timer, turns that into
// three events, each one per transition:
//   relay-down       a relay has been unreachable for more than the threshold
//   relay-up         a relay we reported as down is back
//   relays-degraded  fewer than 2 listening relays are healthy; re-armed only
//                    after recovery
// The events carry our own relay URLs and timestamps only: never relay text.
import { clockSkew, NoRelayAcceptedError, proxyProblem, type RelayStatus } from '@rendezvous/core';

/** How long a relay must stay unreachable before the user is told. Default 10 minutes. */
export const RELAY_DOWN_AFTER_MS = 10 * 60_000;

/** `RDV_RELAY_DOWN_AFTER_MS` overrides the threshold (tests); anything that is not a positive number is ignored. */
export function relayDownAfterMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.RDV_RELAY_DOWN_AFTER_MS);
  return Number.isFinite(n) && n > 0 ? n : RELAY_DOWN_AFTER_MS;
}

/** How long every relay must be down before it is said: a short drop alarms nobody. */
export const NO_CONNECTION_AFTER_MS = 10_000;

/**
 * What to tell a person whose computer reaches no relay at all (NOTES 165): the relay-down events wait ten minutes, and
 * until then a new user sees an agent that looks ready and an invite nobody can answer. Ours only: never relay text.
 */
export function noConnectionText(
  relays: readonly string[] = [],
  opts: { /** They are the relays of an invite link, not the user's. */ invited?: boolean; /** Not all of them were tried just now. */ some?: boolean; /** Name the proxy (default). Not through a gateway: it is the owner's network. */ proxy?: boolean } = {},
): string {
  const start = opts.invited
    ? 'The relays named in the invite link could not be reached, so it was not accepted. '
    : opts.some
      ? 'No relay could be reached for this. '
      : 'None of your relays can be reached from this computer, so nothing leaves or arrives now. ';
  const p = proxyProblem();
  if (p) {
    const hosts = relays.map((r) => new URL(r).host).join(', ');
    return (
      `${start}The proxy ${opts.proxy === false ? '' : `${p.proxy} `}(HTTPS_PROXY) ${p.reason}. ` +
      `Ask whoever runs it to allow WebSocket connections to ${hosts || 'the relays'}, or, if this computer needs no proxy for them, put them in NO_PROXY.`
    );
  }
  return (
    `${start}Check the internet connection first. If other sites work, ${opts.invited ? 'those relays may be down for a while, or ' : ''}this network ${opts.invited ? 'may block' : 'probably blocks'} outgoing WebSocket connections (wss, port 443): ` +
    'try again later or on another network, such as a phone hotspot. If this network needs a proxy, set HTTPS_PROXY for the app that starts Rendezvous.'
  );
}

/** What to tell a person whose computer's clock is wrong (NOTES 190): messages and requests then go missing without a word. */
export function clockText(relays: readonly string[]): string | undefined {
  const skew = clockSkew(relays);
  if (skew === undefined) return undefined;
  const min = Math.round(Math.abs(skew) / 60_000);
  const h = Math.round(min / 60);
  const by = min < 90 && !(min >= 55 && min <= 65) ? `${min} minutes` : h < 48 ? `${h} hour${h === 1 ? '' : 's'}` : `${Math.round(h / 24)} days`;
  return (
    `The clock of this computer is about ${by} ${skew > 0 ? 'ahead' : 'behind'}. With a wrong clock, messages and contact requests are thrown away, here or at the other side, and nobody is told. ` +
    'Turn on the automatic time in the system settings, and check the date and the time zone there. After that, send again what got no answer.'
  );
}

/** Is every one of `relays` down, going by what the listening process reports? One it has not heard of yet is not. */
export function allDown(relays: readonly string[], status: readonly RelayStatus[]): boolean {
  return relays.length > 0 && relays.every((url) => typeof status.find((r) => r.url === url)?.down_since === 'string');
}

/** The same, and for long enough to say it. `status` must come from a process that listens now: a mark left in relays.json says nothing. */
export function noConnection(relays: readonly string[], status: readonly RelayStatus[], now = Date.now()): boolean {
  return allDown(relays, status) && relays.every((url) => now - Date.parse(status.find((r) => r.url === url)!.down_since!) >= NO_CONNECTION_AFTER_MS);
}

/** The text when a publish failed because no relay could be connected to; undefined when one was only slow or refused, or was not asked (cooling down) and no proxy explains it. */
export function connectFailure(err: unknown, opts: { proxy?: boolean } = {}): string | undefined {
  if (!(err instanceof NoRelayAcceptedError)) return undefined;
  const { rejected, skipped } = err.report;
  if (!rejected.length || !rejected.every((r) => r.kind === 'connection') || (skipped.length && !proxyProblem())) return undefined;
  return noConnectionText([...rejected.map((r) => r.url), ...skipped], { ...opts, invited: err.invited, some: skipped.length > 0 });
}

export type RelayWatchEvent =
  | { event: 'relay-down'; relay: string; down_since: string; threshold_ms: number; healthy: number; total: number }
  | { event: 'relay-up'; relay: string; down_since: string | null; healthy: number; total: number }
  | { event: 'relays-degraded'; healthy: number; total: number };

export class RelayLinkMonitor {
  /** Relays reported as down: the `down_since` we told the user about. */
  private readonly told = new Map<string, string>();
  private degraded = false;

  constructor(
    private readonly status: () => RelayStatus[],
    readonly thresholdMs: number = relayDownAfterMs(),
    private readonly now: () => number = Date.now,
  ) {}

  /** Poll interval that notices a threshold crossing promptly without spinning. */
  get pollMs(): number {
    return Math.min(5000, Math.max(25, Math.floor(this.thresholdMs / 4)));
  }

  /** Compare the transport's listening state with what was reported; returns the new events, in order. */
  check(): RelayWatchEvent[] {
    // Relays this process does not listen on (down_since absent) are not ours to judge.
    const links = this.status().filter((r) => r.down_since !== undefined);
    const total = links.length;
    const out: RelayWatchEvent[] = [];
    const urls = new Set(links.map((r) => r.url));
    for (const u of [...this.told.keys()]) if (!urls.has(u)) this.told.delete(u); // removed from the config
    const healthy = () => total - this.told.size;
    let newlyDown = false;
    for (const r of links) {
      const since = r.down_since;
      if (typeof since === 'string') {
        const age = this.now() - (Date.parse(since) || this.now());
        if (!this.told.has(r.url) && age >= this.thresholdMs) {
          this.told.set(r.url, since);
          newlyDown = true;
          out.push({ event: 'relay-down', relay: r.url, down_since: since, threshold_ms: this.thresholdMs, healthy: healthy(), total });
        }
      } else if (this.told.has(r.url)) {
        const was = this.told.get(r.url) ?? null;
        this.told.delete(r.url);
        out.push({ event: 'relay-up', relay: r.url, down_since: was, healthy: healthy(), total });
      }
    }
    if (this.told.size === 0 || healthy() >= 2) this.degraded = false;
    if (newlyDown && !this.degraded && healthy() < 2) {
      this.degraded = true;
      out.push({ event: 'relays-degraded', healthy: healthy(), total });
    }
    return out;
  }
}

/** The line for a terminal (`rdv listen`) and the MCP server's log. Ours only. */
export function relayWatchText(e: RelayWatchEvent): string {
  switch (e.event) {
    case 'relay-down':
      return `relay ${e.relay} has been unreachable since ${e.down_since} (${e.healthy} of ${e.total} listening relays healthy)`;
    case 'relay-up':
      return `relay ${e.relay} is reachable again (${e.healthy} of ${e.total} listening relays healthy)`;
    case 'relays-degraded':
      return `only ${e.healthy} of ${e.total} listening relays are healthy; add another with "rdv relays add <wss://...>"`;
  }
}
