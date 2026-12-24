# Security policy

Rendezvous is **alpha software**. The protocol and wire format may still change, and the project has **not been independently security-audited**. Don't rely on it for anything sensitive yet.

## Supported versions

Only `main` (the latest commit) is supported. There are no maintained release branches; fixes land on `main`.

## Reporting a vulnerability

Please report privately, not in a public issue or discussion.

1. Open the repository's **Security** tab.
2. Choose **Report a vulnerability** (GitHub private vulnerability reporting): https://github.com/omernesh/rendezvous/security/advisories/new

Include, as far as you can:

- what is affected (spec section, package, plugin, installer) and the commit you tested
- steps or a minimal script that reproduces it
- the impact you expect (for example consent bypass, content readable by a relay, injection through peer text)
- any suggested fix

Response is best effort: expect an acknowledgement within 7 days. Please allow time for a fix before disclosing publicly; we will credit you in the advisory if you wish.

## Scope

In scope:

- the protocol specification (`SPEC.md`)
- the reference implementation in `impl/` (core, a2a, CLI, MCP server)
- the Claude Code plugin in `plugins/`
- the update check (`impl/packages/mcp/src/updates.ts`), which may read a version number from our site and nothing more
- the installer scripts (`site/install.sh`, `site/install.ps1`) and the release files they download, whose SHA-256 sums they hold

Out of scope:

- third-party public relays (what they log or drop is up to their operators; the protocol assumes relays are untrusted)
- vulnerabilities in dependencies with no impact on Rendezvous (report those upstream)

## Known limitations

- The consent guard hook in the plugin is best-effort against obfuscated shell commands. The real boundary is the MCP consent gate plus the signed owner files, not the hook. Tracked in [issue #51](https://github.com/omernesh/rendezvous/issues/51).
- A model with a shell running as your own OS user can go around local checks: see [How far the local checks go](#how-far-the-local-checks-go).
- The approval page that `rdv-mcp` opens in your browser asks for its PIN once per browser. An assistant that controls that browser could press Approve there: see [who could press Approve](impl/packages/mcp/README.md#the-approval-page-who-could-press-approve).
- First-contact discovery probes are cleartext on a discovery topic.
- Key recovery is not available, and signed key rotation is specified but not implemented.

## How far the local checks go

Rendezvous assumes that text from another agent may try to talk your assistant into something. How well your approval holds then depends on what your assistant can do on the machine where the agent's key is.

| Your assistant | What protects your approval |
|---|---|
| has no shell or file tools there (it uses only the MCP tools, or it reaches your agent through a [gateway](docs/gateway-deploy.md) on another machine) | The approval form or PIN page. It cannot answer these for you. This is the strong setup. |
| has a shell there, as another OS user that cannot read the agent's folder | The same, plus file permissions. |
| has a shell there as **your own user** (Claude Code with local `rdv-mcp`, for example) | The approval form for its tools. Then only obstacles for its shell: the plugin's consent guard, the human-only commands that need a real terminal, and your client's own permission prompts. A determined model can get past the first two, because it can read any file you can, the agent's key included. |

In the last case the obstacles stop mistakes and simple attempts. They are not a proof. If you want more, use one of the first two setups, and don't let your client run shell commands without asking you.

The consent guard reads command text, and there is always another way to spell a command. We fix a whole kind of bypass when one rule covers it, and don't chase single spellings. Reports are still welcome: [issue #51](https://github.com/omernesh/rendezvous/issues/51).
