import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

import { expect, it } from "vitest"

const src = fileURLToPath(new URL("../", import.meta.url))

it("keeps shared server modules free of Electron imports", () => {
  const files = [
    "runtime/types.ts",
    "runtime/registry.ts",
    "runtime/local-secret.ts",
    "runtime/node-runtime.ts",
    "runtime/data-dir-lock.ts",
    "lib/store.ts",
    "logger.ts",
    "manager/db.ts",
    "manager/feed-refresh.ts",
    "manager/sync-applier.ts",
    "manager/refresh-audit-log.ts",
    "manager/local-feed-refresh-events.ts",
    "ipc/services/feed-fetch.ts",
  ]
  for (const dir of ["application", "remote"]) {
    for (const file of readdirSync(join(src, dir), { recursive: true, withFileTypes: true })) {
      if (file.isFile() && !/\.(test|spec)\./.test(file.name)) {
        files.push(relative(src, join(file.parentPath, file.name)))
      }
    }
  }

  for (const file of files) {
    const source = readFileSync(join(src, file), "utf8")
    expect(source, file).not.toMatch(
      /\b(?:from\s*|import\s*\(?\s*|require\s*\(\s*)["'`]electron(?:\/[^"'`]*)?["'`]|\belectron-(?:store|log)\b/,
    )
  }
})
