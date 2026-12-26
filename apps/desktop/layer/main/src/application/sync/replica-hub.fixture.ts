import { join } from "node:path"

import { aiChatMessagesTable, aiChatTable } from "@suhui/database/schemas/index"
import { ContentClusterService } from "@suhui/database/services/content-cluster"
import { InboxService } from "@suhui/database/services/inbox"
import { writeRows } from "@suhui/database/services/internal/write"
import { summaryService } from "@suhui/database/services/summary"
import { UserService } from "@suhui/database/services/user"
import { EntryService } from "@suhui/database/services/entry"
import { FeedService } from "@suhui/database/services/feed"
import { SubscriptionService } from "@suhui/database/services/subscription"
import { XReplyService } from "@suhui/database/services/x-reply"

import { DBManager } from "~/manager/db"
import { RemoteServerManager } from "~/remote/manager"
import { createNodeRuntime } from "~/runtime/node-runtime"
import { setMainRuntime } from "~/runtime/registry"

import { annotationApplicationService as annotations } from "../annotations/service"
import { backupApplicationService as backup } from "../backup/service"
import { entryApplicationService as entries } from "../entry/service"
import { localReadingPipeline } from "../local-reading/pipeline"
import { ruleApplicationService as rules } from "../rules/service"
import { entryTranslationApplicationService } from "../translation/service"
import { vocabApplicationService as vocab } from "../vocab/service"
import { entityOrder, syncTable } from "./sync-entities"
import { syncJournal } from "./sync-journal"

const dir = process.argv[2]!
const path = join(dir, "seed.suhui-backup")
const runtime = createNodeRuntime({ dataDir: dir })
setMainRuntime(runtime)
runtime.store.set("replicaSyncConfig", {
  role: "hub",
  encryptedHubToken: runtime.encryptSecret(process.argv[3]!),
})
await DBManager.init()
const { port } = await RemoteServerManager.start({ host: "127.0.0.1", port: 0 })
const now = Date.now()
const article = (id: string) => ({
  id,
  guid: id,
  feedId: "rss",
  title: "History " + id,
  read: false,
  insertedAt: now,
  publishedAt: now,
  content: "<p>Pure serendipity in action.</p>",
})
const reply = (id: string) => ({
  id,
  entryId: "tweet",
  parentId: null,
  authorName: "Alice",
  authorHandle: "alice",
  authorAvatar: null,
  contentHtml: "<p>Reply " + id + "</p>",
  media: [],
  likeCount: 6,
  replyCount: 0,
  publishedAt: now,
  fetchedAt: now,
})
const actions = {
  async baseline() {
    await FeedService.upsertMany([
      { id: "rss", title: "Blog", url: "https://example.org/feed.xml" },
      { id: "social", url: "x://timeline/for-you", title: "Timeline" },
    ])
    await SubscriptionService.upsertMany(
      ["rss", "social"].map((feedId) => ({
        id: "feed/" + feedId,
        feedId,
        type: "feed",
        userId: "local_user_id",
        view: 0,
        isPrivate: false,
      })),
    )
    await EntryService.upsertMany([
      article("base"),
      { ...article("tweet"), guid: "x:tweet:1900000000000000000", feedId: "social" },
    ])
    await XReplyService.replaceForEntry("tweet", [reply("1900000000000000001")])
    const note = await annotations.createNote("base", "Original")
    await backup.exportToFile(path)
    return { note, port, path, state: await syncJournal.getHandshakeInfo() }
  },
  async ingest() {
    await rules.createRule({
      name: "Flag breaking news",
      feedIds: [],
      titleKeywords: ["Breaking"],
      actions: { star: true, tags: ["news"], hide: true, addToReadingQueue: true },
    })
    await EntryService.upsertMany([
      { ...article("new"), title: "Breaking news" },
      { ...article("tweet2"), feedId: "social", guid: "x:tweet:1900000000000000002" },
    ])
    await XReplyService.replaceForEntry("tweet2", [
      { ...reply("1900000000000000003"), entryId: "tweet2" },
    ])
    await localReadingPipeline.processNewEntries(["new", "tweet2"])
    await InboxService.upsertMany([{ id: "reader", title: "Reader", secret: "test-inbox" }])
    await UserService.upsertMany([{ id: "local_user_id", name: "Local User", isMe: true }])
    await summaryService.insertSummary({ entryId: "new", summary: "新闻摘要", language: "zh-CN" })
    await writeRows(aiChatTable, (tx) =>
      tx.insert(aiChatTable).values({
        chatId: "chat",
        title: "Reading",
        isLocal: true,
        createdAt: now,
        updatedAt: now,
      }),
    )
    await writeRows(aiChatMessagesTable, (tx) =>
      tx.insert(aiChatMessagesTable).values({
        id: "question",
        chatId: "chat",
        role: "user",
        messageParts: [{ type: "text", text: "What happened?" }],
        createdAt: now,
        status: "completed",
      }),
    )
    await entries.updateReadStatus({ entryIds: ["base"], read: true })
  },
  async cluster() {
    const createdAt = Date.now()
    await ContentClusterService.upsertCluster({ id: "group", createdAt, updatedAt: createdAt })
    await ContentClusterService.upsertMembers(
      ["base", "new"].map((entryId) => ({
        entryId,
        clusterId: "group",
        fingerprint: "https://example.org/story",
        basis: "canonical_url",
        algorithmVersion: 1,
        createdAt,
      })),
    )
  },
  async concurrent() {
    const [note] = (await annotations.list("base")).notes
    await annotations.updateNote(note!.id, "Hub text", note!.updatedAt)
    const result = await vocab.saveWord({ term: "serendipity", lang: "en" })
    return result.item.id
  },
  async snapshot() {
    const result: Record<string, unknown> = {}
    for (const entity of entityOrder) {
      if (entity === "settings") continue
      result[entity] = await DBManager.getDB().select().from(syncTable(entity))
    }
    return result
  },
  async reuse() {
    return entryTranslationApplicationService.generate({
      entryId: "base",
      target: "readabilityContent",
      language: "zh-CN",
      withContent: true,
    })
  },
  async many() {
    await EntryService.upsertMany(Array.from({ length: 305 }, (_, i) => article("page-" + i)))
  },
  async replace() {
    const { token } = await backup.prepareReplace(path)
    await backup.restoreFromFile({ path, mode: "replace", confirmationToken: token })
    return syncJournal.getHandshakeInfo()
  },
  async offline() {
    await RemoteServerManager.stop()
  },
  async online() {
    await RemoteServerManager.start({ host: "127.0.0.1", port })
  },
}
process.on("message", async (command: keyof typeof actions) => {
  try {
    const data = await actions[command]()
    process.send!({ data })
  } catch (error) {
    process.send!({
      error: error instanceof Error ? error.stack + " " + error.cause : String(error),
    })
  }
})
