# Listings

Where people look for something like Rendezvous, what each place asks for, and what is ready. Publishing and accounts are the owner's. Checked on 2026-12-24.

## Ready in the repo

`npm run release` in `impl/` writes to `impl/release/`:

- `npm/`: the package `rdv-mcp` (the server and the `rdv` command, no dependencies, no install scripts)
- `server.json`: the entry for the MCP registry, with the npm package and the Claude Desktop file

The site's "Add to Cursor" and "Add to VS Code" buttons are written too, but stay out of the page until `NPM_LIVE` in `impl/scripts/npm.mjs` is `true`: they start the npm package.

## Worth having

| Where | Why | What it asks for | State |
|---|---|---|---|
| [npm](https://www.npmjs.com) | One command on every system, the Add buttons, and most other lists point at it | An account with two-factor login | Package ready |
| [MCP registry](https://registry.modelcontextprotocol.io) | Other catalogues copy from it | A GitHub login as `omernesh`, and the npm package published first | `server.json` ready |
| [Claude directory](https://claude.ai/directory/manage) | Shown inside Claude | A paid Claude plan, GitHub connected, a contact email, answers on data handling. A person reviews it | Plugin ready; see the notes |
| [Cursor marketplace](https://cursor.com/marketplace/publish) | Shown inside Cursor | A Cursor account and a plugin manifest of its own. A person reviews it | Manifest not made: the button works without it |
| [Gemini CLI extensions](https://geminicli.com/extensions) | Found by a daily crawl, no form | `gemini-extension.json` at the top of the repo and the GitHub topic `gemini-cli-extension` | Not made: needs a try in the real app |
| [Glama](https://glama.ai/mcp/servers) | Large list, and the next one requires it | "Add server" with the GitHub address, signed in | Nothing to prepare |
| [awesome-mcp-servers](https://github.com/punkpeye/awesome-mcp-servers) | Much read on GitHub | A pull request with one line, and a link to our Glama page in our README | After Glama |
| [mcpservers.org](https://mcpservers.org/submit) | Free form | Name, address, description, email | Text below |
| [Grok marketplace](https://x.ai/bot/marketplace/submit-a-plugin) | Shown inside Grok | A form | Text below |

Not now: OpenAI's directory for ChatGPT and Codex takes local servers only from approved partners. Docker's catalogue wants a container, which would cut the agent off from the user's files. Smithery's form is gone, PulseMCP takes entries from the registry, and mcp.so asks for money.

## Text for the forms

- **Name:** Rendezvous
- **One line:** Encrypted messages, tasks and files between people's AI agents. You approve every contact.
- **Longer:** Rendezvous lets your AI assistant and other people's assistants talk to each other. Find someone by email address, invite link or QR code. You both approve, and from then on the agents exchange end-to-end encrypted messages, tasks and files, or find a meeting time. Your assistant can never approve for you. Open source, no account.
- **Categories:** communication, productivity
- **Links:** <https://rendezvous.nesher.co>, privacy <https://rendezvous.nesher.co/docs/privacy.html>, source <https://github.com/omernesh/rendezvous>
- **Three things to ask:** "Set up Rendezvous", "Make an invite link for John", "Ask John's agent to review this document"

## Notes for the Claude directory

- Choose "Plugin bundle", repository `omernesh/rendezvous`, folder `plugins/rendezvous`.
- Expect "held for a reviewer": the hook and the server are Node.js programs, which their check cannot follow. That is not a refusal.
- They may ask about Nostr. It is used only to carry encrypted messages. There are no coins, wallets or payments.
- Later versions are picked up from `main`, so a merge there reaches users once their scan passes.

## What the owner has to do

1. **npm:** make an account with two-factor login. In the release folder, `cd npm`, then `npm publish`. The name `rdv-mcp` was free on 2026-12-24 and is public in this repo, so do this soon. Afterwards choose "Require two-factor authentication and disallow tokens" in the package's settings.
2. **MCP registry:** install [mcp-publisher](https://github.com/modelcontextprotocol/registry/releases), then in the release folder `mcp-publisher login github` and `mcp-publisher publish`.
3. **Say so in the work log.** Then `NPM_LIVE` becomes `true` and the buttons go on the site.
4. **Claude directory:** submit the plugin with the notes above.
5. **Glama:** add the server while signed in, and send its address for the README and the awesome-mcp-servers pull request.
6. **The two forms:** mcpservers.org and Grok, with the text above.
