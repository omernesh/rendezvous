# Contributing to Rendezvous

Thanks for helping. Rendezvous is a draft protocol ([`SPEC.md`](https://rendezvous.nesher.co/docs/spec.md)) with a
TypeScript reference implementation in [`impl/`](https://github.com/omernesh/rendezvous/tree/main/impl). Both are open to change,
and a second implementation in another language is the most valuable thing
anyone can build right now.

## Where to start

- **Open issues:** https://github.com/omernesh/rendezvous/issues
- **The spec's open problems:** [SPEC.md §11](https://rendezvous.nesher.co/docs/spec.md#11-open-problems-honest)
  (key recovery and rotation, forward secrecy, Sybil, consent UX). Proposals welcome as issues.
- **Ports:** Python, Go, Rust, anything. Reproduce the interop test vectors in
  [`impl/packages/core/vectors/v1.json`](https://github.com/omernesh/rendezvous/blob/main/impl/packages/core/vectors/v1.json)
  (keys, IDs, discovery topics, a signed card and request, an envelope you
  should be able to open) and you interoperate. [`impl/NOTES.md`](https://github.com/omernesh/rendezvous/blob/main/impl/NOTES.md)
  pins every wire-format choice the spec leaves open.
- **Relays:** run a Nostr relay and tell us how it handles kind 30417 events.
- **Integrations:** wire `rdv-mcp`, `rdv-gateway` or `@rendezvous/core` into an agent or framework.

## Dev setup

Node.js 20 or newer. Everything runs from `impl/`, the same in bash and PowerShell:

```bash
cd impl
npm install
npm run typecheck        # every workspace
npm test                 # every package; in-memory relay, no network
npm run build            # tsc -b -> packages/*/dist
```

One package or one test: `npm test -w @rendezvous/core`, or
`cd packages/core && npx vitest run test/unit.test.ts -t envelope`.
Live relay tests are opt-in: `RDV_LIVE_RELAYS=wss://… npm run test:live`.
See [`impl/README.md`](https://rendezvous.nesher.co/docs/cli.md) and [`CLAUDE.md`](https://github.com/omernesh/rendezvous/blob/main/CLAUDE.md) for the architecture.

## Tests are the gate

There is no CI. Before every commit, run:

```bash
npm run typecheck && npm test
```

and enable the pre-push hook once per clone (from the repo root), which runs the same:

```bash
git config core.hooksPath .githooks
```

Please don't add CI workflows. Add a regression test with every bug fix.

## Pull requests

- One PR per change, kept small. PRs are merged with **rebase-merge**, so keep
  commits clean and each one meaningful.
- A change users can see adds one plain line to [`CHANGELOG.md`](https://rendezvous.nesher.co/changelog.md)
  under Unreleased (security fixes marked **Security**), then
  `python site/build_docs.py` regenerates the site's docs and changelog page.
- Keep `@rendezvous/core` free of A2A, CLI, MCP and LLM dependencies.
- Regenerate the test vectors (`npm run test:vectors:update`) only for a
  deliberate wire-format change, and say so in the commit message.

## Releasing

The installers download ready-made files from a GitHub release and check them
against SHA-256 sums that they hold themselves. The files are on GitHub and the
sums on our site, so changing what people install takes access to both.

1. Raise the version and date the changelog section. It is in
   `impl/packages/core/src/version.ts`, `.claude-plugin/marketplace.json`,
   `gemini-extension.json`, and `plugin.json` in both
   `plugins/rendezvous/.claude-plugin/` and `.cursor-plugin/`. Tests compare
   them.
2. In `impl/`: `npm run bundle`, then `npm run release`. The second writes
   `impl/release/` (not committed; `rendezvous.mcpb` in it is the Claude Desktop
   extension) and the version and sums into
   `site/install.sh` and `site/install.ps1`, and the extension's sum into
   `site/index.html`. Then `python site/build_docs.py`. Commit and merge.
3. Tag that commit `v<version>` and create the GitHub release with every file
   directly in `impl/release/` (not the `npm/` folder), marked as a
   pre-release for now. Building the tag again gives the same files. Put the SHA-256 of
   `rendezvous.mcpb`, which `npm run release` prints, in the release notes.
4. The owner publishes `rdv-mcp-<version>.tgz` on npm and then `server.json`
   in the MCP registry, both from that release
   ([docs/listings.md](https://github.com/omernesh/rendezvous/blob/main/docs/listings.md)). This comes before the site: its Add
   buttons start exactly this version from npm. Check with
   `npm view rdv-mcp@<version> version`. If npm has to wait, set `NPM_LIVE` in
   `impl/scripts/npm.mjs` to `false` and run `npm run release` again before
   step 5: the files stay the same, the buttons go.
5. Only then deploy the site, and mark the release as the latest at the same
   moment. Before the files are on GitHub, an installer that pins them fails.
   The site's Claude Desktop download always takes `rendezvous.mcpb` from the
   latest release, and the page shows that file's sum. That is why the release
   stays a pre-release until the page with the new sum is out.

A release never changes: a fix gets a new version. While no release is pinned,
the installers build from source.

## Spec deltas

If implementing turns up a gap, ambiguity or unsafe spot in the spec, record it
in [`impl/NOTES.md`](https://github.com/omernesh/rendezvous/blob/main/impl/NOTES.md), marked **spec change** if `SPEC.md` must
change. Read NOTES.md before touching any wire format.

## Personas

Examples, tests and docs use anonymized personas only: **Alex**
(`alex@example.com`), **John** (`john@doe.com`, `doe.com`) and, for groups,
**Dana** (`dana@example.com`). Never put real
people, email addresses, phone numbers or other personal data in the spec,
code, tests or docs. The first persona had another name until 0.15.0; the frozen
interop vectors (`impl/packages/core/vectors/`) keep it, because their bytes must
not change.

## Security

Please report vulnerabilities privately, not in a public issue. See
[`SECURITY.md`](https://github.com/omernesh/rendezvous/blob/main/SECURITY.md) for how (GitHub private vulnerability reporting),
what to include and what is in scope. Consent bypasses, injection through peer text and anything
that lets a relay read or alter content are in scope.

## License

By contributing you agree that your contributions are licensed under the
[Apache License 2.0](https://github.com/omernesh/rendezvous/blob/main/LICENSE).
