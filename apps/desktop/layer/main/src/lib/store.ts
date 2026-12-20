import { getMainRuntime } from "../runtime/registry"
import type { RuntimeStoreData } from "../runtime/types"

export type { StoredTranslationProviderConfig } from "../runtime/types"

export enum StoreKey {
  CacheSizeLimit = "cacheSizeLimit",
  DbConfigOverride = "dbConfigOverride",
  LastImageDownloadDir = "lastImageDownloadDir",
}

type AppStoreData = RuntimeStoreData & {
  [StoreKey.LastImageDownloadDir]?: string | null
}

interface AppStore {
  readonly store: AppStoreData
  get: <K extends keyof AppStoreData>(key: K) => AppStoreData[K] | undefined
  set: <K extends keyof AppStoreData>(key: K, value: AppStoreData[K]) => void
  delete: <K extends keyof AppStoreData>(key: K) => void
}

export const store: AppStore = {
  get store() {
    return getMainRuntime().store.store as AppStoreData
  },
  get<K extends keyof AppStoreData>(key: K): AppStoreData[K] | undefined {
    return getMainRuntime().store.get(key as keyof RuntimeStoreData) as AppStoreData[K] | undefined
  },
  set<K extends keyof AppStoreData>(key: K, value: AppStoreData[K]): void {
    getMainRuntime().store.set(
      key as keyof RuntimeStoreData,
      value as RuntimeStoreData[keyof RuntimeStoreData],
    )
  },
  delete<K extends keyof AppStoreData>(key: K): void {
    getMainRuntime().store.delete(key as keyof RuntimeStoreData)
  },
}
