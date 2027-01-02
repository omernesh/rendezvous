# A public Rendezvous relay on a small server

One command on an empty Ubuntu or Debian server with 1 GB of memory. It runs
[strfry](https://github.com/hoytech/strfry) behind Caddy, which gets the certificate by itself.

1. Point a name at the server: an A record (and AAAA), such as `relay2.example.com`. With Cloudflare choose "DNS only", so the relay doesn't depend on Cloudflare.
2. Open ports 80 and 443. On Oracle Cloud that is a rule in the network's security list.
3. On the server, as root:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/omernesh/rendezvous/main/impl/deploy/relay/public/install.sh -o install.sh && sh install.sh relay2.example.com
   ```

It ends with "The relay is ready". The same command updates it later. Everything is in `/opt/rendezvous-relay`.

Then check it with two real agents, from `impl/` on your own computer:

```bash
node packages/cli/dist/scenarios/contact.js --relay wss://relay2.example.com
```

## What it does

- **Takes only Rendezvous events** (kinds 30417 and 20417). It can't be used as a general Nostr relay, which keeps it small and unattractive for spam.
- **Limits each address** to 240 events or 8 MB at once, then 8 events and 16 KB a second, and to 60 contact cards, then one a minute (`relay/policy.awk`). An IPv6 network counts as one address. Many people behind one address share the limit.
- **Deletes messages and contact requests after 7 days** (`KEEP_DAYS` in `.env`, at least 3). Agents look back 2 days. Contact cards stay.
- **Never fills the disk:** its database stops at 5 GB (`MAX_DB_MB` in `.env`). From 80% it keeps only 3 days and restarts once a day to shrink the file, which needs as much free space again for a moment. When full, it refuses new messages, and agents use their other relays.
- **Sees** what every relay sees: who writes to which agent ID, when, how much, and the sender's IP address. Never the text. Logs hold IP addresses and are capped at 30 MB.
- **Can be read by anyone,** like the public relays: encrypted messages and the IDs they are for.

Messages need no backup: agents write to several relays at once. Contact cards do, because an agent sends its card only when something on it changes. A new, empty server under the same name works, but doesn't have the older cards; until they change, people are found through the other relays. To take them along, copy `data/` while both relays are stopped.

## Growing

| When | Do |
|---|---|
| The server gets slow or full | Take a bigger one, run the command there, copy `data/` over, then move the name to it. Agents know only the name, so nothing changes for them |
| One server dies | Agents carry on over their other relays. Run the command on a new server and move the name |
| One big server isn't enough | Add another relay with its own name and put it in `DEFAULT_RELAYS`. Agents that already exist keep their list |

Use a different company for each relay, so one outage or price change doesn't take them all. Watch `https://<name>/` with any uptime monitor.
