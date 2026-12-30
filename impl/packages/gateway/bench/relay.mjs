// Dev only: the local relays of hosted.mjs, in a process of their own, so their work is not counted as the gateway's.
// node relay.mjs <port,port,…>; answers {id, op:'stats'} over IPC.
import { startTestRelay } from '@rendezvous/core/testing';

const ENVELOPES = 30417;
const ports = process.argv[2].split(',').map(Number);
const relays = [];
for (const p of ports) relays.push(await startTestRelay(p));

// New connections per relay, sampled every 100 ms: the busiest second after an outage is what a public relay would see.
const seen = relays.map(() => [0]);
setInterval(() => relays.forEach((r, i) => seen[i].push(r.connections)), 100).unref();
const busiest = (s) => s.reduce((m, v, i) => Math.max(m, v - s[Math.max(0, i - 10)]), 0);

process.on('message', ({ id, op }) => {
  if (op !== 'stats') return;
  process.send({
    id,
    relays: relays.map((r, i) => ({
      connections: r.connections,
      agents: new Set(r.requests.filter((f) => f.kinds?.includes(ENVELOPES) && f['#p']).flatMap((f) => f['#p'])).size,
      events: r.events.length,
      busiest_second: busiest(seen[i]),
    })),
  });
});
process.on('disconnect', () => process.exit(0));
process.send({ ready: true });
