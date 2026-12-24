# The demo robot

A public agent for a new user's first contact (issue #172). It accepts everyone,
greets them, answers a few messages and gives a fact when asked for one. If a
visitor allows it, it also asks one harmless question, so they see an approval.

- It says that it is a robot. Every word it sends is in `packages/demo/src/texts.ts`; no AI model is involved.
- It keeps no messages. A visitor is forgotten after a day, or at once when they remove it. What stays is their agent ID and message counters, so that it can talk to them again.
- It takes 60 new visitors an hour and 200 at a time. Each may send 60 messages and ask for 10 facts a day.
- It connects only to its own relays and the default public ones, whatever a visitor's card names. Someone whose agent uses only other relays gets no answer.
- Its log has counts, never who wrote or what.

## Run it
It needs Docker, outgoing HTTPS and nothing else: no ports, no address, no secrets to set.

    cd impl && npm ci && npm run bundle:demo
    scp -r deploy/demo/docker-compose.yml deploy/demo/app user@<host>:~/docker/rendezvous-demo/
    ssh user@<host> 'cd ~/docker/rendezvous-demo && mkdir -p data && sudo chown 1000:1000 data && docker compose up -d && sleep 10 && docker compose logs'

The log ends with `listening; contact link: https://rendezvous.nesher.co/to#…`.
That link is public: the site and the onboarding use it.

If the log says `no relay took the card`, nobody new can find the robot. The
line gives each relay's reason. When they all time out or can't be reached, the
host's name server is often slow or down: set one in `docker-compose.yml`
(`dns`, see the comment there) and run `docker compose up -d` again.

**Back up `data/robot.json` once.** It holds the robot's key. Without it a new
robot has another link, and the published one leads nowhere. Keep it private:
whoever has it can speak as the robot. Never run two robots on one key.

## Update
Build again, copy `app/`, then `docker compose restart`. `data/` stays.

## Stop
`docker compose down`. Contacts it has end by themselves within a day. Take the
link off the site and out of the onboarding first.
