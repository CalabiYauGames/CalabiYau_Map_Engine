import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts"],
    setupFiles: ["src/tests/setup.ts"],
  },
  // Vitest loads this file *instead of* vite.config.ts, so it needs its own copy
  // of the watcher pruning -- see the WATCH comment there for what a watch-mode
  // run costs without it.
  server: { watch: { ignored: ["**/.claude/**"], followSymlinks: false } },
});
