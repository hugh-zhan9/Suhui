/**
 * SyncApplier — 处理 SyncOp 到真实本地数据库的回放逻辑
 */
import { and, eq, isNull, lte } from "drizzle-orm"
import { DBManager } from "./db"
import { EntryService } from "@suhui/database/services/entry"
import { SubscriptionService } from "@suhui/database/services/subscription"
import { CollectionService } from "@suhui/database/services/collection"
import { appliedSyncOpsTable, pendingSyncOpsTable } from "@suhui/database/schemas/index"
import type { PostgresDB } from "@suhui/database/types"
import type { SyncOpApplier } from "./sync-import"
import type { SyncOp } from "./sync-logger"

let notifySettingSync: ((entityId: string, payload: Record<string, unknown>) => void) | undefined

export function configureSettingSyncNotifier(
  notifier: (entityId: string, payload: Record<string, unknown>) => void,
) {
  notifySettingSync = notifier
}

export class OrphanError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "OrphanError"
  }
}

let drainPromise: Promise<void> | undefined

export function drainPendingOps(): Promise<void> {
  return (drainPromise ??= replayPendingOps().finally(() => {
    drainPromise = undefined
  }))
}

async function replayPendingOps(): Promise<void> {
  const db = DBManager.getDB() as PostgresDB
  const now = Date.now()

  // 0. 清理（标记为 failed）超过 90 天的 pending ops
  const ninetyDaysAgo = Date.now() - 90 * 24 * 60 * 60 * 1000
  try {
    await db
      .update(pendingSyncOpsTable)
      .set({ status: "failed", updatedAt: Date.now() })
      .where(
        and(
          eq(pendingSyncOpsTable.status, "pending"),
          lte(pendingSyncOpsTable.createdAt, ninetyDaysAgo),
        ),
      )
  } catch (e: any) {
    console.error(`[SyncApplier] Failed to expire old pending ops: ${e.message}`)
  }

  // 1. 捞出需要重试的 ops
  const opsToRetry = await db.query.pendingSyncOpsTable.findMany({
    where: (pending, { and, eq, lte }) =>
      and(eq(pending.status, "pending"), lte(pending.retryAfter, now)),
  })

  if (opsToRetry.length === 0) return

  // 2. 依次投递
  for (const record of opsToRetry) {
    let op: SyncOp
    try {
      op = JSON.parse(record.opJson) as SyncOp
    } catch {
      await db
        .update(pendingSyncOpsTable)
        .set({ status: "failed" })
        .where(eq(pendingSyncOpsTable.opId, record.opId))
      continue
    }

    try {
      await dbSyncApplier.applyOp(op)
      // 成功则状态更新
      await db
        .update(pendingSyncOpsTable)
        .set({ status: "applied", appliedAt: Date.now() })
        .where(eq(pendingSyncOpsTable.opId, record.opId))

      // 添加到全局 applied_sync_ops
      await dbSyncApplier.markOpApplied(op.opId)
    } catch (err: any) {
      if (err.name === "OrphanError") {
        // 继续 pending, 延后 1 小时
        await db
          .update(pendingSyncOpsTable)
          .set({
            retryAfter: Date.now() + 60 * 60 * 1000,
            updatedAt: Date.now(),
          })
          .where(eq(pendingSyncOpsTable.opId, record.opId))
      } else {
        // 其他错误直接 failed
        console.error(`[SyncApplier] Retry failed for op ${op.opId}:`, err)
        await db
          .update(pendingSyncOpsTable)
          .set({ status: "failed", updatedAt: Date.now() })
          .where(eq(pendingSyncOpsTable.opId, record.opId))
      }
    }
  }
}

export const dbSyncApplier: SyncOpApplier = {
  async isOpApplied(opId: string): Promise<boolean> {
    const db = DBManager.getDB()
    const record = await db.query.appliedSyncOpsTable.findFirst({
      where: (ops, { eq }) => eq(ops.opId, opId),
    })
    return !!record
  },

  async markOpApplied(opId: string): Promise<void> {
    const db = DBManager.getDB() as PostgresDB
    await db
      .insert(appliedSyncOpsTable)
      .values({
        opId,
        appliedAt: Date.now(),
      })
      .onConflictDoNothing()
      .execute()
  },

  async savePendingOp(op: SyncOp): Promise<void> {
    const db = DBManager.getDB() as PostgresDB
    await db
      .insert(pendingSyncOpsTable)
      .values({
        opId: op.opId,
        opJson: JSON.stringify(op),
        retryAfter: Date.now() + 60 * 60 * 1000, // Retry 1h later? Actually trigger immediately by refreshing, but set 1hr to pause continuous failing.
        createdAt: Date.now(),
        status: "pending",
      })
      .onConflictDoNothing()
      .execute()
  },

  async applyOp(op: SyncOp): Promise<void> {
    const db = DBManager.getDB() as PostgresDB

    // 工具函数：检查 entry 是否存在
    const ensureEntryExists = async (entryId: string) => {
      const entry = await db.query.entriesTable.findFirst({
        where: (entries) => and(eq(entries.id, entryId), isNull(entries.deletedAt)),
        columns: { id: true },
      })
      if (!entry) throw new OrphanError(`Entry ${entryId} not found yet`)
    }

    switch (op.type) {
      case "entry.mark_read":
      case "entry.mark_unread": {
        await ensureEntryExists(op.entityId)
        // Todo: 如果有 ts 的严格 LWW，应该在 entriesTable 添加 updatedAt。
        // 由于只是已读状态，幂等且单向冲突概率小，直接应用：
        const read = op.type === "entry.mark_read"
        await EntryService.patchMany({ entryIds: [op.entityId], entry: { read } })
        break
      }

      case "collection.add": {
        await ensureEntryExists(op.entityId)
        if (!op.payload) break
        // 由于 Collection 写入具有完整 payload，直接基于此upsert。
        await CollectionService.upsertMany([op.payload as any])
        break
      }

      case "collection.remove": {
        // 如果需要可以不要确保，因为删除是幂等的。
        await CollectionService.deleteMany([op.entityId])
        break
      }

      case "subscription.add": {
        if (!op.payload) break
        await SubscriptionService.upsertMany([op.payload as any])
        break
      }

      case "subscription.update": {
        if (!op.payload) break
        const existing = await db.query.subscriptionsTable.findFirst({
          where: (subs) => and(eq(subs.id, op.entityId), isNull(subs.deletedAt)),
          columns: { id: true },
        })
        if (!existing) {
          throw new OrphanError(`Subscription ${op.entityId} not found`)
        }
        await SubscriptionService.patch({
          ...op.payload,
          id: op.entityId,
        } as any)
        break
      }

      case "subscription.remove": {
        await SubscriptionService.delete(op.entityId)
        break
      }

      case "setting.update": {
        if (op.payload) notifySettingSync?.(op.entityId, op.payload)
        break
      }

      default:
        console.warn(`[SyncApplier] Unknown op type: ${op.type}`)
    }
  },
}
