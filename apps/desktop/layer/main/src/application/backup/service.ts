import { randomUUID } from "node:crypto"
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"

import { getMainDialect, runInMainTransaction } from "@suhui/database/db.main"
import { syncPeerStateTable } from "@suhui/database/schemas/index"

import { store } from "~/lib/store"
import type { RuntimeStoreData } from "~/runtime/types"

import { settingsApplicationService } from "../settings/service"
import { syncJournal } from "../sync/sync-journal"
import { openUtf8LineSource, readUtf8Lines, writeFileAtomically } from "./file"
import type { BackupRecord, BackupValidation } from "./format"
import { readBackupRecords, validateBackupBundle, writeBackupBundle } from "./format"
import type { BackupStorage, RestoreMode } from "./storage"
import { createBackupStorage } from "./storage-factory"

type ReplaceConfirmation = {
  path: string
  sha256: string
  expiresAt: number
}

const backupSettingKeys = [
  "appearance",
  "cacheSizeLimit",
  "minimizeToTray",
  "rsshubCustomUrl",
  "feedReadability",
  "translationGlossary",
  "syncBaseline",
  "rendererSettings",
] as const

type BackupSettings = Pick<RuntimeStoreData, (typeof backupSettingKeys)[number]>

const portableSettings = (values: BackupSettings): BackupSettings => {
  const settings: BackupSettings = Object.fromEntries(
    backupSettingKeys.filter((key) => values[key] !== undefined).map((key) => [key, values[key]]),
  )
  if (settings.rendererSettings) {
    settings.rendererSettings = Object.fromEntries(
      Object.entries(settings.rendererSettings).filter(
        ([key]) => key === "follow:general" || key === "follow:ui",
      ),
    )
  }
  if (settings.syncBaseline) {
    const { clusterServerId, hubEpoch, baselineSeq } = settings.syncBaseline
    settings.syncBaseline = { clusterServerId, hubEpoch, baselineSeq }
  }
  return settings
}

type BackupServiceOptions = {
  storage?: BackupStorage
  now?: () => number
  settings?: {
    read: () => BackupSettings
    write: (value: BackupSettings) => void
  }
  safetySnapshotDirectory?: string
}

const defaultSettings = {
  read: (): BackupSettings => store.store,
  write: (value: BackupSettings) => {
    for (const key of backupSettingKeys) {
      if (value[key] === undefined) store.delete(key)
      else store.set(key, value[key])
    }
  },
}

export class BackupApplicationService {
  private operation: Promise<void> = Promise.resolve()
  private readonly injectedStorage?: BackupStorage
  private readonly now: () => number
  private readonly settings: NonNullable<BackupServiceOptions["settings"]>
  private readonly safetySnapshotDirectory?: string
  private readonly confirmations = new Map<string, ReplaceConfirmation>()

  /**
   * 惰性解析：模块级单例在数据库初始化之前就构造出来了，
   * 此时问方言会抛 "Database not initialized"。
   */
  private get storage(): BackupStorage {
    return this.injectedStorage ?? createBackupStorage()
  }

  constructor(options: BackupServiceOptions = {}) {
    this.injectedStorage = options.storage
    this.now = options.now ?? Date.now
    this.settings = options.settings ?? defaultSettings
    this.safetySnapshotDirectory = options.safetySnapshotDirectory
  }

  async exportToFile(path: string, appVersion?: string, rendererSettings?: Record<string, string>) {
    return this.serialized(() => {
      const write = () => this.exportToFileUnlocked(path, appVersion, rendererSettings)
      // The SQLite export is paged. Keep the cursor and all pages in the same snapshot.
      return store.store.replicaSyncConfig?.role === "hub" && getMainDialect() === "sqlite"
        ? runInMainTransaction(write)
        : write()
    })
  }

  private async exportToFileUnlocked(
    path: string,
    appVersion?: string,
    rendererSettings?: Record<string, string>,
  ) {
    const settings = this.settings.read()
    if (store.store.replicaSyncConfig?.role === "hub") {
      const { clusterServerId, hubEpoch, currentSeq } = await syncJournal.ensureHubState()
      settings.syncBaseline = {
        clusterServerId: clusterServerId!,
        hubEpoch,
        baselineSeq: currentSeq,
      }
    }
    const settingsRecord: BackupRecord = {
      type: "record",
      entity: "settings",
      key: "main",
      value: portableSettings({
        ...settings,
        ...(rendererSettings ? { rendererSettings } : {}),
      }),
    }
    const records = this.prepend(settingsRecord, this.storage.streamRecords())
    await writeFileAtomically(
      path,
      writeBackupBundle({ createdAt: this.now(), appVersion, records }),
    )
    return this.validateFile(path)
  }

  validateFile(path: string) {
    return validateBackupBundle(readUtf8Lines(path))
  }

  async recoverPendingMainSettings() {
    const pending = await this.storage.readPendingSettings("main")
    if (!pending) return false
    this.settings.write(pending as BackupSettings)
    const config = store.store.replicaSyncConfig
    if (config?.role === "replica" && pending.replicaClusterId) {
      store.set("replicaSyncConfig", {
        ...config,
        clusterServerId: String(pending.replicaClusterId),
      })
    }
    await this.storage.markSettingsApplied("main")
    return true
  }

  async getPendingRendererSettings() {
    const pending = await this.storage.readPendingSettings("renderer")
    if (!pending) return null
    return (pending as BackupSettings).rendererSettings ?? {}
  }

  markRendererSettingsApplied() {
    return this.storage.markSettingsApplied("renderer")
  }

  async prepareReplace(path: string) {
    const validation = await this.validateFile(path)
    const token = randomUUID()
    const expiresAt = this.now() + 5 * 60_000
    this.confirmations.set(token, {
      path: resolve(path),
      sha256: validation.footer.sha256,
      expiresAt,
    })
    return { token, expiresAt, validation }
  }

  async restoreFromFile(input: {
    path: string
    mode: RestoreMode
    confirmationToken?: string
    rendererSettings?: Record<string, string>
  }) {
    return this.serialized(() => this.restoreFromFileUnlocked(input))
  }

  private async restoreFromFileUnlocked(input: {
    path: string
    mode: RestoreMode
    confirmationToken?: string
    rendererSettings?: Record<string, string>
  }) {
    const role = store.store.replicaSyncConfig?.role
    if (role === "replica" && input.mode === "merge")
      throw new Error("副本模式下不支持合并恢复，请在主机 A 上合并或使用替换恢复重新同步")
    const stagingDirectory = await mkdtemp(join(tmpdir(), "suhui-restore-"))
    const stagingPath = join(stagingDirectory, "input.suhui-backup")
    try {
      await copyFile(input.path, stagingPath)
      const source = await openUtf8LineSource(stagingPath)
      let validation: BackupValidation
      try {
        validation = await validateBackupBundle(source.lines())
        let snapshotPath: string | undefined
        if (input.mode === "replace") {
          this.consumeConfirmation(input.path, input.confirmationToken, validation)
          const snapshotDirectory =
            this.safetySnapshotDirectory ?? join(dirname(input.path), "snapshots")
          await mkdir(snapshotDirectory, { recursive: true, mode: 0o700 })
          snapshotPath = join(
            snapshotDirectory,
            `${basename(input.path)}.${this.now()}.pre-restore.suhui-backup`,
          )
          await this.exportToFileUnlocked(snapshotPath, undefined, input.rendererSettings)
        }

        const transaction = await this.storage.beginRestore(input.mode)
        let pendingSettings: BackupSettings | undefined
        const previousSettings = portableSettings({
          ...this.settings.read(),
          ...(input.rendererSettings ? { rendererSettings: input.rendererSettings } : {}),
        })
        let nextSettings: BackupSettings | undefined
        let restoredRecords = 0
        try {
          if (input.mode === "replace") await transaction.clear()
          let batch: BackupRecord[] = []
          for await (const record of readBackupRecords(source.lines())) {
            if (record.entity === "settings") {
              pendingSettings = portableSettings(record.value)
              continue
            }
            if (batch.length > 0 && batch[0]!.entity !== record.entity) {
              await transaction.upsert(batch)
              restoredRecords += batch.length
              batch = []
            }
            batch.push(record)
            if (batch.length >= 200) {
              await transaction.upsert(batch)
              restoredRecords += batch.length
              batch = []
            }
          }
          await transaction.upsert(batch)
          restoredRecords += batch.length
          const baseline = pendingSettings?.syncBaseline
          const seed = input.mode === "replace" && role === "replica" && baseline
          if (role === "hub")
            await syncJournal.bumpHubEpoch(transaction.db!, baseline?.hubEpoch ?? 0)
          if (seed) {
            const { clusterServerId, hubEpoch, baselineSeq } = seed
            if (
              !clusterServerId?.trim() ||
              !Number.isSafeInteger(hubEpoch) ||
              hubEpoch < 1 ||
              !Number.isSafeInteger(baselineSeq) ||
              baselineSeq < 0
            )
              throw new Error("Invalid replica baseline")
            // A replacement baseline has no history from the previous replica.
            await syncJournal.clearHistory(transaction.db!)
            await transaction.db!.insert(syncPeerStateTable).values({
              key: "replica",
              clusterServerId,
              hubEpoch,
              lastAppliedSeq: baselineSeq,
              nodeId: settingsApplicationService.getNodeId(),
              updatedAt: Date.now(),
            })
          }
          if (pendingSettings) {
            nextSettings = pendingSettings
            if (input.mode === "merge") {
              nextSettings = { ...previousSettings, ...pendingSettings }
              if (pendingSettings.rendererSettings) {
                nextSettings.rendererSettings = {
                  ...previousSettings.rendererSettings,
                  ...pendingSettings.rendererSettings,
                }
              }
              if (pendingSettings.feedReadability) {
                nextSettings.feedReadability = {
                  ...previousSettings.feedReadability,
                  ...pendingSettings.feedReadability,
                }
              }
            }
            await transaction.stageSettings(
              seed
                ? { ...nextSettings, replicaClusterId: seed.clusterServerId }
                : (nextSettings as Record<string, unknown>),
            )
          }
          await transaction.commit()
        } catch (error) {
          await transaction.rollback()
          throw error
        }

        // The durable journal is committed with the restored database. If the
        // process exits here, startup retries the external settings projection.
        if (nextSettings) await this.recoverPendingMainSettings()

        return {
          mode: input.mode,
          restoredRecords,
          snapshotPath,
          validation,
          rendererSettings:
            nextSettings?.rendererSettings ?? previousSettings.rendererSettings ?? {},
        }
      } finally {
        await source.close()
      }
    } finally {
      await rm(stagingDirectory, { recursive: true, force: true })
    }
  }

  private async serialized<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.operation
    let release!: () => void
    this.operation = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await task()
    } finally {
      release()
    }
  }

  private consumeConfirmation(
    path: string,
    token: string | undefined,
    validation: BackupValidation,
  ) {
    if (!token) throw new Error("Replace restore requires confirmation")
    const confirmation = this.confirmations.get(token)
    this.confirmations.delete(token)
    if (
      !confirmation ||
      confirmation.expiresAt < this.now() ||
      confirmation.path !== resolve(path) ||
      confirmation.sha256 !== validation.footer.sha256
    ) {
      throw new Error("Replace confirmation is invalid or expired")
    }
  }

  private async *prepend(
    first: BackupRecord,
    rest: AsyncIterable<BackupRecord>,
  ): AsyncGenerator<BackupRecord> {
    yield first
    yield* rest
  }
}

export const backupApplicationService = new BackupApplicationService()
