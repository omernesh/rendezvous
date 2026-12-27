// A wrong clock of this computer, seen from the time the relays send (NOTES 190).
import { beforeEach, describe, expect, it } from 'vitest';
import { clockSkew, forgetRelayDates, noteRelayDate } from '../src/index.js';

const H = 3_600_000;
const T = Date.parse('2026-12-27T12:00:00Z');
/** `host` answered at T with the time `skew` before ours. */
const url = (h: string) => `wss://${h}/`;
const see = (host: string, skew: number) => noteRelayDate(host, new Date(T - skew).toUTCString(), T, 1000);
beforeEach(forgetRelayDates);

describe('clockSkew', () => {
  it.each<[string, number[], number | undefined]>([
    ['an hour ahead', [H, H, H], H],
    ['an hour behind', [-H, -H], -H],
    ['four minutes are allowed', [240_000, 240_000], undefined],
    ['one relay says nothing', [H], undefined],
    ['one relay with a wrong clock', [0, H, 0], undefined],
    ['the same beside a right diagnosis', [H, H, 0], H],
    ['two that agree of four are no majority', [H, H, 0, 0], undefined],
    ['nobody agrees', [H, 2 * H, 3 * H], undefined],
  ])('%s', (_what, skews, want) => {
    skews.forEach((s, i) => see(`r${i}`, s));
    expect(clockSkew(skews.map((_s, i) => url(`r${i}`)), T, 1000)).toBe(want);
  });

  it('says nothing after the clock was set or the computer slept, until a relay is asked again', () => {
    see('a', H);
    see('b', H);
    expect(clockSkew(['a', 'b'].map(url), T + 90_000, 91_000)).toBe(H);
    expect(clockSkew(['a', 'b'].map(url), T + 90_000 - H, 91_000)).toBeUndefined(); // set right
    expect(clockSkew(['a', 'b'].map(url), T + 8 * H, 91_000)).toBeUndefined(); // slept
  });

  it('asks only our own relays: those a contact names have no say, however many', () => {
    see('own1', 0);
    see('own2', 0);
    for (const h of ['x', 'y', 'z']) see(h, H);
    expect(clockSkew(['own1', 'own2'].map(url), T, 1000)).toBeUndefined();
    expect(clockSkew(['own1', 'x', 'y'].map(url), T, 1000)).toBe(H); // the same answers, were they ours
  });

  it('a crowd of other relays does not push ours out', () => {
    see('own1', H);
    see('own2', H);
    for (let i = 0; i < 100; i++) see(`other${i}`, 0);
    expect(clockSkew(['own1', 'own2'].map(url), T, 1000)).toBe(H);
  });

  it('takes no nonsense', () => {
    for (const d of [undefined, '', 'soon', 5, ['x']]) for (const h of ['a', 'b']) noteRelayDate(h, d, T, 1000);
    expect(clockSkew(['a', 'b'].map(url), T, 1000)).toBeUndefined();
  });
});
