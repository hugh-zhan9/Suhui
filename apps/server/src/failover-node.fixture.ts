import { join } from "node:path"

import { EntryService } from "@suhui/database/services/entry"
import { FeedService } from "@suhui/database/services/feed"

import { backupApplicationService as backup } from "~/application/backup/service"
import { replicaCoordinator } from "~/application/sync/replica-coordinator"
import { store } from "~/lib/store"

import { startSuhuiServer } from "./server"

const [root, name, port] = process.argv.slice(2) as [string, string, string]
const path = join(root, "seed.suhui-backup")
const checkIntervalMs = 100
const server = await startSuhuiServer({
  dataDir: join(root, name),
  host: "127.0.0.1",
  port: Number(port),
  refreshIntervalMs: 0,
  checkIntervalMs,
})
process.once("SIGTERM", async () => {
  await server.stop()
  process.disconnect!()
})

if (port === "0") {
  const role = name === "P1" ? "hub" : "replica"
  store.set("replicaSyncConfig", { role })
  replicaCoordinator.start()
  if (role === "hub") {
    const now = Date.now()
    await FeedService.upsertMany([
      { id: "rss", title: "Blog", url: "https://example.org/feed.xml" },
    ])
    await EntryService.upsertMany([
      {
        id: "article",
        guid: "article",
        feedId: "rss",
        title: "Example",
        read: false,
        publishedAt: now,
        insertedAt: now,
        content: "<p>Cluster test</p>",
      },
    ])
    await backup.exportToFile(path)
  } else {
    const { token } = await backup.prepareReplace(path)
    await backup.restoreFromFile({ path, mode: "replace", confirmationToken: token })
  }
  process.once("message", async (hubCandidates: string[]) => {
    await replicaCoordinator.stop()
    store.set("replicaSyncConfig", {
      ...store.get("replicaSyncConfig"),
      role,
      hubCandidates,
      failoverEnabled: true,
      hubUrl: role === "replica" ? hubCandidates[0] : null,
      failoverTimeoutMs: 400,
    })
    replicaCoordinator.start(checkIntervalMs)
    process.send!("configured")
  })
}
process.send!(server.status.baseUrl)
