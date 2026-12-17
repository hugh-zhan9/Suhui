import { chmod, readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

import { build } from "esbuild"

const appDir = fileURLToPath(new URL(".", import.meta.url))
const outfile = fileURLToPath(new URL("./dist/index.mjs", import.meta.url))

await build({
  absWorkingDir: appDir,
  entryPoints: ["src/cli.ts"],
  outfile,
  tsconfig: "tsconfig.json",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  resolveExtensions: [".main.ts", ".tsx", ".ts", ".jsx", ".js", ".css", ".json"],
  external: ["better-sqlite3", "pg", "pg-native", "bufferutil", "utf-8-validate"],
  define: { ELECTRON: "false" },
  banner: {
    js: '#!/usr/bin/env node\nimport { createRequire as createNodeRequire } from "node:module";\nconst require = createNodeRequire(import.meta.url);',
  },
  plugins: [
    {
      name: "forbid-electron",
      setup(builder) {
        builder.onResolve({ filter: /^(electron|electron-store|electron-log)(\/|$)/ }, (args) => {
          throw new Error(`Forbidden Electron import in @suhui/server build: ${args.path}`)
        })
      },
    },
  ],
})

const bundle = await readFile(outfile, "utf8")
if (
  /\b(?:from\s*|(?:__)?require\(\s*|import\(\s*)["'](?:electron|electron-store|electron-log)(?:\/[^"']*)?["']/.test(
    bundle,
  )
) {
  throw new Error("Forbidden Electron import in @suhui/server build: dist/index.mjs")
}
await chmod(outfile, 0o755)
