import { defineConfig } from 'vitest/config';

// `npm test`: everything runs on localhost (an in-memory relay, the gateway on 127.0.0.1); no network.
// Servers the tests start never ask the project site for the latest version (NOTES 121).
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['node_modules/**', 'dist/**'],
    testTimeout: 90_000,
    env: { RDV_UPDATE_CHECK: 'off' },
  },
});
