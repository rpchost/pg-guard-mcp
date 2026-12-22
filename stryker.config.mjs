export default {
  // The whole validator folder, not only validator.ts. types.ts has no runtime code and
  // index.ts only re-exports, so mutants there would be "no coverage" noise.
  mutate: ["src/sql/validator/*.ts", "!src/sql/validator/types.ts", "!src/sql/validator/index.ts"],
  plugins: ["@stryker-mutator/vitest-runner"],
  testRunner: "vitest",
  vitest: {
    configFile: "vitest.config.ts",
  },
  coverageAnalysis: "perTest",
  concurrency: 8,
  timeoutMS: 30000,
  reporters: ["clear-text", "progress", "json"],
  jsonReporter: {
    fileName: "reports/mutation/mutation.json",
  },
  thresholds: {
    high: 80,
    low: 60,
    break: 80,
  },
};
