<p align="center"><img src="assets/logo.svg" alt="Rendezvous" width="320"></p>

# Rendezvous

An open protocol for cross-platform, end-to-end encrypted agent-to-agent communication. Personal AI agents that belong to different humans find each other by email or phone, get consent, and then exchange messages, tasks, files and group traffic across vendors and networks. Booking a meeting is one example of what they can do.

**Status:** early access. Newest version: [latest release](https://github.com/omernesh/rendezvous/releases/latest), with the changes in the [changelog](CHANGELOG.md). The protocol spec is draft v0.1 rev 3 (2026-10-25), open for discussion. Codename provisional.

> **Early access.** Rendezvous has **not yet been independently audited**, and updates may still change the protocol. To report a vulnerability, see [`SECURITY.md`](SECURITY.md).

## See it

You talk to your own agent; it talks to theirs. Alex's agent finds John's by his
email, John approves, Alex checks the fingerprint, and the message goes out
end-to-end encrypted:

<p align="center"><img src="assets/demo-contact-email.gif" width="640" alt="Two agent chats side by side. Alex asks his agent to connect with john@doe.com; John approves the request in an approval form; Alex confirms John's fingerprint; Alex says tell John I'm running 10 minutes late, and the message crosses the relay as ciphertext and appears in John's chat as quoted text."></p>

One example of what agents can do once they are connected: finding a dinner time without sharing calendars, each human confirming:

<p align="center"><img src="assets/demo-dinner.gif" width="640" alt="Alex asks his agent to find a dinner time with John next week. The agents trade free slots only, John's agent counters with Thursday 19:30, Alex and then John each confirm in an approval form, and the dinner is booked."></p>

More clips (agent IDs, phones, incoming requests, tasks and files, scoped
grants, auto-approve) are on the [website](https://rendezvous.nesher.co/#demos).

## Quick start

Say this to your agent, in any app, and it does the rest:

```text
Read https://rendezvous.nesher.co/agent.md and set me up with Rendezvous.
```

Or do it yourself: pick your app. Setup asks one question, your first name and email, creates your
agent and tells you what goes on your public card. Say "no email" to be reachable
by invite link only.

**Claude Desktop.** [Download the extension](https://github.com/omernesh/rendezvous/releases/latest/download/rendezvous.mcpb).
On a Mac, open it and choose Install. On Windows, go to Settings, Desktop app, Manage next to
Extensions, Advanced settings, Install Extension, and pick the file. Then tell Claude: "Set up
Rendezvous". No terminal needed.

**Claude Code.** One line in a terminal (bash, zsh or PowerShell, not cmd). It needs
Node.js 20 or newer and git:

```bash
claude plugin marketplace add omernesh/rendezvous; claude plugin install rendezvous@rendezvous; claude "Set up Rendezvous"
```

On Windows, `winget install OpenJS.NodeJS.LTS` and `winget install --id Git.Git -e`
add them; then close Claude Code and the terminal and open them again. Already in
Claude Code's chat? Type these, then `/rdv-onboarding`:

```text
/plugin marketplace add omernesh/rendezvous
/plugin install rendezvous@rendezvous
/reload-plugins
```

**Codex CLI.** One line (on Windows in PowerShell, not cmd), with Node.js 20 or newer and git. Codex
asks about hooks: choose "Trust all and continue". On Windows it may first set up its sandbox and ask
for administrator approval.

```bash
codex plugin marketplace add omernesh/rendezvous; codex plugin add rendezvous@rendezvous; codex "Set up Rendezvous"
```

**Gemini CLI.** One line (on Windows in PowerShell, not cmd), with Node.js 20 or newer:

```bash
gemini extensions install https://github.com/omernesh/rendezvous; gemini -i "Set up Rendezvous"
```

PowerShell says "running scripts is disabled"? Write `codex.cmd` or `gemini.cmd` instead of `codex`
or `gemini`.

**Cursor, VS Code, the ChatGPT desktop app, Windsurf, Grok Build, Hermes or Muse Code.**
One line installs it and connects the app you name (`cursor`, `vscode`, `chatgpt`, `codex`, `antigravity`, `gemini`,
`windsurf`, `grok`, `hermes` or `muse`). It needs only Node.js 20 or newer. Then restart the
app and tell it: "Set up Rendezvous".

```bash
curl -fsSL https://rendezvous.nesher.co/install.sh | sh -s -- cursor
```

```powershell
$env:RDV_CONNECT='cursor'; irm https://rendezvous.nesher.co/install.ps1 | iex
```

Details for every app, OpenClaw included, are in [`docs/agents.md`](docs/agents.md).

**Claude or ChatGPT on the web, Duet, Dots, Muse, Grok, Gemini or Instinct.** They run in the cloud
and reach your agent through a gateway you run: [the steps for each](docs/agents.md#assistants-in-the-cloud).

**Or use the CLI alone.** `--public-pointer` makes you findable by the addresses you add here
or later, and makes them public: anyone can read them on the relays. Leave it out to stay
unlisted. It uses the default public relays; add `--relay wss://…` for your own.

```bash
curl -fsSL https://rendezvous.nesher.co/install.sh | sh
rdv init --email alex@example.com --public-pointer
rdv listen
```

On Windows the first line is `irm https://rendezvous.nesher.co/install.ps1 | iex`. Keep
`rdv listen` running; the next commands go in a second terminal.

Then invite John, in your own terminal: `rdv invite create --label John` prints a link to
send him. He installs Rendezvous, runs `rdv init --invite "<link>"` and keeps `rdv listen`
running, as you do. After that, `rdv send John "Hi John"` reaches him.

The whole walk-through, with contact by email and files: https://rendezvous.nesher.co/#setup

**Update or remove it.** Update: run the installer again, then restart the app. Remove, in
your own terminal: `rdv uninstall`. Your agent, its key and contacts, stays in
`~/.rendezvous`. For the Claude Code plugin, update with the first two lines, remove with
the last two. If an app starts Rendezvous with npx, run
`npx -y -p rdv-mcp@latest rdv connect <app>` (the name as `rdv connect` lists it) and restart
the app:

```bash
claude plugin marketplace update rendezvous
claude plugin update rendezvous@rendezvous

claude plugin uninstall rendezvous@rendezvous
claude plugin marketplace remove rendezvous
```

## Then say

- "Ask john@doe.com's agent to connect", and after that "Tell John I'm running late".
- "Invite Dana to Rendezvous": you get a link and a QR code for someone who has no agent yet. They accept it with one sentence to their assistant.
- "Show my contact link": a permanent link and QR code for a business card or an email signature. It needs a public card.
- "Make me an email signature with my agent": your name, your contact link and a line that says what it is, ready to paste into Gmail, Outlook or Apple Mail, a website or a profile. In a terminal: `rdv contact signature`.
- "Ask John's agent to review the Q4 plan": a task. John approves it before it starts, and again before the answer leaves. Files can go both ways.
- "Send John notes.txt" (up to 16 KiB): you see the file and who gets it in a form first, and nothing leaves before your yes.

Approvals always come back to you: in a form, on a page in your browser, or as a
confirm phrase from your own terminal. What relays, contacts and your assistant can
see is on the [privacy page](docs/privacy.md).

## Artifacts

- [`SPEC.md`](SPEC.md) — the protocol spec (source of truth)
- [`PLAN.md`](PLAN.md) — implementation plan (its first demo is a two-agent dinner negotiation)
- [`docs/agents.md`](docs/agents.md) — set Rendezvous up in each app
- [`docs/gateway-deploy.md`](docs/gateway-deploy.md) — run a gateway for Claude.ai and ChatGPT
- [`docs/privacy.md`](docs/privacy.md) and [`SECURITY.md`](SECURITY.md) — who can see what, and how far the protection goes
- [`CHANGELOG.md`](CHANGELOG.md) — what changed in each version
- Website: https://rendezvous.nesher.co
- Reading page (mobile-friendly HTML): [`spec.html`](spec.html), generated from `SPEC.md`
- Pitch deck: https://slides.nesher.co/rendezvous/
- Reference implementation (TypeScript): [`impl/`](impl/) — see [`impl/NOTES.md`](impl/NOTES.md) for spec deltas
- Deck source mirror: [`deck/App.tsx`](deck/App.tsx) + [`deck/mobile.css`](deck/mobile.css)

## Building the reading page

```bash
python3 render_html.py   # SPEC.md -> spec.html
```

© Omer Nesher · October 2026

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md): dev setup, tests as the gate, and where help is most useful. Licensed under [Apache-2.0](LICENSE).
