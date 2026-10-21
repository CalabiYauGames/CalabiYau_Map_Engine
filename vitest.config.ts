// 中文：单测配置——jsdom 环境，只收集 src 下的 *.test.ts。
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts"],
    setupFiles: ["src/tests/setup.ts"],
  },
  // 中文：与 vite 配置保持一致，避免 watch 模式重复扫描。
  // Vitest loads this file *instead of* vite.config.ts, so it needs its own copy
  // of the watcher pruning -- see the WATCH comment there for what a watch-mode
  // run costs without it.
  server: { watch: { ignored: ["**/.claude/**"], followSymlinks: false } },
});
