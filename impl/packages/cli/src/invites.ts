// Invite links (SPEC §5.2.3, NOTES 101): `rdv invite create|list|revoke`
// for the inviter's human, `rdv invite accept <link>` (and `rdv init
// --invite`) for the invitee. Shared with the MCP server.
import {
  type Agent,
  cleanLabel,
  type CreatedInvite,
  fingerprint,
  type GrantScope,
  type Invite,
  INVITE_TIERS,
  inviteExpired,
  inviteQrUrl,
  inviteRef,
  inviteShareText,
  type InviteStanding,
  type InviteView,
  parseInvite,
  type Tier,
} from '@rendezvous/core';
import { REQUEST_URI } from '@rendezvous/a2a';
import { ACCEPT_GREETING, type Ctx, invokeScope, processTty, tierOf, type Tty, withAgent } from './commands.js';
import { CliError, type Home } from './home.js';
import { clean } from './output.js';

/**
 * TEST ONLY: relays an invite link may name although they are not public
 * `wss://` hosts (the in-memory test relay is `ws://127.0.0.1:…`), from
 * `RDV_TEST_UNSAFE_INVITE_RELAYS` (comma-separated exact URLs). Never set it
 * otherwise: an invite's relays are someone else's text (review of PR #120).
 * Honoured only when `NODE_ENV` is `test` (vitest sets it, and the `rdv`
 * processes the tests spawn inherit it), so a stray variable in a real
 * environment opens nothing (re-review of PR #120).
 */
export function unsafeInviteRelays(extra: readonly string[] = [], env: NodeJS.ProcessEnv = process.env): string[] {
  const listed = env.NODE_ENV === 'test' ? (env.RDV_TEST_UNSAFE_INVITE_RELAYS ?? '').split(',').map((s) => s.trim()).filter(Boolean) : [];
  return [...listed, ...extra];
}

/** How long an invite lasts: a duration (12h, 7d, 2w) or an RFC 3339 time, at most 30 days. Default 7 days. */
export function parseInviteExpiry(v: string | undefined, now = new Date()): string {
  const t = now.getTime();
  if (v === undefined) return new Date(t + 7 * 86_400_000).toISOString();
  const m = /^\s*(\d{1,4})\s*([hdw])\s*$/i.exec(v);
  const unit: Record<string, number> = { h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 };
  const at = m ? t + Number(m[1]) * unit[m[2].toLowerCase()] : Date.parse(v.trim());
  if (!Number.isFinite(at) || (!m && !/^\d{4}-\d{2}-\d{2}T/.test(v.trim()))) throw new CliError('--expires takes a duration (12h, 7d, 2w) or an RFC 3339 time', 2);
  if (at <= t) throw new CliError('--expires must be in the future', 2);
  if (at - t > 30 * 86_400_000) throw new CliError('an invite may last at most 30 days', 2);
  return new Date(at).toISOString();
}

/** The tier an invite gives: friend and below (a link can be forwarded). */
export function inviteTier(t: Tier | undefined): Tier {
  const tier = t ?? 'friend';
  if (!(INVITE_TIERS as readonly string[]).includes(tier)) {
    throw new CliError(`an invite can give tiers ${INVITE_TIERS.join(', ')}; grant "${tier}" to the contact once they are one`, 2);
  }
  return tier;
}

/** What `rdv invite create` and `rdv_invite` "create" return: the link, shown once, and a message ready to send. */
export interface InviteResult {
  invite_id: string;
  url: string;
  share_text: string;
  /** A page that shows the link as a QR code, for someone next to the inviter. */
  qr_url: string;
  expires: string;
  tier: Tier;
  scope: GrantScope;
  name?: string;
  label?: string;
}

/**
 * Make an invite (the owner's decision, already taken). Call inside `withAgent`.
 * `name` goes into the link (only when the human asked: it makes the link
 * longer, NOTES 105); `from` names the inviter in the share text only.
 */
export function createInviteIn(agent: Agent, opts: { tier: Tier; scope?: GrantScope; expires: string; name?: string; label?: string; from?: string; standing?: InviteStanding; via?: 'assistant'; suggestedLabel?: string }): InviteResult {
  let made: CreatedInvite;
  try {
    made = agent.createInvite({ tier: opts.tier, scope: opts.scope, expires: opts.expires, name: opts.name, label: opts.label, standing: opts.standing, via: opts.via, suggestedLabel: opts.suggestedLabel });
  } catch (err) {
    throw new CliError((err as Error).message, 2);
  }
  return {
    invite_id: made.invite.id,
    url: made.url,
    share_text: inviteShareText(made.url, { name: made.invite.name ?? opts.from, expires: made.invite.expires }),
    qr_url: inviteQrUrl(made.url),
    expires: made.invite.expires,
    tier: made.invite.tier,
    scope: made.invite.scope,
    ...(made.invite.name !== undefined ? { name: made.invite.name } : {}),
    ...(made.invite.label !== undefined ? { label: made.invite.label } : {}),
  };
}

/** An invite in a list: no secret (there is none to show) and who redeemed it. */
export function inviteListView(v: InviteView) {
  return {
    invite_id: v.id,
    status: v.status,
    created: v.created,
    expires: v.expires,
    tier: v.tier,
    ...(v.name !== undefined ? { name: v.name } : {}),
    ...(v.label !== undefined ? { label: v.label } : {}),
    // The owner's own choice on the form (NOTES 112), for the one contact that redeems it; never the record it is bound to.
    ...(v.standing ? { auto_approve_when_used: v.standing.covers } : {}),
    // Made by the owner's assistant under their setting on the gateway (NOTES 113); the note is the assistant's, not a label.
    ...(v.via ? { via: v.via } : {}),
    ...(v.suggestedLabel !== undefined ? { suggested_label: v.suggestedLabel } : {}),
    ...(v.used ? { redeemed_at: v.used.at, redeemed_by: v.used.by, redeemed_by_fingerprint: fingerprint(v.used.by) } : {}),
    ...(v.revoked ? { revoked_at: v.revoked, revoked_by: v.revokedBy ?? 'owner' } : {}),
  };
}

/** A Muse Network invite (Meta): it connects two Muses only, so no other agent can accept one (NOTES 123). */
const MUSE_INVITE = /\bhttps?:\/\/(?:www\.)?muse\.ai\/peer\//i;
const OWN_INVITE = /\/i#/;

/** A link our human was given, read and checked (expiry, not our own): CliError with the reason otherwise. */
export function readInvite(text: string, agent?: Agent, opts: { unsafeAllowRelays?: readonly string[] } = {}): Invite {
  let inv: Invite;
  try {
    inv = parseInvite(text, { unsafeAllowRelays: unsafeInviteRelays(opts.unsafeAllowRelays) });
  } catch (err) {
    // The link itself is never repeated: whoever holds it may be able to use it.
    if (MUSE_INVITE.test(text) && !OWN_INVITE.test(text)) {
      throw new CliError(
        'that is a Muse Network invite, not a Rendezvous one. It connects two Muses only, so accept it in your own Muse app if you have one. ' +
          'To connect with that person here, send them a Rendezvous invite (in chat: "invite <their name>"; in a terminal: rdv invite create)',
        2,
      );
    }
    throw new CliError((err as Error).message, 2);
  }
  if (inviteExpired(inv)) throw new CliError(`that invite expired on ${inv.expires}: ask ${inv.name ? `${clean(inv.name)} (as the link calls them)` : 'the person who sent it'} for a new one`);
  if (agent && inv.agentId === agent.id) throw new CliError('that invite is your own: send it to the person you invite');
  return inv;
}

export interface AcceptResult {
  request_id: string;
  to: string;
  fingerprint: string;
  /** The name the link carries: the inviter's own words, not verified. */
  name_in_link?: string;
  expires: string;
  /** Local reference to the link (a hash prefix, not the secret): the same `ref` the resulting contact's event carries. */
  invite_ref: string;
}

/** Send the contact request an invite asks for. Call inside `withAgent`. */
export async function acceptInviteIn(agent: Agent, inv: Invite, greeting: string, opts: { unsafeAllowRelays?: readonly string[]; label?: string; inbound?: GrantScope } = {}): Promise<AcceptResult> {
  let req;
  try {
    req = await agent.acceptInvite(inv, greeting, new Date(), { unsafeAllowRelays: unsafeInviteRelays(opts.unsafeAllowRelays), label: opts.label, inbound: opts.inbound });
  } catch (err) {
    if (err instanceof CliError) throw err;
    const msg = (err as Error).message;
    throw /already a contact|your own|expired|not a usable invite/.test(msg) ? new CliError(msg) : err;
  }
  return {
    request_id: req.id,
    to: inv.agentId,
    fingerprint: fingerprint(inv.agentId),
    ...(inv.name !== undefined ? { name_in_link: inv.name } : {}),
    expires: inv.expires,
    invite_ref: inviteRef(inv.secret),
  };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

export async function inviteCreate({ home, out, values }: Ctx): Promise<void> {
  const tier = inviteTier(tierOf(values.tier));
  // Requests of any kind (request/v1) unless --no-requests: each waits for the owner, before it starts and before its answer leaves (NOTES 127).
  const asked = Array.isArray(values.invoke) ? (values.invoke as unknown[]) : [];
  const scope = invokeScope(undefined, values['no-requests'] === true ? asked.filter((u) => u !== REQUEST_URI) : [...asked, REQUEST_URI], values['no-meetings'] === true);
  const expires = parseInviteExpiry(str(values.expires));
  const r = await withAgent(home, async (agent, config) =>
    createInviteIn(agent, { tier, scope, expires, name: str(values.name), label: str(values.label), from: config.profile === 'default' ? undefined : config.profile }),
  );
  out.emit(
    { event: 'invite', ...r },
    [
      `invite ${r.invite_id}: whoever opens this link first becomes your contact (tier ${r.tier}), until ${r.expires}.`,
      'It is shown only now; anyone you forward it to can use it. Revoke it with "rdv invite revoke ' + r.invite_id + '".',
      'Send the whole link, exactly as it is: a shortened or cut link does not work.',
      '',
      r.url,
      '',
      'Ready to send (WhatsApp, SMS, email):',
      '',
      r.share_text,
      '',
      'Next to you? Open this page and let them scan the QR code:',
      '',
      r.qr_url,
    ].join('\n'),
  );
}

export async function inviteList({ home, out }: Ctx): Promise<void> {
  const list = await withAgent(home, async (agent) => agent.book.listInvites());
  if (list.length === 0 && !out.json) out.emit({}, 'no invites');
  for (const v of list) {
    const x = inviteListView(v);
    out.emit(
      { event: 'invite', ...x },
      `${x.invite_id}  ${x.status}  tier ${x.tier}  expires ${x.expires}` +
        (x.label ? `  for ${clean(x.label)}` : '') +
        (x.via ? `  made by your assistant${x.suggested_label !== undefined ? ` (its note: ${clean(x.suggested_label)})` : ''}` : '') +
        (x.redeemed_by ? `  redeemed by ${x.redeemed_by} (${x.redeemed_by_fingerprint}) at ${x.redeemed_at}` : ''),
    );
  }
}

export async function inviteRevoke({ home, out, positionals }: Ctx): Promise<void> {
  const v = await withAgent(home, async (agent) => agent.book.revokeInvite(positionals[0]));
  if (!v) throw new CliError(`no invite ${positionals[0]} (see "rdv invite list")`);
  out.emit({ event: 'invite-revoked', ...inviteListView(v) }, v.status === 'used' ? `invite ${v.id} was already used; revoke the contact instead (rdv contact revoke)` : `invite ${v.id} revoked`);
}

export const profileArg = (profile: string): string => (profile === 'default' ? '' : ` --profile ${profile}`);

/** After a contact line: how to name them, when they have no name yet. */
export const noNameText = (c: { peer: string; label?: string }, profile: string): string =>
  c.label === undefined ? `\n  no name for them yet: rdv contact label ${clean(c.peer)} <name>${profileArg(profile)}, then "rdv send <name> …" reaches them` : '';

/**
 * What our human calls the inviter, asked while they accept (NOTES 177), so that `rdv send Alex "…"` works at once. Only in
 * their own terminal, and never an option: a name picks the recipient of "tell Alex", so an assistant's shell can't set one.
 */
export async function askInviterName(values: Ctx['values'], tty?: Tty): Promise<string | undefined> {
  if (values.json) return undefined;
  const term = tty ?? processTty();
  if (!term.interactive) return undefined;
  for (;;) {
    const given = (await term.ask('What do you call the person who invited you? (only you see it; Enter for no name) ')).trim();
    if (!given) return undefined;
    try {
      return cleanLabel(given);
    } catch (err) {
      term.say((err as Error).message);
    }
  }
}

/** The text `rdv invite accept` and `rdv init --invite` print after sending. */
export function acceptText(r: AcceptResult, profileArg: string, label?: string): string {
  return (
    `request ${r.request_id} sent to ${r.to} (fingerprint ${r.fingerprint})` +
    (r.name_in_link ? `, who the link says is "${clean(r.name_in_link)}" (unverified)` : '') +
    `.\nTheir agent connects you as soon as it is online. Run "rdv listen${profileArg}" to receive the answer and their messages.` +
    (label !== undefined ? `\nThen write to them: rdv send ${/^[\p{L}\p{N}_.-]+$/u.test(label) ? label : '<name>'} "Hi"${profileArg}` : '')
  );
}

export async function inviteAccept({ home, out, values, positionals, tty }: Ctx): Promise<void> {
  // Checked before the question, and again with the agent. The question waits for a person, so it is asked without the lock.
  await withAgent(home, async (agent) => void readInvite(positionals[0], agent), { save: false });
  const label = await askInviterName(values, tty);
  const { r, profile } = await withAgent(home, async (agent, config) => {
    const inv = readInvite(positionals[0], agent);
    try {
      if (label !== undefined) agent.book.freeLabel(label, inv.agentId);
    } catch (err) {
      throw new CliError((err as Error).message);
    }
    return { r: await acceptInviteIn(agent, inv, str(values.greeting) ?? ACCEPT_GREETING, { label }), profile: config.profile };
  });
  out.emit({ event: 'request-sent', via: 'invite', ...r }, acceptText(r, profileArg(profile), label));
}

/** `rdv init --invite <link>`: the link is checked before the agent is made, and redeemed right after. */
export async function acceptAfterInit(home: Home, link: Invite, label?: string): Promise<AcceptResult> {
  return withAgent(home, async (agent) => acceptInviteIn(agent, link, ACCEPT_GREETING, { label }));
}
