// Is there a newer Rendezvous? (NOTES 121)
//
// Asks the project's site for one small file, at most once a day per agent (home folder), and says so in rdv_status and
// rdv_inbox, and once for each version in the news line (NOTES 190). It only tells: nothing is ever downloaded or installed. The only thing taken from the answer is a strict
// x.y.z version number, so whoever controls that file can cause a wrong "there is an update", never put words in front of
// the assistant. The request carries nothing about the agent. RDV_UPDATE_CHECK=off turns it off.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isNewer, isRelease, writeAtomic } from '@rendezvous/cli/lib';
import { VERSION } from '@rendezvous/core';

export const VERSION_URL = 'https://rendezvous.nesher.co/version.json';
const EVERY_MS = 24 * 60 * 60_000;
const MAX_BYTES = 1024;

/** How this server was installed, which decides how it is updated. */
export type InstallKind = 'plugin' | 'full' | 'gateway' | 'extension' | 'npm' | 'npx';

export interface UpdateCheckOptions {
  kind: InstallKind;
  /** TEST ONLY: replace the network, the clock and this version. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  current?: string;
  /** Called once for each newer version. */
  onNew?: (latest: string) => Promise<void>;
}

export { isNewer };

// Both: the first alone fetches the new list and leaves the installed plugin on its old version (NOTES 167).
const PLUGIN_UPDATE = 'first "claude plugin marketplace update rendezvous", then "claude plugin update rendezvous@rendezvous"';

const HOW: Record<InstallKind, string | ((latest: string) => string)> = {
  plugin:
    `With the Claude Code plugin they run in their own terminal: ${PLUGIN_UPDATE}; then they restart Claude Code. ` +
    'In Codex they run: codex plugin marketplace upgrade rendezvous, then codex plugin add rendezvous@rendezvous, and restart it. ' +
    'In Cursor they update the plugin under Customize. In Gemini CLI they run in their own terminal: gemini extensions update rendezvous, then restart it.',
  full:
    'They run the installer again in their own terminal (the one-line command at https://rendezvous.nesher.co/#install), then restart this app. ' +
    `With the Claude Code plugin they also run: ${PLUGIN_UPDATE}.`,
  extension: 'They download the new extension from https://rendezvous.nesher.co/#install and open it, as they did the first time, then restart this app.',
  npm: 'They run in their own terminal: npm install -g rdv-mcp@latest, then restart this app.',
  npx: (latest) =>
    `They run in their own terminal, with the name of this app as "npx -y -p rdv-mcp@${latest} rdv connect" lists it: npx -y -p rdv-mcp@${latest} rdv connect <app>, then restart this app. ` +
    "It changes only the version in the app's settings. If the app is not in that list, they change the version after rdv-mcp@ in its MCP settings themselves.",
  gateway: 'On the machine that runs their gateway they run: ./gw update (in the gateway folder).',
};

export interface UpdateNotice {
  current: string;
  latest: string;
  note: string;
}

export class UpdateCheck {
  /** The last check for this home, by any server on it. */
  private readonly file: string;

  constructor(
    private readonly home: { dir: string; initialized(): boolean },
    private readonly o: UpdateCheckOptions,
  ) {
    this.file = join(home.dir, 'update-check.json');
  }

  /** The notice to show, if any. Starts a check when one is due, and never waits for it. */
  notice(): UpdateNotice | undefined {
    void this.check();
    const current = this.o.current ?? VERSION;
    const { latest } = this.read();
    if (!latest || !isNewer(latest, current)) return undefined;
    const how = HOW[this.o.kind];
    return {
      current,
      latest,
      note: `A newer Rendezvous is out. Tell your user once, in one line, when it does not interrupt them. ${typeof how === 'string' ? how : how(latest)} Only they update it: never run an update yourself. Their agent and contacts are kept.`,
    };
  }

  /** One check, if none ran for this home in the last day. Never throws, and a check that failed counts: no answer is no news. */
  async check(): Promise<void> {
    try {
      if (!this.home.initialized()) return; // no agent, no folder to keep the time in
      const now = (this.o.now ?? Date.now)();
      const last = this.read();
      if (last.checked_at !== undefined && now >= last.checked_at && now - last.checked_at < EVERY_MS) return;
      // Written before asking, so other servers on this home, and a site that hangs, cause no second request.
      this.write({ ...last, checked_at: now });
      const latest = await this.ask();
      if (latest === undefined) return;
      const news = latest !== last.told && isNewer(latest, this.o.current ?? VERSION);
      this.write({ checked_at: now, latest, ...(news ? { told: latest } : last.told !== undefined ? { told: last.told } : {}) });
      if (news) await this.o.onNew?.(latest);
    } catch {
      // offline, a bad answer, a read-only folder: nothing to say
    }
  }

  private read(): { checked_at?: number; latest?: string; told?: string } {
    try {
      const v = JSON.parse(readFileSync(this.file, 'utf8')) as { checked_at?: unknown; latest?: unknown; told?: unknown };
      return {
        ...(typeof v.checked_at === 'number' ? { checked_at: v.checked_at } : {}),
        ...(typeof v.latest === 'string' && isRelease(v.latest) ? { latest: v.latest } : {}),
        ...(typeof v.told === 'string' && isRelease(v.told) ? { told: v.told } : {}),
      };
    } catch {
      return {};
    }
  }

  private write(v: { checked_at: number; latest?: string; told?: string }): void {
    writeAtomic(this.file, JSON.stringify(v) + '\n', 0o600);
  }

  private async ask(): Promise<string | undefined> {
    const get = this.o.fetch ?? fetch;
    const res = await get(VERSION_URL, { redirect: 'error', credentials: 'omit', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
    if (!res.ok || !res.body) return undefined;
    let text = '';
    const decoder = new TextDecoder();
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      text += decoder.decode(chunk, { stream: true });
      if (text.length > MAX_BYTES) return undefined;
    }
    const v = (JSON.parse(text) as { version?: unknown } | null)?.version;
    return typeof v === 'string' && isRelease(v) ? v : undefined;
  }
}

/** The check for a real server, from its environment: undefined when the owner turned it off. */
export function updateCheckFromEnv(env: NodeJS.ProcessEnv, kind: InstallKind): UpdateCheckOptions | undefined {
  return (env.RDV_UPDATE_CHECK ?? '').trim().toLowerCase() === 'off' ? undefined : { kind };
}
