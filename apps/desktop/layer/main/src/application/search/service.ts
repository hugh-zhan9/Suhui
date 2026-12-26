import {
  collectionsTable,
  entriesTable,
  entryHighlightsTable,
  entryNotesTable,
  entryTagsTable,
  feedsTable,
} from "@suhui/database/schemas/index"
import { getActiveVisibilityState } from "@suhui/database/services/internal/active-visibility"
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm"
import { DOMParser } from "linkedom/worker"

import { DBManager } from "../../manager/db"
import { createEntryVisibilityWhere } from "../entry/query-builder"

export type SearchScope = "all" | "title"
export type SearchMatchField = "title" | "content" | "description" | "note" | "highlight" | "tag"
export type SearchEntriesQuery = {
  q: string
  scope?: SearchScope
  feedId?: string
  limit?: number
  cursor?: string | null
}
export type SearchEntryResult = {
  id: string
  feedId: string | null
  feedTitle: string | null
  title: string | null
  url: string | null
  author: string | null
  publishedAt: number
  insertedAt: number
  read: boolean
  starred: boolean
  snippet: string | null
  matchFields: SearchMatchField[]
}
export type SearchEntriesPage = {
  items: SearchEntryResult[]
  nextCursor: string | null
}

export class SearchQueryError extends Error {
  constructor(
    public readonly statusCode: 400,
    public readonly code: "INVALID_SEARCH_QUERY" | "INVALID_SEARCH_CURSOR",
    message: string,
  ) {
    super(message)
    this.name = "SearchQueryError"
  }
}

type SearchCursor = Pick<SearchEntryResult, "publishedAt" | "insertedAt" | "id">

const decodeCursor = (cursor: string): SearchCursor => {
  try {
    const bytes = Buffer.from(cursor, "base64url")
    if (bytes.toString("base64url") === cursor) {
      const value = JSON.parse(bytes.toString("utf8")) as Partial<SearchCursor> | null
      if (
        typeof value?.publishedAt === "number" &&
        Number.isSafeInteger(value.publishedAt) &&
        typeof value.insertedAt === "number" &&
        Number.isSafeInteger(value.insertedAt) &&
        typeof value.id === "string" &&
        value.id.length > 0
      ) {
        return { publishedAt: value.publishedAt, insertedAt: value.insertedAt, id: value.id }
      }
    }
  } catch {
    // Malformed base64url/JSON and invalid fields share the same API error.
  }
  throw new SearchQueryError(400, "INVALID_SEARCH_CURSOR", "cursor is invalid")
}

const afterCursor = (cursor: SearchCursor | null) =>
  cursor
    ? sql`(${entriesTable.publishedAt}, ${entriesTable.insertedAt}, ${entriesTable.id}) < (${cursor.publishedAt}, ${cursor.insertedAt}, ${cursor.id})`
    : undefined

const plainText = (html: string) => {
  let text = html
  if (/[<&]/.test(html)) {
    const document = new DOMParser().parseFromString("", "text/html")
    const fragment: HTMLElement = document.createElement("div", undefined)
    fragment.innerHTML = html
    for (const node of fragment.querySelectorAll("script,style")) node.replaceWith(" ")
    for (const node of fragment.querySelectorAll(
      "p,div,br,li,h1,h2,h3,h4,h5,h6,tr,section,article,blockquote",
    )) {
      node.before(" ")
      node.after(" ")
    }
    text = fragment.textContent!
  }
  return text.replace(/\s+/g, " ").trim()
}

const BATCH_SIZE = 200
const SCAN_LIMIT = 2000

export class SearchApplicationService {
  async searchEntries({
    q,
    scope = "all",
    feedId,
    limit = 20,
    cursor,
  }: SearchEntriesQuery): Promise<SearchEntriesPage> {
    const keyword = typeof q === "string" ? q.trim() : ""
    if (!keyword || keyword.length > 200) {
      throw new SearchQueryError(400, "INVALID_SEARCH_QUERY", "q must contain 1 to 200 characters")
    }
    if (scope !== "all" && scope !== "title") {
      throw new SearchQueryError(400, "INVALID_SEARCH_QUERY", "scope must be all or title")
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new SearchQueryError(
        400,
        "INVALID_SEARCH_QUERY",
        "limit must be an integer from 1 to 50",
      )
    }
    let position = cursor == null ? null : decodeCursor(cursor)
    const pattern = new RegExp(keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu")

    return DBManager.runTrackedOperation(async () => {
      const db = DBManager.getDB()
      const visibility = await getActiveVisibilityState()
      const visible = and(
        createEntryVisibilityWhere(entriesTable, visibility),
        isNull(entriesTable.deletedAt),
        isNull(feedsTable.deletedAt),
        feedId === undefined ? undefined : eq(entriesTable.feedId, feedId),
      )
      const items: SearchEntryResult[] = []
      let hasMore = false

      scan: for (let scanned = 0; scanned < SCAN_LIMIT; scanned += BATCH_SIZE) {
        const rows = await db
          .select({
            id: entriesTable.id,
            feedId: entriesTable.feedId,
            feedTitle: feedsTable.title,
            title: entriesTable.title,
            url: entriesTable.url,
            author: entriesTable.author,
            publishedAt: entriesTable.publishedAt,
            insertedAt: entriesTable.insertedAt,
            read: entriesTable.read,
            collectionId: collectionsTable.entryId,
            ...(scope === "all" && {
              content: entriesTable.content,
              readabilityContent: entriesTable.readabilityContent,
              description: entriesTable.description,
            }),
          })
          .from(entriesTable)
          .leftJoin(feedsTable, eq(feedsTable.id, entriesTable.feedId))
          .leftJoin(
            collectionsTable,
            and(eq(collectionsTable.entryId, entriesTable.id), isNull(collectionsTable.deletedAt)),
          )
          .where(and(visible, afterCursor(position)))
          .orderBy(
            desc(entriesTable.publishedAt),
            desc(entriesTable.insertedAt),
            desc(entriesTable.id),
          )
          .limit(BATCH_SIZE)
        if (rows.length === 0) break

        const annotations = new Map<string, [SearchMatchField, string][]>()
        if (scope === "all") {
          const ids = rows.map(({ id }) => id)
          const [notes, highlights, tags] = await Promise.all([
            db
              .select({ id: entryNotesTable.entryId, text: entryNotesTable.content })
              .from(entryNotesTable)
              .where(and(inArray(entryNotesTable.entryId, ids), isNull(entryNotesTable.deletedAt)))
              .orderBy(desc(entryNotesTable.updatedAt), desc(entryNotesTable.id)),
            db
              .select({ id: entryHighlightsTable.entryId, text: entryHighlightsTable.quote })
              .from(entryHighlightsTable)
              .where(
                and(
                  inArray(entryHighlightsTable.entryId, ids),
                  isNull(entryHighlightsTable.deletedAt),
                ),
              )
              .orderBy(desc(entryHighlightsTable.updatedAt), desc(entryHighlightsTable.id)),
            db
              .select({ id: entryTagsTable.entryId, text: entryTagsTable.tag })
              .from(entryTagsTable)
              .where(and(inArray(entryTagsTable.entryId, ids), isNull(entryTagsTable.deletedAt)))
              .orderBy(entryTagsTable.tag),
          ])
          for (const [field, values] of [
            ["note", notes],
            ["highlight", highlights],
            ["tag", tags],
          ] as const) {
            for (const { id, text } of values) {
              const fields = annotations.get(id) ?? []
              fields.push([field, text])
              annotations.set(id, fields)
            }
          }
        }

        for (const row of rows) {
          const { collectionId, read, content, readabilityContent, description, ...entry } = row
          position = { publishedAt: entry.publishedAt, insertedAt: entry.insertedAt, id: entry.id }
          const matchFields: SearchMatchField[] = []
          let snippet: string | null = null
          if (pattern.test(plainText((entry.title ?? "").replaceAll("<", "&lt;"))))
            matchFields.push("title")
          if (scope === "all") {
            const readableText = plainText(readabilityContent ?? "")
            const contentText = plainText(content ?? "")
            const descriptionText = plainText(description ?? "")
            const fields: [SearchMatchField, string][] = [
              ["content", readableText],
              ["content", contentText],
              ["description", descriptionText],
              ...(annotations.get(entry.id) ?? []),
            ]
            for (const [field, text] of fields) {
              if (matchFields.includes(field)) continue
              const match = pattern.exec(text)
              if (!match) continue
              matchFields.push(field)
              if (snippet === null) {
                let start = Math.max(0, match.index - 60)
                let end = Math.min(text.length, match.index + match[0].length + 100)
                if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start -= 1
                if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end += 1
                snippet = `${start ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`
              }
            }
            if (snippet === null && matchFields.length) {
              const text = readableText || contentText || descriptionText
              const end = /[\uDC00-\uDFFF]/.test(text.charAt(160)) ? 161 : 160
              snippet = text.slice(0, end) || null
            }
          }
          if (matchFields.length === 0) continue
          items.push({
            ...entry,
            read: read === true,
            starred: collectionId !== null,
            snippet,
            matchFields,
          })
          if (items.length === limit) {
            if (row !== rows.at(-1)) {
              hasMore = true
              break scan
            }
            break
          }
        }

        if (rows.length < BATCH_SIZE) break
        if (items.length === limit || scanned + BATCH_SIZE === SCAN_LIMIT) {
          const [next] = await db
            .select({ id: entriesTable.id })
            .from(entriesTable)
            .leftJoin(feedsTable, eq(feedsTable.id, entriesTable.feedId))
            .where(and(visible, afterCursor(position)))
            .limit(1)
          hasMore = next !== undefined
          break
        }
      }

      return {
        items,
        nextCursor: hasMore ? Buffer.from(JSON.stringify(position)).toString("base64url") : null,
      }
    })
  }
}

export const searchApplicationService = new SearchApplicationService()
