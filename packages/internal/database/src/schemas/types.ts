import type {
  collectionsTable,
  entriesTable,
  feedsTable,
  imagesTable,
  inboxesTable,
  listsTable,
  subscriptionsTable,
  summariesTable,
  translationsTable,
  unreadTable,
  usersTable,
  contentClustersTable,
  contentClusterMembersTable,
  contentClusterExclusionsTable,
  entryRulesTable,
  entryRuleApplicationsTable,
  entryUserStateTable,
  entryTagsTable,
  entryNotesTable,
  entryHighlightsTable,
  readingQueueTable,
  vocabItemsTable,
  vocabContextsTable,
  syncChangeLogTable,
  replicaOutboxTable,
  syncPeerStateTable,
  xEntryRepliesTable,
} from "."

export type SubscriptionSchema = typeof subscriptionsTable.$inferInsert

export type FeedSchema = typeof feedsTable.$inferInsert

export type InboxSchema = typeof inboxesTable.$inferInsert

export type ListSchema = typeof listsTable.$inferInsert

export type UnreadSchema = typeof unreadTable.$inferInsert

export type UserSchema = typeof usersTable.$inferInsert

export type EntrySchema = typeof entriesTable.$inferInsert

export type CollectionSchema = typeof collectionsTable.$inferInsert

export type SummarySchema = typeof summariesTable.$inferInsert

export type TranslationSchema = typeof translationsTable.$inferInsert

export type ImageSchema = typeof imagesTable.$inferInsert
export type ContentClusterSchema = typeof contentClustersTable.$inferInsert
export type ContentClusterMemberSchema = typeof contentClusterMembersTable.$inferInsert
export type ContentClusterExclusionSchema = typeof contentClusterExclusionsTable.$inferInsert
export type EntryRuleSchema = typeof entryRulesTable.$inferInsert
export type EntryRuleApplicationSchema = typeof entryRuleApplicationsTable.$inferInsert
export type EntryUserStateSchema = typeof entryUserStateTable.$inferInsert
export type EntryTagSchema = typeof entryTagsTable.$inferInsert
export type EntryNoteSchema = typeof entryNotesTable.$inferInsert
export type EntryHighlightSchema = typeof entryHighlightsTable.$inferInsert
export type ReadingQueueSchema = typeof readingQueueTable.$inferInsert
export type VocabItemSchema = typeof vocabItemsTable.$inferInsert
export type VocabContextSchema = typeof vocabContextsTable.$inferInsert
export type SyncChangeLogSchema = typeof syncChangeLogTable.$inferInsert
export type ReplicaOutboxSchema = typeof replicaOutboxTable.$inferInsert
export type SyncPeerStateSchema = typeof syncPeerStateTable.$inferInsert
export type XEntryReplySchema = typeof xEntryRepliesTable.$inferInsert

export type MediaModel = {
  url: string
  type: "photo" | "video"
  preview_image_url?: string
  width?: number
  height?: number
  blurhash?: string
}

export type AttachmentsModel = {
  url: string
  duration_in_seconds?: number | string
  mime_type?: string
  size_in_bytes?: number
  title?: string
}

export type EntryPageDateCorrectionReason =
  | "missing-rss-date"
  | "rss-matches-modified-time"
  | "page-published-much-earlier"

export type EntryPageDateMeta = {
  publishedAt: number | null
  modifiedAt: number | null
  precision?: "timestamp" | "date"
  modifiedPrecision?: "timestamp" | "date"
  source: "readability" | "probe"
  checkedAt: number
  corrected?: boolean
  reason?: EntryPageDateCorrectionReason
}

export type ExtraModel = {
  links?: {
    url: string
    type: string
    content_html?: string
  }[]
  title_keyword?: string
  pageDate?: EntryPageDateMeta
}

// export { ImageColorsResult } from "react-native-image-colors"

interface AndroidImageColors {
  dominant: string
  average: string
  vibrant: string
  darkVibrant: string
  lightVibrant: string
  darkMuted: string
  lightMuted: string
  muted: string
  platform: "android"
}

interface WebImageColors {
  dominant: string
  vibrant: string
  darkVibrant: string
  lightVibrant: string
  darkMuted: string
  lightMuted: string
  muted: string
  platform: "web"
}

interface IOSImageColors {
  background: string
  primary: string
  secondary: string
  detail: string
  platform: "ios"
}

export type ImageColorsResult = AndroidImageColors | IOSImageColors | WebImageColors
