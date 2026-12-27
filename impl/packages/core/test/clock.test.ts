// A wrong clock of this computer, seen from the time the relays send (NOTES 190).
import { beforeEach, describe, expect, it } from 'vitest';
import { clockSkew, forgetRelayDates, noteRelayDate } from '../src/index.js';

const H = 3_600_000;
const T = Date.parse('2026-12-27T12:00:00Z');
/** `host` answered at T with the time `skew` before ours. */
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
    expect(clockSkew(T, 1000)).toBe(want);
  });

  it('says nothing after the clock was set or the computer slept, until a relay is asked again', () => {
    see('a', H);
    see('b', H);
    expect(clockSkew(T + 90_000, 91_000)).toBe(H);
    expect(clockSkew(T + 90_000 - H, 91_000)).toBeUndefined(); // set right
    expect(clockSkew(T + 8 * H, 91_000)).toBeUndefined(); // slept
  });

  it('takes no nonsense', () => {
    for (const d of [undefined, '', 'soon', 5, ['x']]) for (const h of ['a', 'b']) noteRelayDate(h, d, T, 1000);
    expect(clockSkew(T, 1000)).toBeUndefined();
  });
});
