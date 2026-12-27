#!/usr/bin/env node
// After a mail, chat or web tool: does what it returned name an agent
// (SPEC 5.2.5, impl/NOTES.md 184)? Runs in Claude Code (PostToolUse), Gemini
// CLI (AfterTool) and Cursor (postToolUse).
//
// Nearly every result stops at the first check: no mark, nothing to do. For
// one with a mark this leaves the agent's ID in the Rendezvous home, where
// rdv-mcp picks it up, says nothing for a contact, and otherwise fetches the
// public card once. Contact links count too; of an invite link it only leaves
// a hash and the agent it is from (NOTES 187). The owner is then told in the news line (news.mjs), here
// if that takes less than 3 seconds, else with their next message.
//
// It never changes the result, uses no network, keeps no text of a message,
// and says nothing when anything is wrong. "rdv marks off" turns it off.
import { readFileSync, statSync } from 'node:fs';
import { homeDir, news } from './news.mjs';

const MAX_BYTES = 8 * 1024 * 1024;
/** From the start of this program to its end, so a little less is left to wait. */
const END = performance.timeOrigin + 3000 - 150;

async function main() {
  let raw = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    raw += chunk;
    if (raw.length > MAX_BYTES) return;
  }
  // The same check as mayHoldMark in the search, here so that it need not be loaded.
  if (!raw.includes('\u{E0110}\u{E0111}') && !/udb40\\+udd10|rendezvous[-_]?agent|\/(?:to|i)#/i.test(raw)) return;
  const input = JSON.parse(raw);
  // Rendezvous's own tools: that is what contacts wrote, and rdv_mark itself.
  if (/rdv_/.test(input.tool_name ?? '')) return;
  const home = homeDir();
  const config = home && statSync(`${home}/config.json`).size < 256 * 1024 ? JSON.parse(readFileSync(`${home}/config.json`, 'utf8')) : undefined;
  if (!config || config.marks === false) return;
  const { look } = await import('./marks-search.mjs');
  // A script's run (claude -p) has nobody to tell, and a subagent's words don't reach the owner: no reason to wait,
  // and no news may be taken as told there. The main conversation hears it with its next message.
  const unheard = Boolean(input.agent_id) || (process.env.CLAUDE_CODE_ENTRYPOINT ?? '').startsWith('sdk');
  if (!(await look(home, input.tool_response ?? input.tool_output ?? input.result_json, input.tool_name, unheard ? 0 : END)) || unheard) return;
  const out = news(input.hook_event_name);
  if (!out) return;
  process.stdout.write(JSON.stringify(input.hook_event_name === 'postToolUse' ? { additional_context: out.hookSpecificOutput.additionalContext } : out));
}

main().catch(() => {});
