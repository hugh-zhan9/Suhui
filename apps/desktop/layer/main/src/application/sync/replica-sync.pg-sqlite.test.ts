import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"

import { Client } from "pg"
import { expect, it } from "vitest"

import { exerciseReplica } from "./replica-sync.integration"

it("SQLite Hub ↔ PostgreSQL 16 Replica over authenticated HTTP and SSE", async () => {
  let url = process.env.SUHUI_TEST_PG_URL
  const db = "suhui_replica_" + randomUUID().replaceAll("-", "")
  let container: string | undefined
  try {
    if (!url) {
      const password = randomUUID()
      container = execFileSync(
        "docker",
        [
          "run",
          "--rm",
          "-d",
          "-p",
          "127.0.0.1::5432",
          "-e",
          "POSTGRES_PASSWORD=" + password,
          "postgres:16-alpine",
        ],
        { encoding: "utf8" },
      ).trim()
      const port = execFileSync("docker", ["port", container, "5432"], { encoding: "utf8" })
        .trim()
        .split(":")
        .at(-1)
      url = `postgres://postgres:${password}@127.0.0.1:${port}/postgres`
      for (let i = 0; i < 100; i++) {
        try {
          execFileSync(
            "docker",
            ["exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"],
            { stdio: "ignore" },
          )
          break
        } catch (error) {
          if (i === 99) throw error
          await delay(200)
        }
      }
    }
    const admin = new Client({ connectionString: url })
    await admin.connect()
    try {
      expect((await admin.query("SHOW server_version")).rows[0].server_version).toMatch(/^16\./)
      const target = new URL(url)
      target.pathname = "/" + db
      await exerciseReplica(target.href)
    } finally {
      await admin.query('DROP DATABASE IF EXISTS "' + db + '"')
      await admin.end()
    }
  } finally {
    if (container) execFileSync("docker", ["stop", container])
  }
}, 120000)
