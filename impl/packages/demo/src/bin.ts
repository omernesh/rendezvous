#!/usr/bin/env node
// rdv-demo --home <dir> [--relay wss://…]…: runs the welcome agent until it is stopped.
import { mkdirSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { DemoRobot } from './robot.js';

const usage = 'usage: rdv-demo --home <dir> [--relay wss://host]...\nRuns the public welcome agent. Only one may run on a home.';
try {
  const { values } = parseArgs({ options: { home: { type: 'string' }, relay: { type: 'string', multiple: true }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log(usage);
  } else {
    if (!values.home) throw new Error(usage);
    mkdirSync(values.home, { recursive: true, mode: 0o700 });
    const robot = new DemoRobot({ dir: values.home, relays: values.relay, log: (line) => console.log(`${new Date().toISOString()} ${line}`) });
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      robot.stop().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    await robot.start();
    console.log(`listening; contact link: ${robot.link}`);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
