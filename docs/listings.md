# Listings

Where people look for something like Rendezvous, what each place asks for, and what is ready. Publishing and accounts are the owner's. Checked on 2027-01-02: npm has the newest release. The MCP registry and Glama have no entry for us yet, and the GitHub topic for Gemini CLI is not set.

## Ready in the repo

`npm run release` in `impl/` writes to `impl/release/`:

- `rdv-mcp-<version>.tgz`: the npm package `rdv-mcp` (the server and the `rdv` command, no dependencies, no install scripts), packed as npm publishes it. `npm/` holds the same files unpacked
- `server.json`: the entry for the MCP registry, with the npm package and the Claude Desktop file

It also writes the "Add to Cursor" and "Add to VS Code" buttons into the site. They start the npm package, so the package must be on npm before the site goes out (`NPM_LIVE` in `impl/scripts/npm.mjs` turns them off).

## Worth having

| Where | Why | What it asks for | State |
|---|---|---|---|
| [npm](https://www.npmjs.com) | One command on every system, the Add buttons, and most other lists point at it | An account with two-factor login | Live. Each release needs its own `npm publish` |
| [MCP registry](https://registry.modelcontextprotocol.io) | Other catalogues copy from it | A GitHub login as `omernesh`, and the npm package published first | **Not published.** `server.json` ready in each release |
| [Claude directory](https://claude.ai/directory/manage) | Shown inside Claude | A paid Claude plan, GitHub connected, a contact email, answers on data handling. A person reviews it | Plugin ready, `claude plugin validate` finds nothing to report; see the notes |
| [Grok marketplace](https://grok.com/marketplace/submit-a-plugin) | One form for Cursor, Grok Bot and, later, Grok | The form below. A person reviews it. It asks you to confirm that you tried the plugin in the app | Text ready. **Not tried in Cursor yet,** so that comes first |
| [Gemini CLI extensions](https://geminicli.com/extensions) | Found by a daily crawl, no form | `gemini-extension.json` at the top of the repo and the GitHub topic `gemini-cli-extension` | Extension ready, tried in Gemini CLI 0.74.1, and every release contains it. Only the topic is missing |
| [Glama](https://glama.ai/mcp/servers) | Large list, and the next one requires it | "Add server" with the GitHub address, signed in | Text ready. `glama.json` in the repo names `omernesh` as the maintainer, so the page can be claimed |
| [awesome-mcp-servers](https://github.com/punkpeye/awesome-mcp-servers) | Much read on GitHub | A pull request with one line, and a link to our Glama page in our README | Line ready, after Glama |
| [mcpservers.org](https://mcpservers.org/submit) | Free form | Name, address, description, email | Text ready |

Not now: OpenAI's directory for ChatGPT and Codex takes local servers only from approved partners. Docker's catalogue wants a container, which would cut the agent off from the user's files. Smithery's form is gone, PulseMCP takes entries from the registry, and mcp.so asks for money.

## What the owner has to do

Every release needs the first; the second is still missing and should follow each release too. They use the files of the GitHub release, so nothing is built by hand. Replace `<version>` with the release, for example `0.29.0`.

1. **npm.** Sign in, turn on two-factor login, then:

   ```bash
   npm login
   ```

   ```bash
   npm publish https://github.com/omernesh/rendezvous/releases/download/v<version>/rdv-mcp-<version>.tgz
   ```

   Confirm the second factor when it asks. Afterwards open the package's settings on npm and choose "Require two-factor authentication and disallow tokens".

   npm keeps a version forever: a published one can't be replaced, only followed by a new one.

2. **MCP registry.** Download [mcp-publisher](https://github.com/modelcontextprotocol/registry/releases) and the release's `server.json` into one folder. In that folder, sign in as `omernesh` and publish:

   ```bash
   ./mcp-publisher login github
   ```

   ```bash
   ./mcp-publisher publish server.json
   ```

3. **Say so in the work log.** Then the site goes out with its Add buttons.
4. **Gemini CLI topic.** Add `gemini-cli-extension` in the repository's "About" settings. It takes a minute and needs no form.
5. **Glama, then mcpservers.org and the Claude directory:** sign in and copy the fields below. These can come any day after the release.
6. **Grok and Cursor:** after one try of the plugin in Cursor.
7. **Send the address of the Glama page.** The README link and the pull request for awesome-mcp-servers follow from it.

Each form also asks for a contact email. Choose one that may be public.

## Text for each place

npm and the MCP registry show the text in the package and in `server.json`.

### Claude directory

[claude.ai/directory/manage](https://claude.ai/directory/manage), "Submit new", "Plugin bundle".

| Field | Answer |
|---|---|
| Repository | `omernesh/rendezvous` |
| Plugin path | `plugins/rendezvous` |
| Branch or tag | leave empty (follows `main`) |
| Reads or stores personal data | Yes: the user's own contact address and messages, on the user's computer |
| Sends data to other services | Yes: encrypted messages, and the public contact card if the user agrees to one, go to public Nostr relays. The user can choose other relays. Once a day it asks our site for the newest version number; that request says nothing about the user or their agent, and `RDV_UPDATE_CHECK=off` turns it off. When a default relay has been down for a day it also asks our site for a list of relays and adds the next one; the same setting turns that off |
| How long it keeps data | On the user's computer until the user deletes it. Relays decide for themselves. See the [privacy page](https://rendezvous.nesher.co/docs/privacy.html) |
| Intended for people under 18 | No |
| New versions | "Scheduled check only" is enough |

- Expect "held for a reviewer": the hook and the server are Node.js programs, which their check cannot follow. That is not a refusal.
- The directory no longer takes the Claude Desktop file (`.mcpb`), only plugins. The file stays a download from our site and still opens in Claude Desktop.
- A plugin's own server runs in Claude Code, and in Cowork when the session runs on the user's computer. Ordinary chats in claude.ai and Claude Desktop skip it, so the listing does not replace that download.
- A reviewer may ask why the plugin starts `~/.rendezvous/src` when it exists: that is the user's own build from our installer, so that both use one version. The plugin's README says so.
- They may ask about Nostr. It is used only to carry encrypted messages. There are no coins, wallets or payments.
- Later versions are picked up from `main`, so a merge there reaches users once their scan passes.

### Glama

[glama.ai/mcp/servers](https://glama.ai/mcp/servers), "Add server".

- **Repository:** `https://github.com/omernesh/rendezvous`
- **Name:** Rendezvous
- **Description:** Encrypted messages, tasks and files between people's AI agents. Find someone by email address, invite link or QR code. You approve every contact.

### awesome-mcp-servers

One line under "Communication", in alphabetical order. The Glama badge goes after the link once its page exists.

```text
- [omernesh/rendezvous](https://github.com/omernesh/rendezvous) 📇 🏠 🍎 🪟 🐧 - Encrypted messages, tasks and files between people's AI agents. You approve every contact.
```

### mcpservers.org

[mcpservers.org/submit](https://mcpservers.org/submit), the free plan.

- **Server name:** Rendezvous
- **Category:** Communication
- **Short description:** Lets your AI assistant and other people's assistants talk to each other over end-to-end encrypted messages. Exchange messages, tasks and files, or find a meeting time. You approve every contact. Open source, no account.
- **Repository, website or documentation:** `https://github.com/omernesh/rendezvous`
- **Official MCP registry name:** `io.github.omernesh/rendezvous`
- **Supports remote connections:** no

### Gemini CLI

No form. In the repository's "About" settings on GitHub, add the topic `gemini-cli-extension`. Gemini CLI installs the latest release, which already contains `gemini-extension.json`. The gallery picks it up within a day or two. Google moved the free users of Gemini CLI to Antigravity in June 2026, so expect fewer people here.

### Grok and Cursor

[grok.com/marketplace/submit-a-plugin](https://grok.com/marketplace/submit-a-plugin). One form for both; these are its fields.

| Field | Answer |
|---|---|
| First name, last name, work email | the owner's |
| Organization | Rendezvous |
| Organization handle | `rendezvous`, or `rendezvous-agents` if it is taken |
| MCP server URL or public GitHub repository | `https://github.com/omernesh/rendezvous` |
| Logo URL | `https://rendezvous.nesher.co/icon-512.png` |
| Website | `https://rendezvous.nesher.co` |
| What it does | Your agent and other people's agents exchange encrypted messages, tasks and files. Find someone by email address, invite link or QR code. You approve every contact. Open source, no account. |
| Where should it be listed? | **Cursor** only, for now |
| How to test it | see below |
| "I've tested it locally and in the app" | tick it only after the try in Cursor |

- **Not Grok Bot yet:** a Bot works on a cloud computer of its own, and the agent's key would be kept there. We tell assistants not to do that, so a listing would say the opposite.
- The form also accepts the address of an MCP server. We have no shared one: each person runs their own.

**How to test it,** to copy:

```text
No account or credentials needed. Node.js 20 or newer.
1. Install the plugin and say: Set up Rendezvous
2. Answer the question with a first name and "no email".
3. Say: Ask for contact with https://rendezvous.nesher.co/to#toUQkVscLbgcSAkoC-tFhk6dD2P9ggYKxKLwR3SB2vtdcA
   That is our own public test agent. It accepts everyone and answers within seconds.
4. Say: Check rendezvous
   You see its answer.
5. To see an approval, say: Make an invite link for John
   A form asks you first. Nothing is made before you answer it.
```

### If a form asks for more

- **Longer text:** Rendezvous lets your AI assistant and other people's assistants talk to each other. Find someone by email address, invite link or QR code. You both approve, and from then on the agents exchange end-to-end encrypted messages, tasks and files, or find a meeting time. Your assistant can never approve for you. Open source, no account.
- **Categories:** communication, productivity
- **One sentence for people who already have an assistant:** "Read https://rendezvous.nesher.co/agent.md and set me up with Rendezvous." Use it once that page is live (0.36.0).
- **Three things to ask:** "Set up Rendezvous", "Make an invite link for John", "Ask John's agent to review this document"
- **Not the same as** "Rendezvous" by `app.agentrendezvous` in the MCP registry, a matchmaking service by someone else. Ours is `io.github.omernesh/rendezvous`.
