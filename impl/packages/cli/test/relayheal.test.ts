// Relays that replace themselves (NOTES 160): when, which, and what is written. The clock, the list and the relays' state are given.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_RELAYS, relaysOf, type RelayStatus } from '@rendezvous/core';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rdv } from '../scenarios/harness.js';
import { changeRelays, initHome } from '../src/commands.js';
import { Home } from '../src/home.js';
import { newsLine } from '../src/news.js';
import { parseRelayList, relayAnswers, RelayHealer, type RelayHealEvent, relayHealText } from '../src/relayheal.js';
import { autoRelaysOf } from '../src/transport.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

let dir: string;
let home: Home;
let relays: TestRelay[];
let urls: string[];
let now: number;
let down: Set<string>;
let listed: string[];
let asked: number;
let dead: Set<string>;

/** Alex with four "default" relays (0 to 3) and spares (4, 5) on the list, all in memory. */
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'rdv-heal-'));
  home = new Home(join(dir, 'alex'));
  relays = [];
  for (let i = 0; i < 6; i++) relays.push(await startTestRelay());
  urls = relays.map((r) => r.url);
  await initHome(home, { profile: 'default', emails: ['alex@example.com'], relays: urls.slice(0, 4), publicPointer: true });
  home.writeConfig({ ...home.readConfig(), auto_relays: urls.slice(0, 4) });
  now = Date.parse('2027-01-01T00:00:00Z');
  down = new Set();
  listed = [...urls];
  asked = 0;
  dead = new Set();
});
afterEach(async () => {
  for (const r of relays) await r.close();
  rmSync(dir, { recursive: true, force: true });
});

const status = (): RelayStatus[] =>
  home.readConfig().relays.map((url) => ({ url, last_ok: null, last_error: null, down_since: down.has(url) ? new Date(now).toISOString() : null }) as RelayStatus);
const healer = () =>
  new RelayHealer(home, status, {
    now: () => now,
    list: async () => (asked++, listed),
    answers: async (r) => !dead.has(r),
  });
/** Look every `step` for `ms`, and give what happened. */
async function run(h: RelayHealer, ms: number, step = MIN): Promise<RelayHealEvent[]> {
  const out: RelayHealEvent[] = [];
  for (const end = now + ms; now < end; ) {
    now += step;
    const e = await h.check();
    if (e) out.push(e);
  }
  return out;
}
const config = () => home.readConfig();
const onCard = () => relaysOf(home.readAgentState().card);

describe('a default relay that stays down', () => {
  it('is replaced after a day, stays on the card for a week, then goes', async () => {
    const h = healer();
    await run(h, 2 * MIN);
    down.add(urls[1]);
    expect(await run(h, DAY - 2 * MIN)).toEqual([]);
    expect(asked).toBe(0); // the site is asked only when it matters
    const [e, ...more] = await run(h, 10 * MIN);
    expect(more).toEqual([]);
    expect(e).toMatchObject({ event: 'relay-replaced', relay: urls[4], replaces: urls[1] });
    expect(relayHealText(e)).toContain(`now also uses ${urls[4]}`);
    expect(config().relays).toEqual(urls.slice(0, 5));
    expect(autoRelaysOf(config())).toEqual(urls.slice(0, 5));
    expect(config().mirror_relays).toBeUndefined(); // the owner changed nothing
    expect(onCard()).toEqual(urls.slice(0, 5));
    expect(relays[4].events.some((x) => x.tags.some((t) => t[1]?.startsWith('rdv1/card:')))).toBe(true);

    expect(await run(h, 7 * DAY - 20 * MIN, 10 * MIN)).toEqual([]);
    expect(await run(h, HOUR)).toMatchObject([{ event: 'relay-dropped', relay: urls[1] }]);
    expect(config().relays).toEqual([urls[0], urls[2], urls[3], urls[4]]);
    expect(onCard()).toEqual(config().relays);
    expect(await run(h, 3 * DAY, 10 * MIN)).toEqual([]);
    expect(asked).toBe(1);
  }, 60_000);

  it('comes back within the week: it stays, and so does the other one', async () => {
    const h = healer();
    down.add(urls[1]);
    expect(await run(h, DAY + HOUR)).toHaveLength(1);
    await run(h, 2 * DAY, 10 * MIN);
    down.clear();
    expect(await run(h, 9 * DAY, 10 * MIN)).toEqual([]);
    expect(config().relays).toEqual(urls.slice(0, 5));
    // Down again later: four others work, so nothing is added; it leaves after its week.
    down.add(urls[1]);
    expect(await run(h, 7 * DAY, 10 * MIN)).toEqual([]);
    expect(await run(h, 2 * DAY, 10 * MIN)).toMatchObject([{ event: 'relay-dropped', relay: urls[1] }]);
    expect(asked).toBe(1);
  }, 60_000);

  it('one change a day at most, also over a restart', async () => {
    down.add(urls[1]).add(urls[2]);
    const first = await run(healer(), DAY + HOUR);
    expect(first).toHaveLength(1);
    const h = healer(); // a new listener on the same home
    expect(await run(h, 22 * HOUR)).toEqual([]);
    expect(await run(h, 2 * HOUR)).toMatchObject([{ event: 'relay-replaced', relay: urls[5], replaces: urls[2] }]);
    expect(await run(h, 3 * DAY, 10 * MIN)).toEqual([]);
  }, 60_000);

  it('a listed relay that does not answer is passed over; none at all: asked again after an hour', async () => {
    down.add(urls[1]);
    dead.add(urls[4]).add(urls[5]);
    const h = healer();
    expect(await run(h, DAY + 3 * HOUR)).toEqual([]);
    expect(asked).toBeGreaterThanOrEqual(3);
    expect(asked).toBeLessThanOrEqual(4);
    dead.delete(urls[5]);
    expect(await run(h, HOUR + MIN)).toMatchObject([{ relay: urls[5] }]);
  }, 60_000);

  it('a card that no relay takes changes nothing, and is tried again', async () => {
    const h = healer();
    down.add(urls[1]);
    await run(h, DAY - HOUR);
    const before = [config().relays, onCard()];
    for (const r of relays) await r.close();
    await expect(run(h, 2 * HOUR)).rejects.toThrow(/could not publish/);
    expect([config().relays, onCard()]).toEqual(before);
    expect(JSON.parse(readFileSync(home.relayHealPath, 'utf8')).down[urls[1]].replaced).toBeUndefined();
  }, 60_000);
});

describe('what is not a dead relay', () => {
  it('everything down (the connection at home), or a computer that slept', async () => {
    const h = healer();
    for (const u of urls) down.add(u);
    expect(await run(h, 3 * DAY, 10 * MIN)).toEqual([]);
    // Back, but one takes a little longer: it was seen down while others worked for minutes only.
    down = new Set([urls[1]]);
    expect(await run(h, 30 * MIN)).toEqual([]);
    now += 5 * DAY; // asleep
    expect(await run(h, 10 * MIN)).toEqual([]);
    expect(asked).toBe(0);
  }, 60_000);

  it('one that came back while nobody listened starts from zero', async () => {
    down.add(urls[1]);
    await run(healer(), 23 * HOUR);
    down.clear();
    const h = healer();
    await run(h, 2 * MIN);
    down.add(urls[1]);
    expect(await run(h, 23 * HOUR)).toEqual([]);
  }, 60_000);
});

describe('the owner decides', () => {
  it('a relay they added is never replaced, one they removed never comes back', async () => {
    await changeRelays(home, { remove: urls[3] });
    await changeRelays(home, { add: urls[5] });
    expect(autoRelaysOf(config())).toEqual(urls.slice(0, 3));
    listed = [urls[3], urls[4]];
    down.add(urls[5]);
    expect(await run(healer(), 9 * DAY, 10 * MIN)).toEqual([]);
    down = new Set([urls[0]]);
    expect(await run(healer(), DAY + HOUR)).toMatchObject([{ relay: urls[4], replaces: urls[0] }]);
    // Added by hand again: theirs now.
    await changeRelays(home, { add: urls[3] });
    expect(config().avoid_relays).toEqual([]);
    expect(autoRelaysOf(config())).not.toContain(urls[3]);
  }, 60_000);

  it('an agent from before: only the full default set counts as defaults', async () => {
    const all = [...DEFAULT_RELAYS];
    expect(autoRelaysOf({ relays: [...all, 'wss://mine.example.com'] })).toEqual(all);
    expect(autoRelaysOf({ relays: all.slice(1) })).toEqual([]);
    expect(autoRelaysOf({ relays: all, auto_relays: [] })).toEqual([]);
    const plain = new Home(join(dir, 'plain'));
    expect((await initHome(plain, { profile: 'default' })).config.auto_relays).toEqual(all);
    // Named by the owner: theirs, also when they are exactly the defaults.
    const named = (await initHome(new Home(join(dir, 'named')), { profile: 'default', relays: all })).config;
    expect(named.auto_relays).toEqual([]);
    expect(autoRelaysOf(named)).toEqual([]);
    // Named by an installer as its defaults: these may be replaced.
    const made = new Home(join(dir, 'made'));
    await rdv(['init', '--relay', urls[0], '--relay', urls[1], '--default-relays'], made.dir);
    expect(made.readConfig().auto_relays).toEqual(urls.slice(0, 2));
  });
});

describe('the list', () => {
  it('only public hosts by name', () => {
    const bad = ['ws://a.example.com', 'wss://127.0.0.1', 'wss://[::1]', 'wss://localhost', 'wss://nas.local', 'wss://db.internal', 'wss://a.com:8080', 'wss://a.com/x', 'wss://u@a.com', 'wss://a.com ', 'wss://A.com', 'wss://2130706433', 'wss://10.0.0.1.', 7, null];
    expect(parseRelayList(JSON.stringify({ relays: [...bad, 'wss://a.com', 'wss://a.com', 'wss://b-1.relay.net'] }))).toEqual(['wss://a.com', 'wss://b-1.relay.net']);
    for (const t of ['', 'null', '[]', '{"relays":"wss://a.com"}', '<html>']) expect(parseRelayList(t)).toEqual([]);
  });

  it('the one on our site is valid and holds every default', () => {
    const text = readFileSync(new URL('../../../../site/relays.json', import.meta.url), 'utf8');
    const list = parseRelayList(text);
    expect(list).toEqual((JSON.parse(text) as { relays: string[] }).relays);
    for (const r of DEFAULT_RELAYS) expect(list).toContain(r);
    expect(list.length).toBeGreaterThan(DEFAULT_RELAYS.length);
  });

  it('asks a relay whether it answers', async () => {
    expect(await relayAnswers(urls[0])).toBe(true);
    await relays[0].close();
    expect(await relayAnswers(urls[0], 3000)).toBe(false);
  });
});

it('the news line says it without a relay\'s name; a broken state file is no state', async () => {
  expect(newsLine([{ n: 1, kind: 'relay' }])).toBe('Rendezvous: A relay your agent used has been down for a day, so it now uses another one. Your contacts are told; you need to do nothing.');
  writeFileSync(home.relayHealPath, '{"down": 3');
  await run(healer(), 5 * MIN);
  expect(existsSync(home.relayHealPath)).toBe(true);
});
