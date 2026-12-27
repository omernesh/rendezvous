// The owner's answer to one approval, as posted by its page: bound to the
// digest of the form the page showed. The one place either page decides.
import type { ApprovalAnswer, ApprovalForm, ApprovalOutcome } from '../server.js';
import { FormInputError, type PendingApproval, typeContent } from './forms.js';
import { type AgentLabel, COPY_PAGE_CSP, PAGE_CSP, type Pages } from './html.js';
import { safeEqual } from './http.js';

export interface Decision {
  pages: Pages;
  item: PendingApproval;
  agent: AgentLabel;
  form: URLSearchParams;
  csrf: string;
  /** Carry it out. */
  answer: (a: ApprovalAnswer) => Promise<ApprovalOutcome>;
  /** The item as it waits now, after its form was replaced. */
  replaceForm: (form: ApprovalForm) => PendingApproval;
  /** Decided or failed: gone, so the same answer can never run again. */
  drop: () => void;
  log: (line: string) => void;
}

export async function decide(d: Decision): Promise<{ status: number; html: string; csp: string }> {
  const { pages, item, agent, form, csrf } = d;
  const page = (status: number, html: string, csp = PAGE_CSP) => ({ status, html, csp });
  const decision = form.get('decision');
  if (decision !== 'approve' && decision !== 'decline') return page(400, pages.approvalPage({ item, agent, csrf, message: { text: 'Choose approve or no.', bad: true } }));
  if (!safeEqual(form.get('digest') ?? '', item.form.digest)) {
    // The page was older than the ask (it was asked again, or changed): nothing was done; show it as it is now.
    return page(409, pages.approvalPage({ item, agent, csrf, message: { text: 'This changed since you opened the page. Nothing was done; review it again.', bad: true } }));
  }
  if (item.busy) return page(409, pages.donePage({ agent, title: 'Already running', text: 'Your answer to this is already being carried out. If a link was meant to be shown here and you no longer have it, you can revoke the invite and make a new one.', csrf, bad: true }));
  let content: Record<string, unknown> = {};
  if (decision === 'approve') {
    try {
      content = typeContent(item.form.properties, form);
    } catch (err) {
      if (err instanceof FormInputError) return page(400, pages.approvalPage({ item, agent, csrf, entered: form, message: { text: `Nothing was done: ${err.message}.`, bad: true } }));
      throw err;
    }
  }
  item.busy = true;
  let out;
  try {
    out = await d.answer({ digest: item.form.digest, decision, content });
  } finally {
    item.busy = false;
  }
  if (out.kind === 'changed') return page(409, pages.approvalPage({ item: d.replaceForm(out.form), agent, csrf }));
  if (out.kind === 'invalid') {
    // Nothing was done and the ask stays open: show the form again with what the owner typed (the value is not logged).
    return page(400, pages.approvalPage({ item, agent, csrf, entered: form, message: { text: out.message, bad: true } }));
  }
  d.drop();
  if (out.kind === 'error') {
    d.log(`failed: ${out.error}`);
    return page(422, pages.donePage({ agent, title: 'Not done', text: out.error, csrf, bad: true }));
  }
  if (out.unneeded) {
    d.log('it no longer needed you; the call ran as your assistant asked');
    return page(200, pages.donePage({ agent, title: 'No longer needed you', text: 'This changed so that it no longer needed your decision: it ran as your assistant asked, and your answer decided nothing. Your assistant sees the result in its inbox.', csrf }));
  }
  const v = out.value as { approved?: boolean; answer?: string; invite?: { accepted?: boolean; error?: string } } | undefined;
  // rdv_init made the agent, but its invite could not be sent (no relay reachable): that is not done (NOTES 186).
  if (decision === 'approve' && v?.invite?.accepted === false && v.invite.error) {
    d.log('approved on the approval page, but the invite could not be sent');
    return page(200, pages.donePage({ agent, title: 'Not connected', text: v.invite.error.replace(/^rdv_init failed: /, ''), csrf, bad: true }));
  }
  const no = decision === 'decline' || v?.approved === false;
  d.log(`${no ? 'declined' : 'approved'} on the approval page`);
  return page(
    200,
    pages.donePage({
      agent,
      title: no ? 'Declined' : 'Approved',
      text: no ? 'You said no; nothing was approved. Your assistant sees this in its inbox.' : 'Done. Your assistant sees the outcome in its inbox.',
      csrf,
      ...(!no && out.held ? { held: out.held } : {}),
    }),
    !no && out.held ? COPY_PAGE_CSP : PAGE_CSP,
  );
}
