import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    // Most tests are pure logic; component tests opt in to a DOM with a
    // `// @vitest-environment jsdom` comment at the top of the file.
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    // Several suites build a real SQLite database, which is slow on a busy machine.
    testTimeout: 20_000,
    setupFiles: ["src/test/setup.ts"],
  },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
    },
  },
});
