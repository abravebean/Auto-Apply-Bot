import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts', 'tests/integration/**/*.test.ts'],
    // Browser tests run many Chromium pages at once; on a busy machine or CI runner 5s is too tight.
    testTimeout: 20_000,
    // expect.poll gives up after 1s by default: too short for a page that posts, then re-renders, under load.
    expect: { poll: { timeout: 10_000 } },
    coverage: {
      include: ['src/**/*.ts'],
      exclude: ['src/cli.ts'],
    },
  },
});
