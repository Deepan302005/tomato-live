import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
    // Tests share one MongoDB database and one Redis DB, so files run serially.
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
