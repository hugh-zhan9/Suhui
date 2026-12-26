import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

const values = vi.hoisted(() => new Map<string, unknown>())
vi.mock("~/lib/store", () => ({
  store: {
    get store() {
      return Object.fromEntries(values)
    },
    set: (key: string, value: unknown) => values.set(key, value),
    delete: (key: string) => values.delete(key),
  },
}))

import type { BackupRecord } from "./format"
import { BackupApplicationService } from "./service"
import type { BackupRestoreTransaction, BackupStorage } from "./storage"

class MemoryStorage implements BackupStorage {
  records: BackupRecord[]
  clearCalls = 0
  commitCalls = 0
  rollbackCalls = 0
  failUpsert = false
  failCommit = false
  pendingSettings: Record<string, unknown> | null = null
  mainSettingsApplied = false
  rendererSettingsApplied = false

  constructor(records: BackupRecord[]) {
    this.records = records
  }

  async *streamRecords() {
    yield* this.records
  }

  async beginRestore(): Promise<BackupRestoreTransaction> {
    const staged = [...this.records]
    let stagedSettings = this.pendingSettings
    return {
      clear: async () => {
        this.clearCalls += 1
        staged.length = 0
      },
      upsert: async (records) => {
        if (this.failUpsert) throw new Error("injected restore failure")
        for (const record of records) {
          const index = staged.findIndex(
            (candidate) => candidate.entity === record.entity && candidate.key === record.key,
          )
          if (index >= 0) staged[index] = record
          else staged.push(record)
        }
      },
      stageSettings: async (settings) => {
        stagedSettings = settings
      },
      commit: async () => {
        if (this.failCommit) throw new Error("injected commit failure")
        this.commitCalls += 1
        this.records = staged
        this.pendingSettings = stagedSettings
        this.mainSettingsApplied = false
        this.rendererSettingsApplied = false
      },
      rollback: async () => {
        this.rollbackCalls += 1
      },
    }
  }

  async readPendingSettings(target: "main" | "renderer") {
    if (target === "main" && this.mainSettingsApplied) return null
    if (target === "renderer" && this.rendererSettingsApplied) return null
    return this.pendingSettings
  }

  async markSettingsApplied(target: "main" | "renderer") {
    if (target === "main") this.mainSettingsApplied = true
    else this.rendererSettingsApplied = true
  }
}

const temporaryDirectories: string[] = []
const makeTemporaryDirectory = async () => {
  const directory = await mkdtemp(join(tmpdir(), "suhui-backup-test-"))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true })))
})

const feedRecord = (id: string): BackupRecord => ({
  type: "record",
  entity: "feeds",
  key: JSON.stringify([id]),
  value: { id, url: `https://example.com/${id}.xml` },
})

describe("BackupApplicationService", () => {
  it.each(["merge", "replace"] as const)(
    "restores portable settings in %s without credentials or database overrides",
    async (mode) => {
      const directory = await makeTemporaryDirectory()
      const path = join(directory, "portable.suhui-backup")
      const storage = new MemoryStorage([])
      const service = new BackupApplicationService({ storage })
      const baseline = { clusterServerId: "hub", hubEpoch: 2, baselineSeq: 42 }
      const glossary = {
        initialized: true,
        entries: [
          {
            id: "rss",
            source: "RSS",
            target: "订阅源",
            scope: "global",
            language: "all",
            enabled: true,
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
      }
      values.clear()
      values.set("feedReadability", { a: true, b: false })
      values.set("syncBaseline", { ...baseline, DB_CONN: "secret" })
      values.set("translationGlossary", glossary)
      values.set("translationProviderConfig", { encryptedApiKey: "secret" })
      values.set("dbConfigOverride", { dbConn: "secret" })
      values.set("DB_CONN", "secret")
      values.set("DB_TYPE", "sqlite")
      await service.exportToFile(path, undefined, { "follow:ui": "{}", "follow:ai": "secret" })
      const text = await readFile(path, "utf8")
      expect(text).not.toContain("secret")
      expect(text).not.toContain("DB_TYPE")
      values.clear()
      values.set("feedReadability", { a: false, c: true })
      values.set("DB_CONN", "local")
      values.set("DB_TYPE", "postgres")
      const confirmationToken =
        mode === "replace" ? (await service.prepareReplace(path)).token : undefined
      await service.restoreFromFile({ path, mode, confirmationToken })
      expect(values.get("syncBaseline")).toEqual(baseline)
      expect(values.get("translationGlossary")).toEqual(glossary)
      expect(values.get("feedReadability")).toEqual(
        mode === "merge" ? { a: true, b: false, c: true } : { a: true, b: false },
      )
      expect(values.get("rendererSettings")).toEqual({ "follow:ui": "{}" })
      expect(values.get("DB_CONN")).toBe("local")
      expect(values.get("DB_TYPE")).toBe("postgres")
      expect(storage.mainSettingsApplied).toBe(true)
    },
  )

  it("merge restore upserts without deleting unrelated records", async () => {
    const directory = await makeTemporaryDirectory()
    const source = new MemoryStorage([feedRecord("source")])
    const target = new MemoryStorage([feedRecord("target")])
    const sourceSettings = { value: { appearance: "dark" as const } }
    const sourceService = new BackupApplicationService({
      storage: source,
      settings: {
        read: () => sourceSettings.value,
        write: (value) => (sourceSettings.value = value as any),
      },
    })
    const path = join(directory, "backup.suhui-backup")
    await sourceService.exportToFile(path)

    const targetSettings = {
      value: { appearance: "light" as const, rsshubCustomUrl: "https://rsshub.example" },
    }
    const targetService = new BackupApplicationService({
      storage: target,
      settings: {
        read: () => targetSettings.value,
        write: (value) => (targetSettings.value = value as any),
      },
    })
    await targetService.restoreFromFile({ path, mode: "merge" })

    expect(target.records.map((record) => record.key)).toEqual([
      JSON.stringify(["target"]),
      JSON.stringify(["source"]),
    ])
    expect(target.clearCalls).toBe(0)
    expect(targetSettings.value).toEqual({
      appearance: "dark",
      rsshubCustomUrl: "https://rsshub.example",
    })
  })

  it("requires a one-use confirmation and creates a snapshot before replace", async () => {
    const directory = await makeTemporaryDirectory()
    const path = join(directory, "backup.suhui-backup")
    const source = new MemoryStorage([feedRecord("source")])
    const settings = { value: {} }
    await new BackupApplicationService({
      storage: source,
      settings: { read: () => settings.value, write: (value) => (settings.value = value) },
    }).exportToFile(path)

    const target = new MemoryStorage([feedRecord("target")])
    const service = new BackupApplicationService({
      storage: target,
      safetySnapshotDirectory: join(directory, "snapshots"),
      settings: { read: () => settings.value, write: (value) => (settings.value = value) },
    })
    await expect(service.restoreFromFile({ path, mode: "replace" })).rejects.toThrow("confirmation")
    const prepared = await service.prepareReplace(path)
    const result = await service.restoreFromFile({
      path,
      mode: "replace",
      confirmationToken: prepared.token,
    })

    expect(target.clearCalls).toBe(1)
    expect(target.records).toEqual([feedRecord("source")])
    expect(result.snapshotPath).toBeTruthy()
    await expect(readFile(result.snapshotPath!, "utf8")).resolves.toContain("suhui-backup")
    await expect(
      service.restoreFromFile({ path, mode: "replace", confirmationToken: prepared.token }),
    ).rejects.toThrow("confirmation")
  })

  it("rolls back a failed replace and keeps the safety snapshot", async () => {
    const directory = await makeTemporaryDirectory()
    const path = join(directory, "backup.suhui-backup")
    const source = new MemoryStorage([feedRecord("source")])
    const settings = { value: {} }
    await new BackupApplicationService({
      storage: source,
      settings: { read: () => settings.value, write: (value) => (settings.value = value) },
    }).exportToFile(path)

    const target = new MemoryStorage([feedRecord("target")])
    target.failUpsert = true
    const service = new BackupApplicationService({
      storage: target,
      safetySnapshotDirectory: join(directory, "snapshots"),
      settings: { read: () => settings.value, write: (value) => (settings.value = value) },
    })
    const prepared = await service.prepareReplace(path)

    await expect(
      service.restoreFromFile({
        path,
        mode: "replace",
        confirmationToken: prepared.token,
      }),
    ).rejects.toThrow("injected restore failure")
    expect(target.records).toEqual([feedRecord("target")])
    expect(target.rollbackCalls).toBe(1)
  })

  it("does not replace an existing target when a record exceeds the import line limit", async () => {
    const directory = await makeTemporaryDirectory()
    const path = join(directory, "backup.suhui-backup")
    await import("node:fs/promises").then(({ writeFile }) => writeFile(path, "existing backup"))
    const storage = new MemoryStorage([
      {
        type: "record",
        entity: "entries",
        key: '["large"]',
        value: { id: "large", content: "x".repeat(16 * 1024 * 1024) },
      },
    ])
    const service = new BackupApplicationService({
      storage,
      settings: { read: () => ({}), write: () => undefined },
    })

    await expect(service.exportToFile(path)).rejects.toThrow("line size")
    await expect(readFile(path, "utf8")).resolves.toBe("existing backup")
  })

  it("keeps committed settings recoverable when their external projection fails", async () => {
    const directory = await makeTemporaryDirectory()
    const path = join(directory, "backup.suhui-backup")
    const source = new MemoryStorage([feedRecord("source")])
    await new BackupApplicationService({
      storage: source,
      settings: { read: () => ({ appearance: "dark" }), write: () => undefined },
    }).exportToFile(path)

    const target = new MemoryStorage([])
    const settings = { value: { appearance: "light" as const }, fail: true }
    const service = new BackupApplicationService({
      storage: target,
      settings: {
        read: () => settings.value,
        write: (value) => {
          if (settings.fail) throw new Error("injected settings failure")
          settings.value = value as typeof settings.value
        },
      },
    })

    await expect(service.restoreFromFile({ path, mode: "merge" })).rejects.toThrow(
      "injected settings failure",
    )
    expect(target.records).toEqual([feedRecord("source")])
    expect(target.pendingSettings).toMatchObject({ appearance: "dark" })

    settings.fail = false
    await expect(service.recoverPendingMainSettings()).resolves.toBe(true)
    expect(settings.value.appearance).toBe("dark")
  })

  it("does not publish a settings journal when the database commit fails", async () => {
    const directory = await makeTemporaryDirectory()
    const path = join(directory, "backup.suhui-backup")
    const source = new MemoryStorage([])
    await new BackupApplicationService({
      storage: source,
      settings: { read: () => ({ appearance: "dark" }), write: () => undefined },
    }).exportToFile(path)
    const target = new MemoryStorage([])
    target.failCommit = true
    const service = new BackupApplicationService({
      storage: target,
      settings: { read: () => ({ appearance: "light" }), write: () => undefined },
    })

    await expect(service.restoreFromFile({ path, mode: "merge" })).rejects.toThrow(
      "injected commit failure",
    )
    expect(target.pendingSettings).toBeNull()
  })

  it("restores legacy v1/v2/v3 bundles lacking vocab records in both merge and replace modes", async () => {
    const directory = await makeTemporaryDirectory()
    const vocabRecord: BackupRecord = {
      type: "record",
      entity: "vocab_items",
      key: '["v-existing"]',
      value: {
        id: "v-existing",
        lang: "en",
        term: "serendipity",
        lemma: "serendipity",
        updated_at: 100,
        deleted_at: null,
      },
    }

    for (const legacyVersion of [1, 2, 3] as const) {
      const manifestLine = `${JSON.stringify({
        type: "manifest",
        format: "suhui-backup",
        version: legacyVersion,
        createdAt: 1000,
      })}\n`
      const feedLine = `${JSON.stringify(feedRecord(`legacy-${legacyVersion}`))}\n`
      const sha256 = createHash("sha256").update(manifestLine).update(feedLine).digest("hex")
      const footerLine = `${JSON.stringify({
        type: "footer",
        recordCount: 1,
        entityCounts: { feeds: 1 },
        sha256,
      })}\n`
      const legacyPath = join(directory, `legacy-v${legacyVersion}.suhui-backup`)
      await writeFile(legacyPath, manifestLine + feedLine + footerLine, "utf8")

      // Merge keeps existing local vocab records untouched
      const mergeTarget = new MemoryStorage([vocabRecord])
      const mergeService = new BackupApplicationService({
        storage: mergeTarget,
        settings: { read: () => ({}), write: () => {} },
      })
      const merged = await mergeService.restoreFromFile({ path: legacyPath, mode: "merge" })
      expect(merged.validation.manifest.version).toBe(legacyVersion)
      expect(mergeTarget.records.map((r) => `${r.entity}:${r.key}`)).toEqual([
        'vocab_items:["v-existing"]',
        `feeds:["legacy-${legacyVersion}"]`,
      ])

      // Replace clears existing vocab records and restores the legacy snapshot cleanly
      const replaceTarget = new MemoryStorage([vocabRecord])
      const replaceService = new BackupApplicationService({
        storage: replaceTarget,
        safetySnapshotDirectory: join(directory, `snapshots-v${legacyVersion}`),
        settings: { read: () => ({}), write: () => {} },
      })
      const prepared = await replaceService.prepareReplace(legacyPath)
      const replaced = await replaceService.restoreFromFile({
        path: legacyPath,
        mode: "replace",
        confirmationToken: prepared.token,
      })
      expect(replaceTarget.clearCalls).toBe(1)
      expect(replaceTarget.records).toEqual([feedRecord(`legacy-${legacyVersion}`)])
      // Pre-restore safety snapshot still captures the existing vocab record
      const snapshotText = await readFile(replaced.snapshotPath!, "utf8")
      expect(snapshotText).toContain('"entity":"vocab_items"')
    }
  })

  it("exports, validates, and restores records containing U+2028/U+2029 line separators", async () => {
    const directory = await makeTemporaryDirectory()
    const path = join(directory, "unicode-separators.suhui-backup")
    const record: BackupRecord = {
      type: "record",
      entity: "entries",
      key: '["entry-sep"]',
      value: {
        id: "entry-sep",
        title: "Before\u2028Middle\u2029After",
        content: "<p>Line\u2028Break\u2029Paragraph</p>",
      },
    }
    const source = new MemoryStorage([record])
    const validation = await new BackupApplicationService({
      storage: source,
      settings: { read: () => ({}), write: () => {} },
    }).exportToFile(path)
    expect(validation.footer.recordCount).toBe(2)

    const target = new MemoryStorage([])
    await new BackupApplicationService({
      storage: target,
      settings: { read: () => ({}), write: () => {} },
    }).restoreFromFile({ path, mode: "merge" })
    expect(target.records).toEqual([record])
  })
})
