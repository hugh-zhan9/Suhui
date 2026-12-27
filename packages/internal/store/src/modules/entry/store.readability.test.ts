import { EntryService } from "@suhui/database/services/entry"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@suhui/database/services/entry", () => ({ EntryService: { patch: vi.fn() } }))

const { entryActions, entrySyncServices, useEntryStore } = await import("./store")
const { getEntry } = await import("./getter")

beforeEach(() => {
  vi.mocked(EntryService.patch).mockReset()
  useEntryStore.setState({
    data: {
      e1: {
        id: "e1",
        url: "https://example.com/post/",
        content: "RSS",
        readabilityContent: null,
      } as any,
    },
  })
})

describe("readability persistence", () => {
  const pages =
    '<div class="page-link">Pages: 1 <a href="https://example.com/post/2/"><span>2</span></a></div>'

  it("refreshes a recent first page and persists the complete article", async () => {
    entryActions.updateEntryContentInSession({
      entryId: "e1",
      readabilityContent: "<p>First</p>" + pages,
      readabilityUpdatedAt: Date.now(),
    })
    const content = "<p>First</p><p>Second</p>"
    const resolveContent = vi.fn().mockResolvedValue(content)
    await entrySyncServices.fetchEntryReadabilityContent("e1", resolveContent)
    expect(resolveContent).toHaveBeenCalledOnce()
    expect(EntryService.patch).toHaveBeenCalledWith(
      expect.objectContaining({ readabilityContent: content }),
    )
    expect(getEntry("e1")?.readabilityContent).toBe(content)
  })

  it("reuses recent complete content without refetching", async () => {
    const readabilityContent = "<p>Complete</p>"
    entryActions.updateEntryContentInSession({
      entryId: "e1",
      readabilityContent,
      readabilityUpdatedAt: Date.now(),
    })
    const resolveContent = vi.fn()
    const entry = await entrySyncServices.fetchEntryReadabilityContent("e1", resolveContent)
    expect(entry?.readabilityContent).toBe(readabilityContent)
    expect(resolveContent).not.toHaveBeenCalled()
  })

  it("keeps recent cached content when a pagination refresh fails offline or degrades to fewer pages", async () => {
    const fourPagesPartial = `<p>Page 1</p><p>Page 2</p><p>Page 4</p>${pages}`
    entryActions.updateEntryContentInSession({
      entryId: "e1",
      readabilityContent: fourPagesPartial,
      readabilityUpdatedAt: Date.now(),
    })

    await entrySyncServices.fetchEntryReadabilityContent(
      "e1",
      vi.fn().mockRejectedValue(new Error("offline")),
    )
    expect(getEntry("e1")?.readabilityContent).toBe(fourPagesPartial)
    expect(EntryService.patch).not.toHaveBeenCalled()

    await entrySyncServices.fetchEntryReadabilityContent(
      "e1",
      vi.fn().mockResolvedValue(`<p>Page 1</p>${pages}`),
    )
    expect(getEntry("e1")?.readabilityContent).toBe(fourPagesPartial)
    expect(EntryService.patch).not.toHaveBeenCalled()
  })

  it("projects content pulled from the hub without recording a second local write", async () => {
    await entrySyncServices.fetchEntryReadabilityContent("e1", async () => ({
      synced: true,
      content: "Synced text",
    }))
    expect(EntryService.patch).not.toHaveBeenCalled()
    expect(getEntry("e1")?.readabilityContent).toBe("Synced text")
  })

  it("uses desktop IPC once and propagates failures without retrying via SQL", async () => {
    const error = new Error("write rejected")
    const invoke = vi.fn().mockRejectedValue(error)
    vi.stubGlobal("window", { electron: { ipcRenderer: { invoke } } })
    try {
      await expect(
        entryActions.updateEntryContent({ entryId: "e1", content: "New RSS" }),
      ).rejects.toBe(error)
      expect(invoke).toHaveBeenCalledExactlyOnceWith("db.patchEntry", {
        id: "e1",
        content: "New RSS",
      })
      expect(EntryService.patch).not.toHaveBeenCalled()
      expect(getEntry("e1")?.content).toBe("RSS")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("waits for the database before exposing newly fetched text", async () => {
    let finish!: () => void
    const write = new Promise<void>((resolve) => {
      finish = resolve
    })
    vi.mocked(EntryService.patch).mockReturnValue(write)
    const completed = vi.fn()
    const request = entrySyncServices
      .fetchEntryReadabilityContent("e1", async () => "Full text")
      .then(completed)
    await vi.waitFor(() => expect(EntryService.patch).toHaveBeenCalledOnce())
    expect(completed).not.toHaveBeenCalled()
    expect(getEntry("e1")?.readabilityContent).toBeNull()
    finish()
    await request
    expect(getEntry("e1")?.readabilityContent).toBe("Full text")
    expect(completed).toHaveBeenCalledOnce()
  })

  it("propagates a failed write without caching unpersisted text; an explicit retry fetches again", async () => {
    const error = new Error("write failed")
    vi.mocked(EntryService.patch).mockRejectedValueOnce(error).mockResolvedValueOnce(undefined)
    const resolveContent = vi.fn().mockResolvedValue("Full text")
    await expect(entrySyncServices.fetchEntryReadabilityContent("e1", resolveContent)).rejects.toBe(
      error,
    )
    expect(getEntry("e1")?.readabilityContent).toBeNull()
    await entrySyncServices.fetchEntryReadabilityContent("e1", resolveContent)
    expect(resolveContent).toHaveBeenCalledTimes(2)
    expect(getEntry("e1")?.readabilityContent).toBe("Full text")
  })

  it("writes RSS and readability content together before updating the store", async () => {
    await entryActions.updateEntryContent({
      entryId: "e1",
      content: "Updated RSS",
      readabilityContent: "Full text",
      readabilityUpdatedAt: 123,
    })
    expect(EntryService.patch).toHaveBeenCalledExactlyOnceWith({
      id: "e1",
      content: "Updated RSS",
      readabilityContent: "Full text",
      readabilityUpdatedAt: 123,
    })
    expect(getEntry("e1")).toMatchObject({
      content: "Updated RSS",
      readabilityContent: "Full text",
      readabilityUpdatedAt: 123,
    })
  })

  it("does not write empty content or a timestamp without readability", async () => {
    await entryActions.updateEntryContent({ entryId: "e1", content: "", readabilityContent: "" })
    expect(EntryService.patch).not.toHaveBeenCalled()
    await entryActions.updateEntryContent({ entryId: "e1", content: "Updated RSS" })
    expect(EntryService.patch).toHaveBeenCalledExactlyOnceWith({ id: "e1", content: "Updated RSS" })
  })
})
