# Load tests (development only)

Not shipped in the package. They measure what a gateway that serves many agents needs. Everything is local: invented agents in a temporary folder, relays on 127.0.0.1, no public relay, no update check.

```bash
cd impl && npm ci && npm run build
node packages/gateway/bench/hosted.mjs --agents 50 --out a.json    # many agents in one process
node packages/gateway/bench/processes.mjs --processes 10           # one process per agent
node packages/gateway/bench/hosted.mjs --table a.json b.json       # results side by side
node packages/gateway/bench/hosted.mjs --agents 10 --profile /tmp/prof   # plus a CPU profile of the gateway
```

Linux only (they read `/proc`); on another system use a container, for example `docker run --network none --memory 1g --cpus 1 node:22-alpine`. A few hundred agents need `ulimit -n 65536`.

`hosted.mjs` measures memory, start time, idle CPU, sockets, single MCP calls (`rdv_status`, `rdv_inbox`, `rdv_send`), delivery from one agent to another (one at a time, and all agents at the same moment), how long an unrelated request waits meanwhile, and an outage in which every relay goes away and comes back.

Read the numbers with these limits in mind:

- The relays and the clients run on the same machine and share its processors with the gateway.
- Public relays may limit connections or events from one address. These tests can't show that.
- A gateway keeps at most 50 tokens and 128 MCP sessions. `hosted.mjs` writes its tokens into the test gateway's file, past the first limit, and counts the sessions the gateway refuses.
