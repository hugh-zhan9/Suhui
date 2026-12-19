import { FeedViewType } from "@suhui/constants"
import { entryActions, entrySyncServices, useEntryStore } from "@suhui/store/entry/store"
import type { EntryModel } from "@suhui/store/entry/types"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, createElement, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { getStartupReadiness } from "~/atoms/app"
import {
  beginStartupSession,
  markRouteScopeReady,
  resetStartupReadinessForTests,
} from "~/initialize/readiness"
import {
  getStartupCountMetricsForTests,
  getStartupMetricsForTests,
} from "~/initialize/startup-metrics"

import { setPendingActiveEntryId } from "./query-selection"

const testState = vi.hoisted(() => ({
  route: null as any,
  isRemote: false,
  unreadOnly: false,
  groupByDate: false,
  query: {
    data: undefined as any,
    dataUpdatedAt: 0,
    entriesIds: [] as string[],
    error: null as Error | null,
    fetchNextPage: vi.fn(async () => {}),
    hasNextPage: false,
    isError: false,
    isFetching: false,
    isFetchingNextPage: false,
    isLoading: false,
    isRefetching: false,
    isSuccess: false,
    queryKey: ["entries"] as readonly unknown[],
    refetch: vi.fn(async () => {}),
  },
  queryProps: [] as any[],
  requests: [] as any[],
}))

vi.mock("@suhui/store/entry/hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@suhui/store/entry/hooks")>()
  const React = await import("react")
  return {
    ...actual,
    useEntriesQuery: (props: any) => {
      testState.queryProps.push(props)
      React.useEffect(() => {
        if (props?.enabled !== false) testState.requests.push(props)
      }, [props?.enabled, JSON.stringify(props)])
      return testState.query
    },
  }
})
vi.mock("@suhui/store/remote", () => ({
  getRuntimeEnv: () => ({ isRemote: testState.isRemote }),
}))
vi.mock("@suhui/store/subscription/hooks", () => ({
  useFolderFeedsByFeedId: () => [],
  useIsSubscribed: () => false,
}))
vi.mock("@suhui/store/unread/store", () => ({
  unreadSyncService: { resetFromRemote: vi.fn() },
}))
vi.mock("~/atoms/settings/general", () => ({
  useGeneralSettingKey: (key: string) =>
    key === "unreadOnly"
      ? testState.unreadOnly
      : key === "groupByDate"
        ? testState.groupByDate
        : key === "hidePrivateSubscriptionsInTimeline"
          ? false
          : undefined,
}))
vi.mock("~/hooks/biz/useRouteParams", () => ({
  useRouteParams: () => testState.route,
}))

import { usePrefetchEntryDetail } from "@suhui/store/entry/hooks"

import * as entriesByView from "./useEntriesByView"

const route = (overrides: Record<string, unknown> = {}) =>
  ({
    view: FeedViewType.Articles,
    entryId: undefined,
    feedId: undefined,
    isCollection: false,
    isAllFeeds: false,
    isPendingEntry: false,
    folderName: undefined,
    inboxId: undefined,
    listId: undefined,
    timelineId: "articles",
    ...overrides,
  }) as any

const build = (overrides: Record<string, unknown> = {}) => {
  expect(entriesByView).toHaveProperty("buildEntriesByViewQueryProps")
  return (entriesByView as any).buildEntriesByViewQueryProps({
    route: route(),
    folderFeedIds: [],
    activeFeedId: undefined,
    unreadOnly: true,
    hidePrivateSubscriptionsInTimeline: true,
    ...overrides,
  })
}

describe("buildEntriesByViewQueryProps", () => {
  it("maps All and view timelines with normalized exclude-private and unread inputs", () => {
    expect(build({ route: route({ view: FeedViewType.All }) })).toEqual({
      unreadOnly: true,
      hidePrivateSubscriptionsInTimeline: true,
    })
    expect(build()).toEqual({
      view: FeedViewType.Articles,
      unreadOnly: true,
      hidePrivateSubscriptionsInTimeline: true,
    })
  })

  it("maps one feed, many folder feeds, list, inbox, and collection scopes", () => {
    expect(build({ activeFeedId: "f1" })).toMatchObject({ feedId: "f1" })
    expect(build({ folderFeedIds: ["f2", "f1", "f2"] })).toMatchObject({
      feedIdList: ["f1", "f2"],
    })
    expect(build({ route: route({ listId: "l1" }) })).toMatchObject({ listId: "l1" })
    expect(build({ route: route({ inboxId: "i1" }) })).toMatchObject({ inboxId: "i1" })
    expect(build({ route: route({ isCollection: true }) })).toEqual({
      isCollection: true,
      view: FeedViewType.Articles,
      unreadOnly: false,
    })
  })

  it("changes query identity with the route while cursor stays outside the identity", () => {
    expect(entriesByView).toHaveProperty("getEntriesByViewQueryIdentity")
    const getIdentity = (entriesByView as any).getEntriesByViewQueryIdentity

    expect(getIdentity(build({ activeFeedId: "f1" }))).not.toEqual(
      getIdentity(build({ activeFeedId: "f2" })),
    )
    expect(getIdentity({ ...build({ activeFeedId: "f1" }), pageParam: "cursor-a" })).toEqual(
      getIdentity({ ...build({ activeFeedId: "f1" }), pageParam: "cursor-b" }),
    )
  })

  it("keeps a loaded deep-link selection when it is absent from the current page", () => {
    expect(entriesByView).toHaveProperty("includeActiveEntryInQueryPageOrder")
    expect(
      (entriesByView as any).includeActiveEntryInQueryPageOrder({
        pageIds: ["e1", "e2"],
        activeEntryId: "deep-link",
        activeEntryLoaded: true,
      }),
    ).toEqual(["deep-link", "e1", "e2"])
  })

  it("treats a successful empty page as ready", () => {
    expect(entriesByView).toHaveProperty("isEntriesQueryReady")
    expect(
      (entriesByView as any).isEntriesQueryReady({ isSuccess: true, data: { pages: [] } }),
    ).toBe(true)
  })
})

describe("useEntriesByView startup readiness", () => {
  let container: HTMLDivElement
  let root: Root
  let queryClient: QueryClient
  let latestResult: ReturnType<typeof entriesByView.useEntriesByView> | undefined

  const onReset = vi.fn()
  const Harness = () => {
    latestResult = entriesByView.useEntriesByView({ onReset })
    return null
  }

  const DetailHarness = ({ entryId }: { entryId: string }) => {
    usePrefetchEntryDetail(entryId)
    return null
  }

  const render = async (element: ReactNode = createElement(Harness)) => {
    await act(async () => {
      root.render(createElement(QueryClientProvider, { client: queryClient }, element))
    })
  }

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    window.removeEventListener = vi.fn()
    resetStartupReadinessForTests()
    beginStartupSession("route-test")
    testState.route = route()
    testState.isRemote = false
    testState.unreadOnly = false
    testState.query = {
      data: undefined,
      dataUpdatedAt: 0,
      entriesIds: [],
      error: null,
      fetchNextPage: vi.fn(async () => {}),
      hasNextPage: false,
      isError: false,
      isFetching: false,
      isFetchingNextPage: false,
      isLoading: false,
      isRefetching: false,
      isSuccess: false,
      queryKey: ["entries"],
      refetch: vi.fn(async () => {}),
    }
    testState.queryProps.length = 0
    testState.requests.length = 0
    latestResult = undefined
    onReset.mockClear()
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    queryClient.clear()
    container.remove()
    vi.restoreAllMocks()
  })

  it("preserves scroll for history reloads while normal refresh still resets", async () => {
    await render()
    let finish!: () => void
    testState.query.refetch.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    const request = latestResult!.refetchPreservingScroll()
    testState.query.isFetching = true
    await render()
    expect(onReset).not.toHaveBeenCalled()
    finish()
    await request
    testState.query.isFetching = false
    await render()
    testState.query.isFetching = true
    await render()
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it("does not request the Desktop page until metadata makes the route scope reliable", async () => {
    await render()

    expect(testState.queryProps.at(-1)).toMatchObject({ enabled: false })
    expect(testState.requests).toHaveLength(0)

    await act(async () => markRouteScopeReady())

    expect(testState.queryProps.at(-1)).toMatchObject({ enabled: true })
    expect(testState.requests).toHaveLength(1)
    expect(getStartupReadiness().desktopInitialEntriesReady).toBe(false)
  })

  it.each([
    [20, Array.from({ length: 20 }, (_, index) => ({ id: `e${index}` }))],
    [0, []],
  ])("marks a successful first page with %i rows ready", async (rowCount, rows) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {})
    markRouteScopeReady()
    testState.query = {
      ...testState.query,
      data: { pages: [{ data: rows, page: { hasMore: false, nextCursor: null, limit: 20 } }] },
      entriesIds: rows.map((entry) => entry.id),
      isSuccess: true,
    }

    await render()

    expect(getStartupReadiness().desktopInitialEntriesReady).toBe(true)
    expect(getStartupCountMetricsForTests().get("desktop_startup_entry_rows")).toBe(rowCount)
    expect(info).toHaveBeenCalledWith(
      "[PerformanceMetric]",
      expect.objectContaining({ metric: "desktop_feed_usable_ms", value: expect.any(Number) }),
    )
  })

  it.each(["prefetch-in-flight", "prefetch-complete"] as const)(
    "measures the initial feed commit from route-scope readiness when %s",
    async (prefetchState) => {
      const info = vi.spyOn(console, "info").mockImplementation(() => {})
      let now = 10
      vi.spyOn(performance, "now").mockImplementation(() => now)
      markRouteScopeReady()

      testState.query = {
        ...testState.query,
        isFetching: prefetchState === "prefetch-in-flight",
      }
      if (prefetchState === "prefetch-in-flight") {
        now = 40
        await render()
      }

      now = 110
      testState.query = {
        ...testState.query,
        data: { pages: [{ data: [], page: { hasMore: false, nextCursor: null, limit: 20 } }] },
        isFetching: false,
        isSuccess: true,
      }
      await render()

      expect(info).toHaveBeenCalledWith("[PerformanceMetric]", {
        metric: "desktop_feed_usable_ms",
        value: 100,
      })
    },
  )

  it("starts the same initial query identity again for a new startup session", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {})
    let now = 10
    vi.spyOn(performance, "now").mockImplementation(() => now)
    markRouteScopeReady()

    now = 20
    testState.query = {
      ...testState.query,
      data: { pages: [{ data: [], page: { hasMore: false, nextCursor: null, limit: 20 } }] },
      isSuccess: true,
    }
    await render()

    testState.query = {
      ...testState.query,
      data: undefined,
      isSuccess: false,
    }
    await act(async () => beginStartupSession("route-test-2"))
    now = 100
    await act(async () => markRouteScopeReady())

    now = 160
    testState.query = {
      ...testState.query,
      data: { pages: [{ data: [], page: { hasMore: false, nextCursor: null, limit: 20 } }] },
      isSuccess: true,
    }
    await render()

    expect(
      info.mock.calls
        .filter(
          ([label, payload]) =>
            label === "[PerformanceMetric]" && payload.metric === "desktop_feed_usable_ms",
        )
        .map(([, payload]) => payload.value),
    ).toEqual([10, 60])
  })

  it("starts an unread phase at the query switch without resetting when fetching appears", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {})
    let now = 10
    vi.spyOn(performance, "now").mockImplementation(() => now)
    markRouteScopeReady()

    now = 20
    testState.query = {
      ...testState.query,
      data: { pages: [{ data: [], page: { hasMore: false, nextCursor: null, limit: 20 } }] },
      isSuccess: true,
    }
    await render()

    now = 100
    testState.unreadOnly = true
    testState.query = {
      ...testState.query,
      data: undefined,
      isSuccess: false,
      queryKey: ["entries", { read: false }],
    }
    await render()

    now = 130
    testState.query = {
      ...testState.query,
      isFetching: true,
    }
    await render()

    now = 160
    testState.query = {
      ...testState.query,
      data: { pages: [{ data: [], page: { hasMore: false, nextCursor: null, limit: 20 } }] },
      isFetching: false,
      isSuccess: true,
    }
    await render()

    expect(info).toHaveBeenCalledWith("[PerformanceMetric]", {
      metric: "desktop_unread_usable_ms",
      value: 60,
    })
  })

  it("emits once for each successful query identity", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {})
    markRouteScopeReady()
    testState.query = {
      ...testState.query,
      data: { pages: [{ data: [], page: { hasMore: false, nextCursor: null, limit: 20 } }] },
      isSuccess: true,
    }
    await render()
    await render()

    testState.route = route({ view: FeedViewType.Videos, timelineId: "videos" })
    testState.query = {
      ...testState.query,
      data: undefined,
      isSuccess: false,
      queryKey: ["entries", { scope: { kind: "timeline", view: FeedViewType.Videos } }],
    }
    await render()
    testState.query = {
      ...testState.query,
      data: { pages: [{ data: [], page: { hasMore: false, nextCursor: null, limit: 20 } }] },
      isSuccess: true,
    }
    await render()

    expect(
      info.mock.calls.filter(
        ([label, payload]) =>
          label === "[PerformanceMetric]" && payload.metric === "desktop_feed_usable_ms",
      ),
    ).toHaveLength(2)
  })

  it("keeps page errors visible and does not count them as initial-page readiness", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {})
    const error = new Error("page failed")
    markRouteScopeReady()
    testState.query = {
      ...testState.query,
      error,
      isError: true,
    }

    await render()

    expect(latestResult?.error).toBe(error)
    await latestResult?.refetch()
    expect(testState.query.refetch).toHaveBeenCalledTimes(1)
    expect(getStartupReadiness()).toMatchObject({
      desktopInitialEntriesReady: false,
      desktopInitialEntriesTerminalError: true,
    })
    expect(getStartupCountMetricsForTests().has("desktop_startup_entry_rows")).toBe(false)
    expect(getStartupMetricsForTests().has("desktop_initial_entries_ready_ms")).toBe(false)
    expect(info).not.toHaveBeenCalledWith(
      "[PerformanceMetric]",
      expect.objectContaining({ metric: "desktop_feed_usable_ms" }),
    )

    testState.query = {
      ...testState.query,
      data: { pages: [{ data: [], page: { hasMore: false, nextCursor: null, limit: 20 } }] },
      error: null,
      isError: false,
      isSuccess: true,
    }
    await render()

    expect(getStartupReadiness().desktopInitialEntriesReady).toBe(true)
    expect(info).toHaveBeenCalledWith(
      "[PerformanceMetric]",
      expect.objectContaining({ metric: "desktop_feed_usable_ms" }),
    )

    await act(async () => beginStartupSession("route-error-reset"))
    expect(getStartupReadiness()).toMatchObject({
      desktopInitialEntriesReady: false,
      desktopInitialEntriesTerminalError: false,
    })
  })

  it("does not apply the Desktop metadata gate or readiness metric to Remote", async () => {
    testState.isRemote = true
    testState.query = {
      ...testState.query,
      data: { pages: [{ data: [], page: { hasMore: false, nextCursor: null, limit: 20 } }] },
      isSuccess: true,
    }

    await render()

    expect(testState.queryProps.at(-1)).toMatchObject({ enabled: true })
    expect(testState.requests).toHaveLength(1)
    expect(getStartupReadiness().desktopInitialEntriesReady).toBe(false)
  })

  it("fetches deep-link detail even when the ID is absent from the startup page", async () => {
    const fetchDetail = vi.spyOn(entrySyncServices, "fetchEntryDetail").mockResolvedValue(null)

    await render(createElement(DetailHarness, { entryId: "outside-startup-window" }))

    expect(fetchDetail).toHaveBeenCalledWith("outside-startup-window", undefined)
  })
})

const createEntry = (id: string, overrides: Partial<EntryModel> = {}): EntryModel =>
  ({
    id,
    feedId: "feed-1",
    title: `Entry ${id}`,
    url: `https://example.com/${id}`,
    guid: id,
    read: false,
    insertedAt: Date.UTC(2026, 6, 15, 10, 0, 0),
    publishedAt: Date.UTC(2026, 6, 15, 10, 0, 0),
    readabilityUpdatedAt: null,
    recordKind: "summary",
    ...overrides,
  }) as EntryModel

const seedEntries = (entries: EntryModel[]) => {
  entryActions.upsertSummaries(entries)
}

describe("useEntriesByView reactive unread filtering", () => {
  let container: HTMLDivElement
  let root: Root
  let queryClient: QueryClient
  let latestResult: ReturnType<typeof entriesByView.useEntriesByView> | undefined
  let renderCount = 0

  const Harness = () => {
    renderCount += 1
    latestResult = entriesByView.useEntriesByView({})
    return null
  }

  const render = async () => {
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(Harness)),
      )
    })
  }

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    window.removeEventListener = vi.fn()
    resetStartupReadinessForTests()
    beginStartupSession("unread-filter-test")
    markRouteScopeReady()
    useEntryStore.setState(useEntryStore.getInitialState(), true)
    setPendingActiveEntryId(null)
    testState.route = route()
    testState.isRemote = false
    testState.unreadOnly = true
    testState.groupByDate = false
    testState.query = {
      data: {
        pages: [
          {
            data: [{ id: "e1" }, { id: "e2" }, { id: "e3" }],
            page: { hasMore: false, nextCursor: null, limit: 20 },
          },
        ],
      },
      dataUpdatedAt: 1,
      entriesIds: ["e1", "e2", "e3"],
      error: null,
      fetchNextPage: vi.fn(async () => {}),
      hasNextPage: false,
      isError: false,
      isFetching: false,
      isFetchingNextPage: false,
      isLoading: false,
      isRefetching: false,
      isSuccess: true,
      queryKey: ["entries", { read: false }],
      refetch: vi.fn(async () => {}),
    }
    testState.queryProps.length = 0
    testState.requests.length = 0
    latestResult = undefined
    renderCount = 0
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    setPendingActiveEntryId(null)
    useEntryStore.setState(useEntryStore.getInitialState(), true)
    queryClient.clear()
    container.remove()
    vi.restoreAllMocks()
  })

  it("hides read entries immediately when unreadOnly is enabled and updates groupedCounts", async () => {
    testState.groupByDate = true
    seedEntries([
      createEntry("e1", { publishedAt: Date.UTC(2026, 6, 15, 12, 0, 0) }),
      createEntry("e2", { publishedAt: Date.UTC(2026, 6, 15, 11, 0, 0) }),
      createEntry("e3", { publishedAt: Date.UTC(2026, 6, 14, 10, 0, 0) }),
    ])

    await render()
    expect(latestResult?.entriesIds).toEqual(["e1", "e2", "e3"])
    expect(latestResult?.groupedCounts).toEqual([2, 1])

    await act(async () => {
      entryActions.markEntryReadStatusInSession({ entryIds: ["e2"], read: true })
    })

    expect(latestResult?.entriesIds).toEqual(["e1", "e3"])
    expect(latestResult?.groupedCounts).toEqual([1, 1])
  })

  it("keeps activeEntryId visible while reading it, then hides it when selection moves or closes", async () => {
    seedEntries([createEntry("e1"), createEntry("e2"), createEntry("e3")])
    testState.route = route({ entryId: "e1" })

    await render()
    expect(latestResult?.entriesIds).toEqual(["e1", "e2", "e3"])

    await act(async () => {
      entryActions.markEntryReadStatusInSession({ entryIds: ["e1"], read: true })
    })
    expect(latestResult?.entriesIds).toEqual(["e1", "e2", "e3"])

    testState.route = route({ entryId: "e2" })
    await render()
    expect(latestResult?.entriesIds).toEqual(["e2", "e3"])

    await act(async () => {
      entryActions.markEntryReadStatusInSession({ entryIds: ["e2"], read: true })
    })
    expect(latestResult?.entriesIds).toEqual(["e2", "e3"])

    testState.route = route({ entryId: "pending", isPendingEntry: true })
    await render()
    expect(latestResult?.entriesIds).toEqual(["e3"])
  })

  it("keeps pendingActiveEntryId visible during transition until activeEntryId catches up", async () => {
    seedEntries([createEntry("e1", { read: true }), createEntry("e2"), createEntry("e3")])
    testState.route = route({ entryId: "e1" })

    await render()
    expect(latestResult?.entriesIds).toEqual(["e1", "e2", "e3"])

    setPendingActiveEntryId("e2")
    await act(async () => {
      entryActions.markEntryReadStatusInSession({ entryIds: ["e2"], read: true })
    })
    expect(latestResult?.entriesIds).toEqual(["e1", "e2", "e3"])

    testState.route = route({ entryId: "e2" })
    await render()
    expect(latestResult?.entriesIds).toEqual(["e2", "e3"])

    testState.route = route({ entryId: "e3" })
    await render()
    expect(latestResult?.entriesIds).toEqual(["e3"])
  })

  it("does not hide read entries when unreadOnly is false or on collection pages", async () => {
    seedEntries([
      createEntry("e1", { read: true }),
      createEntry("e2", { read: false }),
      createEntry("e3", { read: true }),
    ])

    testState.unreadOnly = false
    await render()
    expect(latestResult?.entriesIds).toEqual(["e1", "e2", "e3"])

    testState.unreadOnly = true
    testState.route = route({ isCollection: true })
    await render()
    expect(latestResult?.entriesIds).toEqual(["e1", "e2", "e3"])
  })

  it("re-shows an entry in its original order if marked back to unread", async () => {
    seedEntries([createEntry("e1"), createEntry("e2"), createEntry("e3")])
    await render()

    await act(async () => {
      entryActions.markEntryReadStatusInSession({ entryIds: ["e2"], read: true })
    })
    expect(latestResult?.entriesIds).toEqual(["e1", "e3"])

    await act(async () => {
      entryActions.markEntryReadStatusInSession({ entryIds: ["e2"], read: false })
    })
    expect(latestResult?.entriesIds).toEqual(["e1", "e2", "e3"])
  })

  it("does not re-render on unrelated store updates when visible entry IDs are unchanged", async () => {
    seedEntries([createEntry("e1"), createEntry("e2"), createEntry("e3")])
    await render()
    const rendersAfterInitial = renderCount

    await act(async () => {
      entryActions.upsertDetails([
        createEntry("e1", { content: "<p>Full article body</p>", recordKind: "detail" }),
      ])
      entryActions.upsertSummaries([
        createEntry("unrelated-entry", { feedId: "feed-2", read: true }),
      ])
    })

    expect(renderCount).toBe(rendersAfterInitial)
    expect(latestResult?.entriesIds).toEqual(["e1", "e2", "e3"])
  })

  it("loads the next page once when page 1 becomes all read and guards against infinite loops", async () => {
    seedEntries([createEntry("e1"), createEntry("e2")])
    testState.query = {
      ...testState.query,
      data: {
        pages: [
          {
            data: [{ id: "e1" }, { id: "e2" }],
            page: { hasMore: true, nextCursor: "c2", limit: 20 },
          },
        ],
      },
      entriesIds: ["e1", "e2"],
      hasNextPage: true,
    }

    await render()
    expect(testState.query.fetchNextPage).not.toHaveBeenCalled()

    await act(async () => {
      entryActions.markEntryReadStatusInSession({ entryIds: ["e1"], read: true })
    })
    expect(latestResult?.entriesIds).toEqual(["e2"])
    expect(testState.query.fetchNextPage).not.toHaveBeenCalled()

    await act(async () => {
      entryActions.markEntryReadStatusInSession({ entryIds: ["e2"], read: true })
    })
    expect(latestResult?.entriesIds).toEqual([])
    expect(testState.query.fetchNextPage).toHaveBeenCalledTimes(1)

    // Even if page 2 returns already-read items with hasNextPage still true, do not loop
    seedEntries([createEntry("e3", { read: true })])
    testState.query = {
      ...testState.query,
      data: {
        pages: [
          {
            data: [{ id: "e1" }, { id: "e2" }],
            page: { hasMore: true, nextCursor: "c2", limit: 20 },
          },
          { data: [{ id: "e3" }], page: { hasMore: true, nextCursor: "c3", limit: 20 } },
        ],
      },
      entriesIds: ["e1", "e2", "e3"],
      hasNextPage: true,
    }
    await render()
    expect(latestResult?.entriesIds).toEqual([])
    expect(testState.query.fetchNextPage).toHaveBeenCalledTimes(1)

    // Once visible unread items arrive, the guard resets so emptying the new page can load again
    seedEntries([createEntry("e4", { read: false })])
    testState.query = {
      ...testState.query,
      data: {
        pages: [
          {
            data: [{ id: "e1" }, { id: "e2" }],
            page: { hasMore: true, nextCursor: "c2", limit: 20 },
          },
          {
            data: [{ id: "e3" }, { id: "e4" }],
            page: { hasMore: true, nextCursor: "c3", limit: 20 },
          },
        ],
      },
      entriesIds: ["e1", "e2", "e3", "e4"],
      hasNextPage: true,
    }
    await render()
    expect(latestResult?.entriesIds).toEqual(["e4"])
    expect(testState.query.fetchNextPage).toHaveBeenCalledTimes(1)

    await act(async () => {
      entryActions.markEntryReadStatusInSession({ entryIds: ["e4"], read: true })
    })
    expect(latestResult?.entriesIds).toEqual([])
    expect(testState.query.fetchNextPage).toHaveBeenCalledTimes(2)
  })

  it("does not trigger next-page fetch while the last read entry is still active, then fetches once closed", async () => {
    seedEntries([createEntry("e1")])
    testState.route = route({ entryId: "e1" })
    testState.query = {
      ...testState.query,
      data: {
        pages: [{ data: [{ id: "e1" }], page: { hasMore: true, nextCursor: "c2", limit: 20 } }],
      },
      entriesIds: ["e1"],
      hasNextPage: true,
    }

    await render()
    await act(async () => {
      entryActions.markEntryReadStatusInSession({ entryIds: ["e1"], read: true })
    })
    expect(latestResult?.entriesIds).toEqual(["e1"])
    expect(testState.query.fetchNextPage).not.toHaveBeenCalled()

    testState.route = route({ entryId: "pending", isPendingEntry: true })
    await render()
    expect(latestResult?.entriesIds).toEqual([])
    expect(testState.query.fetchNextPage).toHaveBeenCalledTimes(1)
  })
})
