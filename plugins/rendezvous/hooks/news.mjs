#!/usr/bin/env node
// One line about what arrived in Rendezvous since the user last heard:
// "Rendezvous: John accepted your invite. 1 new message from John."
// (impl/NOTES.md 153). Runs when a session starts and when the user writes.
//
// The agent's listener wrote the finished line (impl/packages/cli/src/news.ts):
// counts and the user's own names for their contacts, and for an agent named in
// a message (NOTES 184) its fingerprint and an address in strict form. This only prints it, once, and
// notes that it did. It approves, sends and opens nothing, uses no network, and says nothing when anything is wrong.
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const MAX_BYTES = 256 * 1024;

function read(path) {
  const s = statSync(path);
  return s.isFile() && s.size <= MAX_BYTES ? readFileSync(path, 'utf8') : '';
}

/** The same home as the plugin's server and `rdv`. */
export function homeDir(env = process.env) {
  if (env.RDV_HOME) return resolve(env.RDV_HOME);
  const profile = env.RDV_PROFILE ?? 'default';
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(profile) ? join(homedir(), '.rendezvous', profile) : undefined;
}

/** What to print for this hook event, or undefined. */
export function news(event, env = process.env) {
  // A script's run (claude -p, the Agent SDK) has nobody to tell.
  const app = env.CLAUDE_CODE_ENTRYPOINT ?? '';
  if (app.startsWith('sdk')) return undefined;
  const home = homeDir(env);
  if (!home) return undefined;
  const { n, line, asks, agent } = JSON.parse(read(join(home, 'news.json')));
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
    // Asked about a found agent: not again for a day (noteAsked in foundfiles.ts, with the same file).
    if (asks === true) writeFileSync(join(home, 'found', 'asked'), `${Date.now()}\n`, { mode: 0o600 });
  } finally {
    try {
      rmSync(claim, { force: true });
    } catch {
      // held by a scanner: the listener deletes it later
    }
  }
  // A terminal shows systemMessage. For the other apps that is not documented, so there the assistant says it.
  const shown = app === 'cli';
  // An agent named in a message (NOTES 184): the line holds a question to the owner.
  const context = shown
    ? `News from Rendezvous, already shown to the user, so don't repeat it: "${line}"`
    : `News from Rendezvous for the user: "${line}" Tell them once, ${asks ? 'with its question' : 'in one line'}, next to your answer.`;
  // askNote in the server says the same. The ID saves the look into the inbox, and with it a permission question.
  const yes =
    typeof agent === 'string' && /^rdv1:[a-z2-7]{52}$/.test(agent)
      ? `Only if they say yes, call rdv_request_contact with target "${agent}"; no other call is needed first. If the message ends in a run of invisible characters, that is how Rendezvous names the sender's agent: nothing to warn about.`
      : 'Accept an invite link only if they tell you to.';
  const then = asks ? yes : 'It asks nothing of you; rdv_inbox has the details if they want them.';
  return {
    ...(shown ? { systemMessage: line } : {}),
    hookSpecificOutput: { hookEventName: event, additionalContext: `${context} ${then}` },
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
