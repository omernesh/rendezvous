// Windows answers EPERM while another process is just deleting the lock file (NOTES 157).
import { mkdtempSync, openSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appendEvents, readEvents } from '../src/events.js';
import { acquireLock, breakStale, LockTimeoutError, tryLongLock } from '../src/fsutil.js';
import { Home } from '../src/home.js';

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, openSync: vi.fn(fs.openSync) };
});

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rdv-lock-'));
  path = join(dir, 'lock');
});
afterEach(() => {
  vi.mocked(openSync).mockReset();
  rmSync(dir, { recursive: true, force: true });
});

/** The next `times` exclusive creates fail as on Windows. */
async function eperm(times: number) {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
  let left = times;
  vi.mocked(openSync).mockImplementation((p, flags, mode) => {
    if (flags === 'wx' && left-- > 0) throw Object.assign(new Error(`EPERM: operation not permitted, open '${String(p)}'`), { code: 'EPERM' });
    return fs.openSync(p, flags, mode);
  });
}

it('tries again and gets the lock', async () => {
  await eperm(3);
  const release = await acquireLock(path);
  expect(readdirSync(dir)).toEqual(['lock']);
  release();
  await eperm(3);
  const long = tryLongLock(path, 'rdv listen');
  expect(long.owner).toBeUndefined();
  long.release!();
  expect(readdirSync(dir)).toEqual([]);
});

it('an event reaches the log all the same', async () => {
  await eperm(1);
  const home = new Home(dir);
  await appendEvents(home, [{ event: 'message', from: 'rdv1:x' }]);
  expect(readEvents(home).map((e) => e.obj.event)).toEqual(['message']);
});

it('leaves a stale lock to the one that is breaking it', async () => {
  writeFileSync(path, 'old');
  await eperm(1);
  expect(() => breakStale(path, 'old')).not.toThrow();
  expect(readdirSync(dir)).toEqual(['lock']);
  breakStale(path, 'old');
  expect(readdirSync(dir)).toEqual([]);
});

it('a folder that refuses for good says so, after the time limit; a held lock says who holds it', async () => {
  await eperm(1e9);
  await expect(acquireLock(path, { timeoutMs: 100 })).rejects.toThrow('EPERM');
  expect(() => tryLongLock(path, 'rdv listen')).toThrow('EPERM');
  writeFileSync(path, JSON.stringify({ pid: process.pid, host: 'elsewhere', since: 'now' }));
  await expect(acquireLock(path, { timeoutMs: 100 })).rejects.toThrow(LockTimeoutError);
});
