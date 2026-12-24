// The owner's PIN for an approval page: salted scrypt (it is short) and a
// backoff that survives a restart. rdv-gateway keeps it in gateway.json, the
// page on this computer in approval-page.json; both check it here.
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';

export const PIN_MIN = 6;
export const PIN_MAX = 128;
/** Failures before the backoff starts, and the longest wait. */
export const PIN_FREE_TRIES = 5;
export const PIN_MAX_LOCK_MS = 60 * 60_000;
/** Failed attempts are forgotten after this long without one. */
export const PIN_FORGET_MS = 24 * 60 * 60_000;

const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export interface PinData {
  owner?: { salt: string; hash: string; created: string };
  lockout: { failures: number; until?: number; last?: number };
}

/** The file it lives in: `read` as it is now, never a cached copy, and `update` as one read-change-write under a lock. */
export interface PinFile {
  read(): PinData;
  update<T>(fn: (d: PinData) => T): Promise<T>;
}

export class StoreError extends Error {}
/** The PIN in place is not the one the caller checked (a change landed in between). */
export class PinChangedError extends StoreError {}

/** Why a new PIN is refused (too short or long, one repeated character, a run of digits), if it is. */
export function pinRuleError(pin: string): string | undefined {
  if (pin.length < PIN_MIN || pin.length > PIN_MAX) return `the PIN must be ${PIN_MIN} to ${PIN_MAX} characters`;
  if (/^(.)\1*$/.test(pin) || '0123456789012345678901234567890'.includes(pin) || '9876543210987654321098765432109'.includes(pin)) {
    return 'pick a PIN that is not one repeated character or a run of digits';
  }
  return undefined;
}

/** `pinSetAt` is the PIN's `created` the check actually ran against: an effect it authorizes must still find that PIN in place. */
export type PinCheck = { ok: true; pinSetAt: string } | { ok: false; lockedFor?: number; noPin?: boolean };

export class OwnerPin {
  /** One PIN check at a time, so parallel guesses can't all run before the first failure counts. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly file: PinFile,
    /** Separates this PIN's hash from every other use of scrypt. */
    private readonly domain: string,
  ) {}

  private scrypt(pin: string, salt: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) =>
      scryptCb(Buffer.from(`${this.domain}\u0000${pin.normalize('NFC')}`, 'utf8'), salt, 32, SCRYPT, (err, key) => (err ? reject(err) : resolve(key))),
    );
  }

  /** `onlyIfSetAt`: replace the PIN only while it is still the one that was checked, `null` only while there is none (else StoreError, nothing written). */
  async set(pin: string, onlyIfSetAt?: string | null): Promise<void> {
    const why = pinRuleError(pin);
    if (why) throw new StoreError(why);
    const salt = randomBytes(16);
    const hash = await this.scrypt(pin, salt);
    await this.file.update((d) => {
      if (onlyIfSetAt !== undefined && (d.owner?.created ?? null) !== onlyIfSetAt) throw new PinChangedError('the PIN changed meanwhile; nothing changed');
      // Only ever grows, even when the clock steps back: a session compares this value to know the PIN changed.
      const parsed = d.owner ? Date.parse(d.owner.created) : Number.NaN;
      const prev = Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY; // a hand-edited value never blocks a change
      const created = new Date(Math.max(Date.now(), prev + 1)).toISOString();
      d.owner = { salt: salt.toString('base64'), hash: hash.toString('base64'), created };
      d.lockout = { failures: 0 };
    });
  }

  /**
   * Check the owner's PIN: an exponential backoff, never a permanent lock.
   * After `freeTries` failures (default PIN_FREE_TRIES; more when the gateway
   * also counts per client) each further miss waits one minute, doubling up
   * to an hour; during a wait even the right PIN is refused, and the wait
   * survives a restart. Failures are forgotten after PIN_FORGET_MS without
   * one.
   */
  check(pin: string, now: number, freeTries = PIN_FREE_TRIES): Promise<PinCheck> {
    const run = this.chain.then(() => this.checkNow(pin, now, freeTries));
    this.chain = run.catch(() => {});
    return run;
  }

  private async checkNow(pin: string, now: number, freeTries: number): Promise<PinCheck> {
    const d = this.file.read();
    const owner = d.owner;
    if (!owner) return { ok: false, noPin: true };
    if (d.lockout.until && d.lockout.until > now) return { ok: false, lockedFor: d.lockout.until - now };
    const hash = await this.scrypt(pin.slice(0, PIN_MAX), Buffer.from(owner.salt, 'base64'));
    const want = Buffer.from(owner.hash, 'base64');
    if (hash.length === want.length && timingSafeEqual(hash, want)) {
      if (d.lockout.failures || d.lockout.until) await this.file.update((x) => void (x.lockout = { failures: 0 }));
      return { ok: true, pinSetAt: owner.created };
    }
    const lockout = await this.file.update((x) => {
      if (x.lockout.last !== undefined && now - x.lockout.last > PIN_FORGET_MS) x.lockout = { failures: 0 };
      x.lockout.failures += 1;
      x.lockout.last = now;
      const over = x.lockout.failures - freeTries;
      if (over >= 0) x.lockout.until = now + Math.min(PIN_MAX_LOCK_MS, 60_000 * 2 ** over);
      return x.lockout;
    });
    return { ok: false, lockedFor: lockout.until && lockout.until > now ? lockout.until - now : undefined };
  }
}
