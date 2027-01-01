import { defineConfig } from "vitest/config";

// Suite tags for the positional filter: pi-worker, delegated-loop, attach.
// No filter runs every E2E test; E2E never triggers a build.
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/e2e/**/*.e2e.test.ts"],
    testTimeout: 180_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
