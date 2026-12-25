// `test:validator` only: it needs `solana-test-validator` and a built program, so `test` and CI
// never pick these files up.
import { defineConfig } from 'vitest/config';

// oxlint-disable-next-line import/no-default-export -- vitest reads the default export
export default defineConfig({
  test: {
    include: ['test/validator/**/*.validator.ts'],
    testTimeout: 600_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    // Each step builds on the one before, so the first failure ends the run.
    bail: 1,
  },
});
