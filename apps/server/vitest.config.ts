import { fileURLToPath } from "node:url"

import { defineConfig } from "vitest/config"

const resolve = (path: string) => fileURLToPath(new URL(path, import.meta.url))

export default defineConfig({
  define: { ELECTRON: "false" },
  resolve: {
    alias: {
      "~": resolve("../desktop/layer/main/src"),
      "@suhui/constants": resolve("../../packages/internal/constants/src"),
      "@suhui/database": resolve("../../packages/internal/database/src"),
      "@suhui/models": resolve("../../packages/internal/models/src"),
      "@suhui/readability": resolve("../../packages/readability/src/index.ts"),
      "@suhui/shared": resolve("../../packages/internal/shared/src"),
      "@suhui/utils": resolve("../../packages/internal/utils/src"),
    },
    extensions: [".main.ts", ".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"],
  },
  test: {
    environment: "node",
    testTimeout: 15_000,
  },
})
