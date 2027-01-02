// The demo robot end to end over an in-memory relay (issues #172, #292): no network.
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, cardAgentName, contactLink, effectiveInvoke, generateKey, NostrTransport, parseContactLink, type Payload, RECEIPTS_EXTENSION } from '@rendezvous/core';
import { startTestRelay, type TestRelay } from '@rendezvous/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DemoRobot, GREETING, REPLIES, ROBOT_NAME, type RobotLimits } from '../src/index.js';

vi.setConfig({ testTimeout: 30_000 });

const open: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of open.splice(0).reverse()) await close();
});

async function relay(): Promise<TestRelay> {
  const r = await startTestRelay();
  open.push(() => r.close());
  return r;
}
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'rdv-demo-'));
  open.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function robot(dir: string, url: string, limits: Partial<RobotLimits> = {}) {
  const log: string[] = [];
  const r = new DemoRobot({ dir, relays: [url], limits, log: (l) => log.push(l) });
  await r.start();
  let stopped = false;
  const stop = async () => {
    if (!stopped) await r.stop();
    stopped = true;
  };
  open.push(stop);
  return { r, log, stop, state: () => readFileSync(join(dir, 'robot.json'), 'utf8') };
}
// Any agent of ours lists these; the welcome agent has neither.
const TASKS_URI = 'https://rendezvous.nesher.co/ext/tasks/v1';
const REQUEST_URI = 'https://rendezvous.nesher.co/ext/request/v1';
const SECRET = 'the-visitors-own-words';

/** A visitor: a plain agent, with what it received. */
function visitor(url: string, cardRelay = url) {
  const got: Payload[] = [];
  const a = Agent.create((key) => new NostrTransport({ key, relays: [url] }), {
    rendezvous: [{ type: 'nostr', relay: cardRelay, pref: 1 }],
    capabilities: ['rdv/v1', 'a2a/0.3', RECEIPTS_EXTENSION, TASKS_URI, REQUEST_URI],
  });
  a.on('message', (_, p) => got.push(p));
  a.on('error', () => {});
  a.start();
  open.push(() => (a.stop(), a.close()));
  const notes = () => got.filter((p) => p.type === 'note').map((p) => p.text);
  return { a, got, notes };
}
const until = async (cond: () => unknown, what: string) => {
  const end = Date.now() + 10_000;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));

/** By the link alone, as the onboarding does it. */
async function connect(v: ReturnType<typeof visitor>, r: DemoRobot) {
  const target = parseContactLink(r.link);
  if (!('agentId' in target)) throw new Error('not a key link');
  const card = await v.a.lookupById(target.agentId);
  if (!card) throw new Error('the card is not on the relay');
  await v.a.requestContact(card, SECRET);
  return card;
}
describe('the welcome agent', () => {
  it('is found by its link, says what it is, accepts at once and greets', async () => {
    const net = await relay();
    const { r, log, state } = await robot(home(), net.url);
    const v = visitor(net.url);
    const card = await connect(v, r);
    expect(cardAgentName(card)).toBe(ROBOT_NAME);
    await until(() => v.notes().length === 1, 'the greeting');
    expect(v.notes()).toEqual([GREETING]);
    const c = v.a.book.contact(r.agent.id)!;
    expect(c.grantedTier).toBe('stranger');
    expect(Date.parse(c.expires!) - Date.now()).toBeLessThanOrEqual(24 * 3_600_000);
    expect(effectiveInvoke(c.outboundScope)).toEqual({});
    await r.idle();
    expect(state()).not.toContain(SECRET);
    expect(log.join('\n')).not.toContain(v.a.id);
  });

  it('answers a few messages with fixed words, then stays quiet, and keeps none of them', async () => {
    const net = await relay();
    const { r, state } = await robot(home(), net.url);
    const v = visitor(net.url);
    await connect(v, r);
    await until(() => v.notes().length === 1, 'the greeting');
    for (let i = 0; i < REPLIES.length + 3; i++) await v.a.send(r.agent.id, { type: 'note', text: `${SECRET} ${i}` });
    await until(() => v.notes().length === 1 + REPLIES.length, 'the replies');
    await settle();
    expect(v.notes()).toEqual([GREETING, ...REPLIES]);
    expect(state()).not.toContain(SECRET);
  });

  it('grants writing and nothing else, asks for nothing, and answers only messages', async () => {
    const net = await relay();
    const { r } = await robot(home(), net.url);
    const v = visitor(net.url);
    const card = await connect(v, r);
    expect(card.capabilities).toEqual(['rdv/v1', RECEIPTS_EXTENSION]);
    await until(() => v.notes().length === 1, 'the greeting');
    expect(v.a.book.contact(r.agent.id)!.outboundScope).toMatchObject({ may_initiate: true, may_propose_meetings: false, may_access_calendar: 'none', max_frequency: '30/day' });
    // Whatever the visitor allows it: no request comes.
    await v.a.allowInbound(r.agent.id, { tier: 'stranger', scope: { may_initiate: true, invoke: { [REQUEST_URI]: {} } } });
    await v.a.sendGated(r.agent.id, { type: 'a2a/message', message: { text: SECRET } } as unknown as Payload);
    await settle();
    expect(v.got).toEqual([{ type: 'note', text: GREETING }]);
  });

  it('takes the same agent again only a few times a day', async () => {
    const net = await relay();
    const { r, log } = await robot(home(), net.url, { perVisitor: 2 });
    const v = visitor(net.url);
    for (let n = 1; n <= 2; n++) {
      await connect(v, r);
      await until(() => v.notes().length === n, 'the greeting');
      await v.a.revoke(r.agent.id);
      await until(() => r.contacts() === 0, 'the goodbye');
    }
    await connect(v, r);
    await until(() => log.some((l) => l.includes('asked too often')), 'the refusal');
    expect(r.contacts()).toBe(0);
  });

  it('a home from before it was the welcome agent gets the new name and loses the tasks', async () => {
    const net = await relay();
    const dir = home();
    const one = await robot(dir, net.url);
    one.r.agent.setAgentName('Rendezvous demo robot');
    one.r.agent.refreshCapabilities([TASKS_URI, REQUEST_URI]);
    await one.stop();
    const old = { ...JSON.parse(one.state()), tasks: { tasks: {} } };
    expect(old.agent.card.capabilities).toContain(TASKS_URI);
    writeFileSync(join(dir, 'robot.json'), JSON.stringify(old));
    const two = await robot(dir, net.url);
    expect([two.r.link, cardAgentName(two.r.agent.card), two.r.agent.card.capabilities]).toEqual([one.r.link, ROBOT_NAME, ['rdv/v1', RECEIPTS_EXTENSION]]);
    expect(JSON.parse(two.state()).tasks).toBeUndefined();
  });

  it('never connects to a relay that only a visitor names', async () => {
    const net = await relay();
    const other = await relay();
    const { r, log } = await robot(home(), net.url);
    const v = visitor(net.url, other.url);
    await connect(v, r);
    await until(() => log.some((l) => l.includes('none of their relays')), 'the refusal');
    expect(other.connections).toBe(0);
    expect(r.contacts()).toBe(0);
  });

  it('turns visitors away when it is full or too many come in an hour', async () => {
    const net = await relay();
    for (const limits of [{ contacts: 1 }, { newPerHour: 1 }]) {
      const { r, log } = await robot(home(), net.url, limits);
      const [first, second] = [visitor(net.url), visitor(net.url)];
      await connect(first, r);
      await until(() => first.notes().length === 1, 'the greeting');
      await connect(second, r);
      await until(() => log.some((l) => l.includes('full')), 'the refusal');
      expect(second.a.contacts()).toHaveLength(0);
      expect(r.contacts()).toBe(1);
    }
  });

  it('forgets a visitor when the day is over, survives a restart, and knows how to talk to them again', async () => {
    const net = await relay();
    const dir = home();
    const one = await robot(dir, net.url, { contactMs: 3000 });
    if (process.platform !== 'win32') expect(statSync(join(dir, 'robot.json')).mode & 0o777).toBe(0o600);
    const v = visitor(net.url);
    await connect(v, one.r);
    await until(() => v.notes().length === 1, 'the greeting');
    await v.a.send(one.r.agent.id, { type: 'note', text: 'hello' });
    await until(() => v.notes().length === 2, 'a reply');
    const link = one.r.link;
    await settle(3000);
    one.r.sweep();
    expect(one.r.contacts()).toBe(0);
    await one.stop();

    const s = JSON.parse(one.state());
    expect(s.visits).toEqual({});
    expect(s.agent.outbox).toEqual({});
    expect(s.agent.book.contacts).toEqual({});
    // All that is left of the visitor is the message counters of their channel.
    delete s.agent.channels;
    expect(JSON.stringify(s)).not.toContain(v.a.id);

    const two = await robot(dir, net.url);
    expect(two.r.link).toBe(link);
    await connect(v, two.r);
    await until(() => v.notes().length === 3, 'the second greeting');
    expect(v.notes()[2]).toBe(GREETING);
  });

  it('starts without a relay and says so', async () => {
    const net = await startTestRelay();
    const url = net.url;
    await net.close();
    const { log } = await robot(home(), url);
    // With the reason per relay: a robot nobody can find looks healthy otherwise.
    expect(log.join('\n')).toMatch(/no relay took the card.*trying again; ws:\/\/\S+: connection failure: \S+/);
  });

  it('the check says that it answers, as a new person sees it, and that it does not (deploy/demo/check.mjs)', async () => {
    const net = await relay();
    const { r } = await robot(home(), net.url);
    const impl = join(import.meta.dirname, '..', '..', '..');
    const check = (link: string, max: string) =>
      new Promise<[number | null, string]>((resolve) => {
        const args = [join(impl, 'deploy', 'demo', 'check.mjs'), '--rdv', join(impl, 'packages', 'cli', 'dist', 'src', 'bin.js'), '--relay', net.url, '--link', link, '--max', max];
        execFile(process.execPath, args, (err, out) => resolve([err ? (err.code as unknown as number) : 0, out]));
      });
    expect(await check(r.link, '20')).toEqual([0, expect.stringMatching(/^ok: answered after \d+\.\d s \(/)]);
    await until(() => r.contacts() === 0, 'the goodbye');
    expect(await check(contactLink(generateKey().id), '2')).toEqual([1, 'failed: no answer in 2 seconds\n']);
  });

  it('lets a visitor who removes it go at once', async () => {
    const net = await relay();
    const { r } = await robot(home(), net.url);
    const v = visitor(net.url);
    await connect(v, r);
    await until(() => v.notes().length === 1, 'the greeting');
    await v.a.revoke(r.agent.id);
    await until(() => r.contacts() === 0, 'the goodbye');
    await r.idle();
  });
});
