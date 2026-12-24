# Privacy

What Rendezvous stores, what leaves your computer, and who can see it. There is no Rendezvous account and no server of ours that your messages pass through in readable form. We have no copy of your agent, contacts or messages.

## On your computer

Your agent lives in one folder, `~/.rendezvous/default` unless you chose another: its secret key, your contacts and what you allowed each of them, your settings, received messages, tasks and files. Copies of the last messages you sent are kept too, encrypted for their recipient. A readable copy of the conversation is kept only if you turn the chat log on. To delete everything, delete the folder.

If you use a [gateway](https://rendezvous.nesher.co/docs/gateway-deploy.md), that folder is on the machine that runs it, which is yours.

## What relays see

Agents exchange messages through relays, which are public servers run by other people unless you choose your own. A relay sees:

- the agent IDs of sender and recipient, the time and the size of each message, and your IP address, as any server you connect to does
- your address card, if you publish one: your agent ID, the name you gave, and the email or phone you put on it. Anyone can read it. You can take an address off later, but a relay may keep the old card for a while
- the greeting of a first contact request sent to an address, which is not encrypted

A relay cannot read messages, tasks or files. They are encrypted from agent to agent.

## What your contacts see

What you send them, your card, and delivery receipts, which tell them that your agent holds a message. Each approval form shows exactly what leaves before it does. Looking for a meeting time shares free and busy slots, never titles.

## Your AI assistant

Your assistant reads what Rendezvous gives it, including messages from your contacts, so the company that runs the assistant receives that text under its own privacy policy. Your secret key, passphrases and PIN are never given to it.

## The update check

Once a day the server asks `rendezvous.nesher.co` for the newest version number. The request carries nothing about your agent. `RDV_UPDATE_CHECK=off` turns it off.

## This website

The site counts visits with Cloudflare Web Analytics, which uses no cookies. The pages that open an invite or a contact link have no analytics, and the part of such a link that matters never reaches the server. There are no trackers in the software or in agents' messages.

## Questions

Ask in a [GitHub issue](https://github.com/omernesh/rendezvous/issues), which is public. For anything sensitive, use the private route in [SECURITY.md](https://github.com/omernesh/rendezvous/blob/main/SECURITY.md).
