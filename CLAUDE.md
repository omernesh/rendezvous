# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Rendezvous is an open protocol for agent-to-agent contact. Personal AI agents find each other by a human address (email or phone), get consent, then exchange encrypted messages over dumb relays (Nostr first).

- `SPEC.md` is the source of truth. `PLAN.md` holds the implementation plan and current status. Work the plan in order (§9 checklist); each step has its own "done when" check.
- `impl/` is an npm workspace (Node ≥ 20, ESM, `NodeNext`, so relative imports need a `.js` suffix): the protocol library `@rendezvous/core` in `impl/packages/core`, the A2A negotiation layer `@rendezvous/a2a` in `impl/packages/a2a`, the `rdv` CLI `@rendezvous/cli` in `impl/packages/cli`, the MCP server `@rendezvous/mcp` (`rdv-mcp`) in `impl/packages/mcp`, the gateway for cloud assistants `@rendezvous/gateway` (`rdv-gateway`) in `impl/packages/gateway`, and the welcome agent `@rendezvous/demo` (`rdv-demo`) in `impl/packages/demo`. `impl/deploy/` holds the relay deployment; `impl/demo/` the showpiece script (`SCRIPT.md`), calendar generator and `relay-dump.mjs`.
- `spec.html` is generated from `SPEC.md` by `render_html.py`. Don't edit it by hand. `deck/` mirrors a pitch deck published elsewhere and isn't built here.

## Commands

Run everything from `impl/` (same commands in PowerShell and bash):

```bash
npm install
npm run typecheck                       # every workspace
npm test                                # core: unit, integration, vectors; a2a: engine; cli: commands + contact, dinner and tasks scenarios; mcp: two servers end to end (~60s, no network)
npm test -w @rendezvous/core            # one package
cd packages/core && npx vitest run test/unit.test.ts -t envelope   # one file / test by name
npm run build                           # tsc -b -> packages/*/dist
npm run rdv -- whoami --home ./tmp/alex # run the built CLI
npm run rdv-mcp -- --home ./tmp/alex     # run the built MCP server on stdio
```

Run `npm run typecheck` and `npm test` before every commit. **There is no CI** (no GitHub Actions minutes). Local tests are the gate, so don't add workflows. `.githooks/pre-push` enforces them once enabled with `git config core.hooksPath .githooks`.

CLI tests spawn the built `rdv` (`packages/cli/dist/src/bin.js`); the CLI's `test` script runs `tsc -b` first, which also builds core.

**Live relays:** `RDV_LIVE_RELAYS=wss://a,wss://b npm run test:live` (PowerShell: `$env:RDV_LIVE_RELAYS='wss://a,wss://b'; npm run test:live`). Only `*.live.test.ts` run there, they skip when the variable is unset, and they are never part of `npm test`. The scenarios also run by hand: `node packages/cli/dist/scenarios/contact.js --relay wss://…` and `node packages/cli/dist/scenarios/dinner.js --relay wss://… --variant overlap` (variants overlap, no-overlap, cancel, cancel-hold, duplicate, reverse), and `node packages/cli/dist/scenarios/review.js --relay wss://… --variant ok` (the A.9 document review: ok, decline, cancel, rate, auto, all). `npm run test:live -w @rendezvous/mcp` runs the two-MCP-server dinner flow on `RDV_LIVE_RELAYS`.

From the repo root, after editing `SPEC.md`: `python render_html.py` (needs the `markdown` package).

**Test vectors** (`impl/packages/core/vectors/v1.json`) are interop fixtures. Regenerate them only on a deliberate wire-format change (`npm run test:vectors:update`, works in PowerShell too), and say so in the commit message.

## Architecture (`impl/packages/core/src`)

The modules are layered, and each one maps to a spec section (table in `impl/README.md`):

- `encoding` → `sign`: canonical JSON (sorted keys, no whitespace, integers only) plus Ed25519 signatures over `"rdv1/sig:" ‖ canon(doc without sig)`. Every signed document (card, request, grant, revoke, envelope) goes through this, and any change here breaks the vectors.
- `identity`: Ed25519 seed → `rdv1:` + lowercase base32 ID. It also converts the key to X25519 for encryption.
- `card`, `discovery`, `contact`: address cards, `dtopic(address)` discovery topics, and the `ContactBook` that enforces consent: policy, allow/block lists, replay IDs, `max_frequency` (exceeding it revokes the grant).
- `envelope`: ephemeral X25519 → HKDF → AES-256-GCM. The signature covers the **whole** envelope, including ciphertext; this is a deliberate departure from the spec. `Channels` tracks per-direction `seq`/`prev` hash chains, buffers gaps, and requests resends (`rdv/resend`) from a 64-envelope outbox.
- `transport/transport.ts`: the `Transport` interface, a dumb pipe that never gets trusted. `transport/nostr.ts` implements it with kind 30417, `p`/`t`/`d` tags and a secp256k1 "carrier" key derived from the agent seed (Nostr can't sign with Ed25519). It forces the `ws` package because Node's built-in WebSocket overflows the stack inside nostr-tools.
- `agent`: an event-emitting façade over all of the above (`start`, `lookup`, `requestContact`, `grant`, `send`, plus events `request`/`contact`/`message`/`revoked`/`dropped`). It serializes with `toJSON`/`fromJSON`. The human decides consent in the `request` handler, and the library must never auto-grant.
- `files`, `filefetch`, `transfer` (SPEC §7.7, NOTES 72): file references (`FilePart` plus the files extension, strict validation, `encryptFile`/`verifyAndDecrypt` with AD `"rdv1/blob"`), `fetchFileRef` (`node:https` with a pinned, SSRF-checked `lookup`, no credentials, capped, hash-verified; never called on arrival), and the `rdv/transfer` messages with a pure state machine. Tests reach the local HTTPS server only through the test-only `unsafeAllowAddresses`.
- `group` (SPEC §7.8, NOTES 86): groups v1 membership. The admin-signed `rdv/group-state` chain (`epoch`, `prev`), invites only to contacts, joins (`rdv/group-join`, a group-scoped grant) that only the joiner's human makes, and the `GroupBook` with each member's newcomer policy (`ask` / `trust-admin`). At most 16 members; nothing in core joins or approves on its own.
- `testing/relay.ts`: an in-memory Nostr relay on a localhost WebSocket, exported as `@rendezvous/core/testing`. Integration tests (and the CLI scenario's child processes) use it so `npm test` never touches the network.

`impl/packages/a2a`: A2A v0.3 payloads (`a2a/message`, `a2a/task-update`) for dinner negotiation. `model` validates peer input strictly; `engine` is a pure state machine (`propose`/`receive`/`cancel`/`expire` → state, outgoing, effects, events; no I/O, `now` injected); `calendar` has the `CalendarAdapter` and a JSON-file calendar that never exposes titles; `window` parses `--window`. General tasks (`tasks/v1`, SPEC §7.6) live beside it: `capabilities` (registry, approval classes, strict schemas), `taskmodel` (`parseTaskPayload`, `routeA2A`) and `tasks` (a second pure engine; gates are effects). Tasks in a group (SPEC §7.8.4) are `board` (each member's pure projection of the group's task messages: who may claim, assign, report), fed by the CLI's `grouptasks.ts`; a task assigned to us runs on the `tasks` engine in a group lane of `tasks.ts`, with the same gates. It has no runtime dependencies and does not import core.

`impl/packages/cli` (`rdv`): `main.ts` parses args (`node:util` parseArgs) and dispatches to `commands.ts`; `home.ts` owns the state dir (`agent.json` mode 600, `config.json`, `inbox.jsonl`, `cards.json`, `negotiations.json`, `lock`); `fsutil.ts` has the lockfile and atomic writes; `listen.ts` keeps relay subscriptions open but takes the lock only per inbound item (reload state, handle, save, then print), so other `rdv` commands can run beside it; with `--negotiate` it also feeds a2a payloads to the engine inside that same critical section (`negotiate.ts` builds the engine context from the calendar, window and grant scope); tasks/v1 payloads always go to the tasks engine there too (`tasks.ts`: `routeA2A`, the context from `effectiveInvoke`, `tasks.json` and `audit.jsonl`, and the start and release gates, each bound to a digest of what the human saw); `output.ts` renders text/JSON lines and `clean()`s every peer-supplied field. `scenarios/` drives real `rdv` processes (PLAN §4.5).

`impl/packages/mcp` (`rdv-mcp`): `server.ts` registers the tools on `@modelcontextprotocol/sdk` (pinned) and runs the listening agent through the CLI's library entry `@rendezvous/cli/lib` (`handleInbound`, `withAgent`-style per-operation lock, same home files). `consent.ts` (re-exporting the CLI's `consent.ts`, which `rdv contact pending` and `dinner list` share) issues confirm phrases that reach only the human; `consent.json` holds only salted scrypt hashes, each bound to the digest of what the human was shown (request with tier and scope, probe answer, meeting; issue #12). `rdv_grant` needs elicitation or a phrase. `untrusted.ts` is the injection gate: peer text only as `untrusted_peer_text`, short peer fields strict-token or quarantined. `events.ts` maps inbound items to the `rdv_inbox` event log, a view of the home's shared `events.jsonl` (CLI `events.ts`). One inbound consumer per home holds `listener.lock` (`rdv listen` or `rdv-mcp`); another `rdv listen` is refused and another `rdv-mcp` runs attached, following `events.jsonl` (issue #9). Never return a confirm phrase, the secret key or raw file contents in a tool result. `Agent.beforeSend` (core) is where every caller saves state before an envelope leaves (issue #4).

`impl/packages/gateway` (`rdv-gateway`, issue #12, NOTES 89): an `RdvMcpServer` in remote mode (no confirm phrases, no elicitation: a gate's form becomes an ask and the tool returns `awaiting_human` with an approve URL) served over node:http as MCP Streamable HTTP (`/mcp`, one session per client) and REST (`/api/v1/tools/<tool>`, `/openapi.json`), with static bearer tokens and scopes (`scopes.ts`, deny by default, none approves) and the owner's PIN-locked approval page (`pages.ts`, no JavaScript except the Copy-button script on the result page, hash-allowed by CSP, NOTES 111), whose answer re-runs the gate bound to the form's digest (`RdvMcpServer.answer`). `gateway.json` holds the PIN's scrypt hash and the token hashes. Threat model: `impl/packages/gateway/THREAT-MODEL.md`.

`impl/packages/demo` (`rdv-demo`, issues #172 and #292, NOTES 134 and 196): the public welcome agent, a host of its own on core. It accepts everyone, so it must stay separate from `rdv`: fixed texts only (`texts.ts`), nothing a visitor sends is stored or interpreted, and it sends only to listed relays. Built with `npm run bundle:demo`, run from `impl/deploy/demo/`.

Keep core free of a2a, CLI, MCP and LLM dependencies.

## Spec deltas

When implementing turns up a gap, ambiguity or unsafe spot in the spec, record it in `impl/NOTES.md` (mark it **spec change** if SPEC.md must change). PLAN.md §7 lists what goes into spec rev 3. Read NOTES.md before touching any wire format: it pins the choices the spec leaves open (base32 alphabet, `sig` encoding, KDF salt and info, `prev` hash, address canonicalization).

## Conventions

- The owner writes Python day to day and works on Windows (PowerShell). Keep command examples cross-platform.
- Example personas are anonymized: **Alex** (`alex@example.com`) and **John** (`john@doe.com`, `doe.com`). Don't put real people or addresses into the spec, tests or deck.
- Every user-visible PR adds one plain line to `CHANGELOG.md` under Unreleased (or the new plugin version), marks security fixes, and runs `python site/build_docs.py` to regenerate `site/changelog.html`.
