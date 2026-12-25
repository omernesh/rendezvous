#!/usr/bin/env node
// One line about what arrived in Rendezvous since the user last heard:
// "Rendezvous: John accepted your invite. 1 new message from John."
// (impl/NOTES.md 153). Runs when a session starts and when the user writes.
//
// The agent's listener wrote the finished line (impl/packages/cli/src/news.ts):
// counts and the user's own names for their contacts, nothing another agent
// wrote. This only prints it, once, and notes that it did. It approves, sends
// and opens nothing, uses no network, and says nothing when anything is wrong.
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const MAX_BYTES = 256 * 1024;

function read(path) {
  const s = statSync(path);
  return s.isFile() && s.size <= MAX_BYTES ? readFileSync(path, 'utf8') : '';
}

/** What to print for this hook event, or undefined. */
export function news(event, env = process.env) {
  // A script's run (claude -p, the Agent SDK) has nobody to tell.
  const app = env.CLAUDE_CODE_ENTRYPOINT ?? '';
  if (app.startsWith('sdk')) return undefined;
  // The same home as the plugin's server and `rdv`.
  const profile = env.RDV_PROFILE ?? 'default';
  if (!env.RDV_HOME && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(profile)) return undefined;
  const home = env.RDV_HOME ? resolve(env.RDV_HOME) : join(homedir(), '.rendezvous', profile);
  const { n, line } = JSON.parse(read(join(home, 'news.json')));
  if (!Number.isSafeInteger(n) || typeof line !== 'string' || !line || line.length > 1000) return undefined;
  // Turned off with a line still waiting. No config.json is no agent.
  if (JSON.parse(read(join(home, 'config.json'))).news === false) return undefined;
  const mark = join(home, 'news-told');
  const told = () => {
    try {
      return Number(read(mark)) || 0;
    } catch {
      return 0; // nothing told yet
    }
  };
  if (n <= told()) return undefined;
  // Noted first: a line that can't be noted would come back with every prompt.
  // Only one can create the claim, so two sessions at once say it once (claimNews in news.ts, with the same files).
  const claim = join(home, `.news-told.${n}`);
  writeFileSync(claim, `${n}\n`, { mode: 0o600, flag: 'wx' });
  try {
    if (n <= told()) return undefined;
    renameSync(claim, mark);
  } finally {
    try {
      rmSync(claim, { force: true });
    } catch {
      // held by a scanner: the listener deletes it later
    }
  }
  // A terminal shows systemMessage. For the other apps that is not documented, so there the assistant says it.
  const shown = app === 'cli';
  const context = shown
    ? `News from Rendezvous, already shown to the user, so don't repeat it: "${line}"`
    : `News from Rendezvous for the user: "${line}" Tell them once, in one line, next to your answer.`;
  return {
    ...(shown ? { systemMessage: line } : {}),
    hookSpecificOutput: { hookEventName: event, additionalContext: `${context} It asks nothing of you; rdv_inbox has the details if they want them.` },
  };
}

if (process.argv[2]) {
  try {
    const out = news(process.argv[2]);
    if (out) process.stdout.write(JSON.stringify(out));
  } catch {
    // no agent, no news, or a broken file: silence
  }
}
