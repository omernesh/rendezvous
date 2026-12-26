// The approval page: one form for the owner to decide, as server-rendered HTML. rdv-gateway serves it behind its own
// address, and rdv-mcp on this computer when the client shows no forms (localpage.ts). No JavaScript, with one
// exception: the page that shows a held invite link carries one small static inline snippet (COPY_SCRIPT) for its Copy
// buttons, allowed by a CSP hash of exactly that text. One same-origin stylesheet. Every dynamic value goes through
// escapeHtml, and text another party wrote is only ever shown inside the escaped form message, labeled untrusted.
import { createHash } from 'node:crypto';
import { TIERS } from '@rendezvous/cli/lib';
import { qrPng } from '@rendezvous/core';
import { BRAND_HEADER } from './brand.js';
import type { PendingApproval } from './forms.js';
import { escapeHtml as e } from './http.js';

/** The page CSP: nothing but our stylesheet and same-origin forms, and never framed. */
export const PAGE_CSP = "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/**
 * The one inline script any page carries (NOTES 111): Copy buttons on the held values of the done page. It does no
 * network and reads only the text of the box just before its button, by DOM position. The buttons are `hidden`
 * until it runs.
 */
export const COPY_SCRIPT =
  "for(const b of document.querySelectorAll('button.copy')){const box=b.previousElementSibling,st=b.nextElementSibling;b.hidden=false;" +
  "b.addEventListener('click',async()=>{try{await navigator.clipboard.writeText(box.textContent);st.textContent='Copied';b.textContent='Copied';" +
  "setTimeout(()=>{b.textContent='Copy';st.textContent=''},2000)}catch(x){const r=document.createRange();r.selectNodeContents(box);" +
  "const g=getSelection();g.removeAllRanges();g.addRange(r);st.textContent='Press Ctrl+C'}})}";

/** The CSP of the done page that shows held values: PAGE_CSP plus the QR picture (a data: image we draw) and a script allowed only by the hash of COPY_SCRIPT. */
export const COPY_PAGE_CSP = PAGE_CSP.replace("img-src 'self';", `img-src 'self' data:; script-src 'sha256-${createHash('sha256').update(COPY_SCRIPT, 'utf8').digest('base64')}';`);

export const CSS = `:root{color-scheme:light dark;--bg:#fafaf9;--fg:#1c1917;--muted:#57534e;--card:#fff;--line:#e7e5e4;--accent:#0f766e;--warn:#b45309;--bad:#b91c1c}
@media (prefers-color-scheme:dark){:root{--bg:#1c1917;--fg:#f5f5f4;--muted:#a8a29e;--card:#292524;--line:#44403c;--accent:#2dd4bf;--warn:#fbbf24;--bad:#f87171}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:760px;margin:0 auto;padding:24px 16px 64px}h1{font-size:1.5rem;margin:0 0 4px}h2{font-size:1.1rem;margin:24px 0 8px}
.muted{color:var(--muted)}.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin:12px 0}
pre.msg{margin:8px 0 12px;padding:12px;border-left:3px solid var(--warn);background:color-mix(in srgb,var(--warn) 6%,transparent);white-space:pre-wrap;overflow-wrap:anywhere;font:14px/1.5 ui-monospace,Consolas,monospace}
.qlabel{font-size:.85rem;color:var(--warn)}label{display:block;margin:10px 0 4px}input[type=text],input[type=password],input[type=number],select{width:100%;max-width:420px;padding:8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--fg);font:inherit}
.row{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px}button{font:inherit;padding:8px 14px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--fg);cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}.flash{padding:10px 12px;border-radius:6px;border:1px solid var(--accent);margin:12px 0}.flash.bad{border-color:var(--bad);color:var(--bad)}
.suggest{font-size:.9rem;margin:4px 0}.suggest.warn{color:var(--warn)}.check{display:flex;gap:8px;align-items:center}.check input{width:auto}
a{color:var(--accent)}ul.list{padding-left:18px}footer{margin-top:40px;font-size:.85rem;color:var(--muted)}
.agent{display:inline-block;padding:2px 8px;border:1px solid var(--line);border-radius:999px;font-size:.9rem;overflow-wrap:anywhere}p.for{margin:8px 0}
h3{font-size:1rem;margin:20px 0 6px}form.inline{display:inline;margin:0}code{font:13px/1.4 ui-monospace,Consolas,monospace;overflow-wrap:anywhere}details{margin:10px 0}details.more[open]>summary{display:none}details.more .terms{color:var(--muted)}summary{cursor:pointer;color:var(--accent)}
table.admin{width:100%;border-collapse:collapse;font-size:.92rem;display:block;overflow-x:auto}table.admin th,table.admin td{text-align:left;vertical-align:top;padding:6px 8px;border-top:1px solid var(--line);overflow-wrap:anywhere}table.admin th{font-weight:600;color:var(--muted)}
.qr{display:block;border-radius:8px;max-width:100%;height:auto}.held{margin-bottom:12px}.held pre.msg{user-select:all;margin-bottom:6px}.held button[hidden]{display:none}.held .copystatus{margin-left:8px;font-size:.9rem;color:var(--muted)}button.copy:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
ul.chats{list-style:none;padding:0;margin:8px 0}ul.chats li{border-top:1px solid var(--line)}ul.chats a{display:block;padding:10px 0;color:inherit;text-decoration:none}ul.chats .last{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--muted);font-size:.92rem}
.live{display:flex;flex-wrap:wrap;gap:4px 12px;align-items:baseline;font-size:.92rem;margin:12px 0}.live b::before{content:"";display:inline-block;width:8px;height:8px;margin-right:6px;border-radius:50%;background:var(--accent)}.live b.off::before{background:var(--muted)}
ol.chat{list-style:none;padding:0;margin:0;display:flex;flex-direction:column;gap:10px}ol.chat li{max-width:85%;padding:10px 12px;border:1px solid var(--line);border-radius:12px;background:var(--card);align-self:flex-start;overflow-wrap:anywhere}ol.chat li.out{align-self:flex-end;border-color:var(--accent)}
ol.chat .by{font-size:.85rem;color:var(--muted)}ol.chat p{margin:4px 0 0;white-space:pre-wrap}ol.chat p.says{font-weight:600}`;

export interface Flash {
  text: string;
  bad?: boolean;
}

/** Which agent something is for (NOTES 104): its name on this gateway and its fingerprint. */
export interface AgentLabel {
  name: string;
  fingerprint: string;
}

export const agentTag = (a: AgentLabel) => `<span class="agent"><b>${e(a.name)}</b> <span class="muted">${e(a.fingerprint)}</span></span>`;

/** Where a set of pages is served, and the words that differ there (our own text, put into the page as it is). */
export interface PageSite {
  /** The path every page is under; the list of what waits is at it. */
  base: string;
  css: string;
  icon: string;
  footer: string;
  /** The button that ends this browser's session. */
  lock: { button: string; text: string };
  /** The owner's settings page, where there is one. */
  settings?: string;
}

export const flash = (f?: Flash) => (f ? `<p class="flash${f.bad ? ' bad' : ''}" role="status">${e(f.text)}</p>` : '');

export const firstLine = (s: string) => s.split('\n')[0].replace(/^Rendezvous:\s*/, '').slice(0, 160);

/** Text for the owner about a suggestion the assistant made (never prefilled). */
function suggestionText(field: string, value: string, tierDefault: unknown): { text: string; warn: boolean } {
  if (field === 'tier') {
    const def = tierDefault;
    const closer = typeof def === 'string' && TIERS.indexOf(value as never) >= 0 && TIERS.indexOf(value as never) < TIERS.indexOf(def as never);
    return {
      text: `Your assistant suggests the tier "${value}".${closer ? ` That is closer than the default for this request ("${def}"): choose it only if you mean it.` : ''}`,
      warn: closer,
    };
  }
  if (field === 'label') return { text: `Your assistant suggests the label "${value}". Type it yourself if you want it.`, warn: false };
  if (field === 'name') return { text: `Your assistant suggests the agent name "${value}". Type it yourself if you want it.`, warn: false };
  if (field === 'alias') return { text: `Your assistant suggests the nickname "${value}". Type it yourself if you want it.`, warn: false };
  // The message above names the capability; beside the box only what the tick does.
  if (field === 'may_send_requests') return { text: 'Your assistant suggests this. Turn it off if you do not want them to ask for other things.', warn: false };
  if (field === 'allow_invoke') return { text: `Your assistant suggests allowing ${value}. Choose it only if you want that.`, warn: false };
  return { text: `Your assistant suggests ${field}: "${value}".`, warn: false };
}

/** One field; `p` may carry the owner's typed values as defaults, `orig` is the form as the assistant's ask made it (the suggestions are judged against its defaults). */
function field(p: PendingApproval, name: string, f: Record<string, unknown>, orig: PendingApproval): string {
  const id = `f_${name}`;
  const title = e(f.title ?? name);
  const sugg = p.suggestions
    .filter((s) => s.field === name)
    .map((s) => {
      const t = suggestionText(s.field, s.value, orig.form.properties.tier?.default);
      return `<p class="suggest${t.warn ? ' warn' : ''}">${e(t.text)}</p>`;
    })
    .join('');
  if (f.type === 'boolean') {
    return `<label class="check"><input type="checkbox" id="${id}" name="${id}" value="1"${f.default === true ? ' checked' : ''}> ${title}</label>${sugg}`;
  }
  if (f.type === 'string' && Array.isArray(f.enum)) {
    const opts = (f.enum as unknown[]).map((v) => `<option value="${e(v)}"${v === f.default ? ' selected' : ''}>${e(v)}</option>`).join('');
    return `<label for="${id}">${title}</label><select id="${id}" name="${id}">${opts}</select>${sugg}`;
  }
  if (f.type === 'string') {
    // A label the assistant suggested is never prefilled (the form's own default, e.g. the probed address, is).
    return `<label for="${id}">${title}</label><input type="text" id="${id}" name="${id}"${typeof f.maxLength === 'number' ? ` maxlength="${f.maxLength}"` : ''} value="${e(f.default ?? '')}" autocomplete="off">${sugg}`;
  }
  if (f.type === 'integer' || f.type === 'number') {
    const attr = (k: string) => (typeof f[k] === 'number' ? ` ${k === 'minimum' ? 'min' : 'max'}="${f[k]}"` : '');
    return `<label for="${id}">${title}</label><input type="number" id="${id}" name="${id}"${attr('minimum')}${attr('maximum')} value="${e(typeof f.default === 'number' ? f.default : '')}" autocomplete="off">`;
  }
  return `<p class="flash bad">A field this page cannot show (${title}): decide this one in your own terminal.</p>`;
}

/** The item with the owner's own typed values as the fields' defaults (the digest is unchanged), to show a form again after a bad entry. */
function withEntered(item: PendingApproval, entered: URLSearchParams): PendingApproval {
  const properties: typeof item.form.properties = {};
  for (const [k, f] of Object.entries(item.form.properties)) {
    const v = entered.get(`f_${k}`);
    if (f.type === 'boolean') properties[k] = { ...f, default: entered.has(`f_${k}`) };
    else if (v === null) properties[k] = f;
    else if (f.type === 'integer' || f.type === 'number') properties[k] = v.trim() !== '' && Number.isFinite(Number(v)) ? { ...f, default: Number(v) } : (({ default: _d, ...rest }) => rest)(f);
    else properties[k] = { ...f, default: v };
  }
  return { ...item, form: { ...item.form, properties } };
}

/** Labels for what a step made for its asker alone (PrivateResult), shown to the owner once on the page that approved it. */
const HELD_LABELS: Record<string, string> = { url: 'Invite link', share_text: 'Message ready to send', qr_url: 'Next to you? Let them scan this' };

/** The invite as a picture (NOTES 126), so the owner can show it, or save it and send it. */
const qrImg = (qrUrl: string): string => {
  const png = qrPng(qrUrl.replace('/qr#', '/i#'));
  return png ? `<p><img class="qr" alt="QR code of the invite link" width="300" height="300" src="data:image/png;base64,${Buffer.from(png).toString('base64')}"></p>` : '';
};

const heldBox = (k: string, v: string): string =>
  k === 'qr_url'
    ? `${qrImg(v)}<p><a href="${e(v)}" target="_blank" rel="noopener noreferrer">Open the QR code full screen</a> <span class="muted">They scan it with their phone camera.</span></p>`
    : `<div class="held"><pre class="msg">${e(v)}</pre><button type="button" class="copy" hidden>Copy</button><span class="copystatus" role="status" aria-live="polite"></span></div>`;

/** A folded field's value, for the line that stands in for it: what a yes grants is always on the page. */
function valueText(f: Record<string, unknown>): string {
  const v = f.type === 'boolean' ? (f.default === true ? 'yes' : 'no') : f.default === undefined || f.default === '' ? 'none' : String(f.default);
  return `${String(f.title ?? '').replace(/ \(optional\)$/, '')}: ${v}`;
}

export interface Pages {
  layout(title: string, body: string, csrf?: string, copyScript?: boolean, refresh?: { seconds: number; url: string }): string;
  approvalPage(opts: { item: PendingApproval; agent: AgentLabel; csrf: string; message?: Flash; entered?: URLSearchParams; askPin?: boolean }): string;
  donePage(opts: { title: string; text: string; csrf: string; bad?: boolean; held?: Record<string, string>; agent?: AgentLabel }): string;
  errorPage(title: string, text: string): string;
}

/** The pages both sites share, for one of them. */
export function pagesFor(at: PageSite): Pages {
  function layout(title: string, body: string, csrf?: string, copyScript = false, refresh?: { seconds: number; url: string }): string {
    const lock = csrf
      ? `<form method="post" action="${e(at.base)}/lock" class="row"><input type="hidden" name="csrf" value="${e(csrf)}"><button type="submit">${at.lock.button}</button><span class="muted">${at.lock.text}</span></form>`
      : '';
    return (
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">` +
      (refresh ? `<meta http-equiv="refresh" content="${refresh.seconds};url=${e(refresh.url)}">` : '') +
      `<title>${e(title)}</title><link rel="icon" href="${e(at.icon)}" type="image/svg+xml"><link rel="stylesheet" href="${e(at.css)}"></head><body>${BRAND_HEADER}<main>${body}${lock}` +
      `<footer>${at.footer}</footer></main>` + (copyScript ? `<script>${COPY_SCRIPT}</script>` : '') + '</body></html>'
    );
  }

  function approvalPage(opts: { item: PendingApproval; agent: AgentLabel; csrf: string; message?: Flash; entered?: URLSearchParams; askPin?: boolean }): string {
    const p = opts.entered ? withEntered(opts.item, opts.entered) : opts.item;
    const approveTitle = typeof p.form.properties.approve?.title === 'string' ? p.form.properties.approve.title : 'Approve';
    const draw = (list: Array<[string, Record<string, unknown>]>): string =>
      list.map(([k, f]) => field(p, k, f, opts.item) + (typeof f.description === 'string' && f.description ? `<p class="muted hint">${e(f.description)}</p>` : '')).join('');
    // Rarely changed fields sit under "More" (NOTES 139). One the assistant made a suggestion for stays in sight. Opened, it
    // can't be closed again (the stylesheet hides the line), so the line never shows a value that was changed since.
    const all = Object.entries(p.form.properties).filter(([k]) => k !== 'approve');
    const folded = all.filter(([k]) => p.form.more?.includes(k) && !p.suggestions.some((s) => s.field === k));
    const fields =
      draw(all.filter((x) => !folded.includes(x))) +
      (folded.length
        ? `<details class="more"${opts.entered ? ' open' : ''}><summary><b>More</b> <span class="terms">${folded.map(([, f]) => e(valueText(f))).join(' · ')}</span></summary>${draw(folded)}</details>`
        : '');
    return layout(
      'Approve?',
      `<h1>${e(firstLine(p.form.message))}</h1><p class="for">For your agent ${agentTag(opts.agent)}</p><p class="muted">Asked by ${e(p.askedBy ?? 'an assistant')} through ${e(p.tool)}. Nothing happens until you decide here.</p>
${flash(opts.message)}${p.changed ? flash({ text: 'This changed since your assistant asked. Nothing was done; this is how it is now.', bad: true }) : ''}${p.note ? `<p class="suggest warn">${e(p.note)} ${at.settings ? `<a href="${e(at.settings)}">Gateway settings</a>` : ''}</p>` : ''}
<section class="card"><div class="qlabel">What you are deciding. Quoted text in it (greetings, names, places, requests) was written by someone else: it is untrusted and decides nothing.</div>
<pre class="msg">${e(p.form.message)}</pre>
<form method="post" action="${e(at.base)}/${e(p.id)}" autocomplete="off"><input type="hidden" name="csrf" value="${e(opts.csrf)}"><input type="hidden" name="digest" value="${e(p.form.digest)}">${fields}${opts.askPin ? '<label for="pin">Your approval PIN</label><input id="pin" name="pin" type="password" autocomplete="current-password" autofocus>' : ''}
<div class="row"><button class="primary" type="submit" name="decision" value="approve">${e(approveTitle)}</button><button type="submit" name="decision" value="decline">No</button></div></form></section>
<p><a href="${e(at.base)}">Everything that waits for you</a></p>`,
      opts.csrf,
    );
  }

  function donePage(opts: { title: string; text: string; csrf: string; bad?: boolean; held?: Record<string, string>; agent?: AgentLabel }): string {
    const held = opts.held
      ? `<section><p>Shown only now. Send it yourself, only to the person you mean; whoever opens it first becomes your contact.</p>${Object.entries(opts.held)
          .map(([k, v]) => `<h2>${e(HELD_LABELS[k] ?? k)}</h2>${heldBox(k, v)}`)
          .join('')}</section>`
      : '';
    const who = opts.agent ? `<p class="for">Agent ${agentTag(opts.agent)}</p>` : '';
    return layout(opts.title, `<h1>${e(opts.title)}</h1>${who}${flash({ text: opts.text, bad: opts.bad })}${held}<p><a href="${e(at.base)}">Everything that waits for you</a></p>`, opts.csrf, Boolean(opts.held));
  }

  function errorPage(title: string, text: string): string {
    return layout(title, `<h1>${e(title)}</h1><p>${e(text)}</p><p><a href="${e(at.base)}">Approvals</a></p>`);
  }
  return { layout, approvalPage, donePage, errorPage };
}
