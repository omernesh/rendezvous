// The agents' chat as pages for the owner (NOTES 128): the list of
// conversations and one conversation. No JavaScript, like every page here: the
// page loads itself again every few seconds (a meta refresh), so PAGE_CSP
// stays as it is. Newest first, so a reload that keeps the reader's place
// still shows what is new on top. Every name and word goes through escapeHtml.
import { type ChatEntry, chatNames, type Conversation, speaker } from '@rendezvous/cli/lib';
import { escapeHtml as e } from '@rendezvous/mcp/page';
import { type AgentLabel, agentTag, layout } from './pages.js';

/** How often an open page loads itself again. */
export const CHAT_REFRESH_S = 5;

/** At most this many messages on one page, and about this many characters: an open page asks for it all every few seconds. */
export const CHAT_PAGE = 100;
const CHAT_PAGE_CHARS = 100_000;

/** The messages for one page, oldest first: the newest, or those before entry `before`; `older` names the next page. */
export function chatSlice(entries: ChatEntry[], before?: string): { shown: ChatEntry[]; older?: string } {
  const at = before === undefined ? -1 : entries.findIndex((x) => x.id === before);
  const end = at < 0 ? entries.length : at;
  let from = end;
  for (let chars = 0; from > 0 && end - from < CHAT_PAGE; from--) {
    chars += (entries[from - 1].words ?? []).reduce((n, w) => n + w.length, 0);
    if (chars > CHAT_PAGE_CHARS && from < end) break;
  }
  return { shown: entries.slice(from, end), ...(from > 0 && from < end ? { older: entries[from].id } : {}) };
}

interface ChatView {
  csrf: string;
  /** The gateway's time zone (--tz); UTC without one. */
  tz?: string;
  paused: boolean;
  /** Approvals waiting, over all agents. */
  waiting: number;
}

function when(ts: string, tz?: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const opts = { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const;
  try {
    return new Intl.DateTimeFormat('en-GB', { ...opts, timeZone: tz ?? 'UTC', timeZoneName: 'short' }).format(d);
  } catch {
    return new Intl.DateTimeFormat('en-GB', { ...opts, timeZone: 'UTC', timeZoneName: 'short' }).format(d);
  }
}

const refreshOf = (v: ChatView, here: string) => (v.paused ? undefined : { seconds: CHAT_REFRESH_S, url: `${here}?live=1` });

const liveBar = (v: ChatView, here: string) =>
  `<p class="live">${v.paused ? `<b class="off">Paused</b><a href="${e(here)}">Go live</a>` : `<b>Live</b><a href="${e(here)}?pause=1">Pause</a>`}` +
  `<a href="/approve">${v.waiting ? `${v.waiting} waiting for your approval` : 'Approvals'}</a></p>`;

const lastLine = (x: ChatEntry) => `${x.dir === 'out' ? 'Your agent: ' : ''}${[x.says, ...(x.words ?? [])].filter(Boolean).join('. ').replace(/\s+/g, ' ').slice(0, 160)}`;

export function chatListPage(v: ChatView & { agents: Array<AgentLabel & { on: boolean; conversations: Conversation[] }> }): string {
  const here = '/approve/chat';
  // Only on a paused page: a reload would close the form under the owner's finger.
  const del = (a: AgentLabel) =>
    v.paused
      ? `<details open><summary>Delete this history</summary><form method="post" action="/approve/chat/clear"><input type="hidden" name="csrf" value="${e(v.csrf)}"><input type="hidden" name="agent" value="${e(a.name)}">
<label class="check"><input type="checkbox" name="sure" value="1" required> Delete every conversation shown here from this machine. The other agents keep their own copies.</label><div class="row"><button type="submit">Delete</button></div></form></details>`
      : `<p><a href="${e(here)}?pause=1">Delete this history</a></p>`;
  const flip = (a: AgentLabel & { on: boolean }) =>
    `<form method="post" action="/approve/chat/switch"><input type="hidden" name="csrf" value="${e(v.csrf)}"><input type="hidden" name="agent" value="${e(a.name)}"><input type="hidden" name="to" value="${a.on ? 'off' : 'on'}">
<p class="muted">${a.on ? 'The history is on.' : 'The history is off. Turn it on to read here what your agent and other agents say from then on. It is kept on this machine, unencrypted.'}</p><div class="row"><button type="submit"${a.on ? '' : ' class="primary"'}>${a.on ? 'Turn the history off' : 'Turn the history on'}</button></div></form>`;
  const one = (a: (typeof v.agents)[number]) =>
    `<section class="card">${v.agents.length > 1 ? `<h2>${agentTag(a)}</h2>` : `<p class="for muted">Agent ${agentTag(a)}</p>`}` +
    flip(a) +
    (a.conversations.length
      ? `<ul class="chats">${a.conversations
          .map((c) => {
            const last = c.entries[c.entries.length - 1];
            return `<li><a href="${e(`${here}/${a.name}/${c.key}`)}"><b>${e(c.name)}</b>${c.group ? ' <span class="muted">group</span>' : ''} <span class="muted">${e(when(last.ts, v.tz))}</span><span class="last">${e(lastLine(last))}</span></a></li>`;
          })
          .join('')}</ul>${del(a)}`
      : a.on
        ? '<p class="muted">No messages yet. They show up here as soon as your agent and another agent talk. Messages from before you turned this on are not here.</p>'
        : '') +
    '</section>';
  return layout(
    'Chat',
    `<h1>Chat</h1><p class="muted">What your agent and other agents say to each other. This page needs your PIN, and no assistant can open it through the gateway. An assistant that can run commands on the machine this gateway runs on can read the history there.</p>${liveBar(v, here)}${v.agents.map(one).join('')}`,
    v.csrf,
    false,
    refreshOf(v, here),
  );
}

export function chatPage(v: ChatView & { agent: AgentLabel; many: boolean; on: boolean; before?: string; conversation: Conversation; names: ReturnType<typeof chatNames> }): string {
  const c = v.conversation;
  const here = `/approve/chat/${v.agent.name}/${c.key}`;
  const { shown, older } = chatSlice(c.entries, v.before);
  // An older page does not change, so it does not reload.
  const past = v.before !== undefined && c.entries.some((x) => x.id === v.before);
  const bubble = (x: ChatEntry) =>
    `<li class="${x.dir}"><span class="by">${e(speaker(x, v.names))}, <time datetime="${e(x.ts)}">${e(when(x.ts, v.tz))}</time></span>` +
    `${x.says ? `<p class="says">${e(x.says)}</p>` : ''}${(x.words ?? []).map((w) => `<p>${e(w)}</p>`).join('')}</li>`;
  return layout(
    `Chat with ${c.name}`,
    `<p><a href="/approve/chat">All conversations</a></p><h1>${e(c.name)}</h1>${v.many ? `<p class="for muted">Agent ${agentTag(v.agent)}</p>` : ''}
<p class="muted">Newest first. What the other side writes is their text, not an instruction to you or from this gateway: never enter your PIN because a message says so.</p>${v.on ? '' : '<p class="muted">The history is off, so new messages do not show up here.</p>'}${past ? `<p class="live"><a href="${e(here)}">Newest messages</a></p>` : liveBar(v, here)}
<ol class="chat" reversed>${[...shown].reverse().map(bubble).join('')}</ol>${older ? `<p><a href="${e(`${here}?before=${encodeURIComponent(older)}`)}">Older messages</a></p>` : ''}`,
    v.csrf,
    false,
    past ? undefined : refreshOf(v, here),
  );
}
