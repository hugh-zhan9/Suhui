import { FeedViewType } from "@suhui/constants"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@suhui/database/services/entry", () => ({
  EntryService: {
    patch: vi.fn(),
    patchMany: vi.fn(),
    upsertMany: vi.fn(),
  },
}))

const { entryActions, entrySyncServices, useEntryStore } = await import("./store")
const { getEntry } = await import("./getter")
const { resetHydratePhases, startHydrateInteractive } = await import("../../hydrate-phases")

const entry = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "e1",
    title: "title",
    url: "https://example.com/e1",
    description: "description",
    guid: "guid-e1",
    author: null,
    authorUrl: null,
    authorAvatar: null,
    insertedAt: 20,
    publishedAt: 10,
    media: null,
    categories: null,
    attachments: null,
    language: null,
    feedId: "f1",
    inboxHandle: null,
    read: false,
    sources: null,
    content: null,
    readabilityContent: null,
    readabilityUpdatedAt: null,
    extra: null,
    settings: null,
    ...overrides,
  }) as any

describe("entry projection merges", () => {
  beforeEach(() => {
    resetHydratePhases()
    useEntryStore.setState({
      data: {},
      entryIdByView: {} as any,
      entryIdByCategory: {},
      entryIdByFeed: {},
      entryIdByInbox: {},
      entryIdByList: {},
      entryIdSet: new Set(),
      detailLoadedEntryIds: new Set(),
    } as any)
  })

  it("evicts cleaned entries from every projection and keeps other entries", () => {
    const entries = [entry(), entry({ id: "e2" })]
    entryActions.upsertDetails(entries)
    entryActions.resetByFeed({ feedId: "f1", entries })
    entryActions.resetByCategory({ category: "News", entries })
    entryActions.resetByList({ listId: "list-1", entries })
    entryActions.resetByInbox({ inboxId: "inbox-1", entries })
    entryActions.resetByView({ view: FeedViewType.SocialMedia, entries })
    entryActions.resetByView({ view: FeedViewType.All, entries })
    useEntryStore.setState({
      dirtyReadEntryIds: new Set(["e1"]),
      startupSnapshotEntryIds: new Set(["e1"]),
    })
    entryActions.removeEntriesByIds(["e1"])
    const state = useEntryStore.getState()
    expect(Object.keys(state.data)).toEqual(["e2"])
    for (const ids of [
      state.entryIdSet,
      state.detailLoadedEntryIds,
      state.entryIdByFeed.f1,
      state.entryIdByCategory.News,
      state.entryIdByInbox["inbox-1"],
      state.entryIdByList["list-1"],
      state.entryIdByView[FeedViewType.SocialMedia],
      state.entryIdByView[FeedViewType.All],
    ]) {
      expect(ids).toEqual(new Set(["e2"]))
    }
    expect(state.dirtyReadEntryIds.has("e1")).toBe(false)
    expect(state.startupSnapshotEntryIds.has("e1")).toBe(false)
  })

  it("does not erase detail when a summary arrives later", () => {
    expect(entryActions).toHaveProperty("upsertDetails")
    expect(entryActions).toHaveProperty("upsertSummaries")
    ;(entryActions as any).upsertDetails([entry({ recordKind: "detail", content: "body" })])
    ;(entryActions as any).upsertSummaries([
      entry({ recordKind: "summary", title: "new title", content: undefined }),
    ])

    expect(getEntry("e1")).toMatchObject({ title: "new title", content: "body" })
    expect((entryActions as any).isDetailLoaded("e1")).toBe(true)
  })

  it("marks an empty body detail loaded and does not fetch it again", async () => {
    expect(entryActions).toHaveProperty("upsertDetails")
    ;(entryActions as any).upsertDetails([
      entry({ recordKind: "detail", content: "", readabilityContent: null }),
    ])

    const getDetail = vi.spyOn((await import("../../runtime")).runtimeClient.entries, "getDetail")
    await entrySyncServices.fetchEntryDetail("e1")

    expect((entryActions as any).isDetailLoaded("e1")).toBe(true)
    expect(getDetail).not.toHaveBeenCalled()
  })

  it("deduplicates concurrent detail requests triggered by prefetch and navigation", async () => {
    let resolveDetail: (value: ReturnType<typeof entry>) => void = () => undefined
    const pendingDetail = new Promise<ReturnType<typeof entry>>((resolve) => {
      resolveDetail = resolve
    })
    const getDetail = vi
      .spyOn((await import("../../runtime")).runtimeClient.entries, "getDetail")
      .mockReturnValue(pendingDetail)

    const prefetched = entrySyncServices.fetchEntryDetail("e1")
    const navigated = entrySyncServices.fetchEntryDetail("e1")
    resolveDetail(entry({ recordKind: "detail", content: "body" }))

    await expect(Promise.all([prefetched, navigated])).resolves.toHaveLength(2)
    expect(getDetail).toHaveBeenCalledTimes(1)
  })

  it("preserves the current optimistic read state when a stale summary arrives", () => {
    expect(entryActions).toHaveProperty("upsertSummaries")
    ;(entryActions as any).upsertSummaries([entry({ recordKind: "summary", read: false })])
    entryActions.markEntryReadStatusInSession({ entryIds: ["e1"], read: true })
    ;(entryActions as any).upsertSummaries([entry({ recordKind: "summary", read: false })])

    expect(getEntry("e1")?.read).toBe(true)
  })

  it("restores startup summaries without suppressing detail fetch and preserves dirty reads", async () => {
    startHydrateInteractive("projection-test")
    entryActions.upsertSummaries([entry({ recordKind: "summary", read: false })])
    entryActions.markEntryReadStatusInSession({ entryIds: ["e1"], read: true })
    entryActions.restoreStartupSummariesInSession([
      entry({ recordKind: "summary", read: false, content: undefined }),
    ])

    expect(getEntry("e1")).toMatchObject({ read: true, recordKind: "summary" })
    expect(entryActions.isDetailLoaded("e1")).toBe(false)

    const detail = entry({ recordKind: "detail", read: false, content: "restored body" })
    const getDetail = vi
      .spyOn((await import("../../runtime")).runtimeClient.entries, "getDetail")
      .mockResolvedValueOnce(detail)

    await expect(entrySyncServices.fetchEntryDetail("e1")).resolves.toEqual(detail)
    expect(getDetail).toHaveBeenCalledWith("e1")
    expect(getEntry("e1")).toMatchObject({
      content: "restored body",
      read: true,
      recordKind: "detail",
    })
    expect(entryActions.isDetailLoaded("e1")).toBe(true)
  })

  it("retains opened details while removing stale prior snapshot summaries", () => {
    entryActions.restoreStartupSummariesInSession([
      entry({ id: "stale", recordKind: "summary" }),
      entry({ id: "dirty", recordKind: "summary", read: false }),
    ])
    entryActions.upsertDetails([entry({ id: "opened", recordKind: "detail", content: "body" })])
    entryActions.markEntryReadStatusInSession({ entryIds: ["dirty"], read: true })

    entryActions.restoreStartupSummariesInSession([
      entry({ id: "dirty", recordKind: "summary", read: false }),
      entry({ id: "snapshot-only", recordKind: "summary", read: false }),
    ])

    expect(getEntry("opened")?.content).toBe("body")
    expect(entryActions.isDetailLoaded("opened")).toBe(true)
    expect(getEntry("dirty")?.read).toBe(true)
    expect(getEntry("stale")).toBeUndefined()
  })

  it("retains summaries protected by the current query page across repeated restore", () => {
    entryActions.restoreStartupSummariesInSession([
      entry({ id: "page-entry", recordKind: "summary" }),
    ])
    entryActions.restoreStartupSummariesInSession(
      [entry({ id: "next-entry", recordKind: "summary" })],
      { protectedEntryIds: ["page-entry"] },
    )
    entryActions.restoreStartupSummariesInSession(
      [entry({ id: "final-entry", recordKind: "summary" })],
      { protectedEntryIds: ["page-entry"] },
    )
    expect(getEntry("page-entry")).toBeDefined()
  })
})
