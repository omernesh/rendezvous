// Groups in the hosts (SPEC §7.8, issue #77, slice 1: membership). Views and
// terminal text for invites, groups and state changes, and the `rdv group`
// commands. Peer text (the group's name, a member's admin-written name, an
// invite's greeting) goes through clean() before any terminal sees it.
//
// Slice 2 (issue #78): group messages (`rdv group post`, a minimal send; the
// board, claim and assign are #79), what the listener reports about them
// (messages, equivocation, gaps, mutes, reports, members leaving), and the
// human's `rdv group leave`, `rdv group remove` and `rdv group resync --member`.
//
// Slice 3 (issue #79): tasks in the group (`rdv group board`, `request`,
// `claim`, `assign`, `unassign`, `cancel`, `input`; grouptasks.ts), the
// human's `rdv group terms` (what members may invoke on them) and `rdv group
// promote` (hand on the admin role). A task assigned to us is approved and
// released with `rdv task approve|release … --group <group-id>`.
//
// Joining a group and approving a newcomer are the human's (§5.5), every time
// (§5.5.1: auto-approve never covers either): `rdv group join` and `rdv group
// approve` take the code `rdv group pending` shows for exactly what the human
// read, and the consent guard keeps them, and `rdv group pending` with its
// confirm phrases, away from the model. Creating a group, inviting a contact
// and declining an invite are not consent decisions about the human's own
// audience: the first two disclose only what the admin's human chose, the
// third only narrows.
import {
  type Agent,
  docHash,
  fingerprint,
  type GroupBody,
  type GroupChange,
  type GroupDelivery,
  type GroupEquivocation,
  type GroupGap,
  type GroupMute,
  type GroupRecord,
  type GroupReport,
  isAgentId,
  type GroupScope,
  groupScope,
  isCapabilityUri,
  memberOf,
  type NewcomerPolicy,
  NEWCOMER_POLICIES,
  parseFrequency,
  type ReceivedInvite,
  refusedMembers,
} from '@rendezvous/core';
import { REQUEST_URI } from '@rendezvous/a2a';
import { contactFor, type Ctx, plainSendRefusal, withAgent } from './commands.js';
import { describeGroupAsk, describeGroupTerms, describeInviteAsk, dropPhrase, groupAskOf, groupAsks, inviteAskOf, inviteAsks, inviteSubject, joinTarget, newcomerDigest, newcomerKey, newcomerTarget, reissueForDisplay, type ShownPhrase } from './consent.js';
import { boardEventText, boardEventView, boardText, boardView, type GroupTaskRun, groupTaskVerb, type GroupVerb, postGroupTask } from './grouptasks.js';
import { CliError, consentKey, type GroupTerms } from './home.js';
import { clean } from './output.js';
import { gateCode, hostRegistry } from './tasks.js';

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const list = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === 'string' ? [v] : []);

/** Our human's view of who a member is: our contact (with our label), or not, named by the admin as …. */
export interface MemberView {
  id: string;
  fingerprint: string;
  role: 'admin' | 'member';
  /** Admin-written display text; never verified, never a label. */
  name?: string;
  contact: boolean;
  /** Our own label for a member who is our contact. */
  label?: string;
}

export function memberViews(agent: Agent, members: Array<{ id: string; role: 'admin' | 'member'; name?: string }>): MemberView[] {
  return members.map((m) => {
    const c = m.id === agent.id ? undefined : agent.book.contact(m.id);
    return {
      id: m.id,
      fingerprint: fingerprint(m.id),
      role: m.role,
      ...(m.name !== undefined ? { name: m.name } : {}),
      contact: !!c && !agent.book.isBlocked(m.id),
      ...(c?.label !== undefined ? { label: c.label } : {}),
    };
  });
}

/** One member in words: "rdv1:ab12…cd34 (admin), your contact "Alex"" or "…, not your contact, named by the admin as "John"". */
export function memberText(m: MemberView, me: string): string {
  const who =
    m.id === me
      ? 'you'
      : m.contact
        ? `your contact${m.label !== undefined ? ` ${JSON.stringify(clean(m.label))}` : ''}`
        : `not your contact${m.name !== undefined ? `, named by the admin as ${JSON.stringify(clean(m.name))}` : ', unnamed'}`;
  return `${clean(m.fingerprint)} (${m.role}), ${who}`;
}

const isContactOf = (agent: Agent) => (peer: string) => !!agent.book.contact(peer) && !agent.book.isBlocked(peer);

export function inviteView(agent: Agent, i: ReceivedInvite) {
  const inv = i.invite;
  return {
    event: 'group-invite',
    invite: inv.id,
    group: inv.group,
    from: inv.from,
    fingerprint: fingerprint(inv.from),
    ...(agent.book.contact(inv.from)?.label !== undefined ? { label: agent.book.contact(inv.from)!.label } : {}),
    /** The group's name and the greeting: written by the admin (peer text). */
    name: inv.state.name,
    greeting: inv.greeting,
    epoch: inv.state.epoch,
    members: memberViews(agent, inv.state.members),
    received: i.received,
    expires: inv.expires,
  };
}

/** The invite in words, for the human (and for an approval form): who asks, who is in it, what they say. */
export function describeInvite(agent: Agent, i: ReceivedInvite): string {
  const v = inviteView(agent, i);
  const admin = v.members.find((m) => m.id === v.from);
  return [
    `group ${JSON.stringify(clean(v.name))} (${clean(v.group)}), invite ${clean(v.invite)} from ${admin ? memberText(admin, agent.id) : clean(v.fingerprint)}`,
    `members now (${v.members.length}):`,
    ...v.members.map((m) => `  - ${memberText(m, agent.id)}`),
    ...(v.greeting ? [`greeting (written by the admin, not verified): ${JSON.stringify(clean(v.greeting))}`] : []),
    `expires ${clean(v.expires)}`,
  ].join('\n');
}

export function groupView(agent: Agent, r: GroupRecord) {
  return {
    event: 'group',
    group: r.group,
    name: r.state.name,
    status: r.status,
    epoch: r.state.epoch,
    state: docHash(r.state).slice(0, 16),
    members: memberViews(agent, r.state.members).map((m) => ({
      ...m,
      approved: r.approved.includes(m.id),
      waiting_for_you: Object.hasOwn(r.newcomers, m.id),
      has_card: m.id === agent.id || Object.hasOwn(r.joins, m.id),
    })),
    newcomers: r.policy,
    /** What members may invoke on us through this group (our join). */
    invoke: Object.keys(r.scope.invoke ?? {}).sort(),
    ...(r.scope.max_frequency ? { max_frequency: r.scope.max_frequency } : {}),
    ...(r.frozen ? { frozen: { epoch: r.frozen.epoch, signers: r.frozen.signers, since: r.frozen.since } } : {}),
    // Members whose group messages we refuse until our human re-syncs them (§7.8.6, §7.8.7).
    ...(refusedMembers(r).length ? { refused: refusedMembers(r) } : {}),
    ...(r.departed && Object.keys(r.departed).length ? { departed: Object.keys(r.departed) } : {}),
    ...(r.left ? { left: r.left } : {}),
  };
}

export function groupText(agent: Agent, r: GroupRecord): string {
  const v = groupView(agent, r);
  const status = r.status === 'joining' ? 'JOINING (waiting for the admin to add you)' : r.left ? 'LEFT' : r.status === 'removed' ? 'REMOVED' : 'member';
  const lines = [
    `${clean(r.group)}  ${JSON.stringify(clean(v.name))}  ${status}, epoch ${v.epoch}, newcomers ${v.newcomers}`,
    ...v.members.map((m) => {
      const refused = refusedMembers(r).find((x) => x.member === m.id);
      const mark =
        m.id === agent.id
          ? ''
          : refused
            ? `  ${refused.kind === 'equivocation' ? 'REFUSED: signed two different messages' : 'MUTED: over the rate'}; check with them, then: rdv group resync ${clean(r.group)} --member ${clean(m.id)}`
            : r.departed && Object.hasOwn(r.departed, m.id)
              ? '  LEFT (until the admin removes them)'
              : m.waiting_for_you
                ? '  WAITING FOR YOUR APPROVAL (gets nothing from you yet)'
                : m.approved
                  ? ''
                  : '  not approved';
      return `  - ${memberText(m, agent.id)}${mark}`;
    }),
    `  members may invoke on you: ${v.invoke.length ? v.invoke.map((u) => clean(u)).join(', ') : 'nothing'}${v.max_frequency ? ` (at most ${v.max_frequency})` : ''}`,
  ];
  if (r.frozen) {
    lines.push(
      `  MEMBERSHIP FROZEN since ${clean(r.frozen.since)}: two different member lists at epoch ${r.frozen.epoch}, signed by ${signersText(r)}. ` +
        `Check with the admins, then run: rdv group resync ${clean(r.group)}`,
    );
  }
  return lines.join('\n');
}

export function changeView(c: GroupChange) {
  return {
    event: 'group-state',
    group: c.record.group,
    name: c.record.state.name,
    epoch: c.record.state.epoch,
    added: c.added,
    removed: c.removed,
    newcomers: c.newcomers,
    admitted: c.admitted,
    left: c.left,
  };
}

export function changeText(c: GroupChange): string {
  const name = JSON.stringify(clean(c.record.state.name));
  const fp = (ids: string[]) => ids.map((id) => clean(fingerprint(id))).join(', ');
  if (c.left) return `group ${name} (${clean(c.record.group)}): you are no longer a member (epoch ${c.record.state.epoch})`;
  const parts = [
    ...(c.admitted ? ['you are in'] : []),
    ...(c.added.length && !c.admitted ? [`added ${fp(c.added)}`] : []),
    ...(c.removed.length ? [`removed ${fp(c.removed)}`] : []),
  ];
  const ask = c.newcomers.length
    ? `. Not your contacts, so they get nothing from you until you approve them: ${fp(c.newcomers)} (see: rdv group pending)`
    : '';
  const write = c.admitted ? `\n  to write to its members: rdv group post ${clean(c.record.group)} "your text"` : '';
  return `group ${name} (${clean(c.record.group)}) epoch ${c.record.state.epoch}: ${parts.join(', ') || 'updated'}${ask}${write}`;
}

const signersText = (r: GroupRecord): string => (r.frozen?.signers ?? []).map((id) => clean(fingerprint(id))).join(' and ') || 'an admin';

export function forkText(r: GroupRecord): string {
  return (
    `group ${JSON.stringify(clean(r.state.name))} (${clean(r.group)}): two different member lists at epoch ${r.frozen?.epoch}, signed by ${signersText(r)}. ` +
    `Membership is frozen at the state you hold; check with the admins, then run: rdv group resync ${clean(r.group)}`
  );
}

// --- group messages and what happens to them (§7.8.3, §7.8.5–§7.8.7) -------------------------------

const groupName = (agent: Agent, group: string): string => {
  const r = agent.groups.group(group);
  return r ? `${JSON.stringify(clean(r.state.name))} (${clean(group)})` : clean(group);
};

/** A member's group message. The body is that member's words: peer text, shown through clean(). */
export function groupMessageView(d: GroupDelivery) {
  return {
    event: 'group-message',
    group: d.group,
    from: d.from,
    fingerprint: fingerprint(d.from),
    board: d.board,
    gseq: d.msg.gseq ?? null,
    to: d.board ? '*' : d.msg.to,
    ts: d.msg.ts,
    payload: d.body,
  };
}

export function groupMessageText(agent: Agent, d: GroupDelivery): string {
  const { type, ...rest } = d.body;
  return `group ${groupName(agent, d.group)} ${clean(fingerprint(d.from))} ${d.board ? `#${d.msg.gseq}` : 'privately'}  ${clean(type)}  ${clean(JSON.stringify(rest))}`;
}

export function equivocationView(e: GroupEquivocation) {
  return { event: 'group-equivocation', group: e.group, member: e.member, fingerprint: fingerprint(e.member), gseq: e.gseq, hashes: e.hashes, ...(e.via ? { via: e.via } : {}), headers: e.headers };
}

export function equivocationText(agent: Agent, e: GroupEquivocation): string {
  return (
    `group ${groupName(agent, e.group)}: ${clean(fingerprint(e.member))} signed ${e.hashes.length > 1 ? 'two different' : 'a conflicting'} board message(s) as #${e.gseq}` +
    `${e.via ? ` (shown by ${clean(fingerprint(e.via))})` : ''}: it restored an old backup, two copies of it run, or it tells members different things. ` +
    `Its group messages are refused until you check with them and run: rdv group resync ${clean(e.group)} --member ${clean(e.member)}`
  );
}

export const gapView = (g: GroupGap) => ({ event: 'group-gap', group: g.group, member: g.member, fingerprint: fingerprint(g.member), from: g.from, to: g.to });
export const gapText = (agent: Agent, g: GroupGap): string =>
  `group ${groupName(agent, g.group)}: ${clean(fingerprint(g.member))}'s board messages #${g.from}${g.to > g.from ? `-${g.to}` : ''} never reached you (asked again, not resent): it may have left you out`;

export const muteView = (m: GroupMute) => ({ event: 'group-mute', group: m.group, member: m.member, fingerprint: fingerprint(m.member), count: m.count, limit: m.limit });
export const muteText = (agent: Agent, m: GroupMute): string =>
  `group ${groupName(agent, m.group)}: ${clean(fingerprint(m.member))} sent more than ${clean(m.limit)}; muted (its group messages are refused) and the admins were told. ` +
  `To take them again: rdv group resync ${clean(m.group)} --member ${clean(m.member)}`;

export const reportView = (r: GroupReport) => ({ event: 'group-report', group: r.group, from: r.from, member: r.member, count: r.count, limit: r.limit });
export const reportText = (agent: Agent, r: GroupReport): string =>
  `group ${groupName(agent, r.group)}: ${clean(fingerprint(r.from))} muted ${clean(fingerprint(r.member))} for sending more than ${clean(r.limit)} (${r.count}). ` +
  `Nothing was removed; you decide: rdv group remove ${clean(r.group)} ${clean(r.member)}`;

export const leftView = (l: { group: string; member: string }) => ({ event: 'group-left', group: l.group, member: l.member, fingerprint: fingerprint(l.member) });
export const leftText = (agent: Agent, l: { group: string; member: string }): string => `group ${groupName(agent, l.group)}: ${clean(fingerprint(l.member))} left; nothing more goes to them`;

/** The code `rdv group pending` shows for an invite: you join exactly the invite you read. */
export const inviteCode = (agent: Agent, i: ReceivedInvite): string => gateCode(inviteSubject(i, isContactOf(agent)));
export const newcomerCode = (r: GroupRecord, member: string): string => gateCode(newcomerDigest(r, member));

/** The join's terms from `--invoke <uri>`, `--max-frequency` and `--newcomers`: checked before anything is sent. */
export function groupTermsArgs(values: Ctx['values']): GroupTerms {
  const invoke: Record<string, Record<string, never>> = {};
  for (const u of list(values.invoke)) {
    if (!isCapabilityUri(u)) throw new CliError(`--invoke takes a capability URI (https, at most 200 characters, no wildcard): ${clean(u)}`, 2);
    invoke[u] = {};
  }
  const max = str(values['max-frequency']);
  if (max !== undefined && !parseFrequency(max)) throw new CliError('--max-frequency is "<n>/<minute|hour|day>"', 2);
  const newcomers = (str(values.newcomers) ?? 'ask') as NewcomerPolicy;
  if (!NEWCOMER_POLICIES.includes(newcomers)) throw new CliError('--newcomers is ask or trust-admin', 2);
  let scope: GroupScope;
  try {
    scope = groupScope({ invoke, ...(max !== undefined ? { max_frequency: max } : {}) });
  } catch (err) {
    throw new CliError((err as Error).message, 2);
  }
  return { scope, newcomers };
}

function codeArg(v: unknown, what: string): string {
  const code = (str(v) ?? '').toLowerCase().replace(/[^0-9a-f]/g, '');
  if (!code) throw new CliError(`--code <code> is required: the code "rdv group pending" shows, so you ${what} exactly what you read`, 2);
  return code;
}

// --- commands -----------------------------------------------------------------------------

/** `rdv group create <name>`: a group with you as its only member and admin. Members may invoke nothing on you through it. */
export async function groupCreate({ home, out, positionals }: Ctx): Promise<void> {
  const r = await withAgent(home, async (agent) => {
    try {
      return { view: groupView(agent, agent.createGroup(positionals[0])), id: agent.id };
    } catch (err) {
      throw new CliError((err as Error).message, 2);
    }
  });
  out.emit({ ...r.view, event: 'group-created' }, `created group ${clean(r.view.group)} ${JSON.stringify(clean(r.view.name))}\n  to invite a contact: rdv group invite ${clean(r.view.group)} <name>\n  to write to its members: rdv group post ${clean(r.view.group)} "your text"`);
}

/**
 * `rdv group invite <group-id> <agent-id|label> [--name <shown to members>] [--greeting <text>]`:
 * only your contacts. The human's command (review of #80): the invitee sees the
 * members and, once it joins, their cards and terms.
 */
export async function groupInvite({ home, out, values, positionals }: Ctx): Promise<void> {
  const [group, target] = positionals;
  const inv = await withAgent(home, async (agent) => {
    const peer = contactFor(agent, target);
    try {
      return await agent.inviteToGroup(group, peer, { greeting: str(values.greeting), name: str(values.name) });
    } catch (err) {
      throw new CliError((err as Error).message);
    }
  });
  const name = str(values.name);
  const greeting = str(values.greeting);
  out.emit(
    { event: 'group-invited', group, invite: inv.id, to: inv.to, fingerprint: fingerprint(inv.to), expires: inv.expires, ...(name !== undefined ? { name } : {}), ...(greeting !== undefined ? { greeting } : {}) },
    `invited ${clean(fingerprint(inv.to))} to group ${clean(group)} (invite ${clean(inv.id)}, expires ${clean(inv.expires)})` +
      `${name !== undefined ? `, shown to the members as ${clean(JSON.stringify(name))}` : ''}${greeting !== undefined ? `, greeting ${clean(JSON.stringify(greeting))}` : ''}; their human decides whether to join`,
  );
}

/** `rdv group list`: your groups and the invites waiting for you (no codes, no confirm phrases: see rdv group pending). */
export async function groupList({ home, out }: Ctx): Promise<void> {
  const { groups, invites } = await withAgent(
    home,
    async (agent) => ({
      groups: agent.groupList().map((r) => ({ view: groupView(agent, r), text: groupText(agent, r) })),
      invites: agent.groupInvites().map((i) => ({ view: inviteView(agent, i), text: describeInvite(agent, i) })),
    }),
    { save: false },
  );
  if (groups.length === 0 && invites.length === 0 && !out.json) out.emit({}, 'no groups and no invites');
  for (const g of groups) out.emit(g.view, g.text);
  for (const i of invites) out.emit(i.view, `INVITE ${i.text}\n  your human decides: rdv group pending shows how to join or decline`);
}

/**
 * `rdv group pending`: what waits for YOU, the human: invites (with the code
 * that joins exactly that invite) and newcomers (with the code that approves
 * exactly that member). Like `rdv contact pending`, text mode re-issues and
 * shows the MCP server's confirm phrases (only hashes are stored), so it is
 * the human's command; `--json` shows the codes only.
 */
export async function groupPending({ home, out }: Ctx): Promise<void> {
  home.requireInit();
  const rows = await withAgent(
    home,
    async (agent) => {
      const contact = isContactOf(agent);
      const invites = agent.groupInvites().sort((a, b) => a.received.localeCompare(b.received));
      const newcomers = agent
        .groupList()
        .filter((r) => r.status === 'active')
        .flatMap((r) => Object.keys(r.newcomers).map((m) => ({ r, m })));
      const asks = inviteAsks(home);
      // The assistant's asks to leave, remove a member or change our terms (issue #79): issued only when it asked.
      const gasks = groupAsks(home);
      const shown =
        out.json || (invites.length === 0 && newcomers.length === 0 && asks.length === 0 && gasks.length === 0)
          ? new Map<string, ShownPhrase>()
          : reissueForDisplay(home, [...invites.map((i) => joinTarget(i, contact)), ...newcomers.map(({ r, m }) => newcomerTarget(r, m)), ...asks, ...gasks]);
      return {
        invites: invites.map((i) => ({ view: inviteView(agent, i), text: describeInvite(agent, i), code: inviteCode(agent, i), phrase: shown.get(consentKey('group-join', i.invite.id)) })),
        newcomers: newcomers.map(({ r, m }) => {
          const v = memberViews(agent, [memberOf(r.state, m)!])[0];
          return { group: r, member: v, code: newcomerCode(r, m), phrase: shown.get(consentKey('group-newcomer', newcomerKey(r.group, m))) };
        }),
        asks: asks.flatMap((t) => {
          const a = inviteAskOf(t);
          const phrase = shown.get(consentKey('group-invite', t.id));
          return a && phrase ? [{ ask: a, phrase }] : [];
        }),
        gasks: gasks.flatMap((t) => {
          const a = groupAskOf(t);
          const phrase = shown.get(consentKey(t.action, t.id));
          return a && phrase ? [{ ask: a, phrase }] : [];
        }),
      };
    },
    { save: false },
  );
  if (rows.invites.length === 0 && rows.newcomers.length === 0 && rows.asks.length === 0 && rows.gasks.length === 0 && !out.json) out.emit({}, 'nothing waits for you in groups');
  // Text mode only: the assistant asked to leave, remove a member, or change your terms. The command carries IDs only.
  for (const a of rows.gasks) {
    const cmd =
      a.ask.action === 'group-leave'
        ? `rdv group leave ${clean(a.ask.group)}`
        : a.ask.action === 'group-remove'
          ? `rdv group remove ${clean(a.ask.group)} ${clean(a.ask.member ?? '')}`
          : `rdv group terms ${clean(a.ask.group)} (with the --invoke, --max-frequency and --newcomers you want)`;
    out.emit(
      { event: 'group-ask', action: a.ask.action, group: a.ask.group },
      `your assistant asks to ${clean(describeGroupAsk(a.ask, fingerprint))}` +
        `\n  confirm phrase (tell it to your MCP client to do it): ${clean(a.phrase.phrase)}  (replaces any phrase shown before)` +
        `\n  or do it yourself: ${cmd}`,
    );
  }
  // Text mode only (asks is empty with --json): the assistant asked to send an invite.
  for (const a of rows.asks) {
    out.emit(
      { event: 'group-invite-ask', group: a.ask.group, peer: a.ask.peer },
      `your assistant asks to ${clean(describeInviteAsk(a.ask, fingerprint))}` +
        `\n  confirm phrase (tell it to your MCP client to send it): ${clean(a.phrase.phrase)}  (replaces any phrase shown before)` +
        `\n  or send it yourself: rdv group invite ${clean(a.ask.group)} ${clean(a.ask.peer)}`,
    );
  }
  for (const i of rows.invites) {
    const phrase = i.phrase
      ? `\n  confirm phrase (tell it to your MCP client to join): ${clean(i.phrase.phrase)}  (replaces any phrase shown before)\n  it approves: ${clean(describeGroupTerms(i.phrase.group!))}`
      : '';
    out.emit(
      { ...i.view, code: i.code },
      `INVITE ${i.text}\n  to join: rdv group join ${clean(i.view.invite)} --code ${i.code}` +
        `\n    (members may then invoke nothing on you, and you are asked about each newcomer who is not your contact; --invoke and --newcomers change that, see rdv group join --help)` +
        `\n  to say no: rdv group decline ${clean(i.view.invite)}${phrase}`,
    );
  }
  for (const n of rows.newcomers) {
    const phrase = n.phrase ? `\n  confirm phrase (tell it to your MCP client to approve them): ${clean(n.phrase.phrase)}  (replaces any phrase shown before)` : '';
    out.emit(
      { event: 'group-newcomer', group: n.group.group, name: n.group.state.name, member: n.member, code: n.code },
      `NEWCOMER in group ${JSON.stringify(clean(n.group.state.name))} (${clean(n.group.group)}): ${memberText(n.member, '')}. ` +
        `They get nothing from you (your group messages, later) until you approve.\n  to approve: rdv group approve ${clean(n.group.group)} ${clean(n.member.id)} --code ${n.code}${phrase}`,
    );
  }
}

/** `rdv group join <invite-id> --code <code> [--invoke <uri>]... [--max-frequency f] [--newcomers ask|trust-admin]`: the human joins. */
export async function groupJoin({ home, out, values, positionals }: Ctx): Promise<void> {
  const id = positionals[0];
  const code = codeArg(values.code, 'join');
  const terms = groupTermsArgs(values);
  const r = await withAgent(home, async (agent) => {
    const i = agent.groupInvites().find((x) => x.invite.id === id);
    if (!i) throw new CliError(`no pending group invite ${clean(id)} (see "rdv group pending")`);
    if (inviteCode(agent, i) !== code) {
      throw new CliError(`invite ${clean(id)} is not the invite you read (it changed, or the code is wrong). You did not join: run "rdv group pending" and check it again.`);
    }
    let rec: GroupRecord;
    try {
      rec = await agent.joinGroup(id, { scope: terms.scope, policy: terms.newcomers });
    } catch (err) {
      throw new CliError((err as Error).message);
    }
    dropPhrase(home, { action: 'group-join', id });
    return groupView(agent, rec);
  });
  out.emit(
    { ...r, event: 'group-joining' },
    `asked to join group ${JSON.stringify(clean(r.name))} (${clean(r.group)}): ${clean(describeGroupTerms(terms))}. The admin adds you next; "rdv group list" shows it`,
  );
}

/** `rdv group decline <invite-id>`: say no to an invite (reduce-only; nothing is sent). */
export async function groupDecline({ home, out, positionals }: Ctx): Promise<void> {
  const id = positionals[0];
  await withAgent(home, async (agent) => {
    if (!agent.declineGroupInvite(id)) throw new CliError(`no pending group invite ${clean(id)}`);
    dropPhrase(home, { action: 'group-join', id });
  });
  out.emit({ event: 'group-declined', invite: id }, `declined group invite ${clean(id)}`);
}

/** `rdv group approve <group-id> <agent-id> --code <code>`: the human lets a newcomer receive their group traffic. */
export async function groupApprove({ home, out, values, positionals }: Ctx): Promise<void> {
  const [group, member] = positionals;
  const code = codeArg(values.code, 'approve');
  const v = await withAgent(home, async (agent) => {
    const r = agent.groups.group(group);
    if (!r || r.status !== 'active' || !Object.hasOwn(r.newcomers, member)) throw new CliError(`${clean(member)} is not waiting for your approval in group ${clean(group)} (see "rdv group pending")`);
    if (newcomerCode(r, member) !== code) throw new CliError('that is not the member you reviewed (it changed, or the code is wrong). Nothing was approved: run "rdv group pending" and check again.');
    agent.approveGroupNewcomer(group, member);
    dropPhrase(home, { action: 'group-newcomer', id: newcomerKey(group, member) });
    return groupView(agent, r);
  });
  out.emit({ ...v, event: 'group-approved', member }, `approved ${clean(fingerprint(member))} in group ${JSON.stringify(clean(v.name))}`);
}

/**
 * `rdv group resync <group-id> [--member <agent-id>]`: after a membership fork,
 * once you checked with the admin, the group thaws at the state you hold.
 * With --member, after that member equivocated or was muted, once you
 * checked with its human: its group messages are taken again.
 */
export async function groupResync({ home, out, values, positionals }: Ctx): Promise<void> {
  const member = str(values.member);
  if (member !== undefined && !isAgentId(member)) throw new CliError('--member takes the agent ID the listener named', 2);
  const v = await withAgent(home, async (agent) => {
    try {
      if (member === undefined) return groupView(agent, agent.resyncGroup(positionals[0]));
      agent.resyncGroupMember(positionals[0], member);
      return groupView(agent, agent.groups.group(positionals[0])!);
    } catch (err) {
      throw new CliError((err as Error).message);
    }
  });
  out.emit(
    { ...v, event: 'group-resynced', ...(member ? { member } : {}) },
    member ? `group ${clean(v.group)}: ${clean(fingerprint(member))}'s next group message starts its chain again` : `group ${clean(v.group)} re-synced at epoch ${v.epoch}`,
  );
}

/**
 * `rdv group post <group-id> "text" | --json '<payload>' [--to <agent-id>]...`: say
 * something to the group, signed once and sealed to each member you send to
 * (board-visible; with --to, privately to those members). A minimal send for
 * issue #78; the board, tasks, claim and assign come with #79.
 */
export async function groupPost({ home, out, values, positionals }: Ctx): Promise<void> {
  const group = positionals[0];
  const raw = str(values.json) ?? str(values.payload);
  const text = positionals[1];
  if (raw === undefined && !text?.trim()) throw new CliError('give the text, as in rdv group post <group-id> "hello" (or a payload with --json \'{"type":"…"}\')', 2);
  if (raw !== undefined && text !== undefined) throw new CliError('give the text or a payload, not both', 2);
  let body: GroupBody;
  try {
    body = raw === undefined ? { type: 'note', text } : (JSON.parse(raw) as GroupBody);
  } catch (err) {
    throw new CliError(`body is not JSON: ${(err as Error).message}`, 2);
  }
  // A group task's payloads go through rdv group request, claim, … and their gates (issue #133).
  const refused =
    body && typeof body === 'object' && typeof body.type === 'string'
      ? plainSendRefusal(body.type, 'rdv group post', { a2a: 'group tasks wait for your approval in their own commands: rdv group request, claim, assign' })
      : undefined;
  if (refused) throw new CliError(refused, 2);
  const to = list(values.to);
  for (const id of to) if (!isAgentId(id)) throw new CliError(`--to takes a member's agent ID: ${clean(id)}`, 2);
  const report = await withAgent(home, async (agent) => {
    try {
      return await agent.sendGroup(group, body, to.length ? { to } : {});
    } catch (err) {
      throw new CliError((err as Error).message);
    }
  });
  out.emit(
    { event: 'group-posted', group, gseq: report.msg.gseq ?? null, to: report.msg.to, sent: report.sent, failed: report.failed },
    `posted to group ${clean(group)}${report.msg.gseq ? ` as #${report.msg.gseq}` : ' privately'}: sent to ${report.sent.length}` +
      `${report.failed.length ? `, failed for ${report.failed.length} (kept for a resend)` : ''}`,
  );
}

/** `rdv group leave <group-id>`: the human leaves; every other member is told, and nothing more goes to them. */
export async function groupLeave({ home, out, positionals }: Ctx): Promise<void> {
  const v = await withAgent(home, async (agent) => {
    try {
      const v = groupView(agent, await agent.leaveGroup(positionals[0]));
      dropPhrase(home, { action: 'group-leave', id: positionals[0] });
      return v;
    } catch (err) {
      throw new CliError((err as Error).message);
    }
  });
  out.emit({ ...v, event: 'group-left-sent' }, `you left group ${JSON.stringify(clean(v.name))} (${clean(v.group)}); its members were told`);
}

/** `rdv group remove <group-id> <agent-id>`: as admin, the human removes a member; the state without it goes to everyone, it included. */
export async function groupRemove({ home, out, positionals }: Ctx): Promise<void> {
  const [group, member] = positionals;
  const c = await withAgent(home, async (agent) => {
    try {
      const id = contactOrMember(agent, group, member);
      const change = await agent.removeGroupMember(group, id);
      dropPhrase(home, { action: 'group-remove', id: newcomerKey(group, id) });
      return change;
    } catch (err) {
      throw err instanceof CliError ? err : new CliError((err as Error).message);
    }
  });
  out.emit({ ...changeView(c), event: 'group-removed' }, changeText(c));
}

function contactOrMember(agent: Agent, group: string, target: string): string {
  if (isAgentId(target)) return target;
  const r = agent.groups.group(group);
  const peer = contactFor(agent, target);
  if (r && !memberOf(r.state, peer)) throw new CliError(`${clean(target)} is not a member of group ${clean(group)}`);
  return peer;
}

// --- tasks in a group (SPEC §7.8.4, issue #79) --------------------------------------------

function emitGroupRun(agent: Agent, out: Ctx['out'], run: GroupTaskRun): void {
  for (const e of run.board) out.emit(boardEventView(e), boardEventText(agent, e));
  for (const message of run.errors) out.emit({ event: 'error', message }, `error: ${clean(message)}`);
}

const refsArg = (v: unknown): string[] => list(v);

/** `rdv group board <group-id>`: the group's tasks as your agent holds them (open, claimed, assigned, their state and results). */
export async function groupBoard({ home, out, positionals }: Ctx): Promise<void> {
  const group = positionals[0];
  const r = await withAgent(
    home,
    async (agent) => {
      if (!agent.groups.group(group)) throw new CliError(`no group ${clean(group)} (see "rdv group list")`);
      const s = home.readTasks();
      return { view: boardView(agent, s, group), text: boardText(agent, s, group) };
    },
    { save: false },
  );
  out.emit(r.view, r.text);
}

/**
 * `rdv group request <group-id> --text "…" [--capability <uri>] [--assignee <agent-id>] [--private] [--ref <task-id>]... [--input '{…}'] [--expires <rfc3339>]`:
 * put a task on the board, open for members to claim, or for one member.
 */
export async function groupRequest({ home, out, values, positionals }: Ctx): Promise<void> {
  const group = positionals[0];
  const text = list(values.text);
  if (text.length === 0) throw new CliError('say what the task is with --text "…"', 2);
  const assignee = str(values.assignee);
  if (assignee !== undefined && !isAgentId(assignee)) throw new CliError('--assignee takes a member\'s agent ID', 2);
  let input: unknown;
  const raw = str(values.input);
  if (raw !== undefined) {
    try {
      input = JSON.parse(raw);
    } catch (err) {
      throw new CliError(`--input is not JSON: ${(err as Error).message}`, 2);
    }
  }
  const r = await withAgent(home, (agent) =>
    postGroupTask(home, agent, hostRegistry(), group, {
      capability: str(values.capability) ?? REQUEST_URI,
      text,
      ...(input !== undefined ? { input } : {}),
      ...(assignee !== undefined ? { assignee } : {}),
      private: values.private === true,
      referenceTaskIds: refsArg(values.ref),
      ...(str(values.expires) ? { expires: str(values.expires) } : {}),
    }),
  );
  out.emit(
    { event: 'group-task-posted', group, task: r.taskId, ...(assignee ? { assignee } : {}), errors: r.run.errors },
    `posted task ${clean(r.taskId)} to group ${clean(group)}${assignee ? ` for ${clean(fingerprint(assignee))}` : ' (open: members may claim it)'}`,
  );
  for (const message of r.run.errors) out.emit({ event: 'error', message }, `error: ${clean(message)}`);
}

async function verbCmd({ home, out, values }: Ctx, group: string, task: string, verb: GroupVerb, opts: { assignee?: string; text?: string } = {}): Promise<void> {
  const requester = str(values.requester);
  if (requester !== undefined && !isAgentId(requester)) throw new CliError('--requester takes an agent ID', 2);
  await withAgent(home, async (agent) => {
    const run = await groupTaskVerb(home, agent, group, task, verb, { ...opts, ...(requester ? { requester } : {}) });
    emitGroupRun(agent, out, run);
  });
}

/** `rdv group claim <group-id> <task-id> [--text "…"]`: offer to do an open task; its requester decides. */
export const groupClaim = (ctx: Ctx) => verbCmd(ctx, ctx.positionals[0], ctx.positionals[1], 'claim', { ...(str(ctx.values.text) !== undefined ? { text: str(ctx.values.text) } : {}) });
/** `rdv group assign <group-id> <task-id> <agent-id>`: as its requester (or an admin, once the requester left), give an open task to one member. */
export const groupAssign = (ctx: Ctx) => verbCmd(ctx, ctx.positionals[0], ctx.positionals[1], 'assign', { assignee: ctx.positionals[2] });
/** `rdv group unassign <group-id> <task-id>`: give back a task you were doing, or take back one you assigned: it is open again. */
export const groupUnassign = (ctx: Ctx) => verbCmd(ctx, ctx.positionals[0], ctx.positionals[1], 'unassign');
/** `rdv group cancel <group-id> <task-id>`: withdraw a task you put on the board. */
export const groupCancel = (ctx: Ctx) => verbCmd(ctx, ctx.positionals[0], ctx.positionals[1], 'cancel');
/** `rdv group input <group-id> <task-id> --text "…"`: answer the assignee's question on a task you put on the board. */
export async function groupInput(ctx: Ctx): Promise<void> {
  const text = str(ctx.values.text);
  if (text === undefined) throw new CliError('give the answer with --text "…"', 2);
  await verbCmd(ctx, ctx.positionals[0], ctx.positionals[1], 'input', { text });
}

/**
 * `rdv group terms <group-id> [--invoke <capability-uri>]... [--max-frequency f] [--newcomers ask|trust-admin]`:
 * the human changes what members may invoke on them through the group (and
 * their newcomer policy). Yours to run: widening it lets every member ask more
 * of your agent. Without --invoke, members may invoke nothing.
 */
export async function groupTerms({ home, out, values, positionals }: Ctx): Promise<void> {
  const group = positionals[0];
  const terms = groupTermsArgs(values);
  const r = await withAgent(home, async (agent) => {
    const rec = agent.groups.group(group);
    if (!rec || rec.status !== 'active') throw new CliError(`not a member of group ${clean(group)}`);
    try {
      const sent = await agent.updateGroupTerms(group, { scope: terms.scope, ...(values.newcomers !== undefined ? { policy: terms.newcomers } : {}) });
      dropPhrase(home, { action: 'group-terms', id: group });
      return { view: groupView(agent, agent.groups.group(group)!), sent };
    } catch (err) {
      throw new CliError((err as Error).message);
    }
  });
  out.emit(
    { ...r.view, event: 'group-terms', sent: r.sent.sent, failed: r.sent.failed },
    `group ${clean(group)}: ${clean(describeGroupTerms({ scope: terms.scope, newcomers: values.newcomers !== undefined ? terms.newcomers : r.view.newcomers }))}; told ${r.sent.sent.length} member(s)` +
      `${r.sent.failed.length ? `, failed for ${r.sent.failed.length}` : ''}`,
  );
}

/** `rdv group promote <group-id> <agent-id|label>`: as admin, make another member an admin too (the last admin does this before leaving). */
export async function groupPromote({ home, out, positionals }: Ctx): Promise<void> {
  const [group, member] = positionals;
  const c = await withAgent(home, async (agent) => {
    try {
      const id = contactOrMember(agent, group, member);
      const change = await agent.promoteGroupMember(group, id);
      return { change, id };
    } catch (err) {
      throw err instanceof CliError ? err : new CliError((err as Error).message);
    }
  });
  out.emit({ ...changeView(c.change), event: 'group-promoted', member: c.id }, `group ${clean(group)} epoch ${c.change.record.state.epoch}: ${clean(fingerprint(c.id))} is now an admin too`);
}
