import type { FeedViewType } from "@suhui/constants"
import type { CollectionSchema } from "@suhui/database/schemas/types"
import { CollectionService } from "@suhui/database/services/collection"

import type { Hydratable, Resetable } from "../../lib/base"
import { createTransaction, createZustandStore } from "../../lib/helper"
import { getLocalWriteIpc } from "../../runtime/local-write-ipc"

interface CollectionState {
  collections: Record<string, CollectionSchema>
}

const defaultState = {
  collections: {},
}

export const useCollectionStore = createZustandStore<CollectionState>("collection")(
  () => defaultState,
)

const get = useCollectionStore.getState
const set = useCollectionStore.setState

class CollectionSyncService {
  async starEntry({
    entryId,
    view,
    invalidate,
  }: {
    entryId: string
    view: FeedViewType
    invalidate?: boolean
  }) {
    const { getEntry } = await import("../entry/getter")
    const entry = getEntry(entryId)
    if (!entry) {
      return
    }
    const item = { createdAt: new Date().toISOString(), entryId, feedId: entry.feedId, view }
    const tx = createTransaction()
    tx.store(() => collectionActions.upsertManyInSession([item]))
    tx.request(async () => {
      const ipc = getLocalWriteIpc()
      if (ipc) await ipc.invoke("db.updateEntryStar", { entryId, view, starred: true })
      else await CollectionService.upsertMany([item])
    })
    tx.rollback(() => collectionActions.deleteInSession(entryId))

    await tx.run()

    if (invalidate) {
      const { invalidateEntriesQuery } = await import("../entry/hooks")
      invalidateEntriesQuery({ collection: true })
    }
  }

  async unstarEntry({ entryId, invalidate = true }: { entryId: string; invalidate?: boolean }) {
    const snapshot = get().collections[entryId]
    if (!snapshot) return
    const tx = createTransaction()
    tx.store(() => collectionActions.deleteInSession(entryId))
    tx.request(async () => {
      const ipc = getLocalWriteIpc()
      if (ipc)
        await ipc.invoke("db.updateEntryStar", { entryId, view: snapshot.view, starred: false })
      else await CollectionService.deleteMany([entryId])
    })
    tx.rollback(() => collectionActions.upsertManyInSession([snapshot]))

    await tx.run()

    if (invalidate) {
      const { invalidateEntriesQuery } = await import("../entry/hooks")
      invalidateEntriesQuery({ collection: true })
    }
  }
}

class CollectionActions implements Hydratable, Resetable {
  async hydrate() {
    const collections = await CollectionService.getCollectionAll()
    collectionActions.upsertManyInSession(collections, { reset: true })
  }

  upsertManyInSession(collections: CollectionSchema[], options?: { reset?: boolean }) {
    const state = get()
    const nextCollections: CollectionState["collections"] = options?.reset
      ? {}
      : {
          ...state.collections,
        }
    collections.forEach((collection) => {
      if (!collection.entryId) return
      nextCollections[collection.entryId] = collection
    })
    set({
      ...state,
      collections: nextCollections,
    })
  }

  async upsertMany(collections: CollectionSchema[], options?: { reset?: boolean }) {
    const tx = createTransaction()
    tx.store(() => {
      this.upsertManyInSession(collections, options)
    })
    tx.persist(async () => {
      const ipc = getLocalWriteIpc()
      if (ipc) await ipc.invoke("db.upsertCollections", collections, options)
      else await CollectionService.upsertMany(collections, options)
    })
    await tx.run()
  }

  deleteInSession(entryId: string | string[]) {
    const normalizedEntryId = Array.isArray(entryId) ? entryId : [entryId]

    const state = useCollectionStore.getState()
    const nextCollections: CollectionState["collections"] = {
      ...state.collections,
    }

    normalizedEntryId.forEach((id) => {
      delete nextCollections[id]
    })
    set({
      ...state,
      collections: nextCollections,
    })
  }

  async delete(entryId: string | string[]) {
    const entryIdsInCollection = new Set(Object.keys(get().collections))
    const normalizedEntryId = (Array.isArray(entryId) ? entryId : [entryId]).filter((id) =>
      entryIdsInCollection.has(id),
    )

    if (normalizedEntryId.length === 0) return

    const tx = createTransaction()
    tx.store(() => {
      this.deleteInSession(entryId)
    })
    tx.persist(async () => {
      const ipc = getLocalWriteIpc()
      if (ipc) await ipc.invoke("db.deleteCollections", normalizedEntryId)
      else await CollectionService.deleteMany(normalizedEntryId)
    })
    await tx.run()
  }

  async reset() {
    const tx = createTransaction()
    tx.store(() => {
      set(defaultState)
    })

    tx.persist(async () => {
      const ipc = getLocalWriteIpc()
      if (ipc) await ipc.invoke("db.purgeForMaintenance", "collections")
      else await CollectionService.purgeAllForMaintenance()
    })

    await tx.run()
  }
}

export const collectionActions = new CollectionActions()
export const collectionSyncService = new CollectionSyncService()
