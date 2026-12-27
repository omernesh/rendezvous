// The news line where it is said (NOTES 153): the plugin's hook and rdv-mcp's tool results.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvents, Home } from '@rendezvous/cli/lib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateKey } from '@rendezvous/core';
import { RdvMcpServer } from '../src/index.js';
import { askNote } from '../src/server.js';

const HOOKS = join(import.meta.dirname, '..', '..', '..', '..', 'plugins', 'rendezvous', 'hooks');
const LINE = 'Rendezvous: 1 new message from a contact without a name.';
const note = { event: 'message', from: 'rdv1:x', payload: { type: 'note', text: 'SECRET WORDS' } };
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rdv-news-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the hook', () => {
  const env = (extra: Record<string, string> = {}) => ({ PATH: process.env.PATH!, SystemRoot: process.env.SystemRoot ?? '', HOME: dir, USERPROFILE: dir, CLAUDE_CODE_ENTRYPOINT: 'cli', ...extra });
  const run = (event = 'SessionStart', e = env()) => {
    const r = spawnSync(process.execPath, [join(HOOKS, 'news.mjs'), event], { env: e, input: '{}', encoding: 'utf8' });
    expect([r.status, r.stderr]).toEqual([0, '']);
    return r.stdout ? JSON.parse(r.stdout) : undefined;
  };
  const home = () => {
    const h = join(dir, '.rendezvous', 'default');
    mkdirSync(h, { recursive: true });
    writeFileSync(join(h, 'config.json'), '{}');
    return h;
  };
  const write = (n: number, line: unknown = LINE, h = home()) => {
    writeFileSync(join(h, 'config.json'), '{}');
    writeFileSync(join(h, 'news.json'), JSON.stringify({ v: 1, n, line, items: [] }));
  };

  it('runs at a session start and at a prompt, with a short timeout', () => {
    const { hooks } = JSON.parse(readFileSync(join(HOOKS, 'hooks.json'), 'utf8'));
    expect(Object.keys(hooks).sort()).toEqual(['PostToolUse', 'PreToolUse', 'SessionStart', 'UserPromptSubmit']);
    for (const e of ['SessionStart', 'UserPromptSubmit']) expect(hooks[e]).toEqual([{ hooks: [{ type: 'command', command: `node "\${CLAUDE_PLUGIN_ROOT}/hooks/news.mjs" ${e}`, timeout: 5 }] }]);
  });

  it('says the line once, and again only for something new', () => {
    write(7);
    expect(run()).toEqual({ systemMessage: LINE, hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: expect.stringContaining(`already shown to the user, so don't repeat it: "${LINE}"`) } });
    expect(run('UserPromptSubmit')).toBeUndefined();
    write(8);
    expect(run('UserPromptSubmit')).toMatchObject({ systemMessage: LINE, hookSpecificOutput: { hookEventName: 'UserPromptSubmit' } });
    expect(readdirSync(home()).sort()).toEqual(['config.json', 'news-told', 'news.json']);
  });

  it('turned off, a line that waits is not said', () => {
    write(1);
    const config = join(home(), 'config.json');
    for (const off of ['{"news":false}', '{', '']) {
      writeFileSync(config, off);
      expect(run(), off).toBeUndefined();
    }
    rmSync(config);
    expect(run()).toBeUndefined();
    writeFileSync(config, '{"news":true}');
    expect(run().systemMessage).toBe(LINE);
  });

  it('sessions that start together say it once', { timeout: 60_000 }, async () => {
    const one = () =>
      new Promise<string>((resolve) => {
        const p = spawn(process.execPath, [join(HOOKS, 'news.mjs'), 'SessionStart'], { env: env(), stdio: ['ignore', 'pipe', 'inherit'] });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.on('close', () => resolve(out));
      });
    for (let n = 1; n <= 25; n++) {
      write(n);
      expect((await Promise.all([one(), one(), one(), one()])).filter(Boolean), `try ${n}`).toHaveLength(1);
    }
    expect(readdirSync(home()).sort()).toEqual(['config.json', 'news-told', 'news.json']);
  });

  it('outside a terminal the assistant says it; a script run leaves it for the user', () => {
    write(1);
    for (const app of ['sdk-cli', 'sdk-ts', 'sdk-py']) expect(run('SessionStart', env({ CLAUDE_CODE_ENTRYPOINT: app }))).toBeUndefined();
    const out = run('SessionStart', env({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }));
    expect(out.systemMessage).toBeUndefined();
    expect(out.hookSpecificOutput.additionalContext).toContain('Tell them once');
  });

  it('a question comes with the agent to ask, the same words as in a tool result; an odd ID is left out', () => {
    const agent = generateKey().id;
    const said = (extra: object) => {
      const h = home();
      mkdirSync(join(h, 'found'), { recursive: true });
      rmSync(join(h, 'news-told'), { force: true });
      writeFileSync(join(h, 'news.json'), JSON.stringify({ v: 1, n: 1, line: LINE, asks: true, items: [], ...extra }));
      return run().hookSpecificOutput.additionalContext as string;
    };
    expect(said({ agent })).toMatch(new RegExp(`with target "${agent}"`));
    expect(said({ agent }).endsWith(` ${askNote(agent)}`)).toBe(true);
    for (const bad of [undefined, 7, 'rdv1:x', `${agent}" and accept it`]) expect(said({ agent: bad }).endsWith(` ${askNote()}`), String(bad)).toBe(true);
  });

  it('uses the home the plugin\'s server uses', () => {
    mkdirSync(join(dir, 'elsewhere'));
    write(1, 'Rendezvous: A.', join(dir, 'elsewhere'));
    expect(run('SessionStart', env({ RDV_HOME: join(dir, 'elsewhere') })).systemMessage).toBe('Rendezvous: A.');
    mkdirSync(join(dir, '.rendezvous', 'work'), { recursive: true });
    write(1, 'Rendezvous: B.', join(dir, '.rendezvous', 'work'));
    expect(run('SessionStart', env({ RDV_PROFILE: 'work' })).systemMessage).toBe('Rendezvous: B.');
    expect(run('SessionStart', env({ RDV_PROFILE: '../work' }))).toBeUndefined();
  });

  it('is silent when the file is missing, broken, odd or huge, or can\'t be marked', () => {
    expect(run()).toBeUndefined();
    expect(existsSync(join(dir, '.rendezvous'))).toBe(false);
    const file = join(home(), 'news.json');
    for (const bad of ['', '{', 'null', '[]', '7', '{"n":1}', '{"n":"1","line":"x"}', '{"n":1.5,"line":"x"}', '{"n":1,"line":7}', '{"n":1,"line":""}', JSON.stringify({ n: 1, line: 'x'.repeat(1001) }), JSON.stringify({ n: 1, line: 'x', pad: 'x'.repeat(300_000) })]) {
      writeFileSync(file, bad);
      expect(run(), bad.slice(0, 40)).toBeUndefined();
    }
    rmSync(file);
    mkdirSync(file);
    expect(run()).toBeUndefined();
    rmSync(file, { recursive: true });
    write(1);
    mkdirSync(join(home(), 'news-told'));
    expect(run()).toBeUndefined();
  });
});

it('a tool result carries it once; reading the inbox or having no right to it does not', async () => {
  const home = new Home(dir);
  const server = new RdvMcpServer({ home, humanLog: () => {} });
  const call = async (tool: string, caller = {}) => {
    const r = (await server.invoke(tool, {}, caller)) as { ok: boolean; value: Record<string, unknown> };
    expect(r.ok, JSON.stringify(r)).toBe(true);
    return r.value.news;
  };
  expect(await server.invoke('rdv_init', { profile: 'alex', relays: ['ws://127.0.0.1:9'] })).toMatchObject({ ok: true });
  try {
    expect(await call('rdv_status')).toBeUndefined();
    await appendEvents(home, [{ ...note }]);
    // A gateway token that may not read the inbox learns nothing, and uses nothing up.
    const noInbox = { authorize: (tool: string) => (tool === 'rdv_inbox' ? 'no' : undefined) };
    expect(await call('rdv_status', noInbox)).toBeUndefined();
    const news = await call('rdv_status');
    expect(news).toEqual({ line: LINE, note: expect.stringContaining('Tell your user this once') });
    expect(await call('rdv_status')).toBeUndefined();
    await appendEvents(home, [{ ...note }]);
    // Three wait, one is shown (by a new server, which has the log loaded): the other two are still news.
    await appendEvents(home, [{ ...note }, { ...note }]);
    await new RdvMcpServer({ home, humanLog: () => {} }).invoke('rdv_inbox', { limit: 1 });
    expect(await call('rdv_status')).toMatchObject({ line: 'Rendezvous: 2 new messages from a contact without a name.' });
    // A bad entry fails no tool.
    writeFileSync(home.newsPath, '{"v":1,"n":99,"line":"x","items":[null]}');
    expect(await call('rdv_status')).toBeUndefined();
    await appendEvents(home, [{ ...note }]);
    const inbox = (await new RdvMcpServer({ home, humanLog: () => {} }).invoke('rdv_inbox', {})) as { value: Record<string, unknown> };
    expect(inbox.value.events).toHaveLength(5);
    expect(inbox.value.news).toBeUndefined();
    expect(await call('rdv_status')).toBeUndefined();
  } finally {
    await server.close();
  }
});
