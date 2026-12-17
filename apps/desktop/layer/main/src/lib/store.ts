import { getMainRuntime } from "../runtime/registry"
import type { RuntimeStore } from "../runtime/types"

export type { StoredTranslationProviderConfig } from "../runtime/types"

export const store: RuntimeStore = {
  get store() {
    return getMainRuntime().store.store
  },
  get: (key) => getMainRuntime().store.get(key),
  set: (key, value) => getMainRuntime().store.set(key, value),
  delete: (key) => getMainRuntime().store.delete(key),
}

export enum StoreKey {
  CacheSizeLimit = "cacheSizeLimit",
  DbConfigOverride = "dbConfigOverride",
}
