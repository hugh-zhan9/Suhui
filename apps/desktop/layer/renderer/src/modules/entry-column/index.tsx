import { FeedViewType, getView } from "@suhui/constants"
import { useTitle } from "@suhui/hooks"
import { IN_ELECTRON } from "@suhui/shared/constants"
import { entryActions } from "@suhui/store/entry/store"
import { useFeedById } from "@suhui/store/feed/hooks"
import { useSubscriptionByFeedId } from "@suhui/store/subscription/hooks"
import { unreadSyncService } from "@suhui/store/unread/store"
import { isBizId } from "@suhui/utils/utils"
import type { Range, Virtualizer } from "@tanstack/react-virtual"
import { atom, useAtomValue } from "jotai"
import { Component, memo, useCallback, useEffect, useMemo, useRef } from "react"
import { useTranslation } from "react-i18next"

import { useGeneralSettingKey } from "~/atoms/settings/general"
import { Focusable } from "~/components/common/Focusable"
import { FeedNotFound } from "~/components/errors/FeedNotFound"
import { FEED_COLLECTION_LIST, HotkeyScope, ROUTE_FEED_PENDING } from "~/constants"
import { useNavigateEntry } from "~/hooks/biz/useNavigateEntry"
import { useRouteParams, useRouteParamsSelector } from "~/hooks/biz/useRouteParams"
import { debugStartupReadTrace } from "~/initialize/startup-read-trace"
import { useFeedQuery } from "~/queries/feed"
import { useFeedHeaderTitle } from "~/store/feed/hooks"

import { aiTimelineEnabledAtom } from "./atoms/ai-timeline"
import { AITimelineLoadingOverlay } from "./components/ai-timeline-loading/AITimelineLoadingOverlay"
import { EntryColumnWrapper } from "./components/entry-column-wrapper/EntryColumnWrapper"
import { FeedHistoryFooter } from "./components/FeedHistoryFooter"
import { FooterMarkItem } from "./components/FooterMarkItem"
import { useEntriesActions, useEntriesState } from "./context/EntriesContext"
import { EntryItemSkeleton } from "./EntryItemSkeleton"
import { EntryColumnGrid } from "./grid"
import { useAttachScrollBeyond } from "./hooks/useAttachScrollBeyond"
import { useSnapEntryIdList } from "./hooks/useEntryIdListSnap"
import { useEntryMarkReadHandler } from "./hooks/useEntryMarkReadHandler"
import { useFeedHistory } from "./hooks/useFeedHistory"
import { useNavigateFirstEntry } from "./hooks/useNavigateFirstEntry"
import { EntryListHeader } from "./layouts/EntryListHeader"
import { EntryEmptyList, EntryList } from "./list"
import { PersistentEntryListBody } from "./PersistentEntryListBody"
import { EntryRootStateContext } from "./store/EntryColumnContext"

function EntryColumnContent() {
  const listRef = useRef<Virtualizer<HTMLElement, Element>>(undefined)
  const { t } = useTranslation()
  const state = useEntriesState()

  const actions = useEntriesActions()
  // Register reset handler to keep scroll behavior when data resets
  useEffect(() => {
    actions.setOnReset(() => {
      listRef.current?.scrollToIndex(0)
    })
    return () => actions.setOnReset(null)
  }, [actions])

  const { entriesIds, groupedCounts } = state
  if ((globalThis as any).__suhuiPerformanceDebug === true) {
    console.log("[Antigravity] EntryColumnContent render:", {
      entriesIdsLen: entriesIds.length,
      isLoading: state.isLoading,
      isFetching: state.isFetching,
      type: state.type,
      entriesIds: entriesIds.slice(0, 3),
    })
  }
  useSnapEntryIdList(entriesIds)

  const {
    entryId: activeEntryId,
    view,
    feedId: routeFeedId,
    isPendingEntry,
    isCollection,
  } = useRouteParams()

  const feed = useFeedById(routeFeedId)
  const subscription = useSubscriptionByFeedId(routeFeedId)
  const historyFeedId =
    IN_ELECTRON &&
    view === FeedViewType.Articles &&
    feed?.type === "feed" &&
    subscription &&
    !isCollection
      ? routeFeedId
      : undefined
  const history = useFeedHistory(historyFeedId, actions.refetchPreservingScroll)
  const historyInteracted = useRef(false)
  useEffect(() => {
    historyInteracted.current = false
  }, [routeFeedId])
  const title = useFeedHeaderTitle()
  useTitle(title)
  // For local mode, we don't need isLoggedIn check to mark entries as read

  useEffect(() => {
    if (!activeEntryId) return

    if (isCollection || isPendingEntry) return

    debugStartupReadTrace("[startup-read-trace] activeEntry-markRead-effect", () => ({
      label: window.__startupReadTraceFlags?.label,
      activeEntryId,
      isCollection,
      isPendingEntry,
      view,
    }))
    // Mark as read for both local and remote feeds
    unreadSyncService.markRead(activeEntryId)
  }, [activeEntryId, isCollection, isPendingEntry])

  const isInteracted = useRef(false)

  const handleMarkReadInRange = useEntryMarkReadHandler(entriesIds)

  const handleScroll = useCallback(() => {
    if (!isInteracted.current) {
      isInteracted.current = true
    }

    if (!routeFeedId) return

    const [first, second] = rangeQueueRef.current
    if (first && second && second.startIndex - first.startIndex > 0) {
      handleMarkReadInRange?.(
        {
          startIndex: first.startIndex,
          endIndex: second.startIndex,
        } as Range,
        isInteracted.current,
      )
    }
  }, [handleMarkReadInRange, routeFeedId])

  const { handleScroll: handleScrollBeyond } = useAttachScrollBeyond()
  const handleCombinedScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      handleScrollBeyond(e)
      handleScroll()
      if (e.currentTarget.scrollTop > 0) historyInteracted.current = true
    },
    [handleScrollBeyond, handleScroll],
  )

  const navigate = useNavigateEntry()

  const rangeQueueRef = useRef<Range[]>([])
  const isRefreshing = state.isFetching && !state.isFetchingNextPage
  const aiTimelineEnabled = useAtomValue(aiTimelineEnabledAtom)
  const showAiTimelineLoading = aiTimelineEnabled && state.isLoading && !state.isFetchingNextPage
  const renderAsRead = useGeneralSettingKey("renderMarkUnread")
  const traceFlags = window.__startupReadTraceFlags
  const handleRangeChange = useCallback(
    (e: Range) => {
      const [_, second] = rangeQueueRef.current
      if (second?.startIndex === e.startIndex) {
        return
      }
      rangeQueueRef.current.push(e)
      if (rangeQueueRef.current.length > 2) {
        rangeQueueRef.current.shift()
      }

      if (!renderAsRead) return
      const forcedWideMode = !!traceFlags?.forceWideRenderMarkRead
      if (!getView(view)?.wideMode && !forcedWideMode) {
        return
      }
      debugStartupReadTrace("[startup-read-trace] handleRangeChange-renderMark", () => ({
        label: traceFlags?.label,
        view,
        range: { startIndex: e.startIndex, endIndex: e.endIndex },
        isInteracted: isInteracted.current,
        viewWideMode: !!getView(view)?.wideMode,
        forcedWideMode,
        renderAsRead,
      }))
      // For gird, render as mark read logic
      handleMarkReadInRange?.(e, isInteracted.current)
    },
    [handleMarkReadInRange, renderAsRead, traceFlags, view],
  )

  const fetchNextPage = useCallback(() => {
    if (state.hasNextPage && !state.isFetchingNextPage) {
      actions.fetchNextPage()
    }
  }, [actions, state.hasNextPage, state.isFetchingNextPage])

  const ListComponent = getView(view)?.gridMode ? EntryColumnGrid : EntryList

  useNavigateFirstEntry(entriesIds, activeEntryId, view, navigate)

  return (
    <Focusable
      scope={HotkeyScope.Timeline}
      data-hide-in-print
      className="relative flex h-full flex-1 flex-col @container"
      onClick={() =>
        navigate({
          view,
          entryId: null,
        })
      }
    >
      {entriesIds.length === 0 &&
        !state.isLoading &&
        !state.isFetchingNextPage &&
        !state.error &&
        (!feed || feed?.type === "feed") && <AddFeedHelper />}

      <EntryListHeader refetch={actions.refetch} isRefreshing={isRefreshing} />
      {historyFeedId && history.error && entriesIds.length === 0 && (
        <FeedHistoryFooter history={history} interacted={historyInteracted} />
      )}

      <EntryColumnWrapper onScroll={handleCombinedScroll} key={`${routeFeedId}-${view}`}>
        <PersistentEntryListBody
          entriesIds={entriesIds}
          isLoading={state.isLoading || state.isFetchingNextPage}
          loadingFallback={<EntryItemSkeleton view={view} />}
          emptyFallback={<EntryEmptyList allRead />}
        >
          <ListComponent
            gap={view === FeedViewType.SocialMedia ? 10 : undefined}
            listRef={listRef}
            onRangeChange={handleRangeChange}
            hasNextPage={entriesIds.length > 0 && state.hasNextPage}
            view={view}
            feedId={routeFeedId || ""}
            entriesIds={entriesIds}
            fetchNextPage={fetchNextPage}
            refetch={actions.refetch}
            groupCounts={groupedCounts}
            syncType={state.type}
            Footer={
              isCollection ? (
                void 0
              ) : (
                <>
                  {historyFeedId && (
                    <FeedHistoryFooter history={history} interacted={historyInteracted} />
                  )}
                  <FooterMarkItem view={view} fetchedTime={state.fetchedTime} />
                </>
              )
            }
          />
        </PersistentEntryListBody>
      </EntryColumnWrapper>

      <AITimelineLoadingOverlay
        visible={showAiTimelineLoading}
        label={t("entry_list_header.ai_timeline_loading")}
      />
    </Focusable>
  )
}

class DebugErrorBoundary extends Component<any, { hasError: boolean; error: any }> {
  constructor(props: any) {
    super(props)
    this.state = { hasError: false, error: null }
  }
  static getDerivedStateFromError(error: any) {
    return { hasError: true, error }
  }
  override render() {
    if (this.state.hasError) {
      return (
        <div
          style={{
            color: "red",
            padding: "20px",
            zIndex: 9999,
            flex: 1,
            backgroundColor: "white",
            overflow: "auto",
          }}
        >
          <h2>React Render Crash</h2>
          <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
            {this.state.error?.toString()}
          </pre>
          <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: "12px" }}>
            {this.state.error?.stack}
          </pre>
        </div>
      )
    }
    return this.props.children
  }
}

function EntryColumnImpl() {
  return (
    <EntryRootStateContext
      value={useMemo(
        () => ({
          isScrolledBeyondThreshold: atom(false),
        }),
        [],
      )}
    >
      <DebugErrorBoundary>
        <EntryColumnContent />
      </DebugErrorBoundary>
    </EntryRootStateContext>
  )
}

const AddFeedHelper = () => {
  const feedId = useRouteParamsSelector((s) => s.feedId)
  const feedQuery = useFeedQuery({ id: feedId })

  const hasSubscription = useSubscriptionByFeedId(feedId || "")

  useEffect(() => {
    if (hasSubscription) return
    const entries = feedQuery.data?.entries
    if (!entries || entries.length === 0) return
    entryActions.upsertManyInSession(
      entries.map((e: any) => ({
        ...e,
        insertedAt: e.insertedAt ? new Date(e.insertedAt) : new Date(),
        publishedAt: e.publishedAt ? new Date(e.publishedAt) : new Date(),
        readabilityUpdatedAt: e.readabilityUpdatedAt ? new Date(e.readabilityUpdatedAt) : null,
      })),
    )
  }, [feedQuery.data?.entries, hasSubscription])

  if (hasSubscription) {
    return null
  }

  if (!feedId) {
    return
  }
  if (feedId === FEED_COLLECTION_LIST || feedId === ROUTE_FEED_PENDING) {
    return null
  }
  if (!isBizId(feedId)) {
    return null
  }

  if (feedQuery.error && feedQuery.error.statusCode === 404) {
    throw new FeedNotFound()
  }
}

export const EntryColumn = memo(EntryColumnImpl)
