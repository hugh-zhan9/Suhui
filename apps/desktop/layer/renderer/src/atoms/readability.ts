import { hasUnmergedArticlePagination } from "@suhui/shared/article-pagination"
import { getRuntimeEnv } from "@suhui/store/remote/env"
import { runtimeClient } from "@suhui/store/runtime"
import { atom } from "jotai"
import { atomWithStorage } from "jotai/utils"

import { ipcServices } from "~/lib/client"
import { createAtomHooks } from "~/lib/jotai"
import { decodeRssHtmlEntities } from "~/lib/rss-content-normalize"

const truncatedContentEnding =
  /(?:阅读全文|查看原文|continue reading|read more|\[\s*(?:\.{3}|…)\s*\]|…|\.{3})[\s»›→>。.!！:：…]*$/i

export function shouldAutoEnableReadability(
  content?: string | null,
  entryUrl?: string | null,
): boolean {
  const text = decodeRssHtmlEntities(
    (content ?? "")
      .replaceAll(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
      .replaceAll(/<[^>]+>/g, " "),
  )
    .replaceAll("&hellip;", "…")
    .replaceAll(/\s+/g, " ")
    .trim()
  return (
    text.length < 500 ||
    truncatedContentEnding.test(text) ||
    hasUnmergedArticlePagination(content, entryUrl)
  )
}

export const [
  feedReadabilityAtom,
  ,
  useFeedReadabilityMap,
  ,
  getFeedReadabilityMap,
  setFeedReadabilityMap,
] = createAtomHooks(
  atomWithStorage<Record<string, boolean>>("suhui:feed-readability", {}, undefined, {
    getOnInit: true,
  }),
)

export async function hydrateFeedReadability() {
  try {
    const map = ipcServices
      ? await ipcServices.setting.getFeedReadability()
      : getRuntimeEnv().isRemote
        ? (await runtimeClient.settings.get()).feedReadability
        : undefined
    if (map) setFeedReadabilityMap(map)
  } catch (error) {
    console.warn("[readability] Failed to load feed preferences", error)
  }
}

export async function setFeedReadabilityPreference(feedId: string, enabled: boolean | null) {
  const next = new Map(Object.entries(getFeedReadabilityMap()))
  if (enabled === null) next.delete(feedId)
  else next.set(feedId, enabled)
  setFeedReadabilityMap(Object.fromEntries(next))

  try {
    if (ipcServices) {
      await ipcServices.setting.setFeedReadability({ feedId, enabled })
    } else if (getRuntimeEnv().isRemote) {
      await runtimeClient.settings.update({ feedReadability: { [feedId]: enabled } })
    }
  } catch (error) {
    console.warn("[readability] Failed to save feed preference", error)
  }
}

const mergeObjectSetter =
  <T>(setter: (prev: T) => void, getter: () => T) =>
  (value: Partial<T>) =>
    setter({ ...getter(), ...value })

export enum ReadabilityStatus {
  INITIAL = 1,
  WAITING = 2,
  SUCCESS = 3,
  FAILURE = 4,
}
export const [
  ,
  ,
  useReadabilityStatus,
  ,
  getReadabilityStatus,
  __setReadabilityStatus,
  useReadabilityStatusSelector,
] = createAtomHooks(atom<Record<string, ReadabilityStatus>>({}))
export const setReadabilityStatus = mergeObjectSetter(__setReadabilityStatus, getReadabilityStatus)

export const useEntryIsInReadability = (entryId?: string) =>
  useReadabilityStatusSelector(
    (map) => (entryId ? (map[entryId] ? isInReadability(map[entryId]) : false) : false),
    [entryId],
  )

export const useEntryIsInReadabilitySuccess = (entryId?: string) =>
  useReadabilityStatusSelector(
    (map) => (entryId ? map[entryId] === ReadabilityStatus.SUCCESS : false),
    [entryId],
  )

export const useEntryInReadabilityStatus = (entryId?: string) =>
  useReadabilityStatusSelector(
    (map) => (entryId ? map[entryId] || ReadabilityStatus.INITIAL : ReadabilityStatus.INITIAL),
    [entryId],
  )

export const isInReadability = (status?: ReadabilityStatus) =>
  status !== ReadabilityStatus.INITIAL && !!status
