// What the plugins' hook runs once a tool result may hold a mark: bundled into
// plugins/rendezvous/hooks/marks-search.mjs, and started by marks.mjs there,
// which says what the hook is for (NOTES 184).
//
// It reads the result and writes at most a few small files. It has no network:
// rdv-mcp, which runs next to it, fetches the card.
import { findMarks, mayHoldMark } from '@rendezvous/core/marks';
import { leave, looked } from './foundfiles.js';

export { mayHoldMark };

const STEP_MS = 100;

/** Leaves the agents this result names for rdv-mcp. True once one that was new has been looked up; false after `waitMs`, or for none. */
export async function look(dir: string, result: unknown, waitMs: number): Promise<boolean> {
  const fresh = findMarks(result).filter((m) => !looked(dir, m.agentId));
  for (const m of fresh) leave(dir, { id: m.agentId, ...(m.from === undefined ? {} : { from: m.from }) });
  if (fresh.length === 0) return false;
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, STEP_MS));
    if (fresh.every((m) => looked(dir, m.agentId))) return true;
  }
  return false;
}
