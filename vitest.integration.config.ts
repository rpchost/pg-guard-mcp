import { defineConfig } from "vitest/config";

/**
 * Integration tests need a running Docker daemon. They start real PostgreSQL containers,
 * so they are kept out of `pnpm test` and run with `pnpm test:integration`.
 */
export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
