import { defineConfig } from 'vitest/config';

// oxlint-disable-next-line import/no-default-export -- vitest reads the default export
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Each test talks to Postgres; a CI machine can be several times slower.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
