import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Integration tests share one database, so they must not race each other.
    fileParallelism: false,
    testTimeout: 20_000,
  },
});
