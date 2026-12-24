// What waits for the owner: each step a remote client asked for that needs
// them, with the form they would have seen (RdvMcpServer remote mode). Kept
// in memory and bounded; a restart drops them (the client asks again). The
// page shows exactly the stored form, and an answer is bound to its digest.
import { type ApprovalAsk, type ApprovalForm, ToolError } from '@rendezvous/mcp';
import { type PendingApproval, randomToken, sha256 } from '@rendezvous/mcp/page';
import { randomBytes } from 'node:crypto';

export { FormInputError, type PendingApproval, typeContent } from '@rendezvous/mcp/page';

/** The tag one process puts in every approval id it makes: `apr_<tag>_<random>`, so a later process knows the id is not its own (issue #140). */
export const newBootTag = (): string => randomBytes(3).toString('hex');
/** The boot tag in an approval id, or undefined for an id without one. */
export const bootTagOf = (id: string): string | undefined => /^apr_([0-9a-f]{6})_/.exec(id)?.[1];

export const MAX_APPROVALS = 64;
/** Pending approvals across every agent of one gateway (NOTES 104): one page holds them all. */
export const MAX_APPROVALS_TOTAL = 256;
/** Pending approvals one token may have open, so one client can't fill the page. */
export const MAX_APPROVALS_PER_PRINCIPAL = 16;
export const APPROVAL_TTL_MS = 24 * 60 * 60_000;

export class Approvals {
  private readonly byId = new Map<string, PendingApproval>();

  constructor(
    private readonly urlFor: (id: string) => string,
    private readonly now: () => number = Date.now,
    /** Whether the token that asked still exists: a revoked token's asks are dropped. */
    private readonly alive: (principal: string | undefined) => boolean = () => true,
    /** How many wait across every agent of the gateway (this one's included). */
    private readonly total: () => number = () => this.byId.size,
    /** This process's tag in the ids it makes. */
    private readonly bootTag: string = newBootTag(),
  ) {}

  /** How many wait here now (expired ones not yet swept may count until the next ask). */
  get size(): number {
    return this.byId.size;
  }

  /** Record an ask (the same call asked again reuses its entry) and return its approval page URL. */
  ask(a: ApprovalAsk, askedBy?: string): string {
    this.sweep();
    // Keyed by who asked too (re-review of PR #120): another token asking the same call gets its own entry, so it can
    // never take over one (its "Asked by", or a result held for the asker, such as an invite link).
    const key = callKey(a.tool, a.args, a.principal);
    for (const p of this.byId.values()) {
      if (callKey(p.tool, p.args, p.principal) === key) {
        Object.assign(p, { form: a.form, suggestions: a.suggestions, note: a.note, askedBy, changed: false });
        return this.urlFor(p.id);
      }
    }
    // Full: refuse the new ask, never drop one the owner may be about to answer (only expired or decided ones go).
    const mine = [...this.byId.values()].filter((p) => p.principal === a.principal).length;
    if (mine >= MAX_APPROVALS_PER_PRINCIPAL) {
      throw new ToolError(`${mine} approvals you asked for already wait for your user; nothing new was asked. Let them decide those first (or wait until they expire after a day).`);
    }
    if (this.byId.size >= MAX_APPROVALS || this.total() >= MAX_APPROVALS_TOTAL) {
      throw new ToolError('too many approvals already wait for your user; nothing new was asked. Let them decide those first.');
    }
    const id = `apr_${this.bootTag}_${randomToken(18)}`;
    this.byId.set(id, { ...a, id, askedBy, created: this.now() });
    return this.urlFor(id);
  }

  get(id: string): PendingApproval | undefined {
    this.sweep();
    return this.byId.get(id);
  }

  list(): PendingApproval[] {
    this.sweep();
    return [...this.byId.values()].sort((x, y) => x.created - y.created);
  }

  /** Decided (or failed): gone, so the same answer can never run again. */
  drop(id: string): void {
    this.byId.delete(id);
  }

  /** The item changed since the page showed it: show the form for it now. */
  replaceForm(id: string, form: ApprovalForm): void {
    const p = this.byId.get(id);
    if (p) Object.assign(p, { form, changed: true });
  }

  private sweep(): void {
    const t = this.now();
    for (const [id, p] of this.byId) if (t - p.created > APPROVAL_TTL_MS || !this.alive(p.principal)) this.byId.delete(id);
  }
}

const callKey = (tool: string, args: Record<string, unknown>, principal: string | undefined) =>
  sha256(`${tool}\u0000${principal ?? ''}\u0000${JSON.stringify(args)}`);
