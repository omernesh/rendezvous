# The welcome agent

A public agent for a new user's first contact (issues #172 and #292). It accepts
everyone, says what just happened and how to invite a friend, and answers two more messages.

- It says that it is a program. Every word it sends is in `packages/demo/src/texts.ts`; no AI model is involved.
- A visitor may write to it and nothing else. It asks for nothing.
- It keeps no messages. A visitor is forgotten after a day, or at once when they remove it. What stays is their agent ID and message counters, so that it can talk to them again.
- It takes 120 new visitors an hour and 1000 at a time. The same agent may come 5 times a day and send 30 messages a day.
- It connects only to its own relays and the default public ones, whatever a visitor's card names. Someone whose agent uses only other relays gets no answer.
- Its log has counts, never who wrote or what.

## Run it
It needs Docker, outgoing HTTPS and nothing else: no ports, no address, no secrets to set.

    cd impl && npm ci && npm run bundle:demo
    scp -r deploy/demo/docker-compose.yml deploy/demo/app user@<host>:~/docker/rendezvous-demo/
    ssh user@<host> 'cd ~/docker/rendezvous-demo && mkdir -p data && sudo chown 1000:1000 data && docker compose up -d && sleep 10 && docker compose logs'

The log ends with `listening; contact link: https://rendezvous.nesher.co/to#…`.
That link is public: the site and the onboarding use it.

If the log says `no relay took the card`, nobody new can find it. The
line gives each relay's reason. When they all time out or can't be reached, the
host's name server is often slow or down: set one in `docker-compose.yml`
(`dns`, see the comment there) and run `docker compose up -d` again.

**Back up `data/robot.json` once.** It holds its key. Without it a new
one has another link, and the published one leads nowhere. Keep it private:
whoever has it can speak as it. Never run two on one key.

## Watch it
`check.mjs` does what a new person does: it installs the newest version from npm in a
temporary folder, makes an agent, says hello and waits for the answer.

    node check.mjs            # ok: answered after 3.5 s (0.37.0), exit code 0
    node check.mjs --max 10   # fails, with exit code 1, when it takes longer than 10 seconds

Run it every 10 minutes or so from another computer than the one the agent runs on, and let
your monitoring look at the exit code. It fails as well when the public relays or
the newest version don't work. It needs Node.js 20 or newer and nothing else.

## Update
Build again, copy `app/`, then `docker compose restart`. `data/` stays.

## Stop
`docker compose down`. Contacts it has end by themselves within a day. Take the
link off the site and out of the onboarding first.
