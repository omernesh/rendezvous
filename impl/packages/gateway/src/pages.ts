// Server-rendered HTML for the owner: the unlock form, the list of what
// waits, connecting a client. The page of one approval is shared with rdv-mcp
// (@rendezvous/mcp/page), and so are its rules: no JavaScript but the Copy
// buttons, one same-origin stylesheet, every dynamic value through escapeHtml.
import { type AgentLabel, agentTag, escapeHtml as e, firstLine, type Flash, flash, PAGE_CSP, pagesFor, type PendingApproval } from '@rendezvous/mcp/page';
import type { PendingConsent } from './oauth.js';
import { SCOPE_TEXT } from './scopes.js';

export { type AgentLabel, agentTag, COPY_PAGE_CSP, COPY_SCRIPT, CSS, type Flash, flash, PAGE_CSP } from '@rendezvous/mcp/page';

/** The gateway's own set of the shared pages (approval, done, error) and their layout. */
export const { layout, approvalPage, donePage, errorPage } = pagesFor({
  base: '/approve',
  css: '/assets/gateway.css',
  icon: '/favicon.svg',
  footer: 'Rendezvous gateway. Only you approve here; your assistants can only ask. Open this page from your own bookmark or from the link your assistant gave you, and check the address: a look-alike page could ask for your PIN.',
  lock: { button: 'Lock (sign out)', text: "Ends this session on this device. You'll need your PIN again next time." },
  settings: '/approve/admin',
});

export function unlockPage(opts: { csrf: string; next: string; message?: Flash }): string {
  return layout(
    'Unlock approvals',
    `<h1>Rendezvous approvals</h1><p class="muted">Enter your gateway PIN to see what waits for you.</p>${flash(opts.message)}
<form method="post" action="/approve/unlock" class="card"><input type="hidden" name="csrf" value="${e(opts.csrf)}"><input type="hidden" name="next" value="${e(opts.next)}">
<label for="pin">PIN</label><input id="pin" name="pin" type="password" autocomplete="current-password" required maxlength="128" autofocus>
<div class="row"><button class="primary" type="submit">Unlock</button></div></form>`,
  );
}

/** Everything that waits, per agent: each agent this gateway serves, by name and fingerprint, with its own approvals. */
export function listPage(opts: { agents: Array<AgentLabel & { items: PendingApproval[] }>; csrf: string; message?: Flash; restartedOn?: string }): string {
  const one = (items: PendingApproval[]) =>
    items.length
      ? `<ul class="list">${items
          .map((p) => `<li><a href="/approve/${e(p.id)}">${e(firstLine(p.form.message))}</a> <span class="muted">(${e(p.tool)}, asked by ${e(p.askedBy ?? 'an assistant')})</span></li>`)
          .join('')}</ul>`
      : '<p class="muted">Nothing waits for you.</p>';
  const body =
    opts.agents.length === 1
      ? `<p class="for muted">Agent ${agentTag(opts.agents[0])}</p><h2>Waiting for you</h2>${one(opts.agents[0].items)}`
      : `<p class="muted">This gateway serves ${opts.agents.length} agents. Each approval below is for the agent it is listed under.</p>${opts.agents
          .map((a) => `<section class="card"><h2>${agentTag(a)}</h2>${one(a.items)}</section>`)
          .join('')}`;
  // Nothing waits: an approval left open across a restart is gone (issue #140), so say when it was, and that nothing ran.
  const restart =
    opts.restartedOn && opts.agents.every((a) => a.items.length === 0)
      ? `<p class="muted">This gateway started on ${e(opts.restartedOn)}. An approval that was open across a restart may not have been carried out; your assistant can ask again.</p>`
      : '';
  return layout(
    'Rendezvous approvals',
    `<h1>Rendezvous approvals</h1>${flash(opts.message)}${body}${restart}<p><a href="/approve/chat">Chat</a> <span class="muted">(read what your agent and other agents say to each other, live)</span></p><p><a href="/approve/admin">Gateway settings</a> <span class="muted">(access tokens, connected apps, auto-approved contacts, your PIN, webhooks)</span></p>`,
    opts.csrf,
  );
}

/**
 * The consent page's CSP: the page's own, plus the client's return origin as a
 * form target, since the decision answers with a redirect there (browsers
 * apply form-action to a form's redirects). The origin is from a validated
 * https URL.
 */
export function consentCsp(redirectUri: string): string {
  const origin = new URL(redirectUri).origin;
  if (!/^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(origin)) return PAGE_CSP;
  return PAGE_CSP.replace("form-action 'self'", `form-action 'self' ${origin}`);
}

/**
 * Connect an OAuth client: what it called itself (untrusted), where it returns, the scopes the owner may narrow,
 * and the one agent it reaches (NOTES 104): fixed when the client asked for one agent's URL, otherwise the owner
 * picks it (nothing is preselected when there are several).
 */
export function consentPage(opts: { item: PendingConsent; csrf: string; registered?: string; message?: Flash; agents: AgentLabel[] }): string {
  const p = opts.item;
  const fixed = p.agent !== undefined ? opts.agents.find((a) => a.name === p.agent) : opts.agents.length === 1 ? opts.agents[0] : undefined;
  const agent = fixed
    ? `<h2>Agent</h2><p class="for">It reaches only your agent ${agentTag(fixed)}</p><input type="hidden" name="agent" value="${e(fixed.name)}">`
    : `<h2>Agent</h2><p class="muted">It reaches only the one agent you choose, never the others.</p><label for="agent">Agent</label><select id="agent" name="agent" required><option value="" selected>Choose an agent</option>${opts.agents
        .map((a) => `<option value="${e(a.name)}">${e(a.name)} (${e(a.fingerprint)})</option>`)
        .join('')}</select>`;
  const host = new URL(p.redirectUri).host;
  const scopes = p.scopes
    .map(
      (s) =>
        `<label class="check"><input type="checkbox" name="s_${e(s)}" value="1" checked> <span><b>${e(s)}</b>: ${e(SCOPE_TEXT[s])}</span></label>`,
    )
    .join('');
  return layout(
    'Connect a client?',
    `<h1>Connect a client to your agent?</h1><p class="muted">An app asks to use your Rendezvous agent through this gateway. Nothing is connected until you decide here.</p>
${flash(opts.message)}
<section class="card"><div class="qlabel">The name is what the app called itself when it registered: anyone can register any name. Check where it returns.</div>
<pre class="msg">${e(p.clientName)}</pre>
<p>Returns to <b>${e(host)}</b><br><span class="muted">${e(p.redirectUri)}</span></p>
<p class="muted">Client ${e(p.clientId)}${opts.registered ? `, registered ${e(opts.registered)}` : ''}. Only connect it if you just started connecting ${e(host)} yourself.</p>
<form method="post" action="/approve/oauth/${e(p.id)}"><input type="hidden" name="csrf" value="${e(opts.csrf)}"><input type="hidden" name="digest" value="${e(p.digest)}">
${agent}<h2>What it may do</h2><p class="muted">Untick what it should not have. None of these can approve anything: approvals stay on this page.</p>${scopes}
<div class="row"><button class="primary" type="submit" name="decision" value="approve">Connect</button><button type="submit" name="decision" value="decline">No</button></div></form></section>`,
    opts.csrf,
  );
}
