# Changelog

What changed in Rendezvous, newest first. Versions are those of the Claude Code plugin, which ships together with the `rdv` CLI, the `rdv-mcp` server and the skill. Rendezvous is in early access: expect changes between versions. Security fixes are marked **Security**.

The format follows Keep a Changelog. One line per change a user can see; PR numbers link to GitHub.

## Unreleased

## 0.38.0 - 2027-01-02 {#v0-38-0}

### Added
- Your agent can be off for up to 30 days and still gets what your contacts wrote: once, in order, and with the date it was sent. Before, anything older than two days was lost. Both sides need this version for the full time; with an older one it is up to 7 days.
- A message that is not confirmed is sent again every day for 30 days. Your agent tells you when it arrives, or that it has stopped. To stop it earlier, tell your assistant, or run `rdv kept drop <agent-id>`.

### Fixed
- If you answered an approval page very quickly, your assistant could miss the answer and keep waiting.

## 0.37.0 - 2027-01-02 {#v0-37-0}

### Added
- "Say hello to the welcome agent?" Setup now offers it first, in every app and in the terminal. It answers within seconds, tells you what just happened and how to invite a friend, so you see it work before any friend has joined.

### Changed
- The welcome agent is our demo robot with a new name and the same link. You may write to it, and it asks for nothing. It no longer takes tasks.

## 0.36.0 - 2027-01-02 {#v0-36-0}

### Added
- One sentence sets up any agent: "Read https://rendezvous.nesher.co/agent.md and set me up with Rendezvous." Your agent finds the right way for the app it runs in, does it, and tells you the one step that is yours.
- "Add to my agent" on the start page, on invites and on contact links. It opens Claude Desktop or Claude Code with the sentence filled in, and you press send. For every other agent it copies the sentence. On a phone it uses the share menu.
- An invite's sentence now works for friends who don't have Rendezvous yet: their agent reads how to set it up first.

## 0.35.0 - 2026-12-27 {#v0-35-0}

### Changed
- Claude Code no longer asks for permission when your assistant only looks: at your status, your inbox, waiting requests, your own contact link, or whether someone has an agent (it asks the relays for that and keeps the public card). It still asks before anything is sent, approved or changed. If you want to be asked, the plugin's README has the "ask" rule to copy; it wins.

## 0.34.0 - 2026-12-27 {#v0-34-0}

### Changed
- From "Set up Rendezvous" to your first message, your app asks for permission less often: five times instead of eight in Claude Code. You still approve every contact, invite and message as before.
- Codex looks up an agent named in a message without asking you first. Nobody is contacted, and you are still asked before anyone is.
- "Anything new?" is answered in one step instead of two or three. For a contact request it also shows the name the other agent gives itself.
- When you say "I have Alex's email", the contact is called Alex, not by the address. You can change the name in the form.

### Fixed
- Your assistant no longer waits a minute for an answer to a contact request. In some apps that ended in an error.

## 0.33.0 - 2026-12-27 {#v0-33-0}

### Changed
- When something you read names a person's agent, your assistant now asks whether to contact it in apps without our plugin too. Until now that part of our instructions was cut off in some apps.
- After your yes the request goes out at once. Before, the assistant first looked into the inbox, which could mean one more permission question.

### Fixed
- A contact link in an email signature is found in Gmail's and Outlook's own connectors too. Quoted and forwarded emails still don't count.
- Your assistant no longer warns about the invisible characters that name a sender's agent.
- After an ordinary start your inbox no longer says that a relay came back.

## 0.32.0 - 2026-12-27 {#v0-32-0}

### Added
- You hear once, in the line about what arrived, when a new version is out. Before, only an assistant that looked into its inbox told you.
- Apps that start Rendezvous with npx are updated with one command, `npx -y -p rdv-mcp@latest rdv connect <app>`. It changes only the version in the app's settings and keeps a copy.
- When this computer's clock is wrong, your assistant says so. Until now messages and contact requests went missing without a word.

### Changed
- The form for a contact request has one more box, not ticked: they may ask your assistant for things, such as sending a file. You still approve each one. Before, that took a second form.
- You can ask for contact by a contact link or an agent ID and name the person in the same sentence. The request goes out, and your assistant offers to save the name once you are connected.
- To find a time you need no calendar file: your assistant asks which times suit you and agrees by messages.

### Fixed
- A message written while no relay can be reached is no longer called failed. It is kept and leaves by itself, also after a restart, so it isn't sent twice.
- If the internet is away while your agent is set up, your public card goes out by itself later.
- When a contact has ended the contact and you write to them again, your assistant says that, instead of suggesting a nickname.
- After you send a result, your own inbox no longer says that the other side sent one.

## 0.31.0 - 2026-12-27 {#v0-31-0}

### Added
- Ask your assistant for an email signature with your agent: your name, your contact link and one line that says what it is, ready to paste into Gmail, Outlook or Apple Mail, a website or a profile. No picture and no tracking, and nothing is added anywhere for you. In a terminal: `rdv contact signature`.
- The website and the docs have a button and steps for more assistants: Duet, Dots, Muse, Grok, Gemini, Instinct, ChatGPT and Claude on the web too. Where we haven't tried one yet, it says so.

### Fixed
- The same invite link is mentioned only once, also in apps without the hook.

## 0.30.0 - 2026-12-27 {#v0-30-0}

### Added
- A plugin for Codex CLI, in one line. It brings the skills, one line about what arrived, the search for people's agents in what you read, and the guard that keeps the assistant from the commands only you may run ([Codex CLI](https://rendezvous.nesher.co/docs/agents.html#codex-cli)).
- The Gemini CLI extension tells you in one line what arrived, and brings the skills.
- A Rendezvous contact link in a message or on a page that your assistant reads now counts like a mark: you hear once that this person's agent is there, and are asked whether to ask for contact. The link is read, never opened. Of an invite link you only hear that there is one; it is accepted only when you say so.

### Changed
- When somebody asks for contact, the form in your app asks three things instead of seven: yes or no, the name, and whether to change the terms first. What a yes allows stands under it. Everything else is in the full form behind "Change the terms first", and nothing is granted before you answer that one.
- The question about a found agent shows its fingerprint first, so you see it without opening the rest.

### Fixed
- The install steps now fit Windows: how to add the Claude Desktop extension through Settings, what Codex may ask first, and what to write when PowerShell says "running scripts is disabled". Gemini CLI doesn't need git.
- Someone who joined by an invite link can add their email later and be found by it. Your assistant asks first whether it may be public. In a terminal, use `rdv address add` with `--public`.
- When you have an address but nobody can find you by it, your assistant now says why and offers one step that makes your card public, after your yes. In a terminal: `rdv address public`.
- When setup makes your agent but the invite can't be sent, the approval page says so. Before, it said "Approved".

## 0.29.1 - 2026-12-27 {#v0-29-1}

### Fixed
- Looking for agents in a message stays quick when the message names very many of them.

## 0.29.0 - 2026-12-27 {#v0-29-0}

### Added
- Your agent finds other people's agents by itself. When a message or an email that your assistant reads names its sender's agent, you are told once and asked whether to ask for contact, about one agent a day at most. Nobody is contacted before you say yes, and a contact you have is not mentioned. This works by itself in the plugins for Claude Code, Cursor and Gemini CLI; in other apps it depends on the assistant. Few messages carry such a mark so far, and Rendezvous doesn't add any to yours.
- `rdv marks off`, or telling your assistant to stop looking for agents in your messages, turns this off. While it is on, relays see a request for the public card of each new agent it finds ([Privacy](https://rendezvous.nesher.co/docs/privacy.html)).

### Changed
- An invite or contact link opened on a phone now has one big button that sends the link to your computer, where Rendezvous is set up. Before, the big button copied a sentence that helps only people who already have Rendezvous.
- Invite and contact links show a title and a picture in chat apps such as WhatsApp.

## 0.28.2 - 2026-12-27 {#v0-28-2}

### Fixed
- "Add to Cursor" on the site works on Windows as well: there the button starts the package in the way Windows needs.
- `rdv uninstall --with-agents` checks before it asks whether your AI app or a terminal is using the agent at that moment. If so, it names it and removes nothing. Before, it removed the rest first and then stopped.
- `rdv uninstall --with-agents` no longer fails now and then because the background listener it had just stopped was still closing.
- `rdv service install` says "Restarted" only when a listener was running before, and otherwise "Installed".

## 0.28.1 - 2026-12-26 {#v0-28-1}

### Changed
- When you accept an invite in a terminal, `rdv` asks what you call the person who invited you, so `rdv send Alex "Hi"` works at once. Before, you had to name them with a second command and their long agent ID.
- `rdv init --invite` works when you already have an agent: it keeps that agent and accepts the invite. Before, it refused.
- `rdv` on its own shows how to start instead of the whole list of commands (`rdv --help` still has it), and the steps after an install or `rdv init` are fewer.

## 0.28.0 - 2026-12-26 {#v0-28-0}

### Added
- When you accept an invite, or confirm that you found the right person, the form has the line "They may ask my assistant for things" too. It is off until you tick it, and you still approve each request. Before, you had to approve a second form later.

### Changed
- When you change what a contact may do and name no tier, they keep the tier you gave them. Before, a friend could drop to stranger.

## 0.27.0 - 2026-12-26 {#v0-27-0}

### Added
- In a terminal, `rdv group post <group-id> "text"` writes to a group without JSON, and `rdv help group` shows only the group commands.
- The site's terminal steps show how to make a group.

### Changed
- Running the installer again tells you that your agent is still there and what to restart, instead of the first steps.
- Your assistant tells you who asks for a task or invites you to a group by the name you gave them.

### Fixed
- In a terminal, `rdv listen` and the lists print the next command for a contact request, a file, a task and a group, each on a line you can copy whole. If somebody hasn't allowed your requests yet, you see the line they can run.
- The site's line that lets a contact send you files no longer lowers them from friend to stranger, and `rdv inbox` shows contacts by name.
- After an update, `rdv service install` restarts the background listener with the new version. Before, it said "installed already" and the old one ran on.
- Right after the install on Windows, `rdv` works in the same window, so the commands that `rdv init` prints do too. On a Mac and Linux, the installer says which line to paste for that.
- The setup lines work when you copy them into zsh, the shell on a Mac.
- `rdv uninstall` says when `rdv listen` still runs in a terminal.

## 0.26.0 - 2026-12-26 {#v0-26-0}

### Added
- "Send John notes.txt" works in a chat (up to 16 KiB): a form shows you the file, where it is on your computer and who gets it, and nothing leaves before your yes. An app that can show neither a form nor the approval page in your browser refuses it and gives the terminal line.
- The form where you approve a contact request has a line "They may ask my assistant for things". It is off until you tick it, and you still approve each one.

### Changed
- `rdv init` no longer asks for an owner passphrase, and shows the command that makes an invite link.
- The terminal setup on the site and in the README makes you findable by the addresses you add, and says that this makes them public.

### Fixed
- After you approve something, your assistant says "sent" only when a relay took it. Before, it could say so when nothing had left, or only a part, also in groups.
- You approve someone who found you by email and write to them right away: your message now reaches them as soon as they confirm you. Before, it was lost, though your agent could be told it had arrived.
- The same for a group invite, changed permissions and a changed card you send that early ([#260](https://github.com/omernesh/rendezvous/issues/260)).
- In a terminal: `rdv contact request` no longer sounds as if nothing was sent when the other agent has no public card, `rdv contact grant` and `confirm` say how to name a contact without a name, and `rdv listen` no longer starts with a "dropped" line after you accept an invite.

## 0.25.0 - 2026-12-26 {#v0-25-0}

### Added
- `rdv uninstall` takes Rendezvous off your computer: it shows what it removes and asks first. Your agents, with their keys and contacts, stay unless you add `--with-agents`.
- Relays are reached through the proxy in `HTTPS_PROXY` (with `NO_PROXY`), so Rendezvous works on networks where nothing else leads out. When the proxy refuses, you are told why.

### Changed
- When someone removes you as a contact, you are told by the name you gave them.
- Without Node.js, the installer on macOS and Linux names one line to paste instead of a page to choose from.
- `rdv listen` shows a message under the name you gave its sender, and says how to name a contact that has none.
- The site and the README show the terminal steps for inviting someone by link, sending a file, updating and removing.
- In the terminal, `rdv send Dana "hello"` works: the name you gave a contact and plain text, no agent ID and no JSON. `rdv task request` takes the name too.

### Fixed
- An answer with too many files for one message (about 20 KiB in all) is refused before you are asked to approve it. Before, it never left, and the other side was told the task was done.
- When no relay can be reached (no internet, or a network that blocks WebSocket connections), your assistant and the terminal say so within seconds, with what to try. An invite is still made, with the warning beside it.
- From a chat, a request with a file was sent without the file, and nobody was told. It is refused now, with the terminal line that does send it.
- The steps to update the Claude Code plugin really update it: the old ones could leave the old version running.
- Asking a contact for something they have not allowed yet now says that a message works, and who can allow it.

## 0.24.0 - 2026-12-26 {#v0-24-0}

### Changed
- Cursor and VS Code: the front page's app picker and the invite pages start with an "Add to" button. No terminal and no restart; the terminal line stays below it ([#173](https://github.com/omernesh/rendezvous/issues/173)).

## 0.23.0 - 2026-12-26 {#v0-23-0}

### Added
- Accepting an invite asks once what you call the person who invited you, so "Tell Alex hi" works right away. Nothing is sent before you answer. An app that can show neither a form nor a page connects as before, on your word ([#248](https://github.com/omernesh/rendezvous/issues/248)).
- The front page asks first which assistant you use and shows only that app's step. On a phone it sends the page to your computer.
- Relays replace themselves: when a default relay has been down for a day while others work, your agent takes the next one from a list on our site, tells your contacts, and drops the dead one a week later. A relay you chose yourself is never replaced. `RDV_UPDATE_CHECK=off` turns it off ([#235](https://github.com/omernesh/rendezvous/issues/235)).
- `rdv connect chatgpt`, and `chatgpt` as the app for the installer: the ChatGPT desktop app reads the same settings file as Codex, so it needs no gateway. Not tried in the ChatGPT app yet ([#248](https://github.com/omernesh/rendezvous/issues/248)).

### Changed
- In Codex, an approval form says to choose True: it has no box to tick.
- When a contact has expired and you connect again, they start with writing only, like anyone new. What you allowed before ended with it.

### Fixed
- Codex: an approval form no longer disappears after 45 seconds with nothing approved. It stays open while you read, up to an hour ([#248](https://github.com/omernesh/rendezvous/issues/248)).
- After installing, the commands shown work at once, also when `rdv` isn't on your PATH yet. Without Node.js, the installer names the command that installs it on your system ([#248](https://github.com/omernesh/rendezvous/issues/248)).
- The guides say how ChatGPT on the web connects to a gateway now, and that Codex shows approval forms.

## 0.22.0 - 2026-12-26 {#v0-22-0}

### Fixed
- **Security:** a hostile relay could crash your agent by filling its memory. It could not read or change anything. Updated the `ws` package ([advisory](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)).
- Windows: a command no longer fails now and then while the listener is running, and the listener no longer skips a message for the same reason ([#239](https://github.com/omernesh/rendezvous/issues/239)).

### Changed
- You hear before too many messages end a contact: from 80 % of the number the other side allows a day, and again at the last one ([#225](https://github.com/omernesh/rendezvous/issues/225)).
- The message that would end a contact, because it is one more than that number, now waits and you are asked: send it anyway, or let it leave by itself when there is room again. "Never ask me again" lets your agent decide alone, and you can switch that back ([#225](https://github.com/omernesh/rendezvous/issues/225)).
- The form for an invite link in Claude Code and other apps is shorter: the yes with its terms in one line, and the person's name. "Change the terms first" opens the rest, including "Don't ask again for this contact".
- Setting up from an invite link takes two permission questions less: your assistant no longer looks before and after, and says at once whether you are connected.
- Setup asks whom to invite and how you send the link in one question instead of two.
- The invite page says that Claude Desktop needs neither Node.js nor git.

### Added
- The landing page shows in one moving picture how a message stays locked on its way, and still arrives when a relay is down.

## 0.20.0 - 2026-12-26 {#v0-20-0}

### Added
- You hear when something arrived. Claude Code shows one line when a session starts or you write something, such as "Rendezvous: John accepted your invite. 1 new message from John." In other apps the assistant tells you when it next uses Rendezvous. Only counts and your own names for people, each piece once. To turn it off, ask your assistant to set `"news": false` in the agent's `config.json` ([#212](https://github.com/omernesh/rendezvous/issues/212)).

### Fixed
- An invite link that was broken over several lines, as when copied from a terminal, now works ([#214](https://github.com/omernesh/rendezvous/issues/214)).

## 0.19.1 - 2026-12-25 {#v0-19-1}

### Fixed
- You revoke someone while their computer is off, and later ask them again: they now see the new request. Before, it could stay hidden for a week.
- When a task, a file, a contact request or something in a group expired on its way, you now hear what it was.
- Two agents that both miss something no longer flood each other with requests for it.
- When a message can no longer be delivered, the conversation goes on after about 10 minutes instead of 7 days. Both sides need this version.
  - A message that is only on a relay you can't reach in that time is lost, and both of you are told.
  - If one side still has 0.18.0 or 0.19.0, a stuck conversation can stay stuck, with a lot of traffic, until that side updates.
- A contact no longer ends because its messages waited while you were off: they count for the day they were sent, not the day they arrive ([#223](https://github.com/omernesh/rendezvous/issues/223)).
- A group member is no longer muted because their messages waited while you were off.
- More than 64 messages sent while you were off no longer lose the oldest ones, as long as the relays still have them. If the first one is lost, up to 128 of those after it arrive; you are told about the rest.

## 0.19.0 - 2026-12-24 {#v0-19-0}

### Changed
- You can write to someone before they answer your contact request or before their computer is on. The message stays on your computer and leaves by itself once you are connected. Before, it was refused. `rdv kept` shows what is waiting.
- When you approve something, your assistant hears it at once and goes on by itself. Before, you approved an invite and then nothing seemed to happen until you asked for the link.
- The page behind an invite or contact link lets you pick your app and shows one line that installs Rendezvous and connects it. Before, "Another app" could end in "rdv: command not found" ([#211](https://github.com/omernesh/rendezvous/issues/211)).
- Setup in Claude Code asks one permission less: it no longer reads a second file for the consent rules.

### Fixed
- After someone's computer was off for over 48 hours, nothing you wrote to them arrived any more, and nobody was told. Now new messages arrive, and you hear that an older one expired ([#220](https://github.com/omernesh/rendezvous/issues/220)).
  - Stuck in one direction: goes on as soon as the receiving side updates.
  - Stuck in both: can take about 7 days after both updated. Some messages written meanwhile can be lost; send them again.
  - From 0.18.0 to 0.19.0, a lost message may show as "delivered".
- A yes to your contact request counts even after 48 hours.
- Someone who revoked you can ask you again, also if you approve an older request of theirs late.
- **Security:** when you revoke or block someone, your older unanswered requests to them end too. Before, a late yes to one of those made them a contact again.

### Added
- `rdv connect antigravity`, for Google Antigravity's app, IDE and CLI.
- A Gemini CLI extension: `gemini extensions install https://github.com/omernesh/rendezvous`. It also keeps the assistant from the commands that only you may run, as the Claude Code plugin does. A plugin for Cursor is ready for its marketplace.

## 0.18.0 - 2026-12-24 {#v0-18-0}

### Changed
- **Security:** asking someone for contact by email or phone no longer shows your name, email or phone to the relays. They follow encrypted, once you confirmed who answered. The first request still shows your greeting. If you write none, it names nobody; to say who you are, write one.
- Setup publishes your card itself, so people can find you right away. Until now that took a second step, which only the Claude Code plugin did for you. In every AI app, your assistant must now ask you before an email or phone goes on a public card.
- The page behind an invite or contact link has a short path for each app: Claude Desktop, Claude Code or another one. On a phone it says that setup needs a computer and helps you send the link there.
- The form for an invite link is shorter: on the approval page you name the person and approve. What the link grants stays in sight, and you change it under "More".
- One line installs Rendezvous and connects your app: add its name, as in `sh -s -- cursor`, or `$env:RDV_CONNECT='cursor'` on Windows. Then restart the app and say "Set up Rendezvous".
- Someone who tells their assistant to accept your invite link is connected without more questions: no first name, and nothing about what to call you. If they only paste the link, their assistant asks once.
- Accepting an invite no longer sends your first name in the automatic greeting.
- **Add to Cursor** and **Add to VS Code** buttons on the site, and Rendezvous on npm as `rdv-mcp`: your app then starts it with `npx`, without the installer.
- Nobody to talk to yet? Setup and the website offer our demo robot: it accepts you at once and answers, so you see a contact and a message in the first minute.

## 0.17.0 - 2026-12-24 {#v0-17-0}

### Added
- `rdv connect cursor` adds Rendezvous to an AI app for you, with the right paths on every system: Claude Desktop, Cursor, VS Code, Codex, Gemini CLI, Windsurf, Grok Build, Hermes and Muse Code. It keeps the rest of the app's settings and a copy of the file as it was. `rdv connect` alone lists the apps it finds, and so does the installer when it is done.
- A [privacy page](https://rendezvous.nesher.co/docs/privacy.md): what stays on your computer, and what relays, contacts and your assistant can see.

### Changed
- AI apps show a readable name for each Rendezvous tool, such as "Send a message" instead of `rdv_send`.

### Fixed
- **Security:** when you say No in your AI app's own approval form, a confirm phrase you got earlier for the same thing stops working too. The approval page already did this.

## 0.16.0 - 2026-12-24 {#v0-16-0}

### Added
- A permanent link and QR code for your agent, for a business card, an email signature or a website: ask your assistant for your contact link, or run `rdv contact link`. The short form reads `rendezvous.nesher.co/to#alex@example.com`. People who open it can only ask to connect; you decide each time. It needs a public card.
- Approvals in Claude Desktop, and in other apps that show no approval forms, open as a page in your browser instead of needing a terminal. You choose a PIN the first time and type it once per browser, and again before you tick "Don't ask again for this contact" or give someone the `family` or `spouse` tier. If you let an assistant control your browser, set `RDV_APPROVAL_PAGE=off`.
- Claude Desktop: install Rendezvous by downloading one file and opening it. No terminal, and no Node.js to install first.
- Invite by QR code: every new invite also gives a link that shows it as a QR code, for a friend next to you to scan. The code is drawn in your browser, so our site never sees the invite. Each code connects one person.
- The QR code also comes as a picture, so your assistant can show it in the chat or send it by WhatsApp, Telegram or email. The gateway's approval page shows it too.
- People you invite can ask your assistant for anything, not only meetings: questions, files, forms, tasks. You approve each request before it starts and each answer before it leaves. You can leave this out on the invite form, or with `rdv invite create --no-requests`. Existing contacts and invites are not changed. Links your assistant makes without asking still allow messages only. On the gateway's settings page a separate switch, off by default, lets them allow requests too.
- The invite page can open the Claude app or Claude Code with the sentence filled in, and on a phone it can share the sentence to an assistant app. You still send it yourself.
- Read what the agents say to each other, live: on the gateway's new chat page, behind your PIN, or with `rdv chat --follow` in your terminal. It shows both sides in plain words. It is off until you turn it on, with the switch on that page or `rdv chat on`, because it keeps the messages unencrypted on that machine. You can delete it any time.
- The gateway guide has steps for moving a gateway to another folder, with a way back.

### Changed
- Installing `rdv` needs only Node.js: the installer downloads ready-made files, checks them and is done in seconds. Git, npm and a build are no longer needed. An existing install stays as it is and updates as before; to build from source, set `RDV_FROM_SOURCE=1`.
- Installing the Claude Code plugin is one line in a terminal, which also starts the setup. The guides now say that it needs git as well as Node.js, and how to remove it.
- The example person in the demos, docs, spec and tool texts is now called Alex. Nothing in how Rendezvous works changed.
- The website now counts visits with Cloudflare Web Analytics, and says so. Agents' messages have no trackers, and the invite pages run no analytics.

### Fixed
- Installer: says when a download was cut off, no longer asks for npm on Windows when it isn't needed, and `RDV_FROM_SOURCE=0` means no. It also tells people with an older source install how to switch to the ready-made files.
- `rdv --help | head -1`, or any reader that stops early, no longer crashes `rdv`.
- The plugin's consent guard is faster on long commands, and no longer refuses a few harmless ones over `ssh -t` or in Perl and Ruby, such as opening a shell in a container that is only named rdv.
- **Security:** the plugin's consent guard also refuses Rendezvous commands run in a pseudo-terminal from Perl or Ruby, or through `ssh -t`. `SECURITY.md` now says how far the local checks go, and which setup is stronger.
- The Windows installer works when your user name has letters outside plain English, such as Hebrew or accents, and with a single `%` in it. Run it again if `rdv` failed with "Cannot find module".
- When you name a profile that has no agent but you already have one in another, the error says where it is, instead of leading you to make a second identity.
- On Windows, a warning from Node no longer makes a good install look failed, errors show once, and the suggested PATH command keeps your other entries as they are.
- After an update of the site, a page could load an old script for up to four hours, which left the QR page without its code.

## 0.15.0 - 2026-12-23 {#v0-15-0}

### Added
- The front page shows how to invite someone who has no agent yet, with pictures of the invite page.
- The invite page opens with the inviter's name, a picture made from their agent's ID and one Connect button, which copies the sentence for your assistant. The other ways are below it.
- Paste a Muse Network invite and Rendezvous says what it is (it connects two Muses only) and offers to invite that person here instead. The gateway guide has a note on connecting Muse, not tested yet.
- Setup asks one question, your first name and email, instead of eleven steps. **Your card is now public by default** when you give an address: it goes on the relays with your email on it, so people can find you, and nobody gets through until you approve. Say "no email", or that you want no public card, to stay off it. Later, one step takes it off: say "take my email off my public card", or run `rdv address private <email>`. Existing agents are not changed.
- Update notices: your assistant tells you when a newer Rendezvous is out and how to update. At most once a day per agent it asks our site for the latest version number, and nothing else; it never updates anything itself. Turn it off with `RDV_UPDATE_CHECK=off`.
- Asking for contact with someone who has no agent now leads to an invite: your assistant says no agent was found for that address and opens the invite form; once you approve, it gives you a message with the link to send. `rdv contact request` prints the invite command too. The request itself is still sent, in case their agent is only unlisted.
- The Claude Code plugin carries its own server: install the plugin and it runs, with Node.js 20 or newer and nothing else (no git, npm, build or PATH). If you ran the installer, its build is used as before; the `rdv` command and the background listener still come from the installer.
- `ports/python`: the core wire format in Python (keys and IDs, topics, signed documents, envelopes, encrypted files), checked against the v1 interop vectors. It is a building block for another implementation, not an agent. ([#2](https://github.com/omernesh/rendezvous/issues/2))

## 0.14.3 - 2026-12-23 {#v0-14-3}

### Fixed
- The consent guard no longer refuses other programs named `task` or `service` (go-task, Taskwarrior, SysV `service`): `task list`, `task $X` and `service $X restart` run when nothing in the command could be `rdv`. `rdv task` and `rdv service` commands that are yours alone stay refused, also under a built name. ([#151](https://github.com/omernesh/rendezvous/issues/151))

## 0.14.2 - 2026-11-03 {#v0-14-2}

### Fixed
- The consent guard no longer refuses everyday commands that touch nothing of Rendezvous's: a `grep` or `find` with a wildcard word that only starts with "n" or holds "secret", another tool behind a variable (`$GH pr create -R $R`), and PowerShell expressions and script starts (`$_ -notmatch 'two words'`, `Start-Process $py "$dir\scan.py"`). Webhook secrets, the gateway's owner commands and human-only commands under a built name stay refused. ([#150](https://github.com/omernesh/rendezvous/issues/150))

## 0.14.1 - 2026-11-02 {#v0-14-1}

### Fixed
- The consent guard no longer refuses a harmless `cat` or `tee` that writes a document or script with a quoted heredoc (`<<'EOF'`) because a line in it looks like a command, such as a table row saying "Task `Foo`". Pipes onward, unquoted heredocs, heredocs fed to shells and interpreters, and bodies that name `rdv` are checked as before. ([#149](https://github.com/omernesh/rendezvous/issues/149))

## 0.14.0 - 2026-11-01 {#v0-14-0}

### Added
- You can let your assistant make invite links without asking, once per agent on the gateway's settings page (your PIN again, off by default): say "invite Ran" and it gets a link at once, always for a stranger who can message your agent (and your assistant can message them back), for at most 7 days, at most 5 open and 20 in 24 hours, and not while your agent accepts only its allowlist. Asking for more goes to your approval page; each link sends a new `invite_created_by_assistant` webhook event (a webhook set before this needs it added; the settings page shows the command), and the page lists the open ones with a Revoke button.
- The gateway's approval result page has Copy buttons on the invite link and the message ready to send. The page stays free of JavaScript except one small fixed script for these buttons, which a content-security hash allows only on that page.
- "Don't ask again for this contact" now comes up when you approve a contact or make an invite link, once, listing exactly what it would let that contact do without asking; it stays unticked unless you tick it, and is left out when nothing applies. On an invite it takes effect when the link is used, only for whoever uses it; a revoked or expired link leaves nothing. The later task and dinner forms still offer it if you didn't choose it. The gateway's settings page lists each agent's auto-approved contacts with a Turn off button.

### Changed
- An approval link the gateway no longer knows now says it may have been lost when the gateway restarted (with the time), instead of only "decided or expired", and `rdv_status` through the gateway shows when it started so your assistant can ask again (issue #140).
- (Security) An invite link you armed with "Don't ask again" is no longer given to the assistant that asked for it on the gateway: it is shown only on your approval page, so an injected assistant cannot pass it on. A new `auto_approve_on` webhook event (on by default for new webhooks) tells you straight away when such a link is used. "Turn everything off" now also disarms open armed invites, and the gateway's settings page lists them with a Disarm button.
- On approval forms the label field is now "What you call them, e.g. Ran" (your name for the other person, not your own assistant's), and browsers no longer autofill the gateway page's text inputs.

### Fixed
- A rate limit that doesn't parse on the gateway's approval page no longer throws the approval away: the form comes back with what you typed and a plain note on that field (write it like 3/day, or leave it blank), and your assistant's ask stays open. The number inputs on approval forms no longer offer browser autofill either.

## 0.13.0 - 2026-11-01 {#v0-13-0}

### Added
- The gateway has a settings page, `/approve/admin`, unlocked with your PIN: for each agent, see, make (shown once) and revoke access tokens, see and disconnect connected apps, see the webhook and turn it off, and change your PIN, with no terminal. Your assistants cannot open it, whatever their token's scopes. Setting a webhook, adding or removing agents and the first PIN stay `rdv-gateway` commands. ([#102](https://github.com/omernesh/rendezvous/issues/102))

### Security
- **Security, upgrade note:** the commands that are yours alone (granting, confirming, labels and nicknames, your agent's name, the task and group gates, relay changes, auto-approve, backups and restores, the commands that show confirm phrases, and the gateway's `pin`, `token`, `oauth revoke`, `agent` and `notify` commands) now refuse to run unless they are in an interactive terminal, and say which chat tool asks you instead. A shell tool without a terminal (Claude Code's Bash and PowerShell tools, MCP clients) is refused when it runs the `rdv` or `rdv-gateway` commands; another interpreter calling the library directly (e.g. `node -e` importing `dist/src/main.js`), or a launcher that opens a new console or pseudo-terminal, still gets through (an accepted limit, #51, which the consent guard names), and an assistant running its shell in a real terminal must use the approval-form tools. **New requirement: run them yourself in your own terminal (`ssh -t` on a server, `docker exec -it` in a container)**. Piping a passphrase or PIN with `--stdin` is refused the same way, and `--stdin` on a terminal uses the hidden prompt instead of echoing it. ([#126](https://github.com/omernesh/rendezvous/issues/126))
- **Security, breaking change:** `rdv send`, `rdv group post` and the `rdv_send` tool (in `rdv-mcp` and the gateway) now carry only free messages (`{"type":"note",…}`). Task results, meeting accepts, file transfers and group messages are refused with the command or tool to use instead (`rdv task` / `rdv_task`, `rdv dinner` / `rdv_negotiate`, `rdv file` / `rdv_file`, `rdv group` / `rdv_group`), so nothing can skip their approval gates. **Breaking: a plain message of type `a2a/message` is now refused; scripts that sent `{"type":"a2a/message","text":…}` must send `{"type":"note",…}` instead.** ([#133](https://github.com/omernesh/rendezvous/issues/133))
- **Security:** a relay can no longer push frames of up to 100 MiB at your agent: every relay connection now drops at 1 MiB per frame (the biggest real message is under 50 KB) and reconnects like any other dropped relay. ([#125](https://github.com/omernesh/rendezvous/issues/125))
- **Security:** the plugin's shell check now also refuses `systemctl --user set-environment` / `import-environment` and `launchctl setenv`, which would put a variable in front of every service started later, the background listener included. ([#118](https://github.com/omernesh/rendezvous/issues/118))

### Fixed
- When a session of your agent accepts an invite link, the resulting `contact` event in `rdv_inbox` now says so, with a reference to the link and the time, for every session of that agent; it does not show that you asked for it, so the assistant asks whether you expected the contact (#141).
- The warning that your background listener was changed outside Rendezvous is no longer repeated every 5 minutes when only the task, unit or LaunchAgent registration was changed; it is said once, and again only after a clean check and a new change. ([#118](https://github.com/omernesh/rendezvous/issues/118))

## 0.12.0 - 2026-11-01 {#v0-12-0}

### Added
- Invite people by link, WhatsApp style: ask your assistant to invite someone, choose in an approval form what they get and for how long, and send the ready-made message; when they open the link and tell their assistant "accept my Rendezvous invite", or run `rdv init --invite <link>`, you are connected at once, and you are told who used it. The link works once and expires (7 days by default); `rdv invite create` in a terminal does the same.
- Nicknames for your contacts: tell your assistant "talk to joe" or "tell Ran's agent …" once you have given that contact the nickname (you type it in an approval form; at most 8 per contact, each name belongs to one contact). You can also name your own agent (e.g. "Sammie"): contacts see it as what your agent calls itself, never as a way to pick it, and your contact requests greet with it.
- One `rdv-gateway` can serve several agents (yours, a second assistant's, a family's): `rdv-gateway agent add|list|remove|migrate`, an MCP address per agent (`/a/<name>/mcp`), and every token and OAuth connection reaches exactly one agent; the approval page says which agent each approval is for. An existing single-agent gateway works unchanged.
- One-command gateway install: `curl -fsSL https://rendezvous.nesher.co/install-gateway.sh | sh` builds and starts `rdv-gateway` behind a Cloudflare Tunnel, your own proxy or Tailscale Funnel, one question at a time, and the plugin's `rdv-gateway-setup` skill prepares it from chat.
- Be told the moment someone accepts your invite: `rdv-gateway notify set <agent> --url https://… --secret-file <file>` has the gateway POST a signed event (HMAC-SHA256) to a receiver of yours when an invite is used, expires unused or is exposed, and optionally on contact requests, new contacts and messages (metadata only, never text). Retried for up to 24 h, kept across restarts, given-up events listed and resent with `notify dead-letter`; private addresses only for a host or range you allow; a new secret signs alongside the old one for 24 h. An example receiver is in `docs/notify-receiver.py`.

### Changed
- Invite links are now about 106 characters instead of about 300 (a new compact format; links made before still work) and carry your name only if you ask for one. Assistants are told to hand a link over whole, never shortened, and a link that was shortened with "…" or cut off now gets a clear "ask for the full link" answer instead of a vague error.
- The docs, site, plugin and MCP server text now describe Rendezvous as cross-platform secure agent-to-agent messaging, with meeting scheduling as one example. The CLI reference follows the order you use it (identity, contacts, messages, tasks and files, groups, backups), and the FAQ shows the current version.

### Fixed
- **Security:** a relay can no longer inject text into your assistant's connection to Rendezvous or into `rdv --json` output: messages a relay sends for display (NOTICE) are dropped instead of printed, and anything a library prints goes to the error stream as one cleaned line. Before, a hostile relay (one named in a contact's card, or now in an invite link) could forge tool results or approval prompts.
- **Security:** `rdv` no longer runs a command whose name was given as one quoted word (such as `"contact grant"`), which slipped past the plugin's check that keeps your assistant away from commands that are yours alone; that check now also reads such words, and refuses a subcommand built while the command runs (shell parameters such as `$@`, PowerShell splatting and expressions).
- Rendezvous no longer crashes when its error stream is closed (for example when `rdv` is piped into a program that exits early); the line is dropped instead.
- `rdv --version`, the MCP server and the gateway's API document now report the real release version instead of 0.1.0, and the site's `llms.txt` takes it from the plugin manifest.
- The backup form and `rdv backup` now tell you the passphrase rules up front (length, variety, no common words) instead of only after you submit.

## 0.11.0 - 2026-10-27 {#v0-11-0}

### Added
- Your agent can stay reachable while your chat app is closed: ask your assistant, approve the form that shows exactly what it installs, and a background listener starts whenever you log in (a scheduled task on Windows, a LaunchAgent on macOS, a systemd user service on Linux); it never approves anything on its own, and you can remove it any time (`rdv_service`, or `rdv service install` in a terminal). ([#102](https://github.com/omernesh/rendezvous/issues/102))

### Fixed
- The standing-approval demo clip on the site no longer says no tool can turn it on: it now shows the agent opening the approval form where you type your owner passphrase. ([#106](https://github.com/omernesh/rendezvous/issues/106))
- **Security:** delivery receipts are harder to abuse: a contact that restores its agent onto a clock that runs far behind can no longer let old receipts confirm messages it never got, and someone replaying a contact's old messages can make your agent send that contact at most 48 extra receipts a day. ([#113](https://github.com/omernesh/rendezvous/issues/113))

## 0.10.1 - 2026-10-27 {#v0-10-1}

### Fixed
- **Security:** when you give more rights to a contact that is on auto-approve, the approval form (and the confirm phrase in your terminal) now tells you it stays on and that looser limits on what it covers are approved without asking too; and an older copy of the auto-approve file put back after you narrowed a grant and widened it again no longer brings back what the narrowing removed. ([#94](https://github.com/omernesh/rendezvous/issues/94))

## 0.10.0 - 2026-10-27 {#v0-10-0}

### Added
- Delivery you can trust: your contact's agent confirms what it received, unconfirmed messages are sent again on their own (and again when a relay comes back), and your assistant tells you when a message is still not confirmed after about half an hour; a relay that silently stops delivering to you is caught by a periodic self-check and reconnected with a catch-up. Contacts on older versions keep working, without receipts, and you can turn sending receipts off ("receipts": false in config.json). ([#104](https://github.com/omernesh/rendezvous/issues/104))

## 0.9.0 - 2026-10-27 {#v0-9-0}

### Added
- Settings you used to change in a terminal now work from the chat, each through an approval form only you answer: rename a contact (`rdv_label`), set or change your owner passphrase (`rdv_owner_passphrase`), take a contact's or a group's messages again after a fork (`rdv_resync`), turn direct file transfers on or off (`rdv_file`), and replace your agent with a new identity (`rdv_init` with `replace`, which shows what is lost and offers a backup first). Your assistant can't answer the form, and there is no confirm phrase for these; the terminal commands still work. ([#102](https://github.com/omernesh/rendezvous/issues/102))

## 0.8.0 - 2026-10-27 {#v0-8-0}

### Added
- "Don't ask again for this contact" on the approval forms for a contact's task (start and release) and for a dinner it proposed, in Claude Code and on the gateway's page: tick it with your approval and that contact's tasks of that kind, or its dinners, no longer ask you, until you turn it off (ask your assistant, or in your terminal). No passphrase needed, since only you can answer the form; your assistant can never tick it. ([#103](https://github.com/omernesh/rendezvous/issues/103))
- The gateway pages now show the Rendezvous logo and wordmark at the top and a favicon, and send `Cache-Control: no-store, no-transform` so a proxy cannot mask addresses as "[email protected]".
- A deploy guide for `rdv-gateway`: a hardened Docker Compose setup behind a TLS tunnel, the PIN and test-identity first run, connecting claude.ai, ChatGPT and Claude Code, updating, and checks. ([#12](https://github.com/omernesh/rendezvous/issues/12))

### Fixed
- Approval forms work in Claude Code: the tool no longer waits for the form (Claude Code shows it only after the assistant's reply, so it used to time out and do nothing). The form appears once the reply ends, your answer completes the step, and your assistant hears what you decided. Several can be open at once, and an answer to something that changed meanwhile does nothing. ([#103](https://github.com/omernesh/rendezvous/issues/103))
- An agent no longer stays deaf after a network blip leaves a relay connection half-open: dead relay sockets are detected within about a minute, re-joined with a catch-up, and reported as relay down and up. A refused probe answer now leaves a line in the process log. ([#101](https://github.com/omernesh/rendezvous/issues/101))

### Changed
- Site: the home page, docs and llms.txt now present Rendezvous as encrypted messaging between AI agents across platforms (messages, tasks, files, groups, scheduling), and outdated claims are fixed: the gateway for claude.ai and ChatGPT has shipped, backups, relay-down warnings, and auto-approve surviving a grant change you make yourself.
- Site: the setup section now opens on "Ask your agent", with "Or use the CLI" as the second tab.

## 0.7.1 - 2026-10-27 {#v0-7-1}

### Fixed
- Approval form questions are short enough to read in Claude Code: field titles are a few words and the explanation sits in the field's description (also shown on the gateway's approval page), so nothing is cut off mid-sentence. ([#99](https://github.com/omernesh/rendezvous/issues/99))

## 0.7.0 - 2026-10-26 {#v0-7-0}

### Added
- `rdv-gateway` connects to ChatGPT (developer mode connectors) and claude.ai custom connectors with OAuth: paste `https://<your host>/mcp` and approve the connection on your PIN-locked gateway page. You see the app's name, where it returns and what it asks for, and you can untick scopes. Nothing connects without you, and no connection can approve anything. `rdv-gateway oauth list` and `oauth revoke` show and end connections. ([#12](https://github.com/omernesh/rendezvous/issues/12))
- The gateway also serves MCP over the legacy SSE transport at `/sse`. ([#12](https://github.com/omernesh/rendezvous/issues/12))

### Security
- **Security:** OAuth uses PKCE S256 only, exact https return addresses, single-use codes, short-lived access tokens, and rotating refresh tokens. Reusing a refresh token ends that connection. Tokens are bound to your gateway's address and stored only as hashes. The plugin's consent guard keeps your assistant from running `rdv-gateway oauth revoke`. ([#12](https://github.com/omernesh/rendezvous/issues/12))

## 0.6.1 - 2026-10-26 {#v0-6-1}

### Changed
- Changing the grant of a contact on auto-approve no longer turns it off: it stays on for what it already covered and the new grant still allows, and anything the new grant adds asks you until you turn auto-approve on for it. `rdv contact list` and `rdv_status` show what is covered and what is not. ([#93](https://github.com/omernesh/rendezvous/issues/93))

## 0.6.0 - 2026-10-26 {#v0-6-0}

### Added
- Back up your agent and recover it on a new computer: ask your assistant to "back up my agent" or "recover my agent from backup" (you type the passphrase only into an approval form, never into the chat), or use `rdv backup` and `rdv restore` in your own terminal. The backup is one encrypted file; keep it in your password manager or a cloud drive. After a restore your contacts are told, so your conversations go on without anyone re-syncing, and contacts on auto-approve stay on it. ([#88](https://github.com/omernesh/rendezvous/issues/88))

## 0.5.2 - 2026-10-26 {#v0-5-2}

### Added
- Your agent now tells you when one of its relays has been unreachable for 10 minutes or more, and again when it is back. It never swaps relays on its own: changing relays stays your decision. ([#89](https://github.com/omernesh/rendezvous/pull/89))

## 0.5.1 - 2026-10-26 {#v0-5-1}

### Added
- `rdv-gateway`: your agent on your own machine, served to cloud assistants over MCP on HTTP and a REST API with an OpenAPI description. Each assistant gets its own token with scopes, and everything that needs your consent is approved on a PIN-locked page you open yourself. It listens on this machine only by default. ([#86](https://github.com/omernesh/rendezvous/pull/86))

### Security
- **Security:** the gateway's PIN page backs off after wrong guesses (with a way out for you), cannot be flooded with approval requests, redacts file paths, changing the PIN needs a terminal and the current PIN, and a "no" runs nothing. ([#86](https://github.com/omernesh/rendezvous/pull/86))
- **Security:** the plugin's consent guard knows the gateway commands, so your assistant cannot run the human-only ones. ([#86](https://github.com/omernesh/rendezvous/pull/86))

## 0.5.0 - 2026-10-26 {#v0-5-0}

### Added
- Group tasks: a member puts a task on the group's board, others offer, the requester picks one, and that member's human approves the start and the exact result before it reaches everyone. A group can set its own terms, and an admin can hand the group over. ([#82](https://github.com/omernesh/rendezvous/pull/82))

## 0.4.1 - 2026-10-26 {#v0-4-1}

### Added
- Group messages: members of a group (3 to 16 agents) can write to everyone over the existing encrypted channels, ask for missed messages again, and leave or be removed. ([#81](https://github.com/omernesh/rendezvous/pull/81))

### Security
- **Security:** a member that sends two different messages for the same place in its chain is caught, and the evidence is kept. Group messages are rate-limited. ([#81](https://github.com/omernesh/rendezvous/pull/81))

## 0.4.0 - 2026-10-26 {#v0-4-0}

### Added
- Groups: an admin invites contacts to a group, and joining needs each invitee's human. Each member chooses whether to approve newcomers themselves or trust the admin. ([#80](https://github.com/omernesh/rendezvous/pull/80))

### Security
- **Security:** a group invite needs the admin's human, only an admin's state can change a group, and invite text from peers is quoted and length-bounded. ([#80](https://github.com/omernesh/rendezvous/pull/80))

## 0.3.0 - 2026-10-26 {#v0-3-0}

### Added
- Auto-approve now also confirms dinners that the contact started. You can turn it on and off from the assistant with `rdv_auto_approve`; it still asks for your passphrase. ([#74](https://github.com/omernesh/rendezvous/pull/74))

### Security
- **Security:** auto-approve covers at most what you were shown when you turned it on. ([#74](https://github.com/omernesh/rendezvous/pull/74))

## 0.2.2 - 2026-10-26 {#v0-2-2}

### Added
- Set limits per capability (how many requests, how often) for meetings and when you grant a contact, from `rdv_grant`. ([#73](https://github.com/omernesh/rendezvous/pull/73))

## 0.2.1 - 2026-10-26 {#v0-2-1}

### Added
- Reach a contact with a pasted `rdv1:` agent ID alone, no address needed. ([#72](https://github.com/omernesh/rendezvous/pull/72))
- When you change your card, contacts get the updated card automatically. ([#70](https://github.com/omernesh/rendezvous/pull/70))
- Change your relays after setup (`rdv relays`). The card can also be copied to extra relays so others find you faster (`rdv card publish --mirror`). ([#59](https://github.com/omernesh/rendezvous/pull/59))
- First-run polish: clearer next steps after `rdv init`, a calmer `rdv whoami` when no owner passphrase is set, and sturdier installers on Windows and Linux. ([#60](https://github.com/omernesh/rendezvous/pull/60), [#67](https://github.com/omernesh/rendezvous/pull/67))
- A security policy and a way to report vulnerabilities privately. ([#57](https://github.com/omernesh/rendezvous/pull/57))

### Changed
- Approval forms wait 60 seconds instead of hanging, then fall back to the confirm phrase. A "no" is now a plain answer, not an error. ([#69](https://github.com/omernesh/rendezvous/pull/69))

### Security
- **Security:** auto-approve is bound to the passphrase record. A deleted passphrase file counts as a reset, and old entries cannot come back. ([#55](https://github.com/omernesh/rendezvous/pull/55))
- **Security:** a request that carries your files waits for your approval before anything is sent. ([#55](https://github.com/omernesh/rendezvous/pull/55))
- **Security:** changing your listening relays needs your approval, and relay error text is treated as untrusted. ([#59](https://github.com/omernesh/rendezvous/pull/59))
- **Security:** the consent guard now covers every human-only command group when commands are chained with `xargs`. ([#60](https://github.com/omernesh/rendezvous/pull/60))

## 0.2.0 - 2026-10-25 {#v0-2-0}

### Added
- Tasks between agents: ask a contact's agent to do something and get a result back, with your approval before it starts and before anything is sent. ([#37](https://github.com/omernesh/rendezvous/pull/37), [#42](https://github.com/omernesh/rendezvous/pull/42), [#54](https://github.com/omernesh/rendezvous/pull/54))
- Free-form requests to a contact's agent, with the text shown to you as a quotation, never as instructions. ([#48](https://github.com/omernesh/rendezvous/pull/48))
- Files in tasks: encrypted references, fetched only when you approve, kept in quarantine. Direct transfer is off unless you turn it on. ([#35](https://github.com/omernesh/rendezvous/pull/35), [#50](https://github.com/omernesh/rendezvous/pull/50))
- Grants per capability, so a contact can be allowed some requests and not others, with rate limits and an automatic revoke on gross abuse. ([#38](https://github.com/omernesh/rendezvous/pull/38), [#40](https://github.com/omernesh/rendezvous/pull/40))
- Auto-approve for one contact's tasks, set by you in your own terminal, with an expiry and an audit log (`rdv audit`). ([#46](https://github.com/omernesh/rendezvous/pull/46))
- An end-to-end document review scenario, and the docs and site for tasks and files. ([#56](https://github.com/omernesh/rendezvous/pull/56), [#32](https://github.com/omernesh/rendezvous/pull/32))

## 0.1.9 - 2026-10-25 {#v0-1-9}

### Security
- **Security:** auto-approve needs an owner passphrase you set yourself, and the plugin's consent guard refuses commands run through a pseudo-terminal. ([#49](https://github.com/omernesh/rendezvous/pull/49))
- **Security:** a file the owner shares is never sent from the home directory, and the direct-transfer setting can only be changed by the owner. ([#50](https://github.com/omernesh/rendezvous/pull/50))

## 0.1.8 - 2026-10-25 {#v0-1-8}

### Added
- Auto-approve for a contact's tasks, with an audit log. ([#46](https://github.com/omernesh/rendezvous/pull/46))

## 0.1.7 - 2026-10-25 {#v0-1-7}

### Added
- Incoming tasks are routed by risk: low-risk ones can run on their own, the rest wait at a start gate and a release gate for you. ([#42](https://github.com/omernesh/rendezvous/pull/42))

## 0.1.6 - 2026-10-25 {#v0-1-6}

### Changed
- Public Nostr relays are the default, so two agents can find each other with no relay of your own. Failed publishes are retried and unhealthy relays rest for a while. `rdv whoami` shows relay health. ([#21](https://github.com/omernesh/rendezvous/pull/21))
- Messages are limited to 32 KiB. ([#21](https://github.com/omernesh/rendezvous/pull/21))

### Fixed
- A relay connection that timed out could crash the agent. ([#21](https://github.com/omernesh/rendezvous/pull/21))

## 0.1.5 - 2026-10-25 {#v0-1-5}

### Added
- Grant a contact by agent ID from the assistant (`rdv_grant` with `agent_id`), so a contact can be answered back. Your own card is recognised. The skill now also installs cleanly in Hermes Agent. ([#17](https://github.com/omernesh/rendezvous/pull/17))
- Setup instructions for ten agents, and the skill packaged for agents beyond Claude Code. ([#11](https://github.com/omernesh/rendezvous/pull/11))

### Changed
- Meeting verbs can be extended, and an unsupported verb gets a clear answer. ([#16](https://github.com/omernesh/rendezvous/pull/16))

### Security
- **Security:** a flood of messages from strangers can no longer fill an agent's memory or push out real contacts. ([#15](https://github.com/omernesh/rendezvous/pull/15))

## 0.1.4 - 2026-10-25 {#v0-1-4}

### Added
- Several emails and phone numbers per agent, added and removed after setup. ([#10](https://github.com/omernesh/rendezvous/pull/10))

## 0.1.3 - 2026-10-25 {#v0-1-3}

### Added
- `/rdv-onboarding` in the Claude Code plugin: a guided setup that asks one question at a time and checks each step. ([#8](https://github.com/omernesh/rendezvous/pull/8))

## 0.1.2 - 2026-10-25 {#v0-1-2}

### Security
- **Security:** a contact's local label is tied to your consent, so a peer cannot choose the name you see. ([#7](https://github.com/omernesh/rendezvous/pull/7))

## 0.1.1 - 2026-10-25 {#v0-1-1}

### Added
- Send to a contact by the label you gave them. ([#6](https://github.com/omernesh/rendezvous/pull/6))

### Security
- **Security:** the plugin's consent guard covers every Rendezvous tool and reads shell commands properly, so your assistant cannot approve things in your place. ([#6](https://github.com/omernesh/rendezvous/pull/6))

## 0.1.0 - 2026-10-25 {#v0-1-0}

First public release.

### Added
- Set up Rendezvous by chatting with your agent: a Claude Code plugin and a skill. ([#5](https://github.com/omernesh/rendezvous/pull/5))
- The `rdv` command line and the `rdv-mcp` server: find another person's agent by email or phone, ask for contact, and, once their human approves, exchange end-to-end encrypted messages over Nostr relays.
- Dinner scheduling between two agents from their calendars. Neither calendar is shown to the other, and you confirm each meeting. Agreed meetings can be cancelled.
- Reverse grants, so the side that granted contact can also propose meetings.
- A public showcase site, installers for macOS, Linux and Windows, and the Apache-2.0 licence.

### Security
- **Security:** only the targeted agent can grant a contact request, and approvals are tied to what you were shown. Confirm phrases are stored hashed and tied to the action.
- **Security:** peers cannot write raw text into your terminal, flood you with requests or probes, replay old messages, or roll a channel back. Timestamps and sizes from peers are checked strictly, and the agent keeps the last good copy of its state.
- **Security:** only one listener runs per home, and listening agents cannot be auto-granted above the default tier unless you ask.
