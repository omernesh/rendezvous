// What the plugins' hook runs once a tool result may hold a mark: bundled into
// plugins/rendezvous/hooks/marks-search.mjs, and started by marks.mjs there,
// which says what the hook is for (NOTES 184).
//
// It reads the result and writes at most a few small files. It has no network:
// rdv-mcp, which runs next to it, fetches the card.
import { findMarks, isMailTool, mayHoldMark } from '@rendezvous/core/marks';
import { leave, looked, mayLook } from './foundfiles.js';

export { isMailTool, mayHoldMark };

const STEP_MS = 100;

/** Leaves the agents this result names for rdv-mcp. True once all that were new have been looked up; false at `until` (ms), or when there is nothing to wait for. */
export async function look(dir: string, result: unknown, tool: unknown, until: number): Promise<boolean> {
  const fresh = findMarks(result, { mailTool: isMailTool(tool) }).filter((m) => !looked(dir, m.agentId));
  const left = fresh.filter((m) => leave(dir, { id: m.agentId, ...(m.from === undefined ? {} : { from: m.from }) }));
  // One that waited already has no server to look it up, and after the day's look-ups none comes.
  if (left.length === 0 || !mayLook(dir)) return false;
  while (Date.now() + STEP_MS < until) {
    await new Promise((r) => setTimeout(r, STEP_MS));
    if (left.every((m) => looked(dir, m.agentId))) return true;
  }
  return false;
}
