import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["tests/unit/**/*.test.ts"], environment: "node" } },
      {
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          environment: "node",
          // One shared Postgres test database: run files one at a time.
          fileParallelism: false,
          testTimeout: 30000,
          hookTimeout: 60000,
          globalSetup: ["tests/integration/global-setup.ts"],
        },
      },
    ],
  },
});
