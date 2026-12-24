// Bundles the demo robot into one file for its host (impl/deploy/demo/README.md). Not part of a release.
//
//   npm run bundle:demo      build, then write impl/deploy/demo/app/ (git-ignored)
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bundle, impl, licenses } from './bundle.mjs';

const out = join(impl, 'deploy', 'demo', 'app');
const robot = await bundle('packages/demo/dist/bin.js', 'bundle-demo.mjs');
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'rdv-demo.mjs'), robot.text);
writeFileSync(join(out, 'THIRD-PARTY-LICENSES.txt'), licenses('rdv-demo.mjs', robot.packages));
console.log(`wrote impl/deploy/demo/app/ (${Math.round(robot.text.length / 1024)} KB)`);
