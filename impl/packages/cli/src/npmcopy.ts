// Whether this code runs from the npm package `rdv-mcp` (issue #173, NOTES 136).
import { fileURLToPath } from 'node:url';

export const NPM_PACKAGE = 'rdv-mcp';

/** `npx`: a copy in npm's cache, which npm may delete at any time. `npm`: an installed one. */
export function npmCopy(file: string = fileURLToPath(import.meta.url)): 'npx' | 'npm' | undefined {
  const path = file.replace(/\\/g, '/');
  if (!path.includes(`/node_modules/${NPM_PACKAGE}/`)) return undefined;
  return path.includes('/_npx/') ? 'npx' : 'npm';
}
