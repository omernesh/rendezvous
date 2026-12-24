// The hosts build an agent per item: their clock must wake it while a "gone"
// notice waits, and it must hear whether a relay is connected (NOTES 149).
import { nextGoneDue, type Transport } from '@rendezvous/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeliveryClock } from '../src/delivery.js';
import type { Home } from '../src/home.js';
import { FeedTransport } from '../src/listen.js';

beforeEach(() => void vi.useFakeTimers({ now: Date.parse('2026-12-01T10:00:00Z') }));
afterEach(() => {
  vi.useRealTimers();
});

const channel = (inGone: object) => ({ outSeq: 0, outPrev: null, inSeq: 1, inPrev: null, inGone }) as never;

describe('the clock of a waiting "gone" notice', () => {
  it('runs an item every 20 seconds, and none once the wait is over or the notice did not fit', () => {
    const at = new Date().toISOString();
    expect(nextGoneDue({ p: channel({ to: 5, prev: 'x', left: 60_000, at }) })).toBe(Date.now() + 20_000);
    expect(nextGoneDue({ p: channel({ to: 5, prev: 'x', left: 60_000 }) })).toBe(Date.now() + 20_000); // not connected: look again
    expect(nextGoneDue({ p: channel({ to: 5, prev: 'x', left: 0 }) })).toBeNull();
    expect(nextGoneDue({ p: channel({ to: 5, prev: 'x', left: 60_000, bad: true }) })).toBeNull();
    expect(nextGoneDue(undefined)).toBeNull();

    const fired = vi.fn();
    const home = { readWaiting: () => ({}), readAgentState: () => ({ channels: { p: channel({ to: 5, prev: 'x', left: 60_000, at }) } }) };
    const clock = new DeliveryClock(home as unknown as Home, fired);
    clock.check();
    vi.advanceTimersByTime(19_000);
    expect(fired).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_500);
    expect(fired).toHaveBeenCalledTimes(1);
    clock.stop();
  });

  it("an item's agent hears whether a relay is connected", () => {
    let up = false;
    const feed = new FeedTransport({ connected: () => up } as unknown as Transport);
    expect(feed.connected()).toBe(false);
    up = true;
    expect(feed.connected()).toBe(true);
    expect(new FeedTransport({} as Transport).connected()).toBe(true);
  });
});
