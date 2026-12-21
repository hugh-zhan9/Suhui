import type {
  XArticleData,
  XArticleTweetDetail,
  XEngagementMetrics,
  XLinkCard,
  XLinkEntity,
  XListSummary,
  XMediaItem,
  XNormalizedTweet,
  XQuotedTweet,
  XReplyItem,
  XThreadEntry,
  XTimelineCursors,
  XTimelinePage,
  XTweetDetailResult,
  XUserProfile,
} from "./types"
import { toEntryMediaModel } from "./types"

type UnknownRecord = Record<string, unknown>

function asRecord(value: unknown): UnknownRecord | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

function decodeLegacyTweetEntities(value: string): string {
  return value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")
}

function sanitizeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null
    return parsed.href
  } catch {
    return null
  }
}

export function parseXTweetTimestamp(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? Math.trunc(raw) : Math.trunc(raw * 1000)
  }
  if (typeof raw !== "string") return 0
  const trimmed = raw.trim()
  if (!trimmed) return 0
  if (/^\d{10,13}$/.test(trimmed)) {
    const num = Number(trimmed)
    return trimmed.length === 13 ? num : num * 1000
  }
  const parsed = Date.parse(trimmed)
  return Number.isNaN(parsed) || parsed <= 0 ? 0 : parsed
}

function isPromotedEntryId(entryId: string | null): boolean {
  if (!entryId) return false
  const lower = entryId.toLowerCase()
  return (
    lower.startsWith("promoted-tweet-") ||
    lower.startsWith("promotedtweet-") ||
    lower.includes("-promoted-") ||
    lower.includes("promoted-tweet")
  )
}

function getTimelineItemContent(container: UnknownRecord | null): UnknownRecord | null {
  if (!container) return null
  return asRecord(container.itemContent) ?? asRecord(container.content)
}

function isPromotedContent(content: UnknownRecord | null, entryId: string | null): boolean {
  if (isPromotedEntryId(entryId)) return true
  if (!content) return false

  const itemContent =
    getTimelineItemContent(content) ?? getTimelineItemContent(asRecord(content.item))
  if (itemContent) {
    if (itemContent.promotedMetadata || itemContent.promoted_metadata) return true
    const displayType = (
      asString(itemContent.tweetDisplayType) ?? asString(itemContent.display_type)
    )?.toLowerCase()
    if (displayType === "promoted") return true
  }

  const clientEventInfo = asRecord(content.clientEventInfo) ?? asRecord(content.client_event_info)
  const details = asRecord(clientEventInfo?.details)
  const timelinesDetails =
    asRecord(details?.timelinesDetails) ?? asRecord(details?.timelines_details)
  const injectionType = (
    asString(timelinesDetails?.injectionType) ?? asString(timelinesDetails?.injection_type)
  )?.toLowerCase()
  if (injectionType === "promoted") return true

  return false
}

function unwrapTweetResult(raw: unknown): UnknownRecord | null {
  const candidate = asRecord(raw)
  if (!candidate) return null

  const typename = asString(candidate.__typename)
  if (typename === "TweetTombstone" || typename === "TweetUnavailable") return null

  if (typename === "TweetWithVisibilityResults" || candidate.tweet) {
    return unwrapTweetResult(candidate.tweet)
  }

  if (
    candidate.legacy ||
    candidate.rest_id ||
    candidate.details ||
    candidate.article ||
    candidate.article_results
  ) {
    return candidate
  }

  return null
}

function parseUserProfile(rawResult: unknown): XUserProfile | null {
  let user = asRecord(rawResult)
  if (!user) return null
  if (user.result) user = asRecord(user.result)
  if (!user) return null
  if (!user.core && !user.legacy && !user.rest_id && user.owner) {
    user = asRecord(user.owner)
    if (!user) return null
  }

  const typename = asString(user.__typename)
  if (typename === "UserUnavailable") return null

  const legacy = asRecord(user.legacy)
  const core = asRecord(user.core)
  const avatar = asRecord(user.avatar)
  const verification = asRecord(user.verification)
  const profileBio = asRecord(user.profile_bio)
  const relationshipCounts = asRecord(user.relationship_counts)
  const relationshipPerspectives = asRecord(user.relationship_perspectives)

  const id = asString(user.rest_id) ?? asString(user.id) ?? ""
  const handle =
    asString(core?.screen_name) ?? asString(legacy?.screen_name) ?? asString(user.screen_name) ?? ""
  const name =
    asString(core?.name) ?? asString(legacy?.name) ?? asString(user.name) ?? (handle || "Unknown")
  const avatarUrl =
    asString(avatar?.image_url) ??
    asString(legacy?.profile_image_url_https) ??
    asString(user.profile_image_url_https) ??
    null
  const following =
    typeof relationshipPerspectives?.following === "boolean"
      ? relationshipPerspectives.following
      : typeof legacy?.following === "boolean"
        ? legacy.following
        : typeof user.following === "boolean"
          ? user.following
          : undefined

  if (!handle && !id) return null

  return {
    id: id || handle.toLowerCase(),
    handle: handle || id,
    name: name.trim() || handle || "Unknown",
    avatarUrl: avatarUrl ? avatarUrl.trim() : null,
    verified: Boolean(user.is_blue_verified || verification?.is_blue_verified || legacy?.verified),
    bio: asString(profileBio?.description) ?? asString(legacy?.description),
    followersCount:
      asNumber(relationshipCounts?.followers) ?? asNumber(legacy?.followers_count) ?? undefined,
    followingCount:
      asNumber(relationshipCounts?.following) ?? asNumber(legacy?.friends_count) ?? undefined,
    ...(following !== undefined ? { following } : {}),
  }
}

export function extractUserProfileFromResponse(payload: unknown): XUserProfile | null {
  const root = asRecord(payload)
  const data = asRecord(root?.data)
  if (!data) return null

  const userResult =
    asRecord(asRecord(data.user)?.result) ??
    asRecord(asRecord(data.user_result_by_screen_name)?.result) ??
    asRecord(asRecord(asRecord(data.viewer)?.user_results)?.result)

  return parseUserProfile(userResult)
}

function pickBestVideoVariantUrl(videoInfo: UnknownRecord | null): string | null {
  const variants = asArray(videoInfo?.variants)
  let bestMp4Url: string | null = null
  let bestMp4Bitrate = -1
  let fallbackUrl: string | null = null

  for (const rawVariant of variants) {
    const variant = asRecord(rawVariant)
    if (!variant) continue
    const url = sanitizeHttpUrl(asString(variant.url))
    if (!url) continue
    if (!fallbackUrl) fallbackUrl = url

    const contentType = asString(variant.content_type)?.toLowerCase() ?? ""
    if (contentType === "video/mp4") {
      const bitrate = asNumber(variant.bit_rate) ?? asNumber(variant.bitrate) ?? 0
      if (bestMp4Url === null || bitrate > bestMp4Bitrate) {
        bestMp4Url = url
        bestMp4Bitrate = bitrate
      }
    }
  }

  return bestMp4Url ?? fallbackUrl
}

function extractMediaFromTweet(
  target: UnknownRecord,
  legacy: UnknownRecord | null,
  rawFullText: string,
  fallbackText = "",
): {
  media: XMediaItem[]
  mediaShortUrls: Set<string>
} {
  const mediaShortUrls = new Set<string>()
  const media: XMediaItem[] = []
  const seenUrls = new Set<string>()

  const relayMedia = asArray(target.media_entities2)
  const extendedMedia = asArray(asRecord(legacy?.extended_entities)?.media)
  const basicMedia = asArray(asRecord(legacy?.entities)?.media)
  const items =
    relayMedia.length > 0 ? relayMedia : extendedMedia.length > 0 ? extendedMedia : basicMedia

  // Slice `indices` against raw `details.full_text` / `legacy.full_text` first so HTML entities
  // (`&amp;`, `&lt;`, `&gt;`) decoded in `workingText` never shift code-point offsets off the `t.co` URL.
  const indexTextCandidates: string[][] = []
  if (rawFullText) indexTextCandidates.push(Array.from(rawFullText))
  if (fallbackText && fallbackText !== rawFullText) {
    indexTextCandidates.push(Array.from(fallbackText))
  }

  for (const rawItem of [...relayMedia, ...extendedMedia, ...basicMedia]) {
    const item = asRecord(rawItem)
    const shortUrl = asString(item?.url)
    if (shortUrl) {
      mediaShortUrls.add(shortUrl)
      continue
    }
    // Live x-web `media_entities2` omits `url` and provides code-point `indices` into `details.full_text`.
    const indices = asArray(item?.indices)
    if (indices.length === 2 && indexTextCandidates.length > 0) {
      const start = asNumber(indices[0])
      const end = asNumber(indices[1])
      if (start !== null && end !== null && start >= 0 && end > start) {
        for (const codePoints of indexTextCandidates) {
          if (end > codePoints.length) continue
          const slice = codePoints.slice(start, end).join("").trim()
          if (/^https?:\/\/t\.co\/\w+/i.test(slice)) {
            mediaShortUrls.add(slice)
            break
          }
        }
      }
    }
  }

  for (const rawItem of items) {
    const item = asRecord(rawItem)
    if (!item) continue

    const kind = asString(item.type)?.toLowerCase() ?? "photo"
    const posterUrl = sanitizeHttpUrl(asString(item.media_url_https) ?? asString(item.media_url))
    const originalInfo = asRecord(item.original_info)
    const largeSize = asRecord(asRecord(item.sizes)?.large)
    const width = asNumber(originalInfo?.width) ?? asNumber(largeSize?.w) ?? undefined
    const height = asNumber(originalInfo?.height) ?? asNumber(largeSize?.h) ?? undefined
    const altText = asString(item.ext_alt_text)?.trim() || undefined

    if (kind === "video" || kind === "animated_gif") {
      const videoInfo = asRecord(item.video_info)
      const videoUrl = pickBestVideoVariantUrl(videoInfo)
      if (!videoUrl || seenUrls.has(videoUrl)) continue
      seenUrls.add(videoUrl)
      media.push({
        type: "video",
        url: videoUrl,
        preview_image_url: posterUrl ?? undefined,
        width,
        height,
        mediaKind: kind === "animated_gif" ? "animated_gif" : "video",
        altText,
        durationMs: asNumber(videoInfo?.duration_millis) ?? undefined,
      })
      continue
    }

    if (!posterUrl || seenUrls.has(posterUrl)) continue
    seenUrls.add(posterUrl)
    media.push({
      type: "photo",
      url: posterUrl,
      width,
      height,
      mediaKind: "photo",
      altText,
    })
  }

  return { media, mediaShortUrls }
}

function extractCard(rawCard: unknown): XLinkCard | null {
  const card = asRecord(rawCard)
  if (!card) return null
  const legacy = asRecord(card.legacy) ?? card
  const bindings = asArray(legacy.binding_values)
  if (bindings.length === 0) return null

  const map = new Map<string, UnknownRecord>()
  for (const entry of bindings) {
    const rec = asRecord(entry)
    const key = asString(rec?.key)
    const value = asRecord(rec?.value)
    if (key && value) map.set(key, value)
  }

  const getStr = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const val = asString(map.get(key)?.string_value)?.trim()
      if (val) return val
    }
    return undefined
  }

  const getImg = (...keys: string[]): string | undefined => {
    for (const key of keys) {
      const img = asRecord(map.get(key)?.image_value)
      const url = sanitizeHttpUrl(asString(img?.url))
      if (url) return url
    }
    return undefined
  }

  const rawUrl = getStr("card_url", "website_url") ?? asString(legacy.url)
  const url = sanitizeHttpUrl(rawUrl)
  const title = getStr("title")
  const description = getStr("description")
  const domain = getStr("vanity_url", "domain")
  const imageUrl = getImg(
    "photo_image_full_size_large",
    "summary_photo_image_large",
    "thumbnail_image_large",
    "player_image_large",
    "summary_photo_image",
    "thumbnail_image",
  )

  if (!url && !title) return null
  return {
    url: url ?? "",
    title,
    description,
    domain,
    imageUrl,
  }
}

type RichTextRange = {
  from: number
  to: number
  bold: boolean
  italic: boolean
}

function extractRichTextRanges(noteTweetResult: UnknownRecord | null): RichTextRange[] {
  const richtext = asRecord(noteTweetResult?.richtext)
  const tags = asArray(richtext?.richtext_tags)
  const ranges: RichTextRange[] = []
  for (const rawTag of tags) {
    const tag = asRecord(rawTag)
    if (!tag) continue
    const from = asNumber(tag.from_index)
    const to = asNumber(tag.to_index)
    const types = asArray(tag.richtext_types).filter((v): v is string => typeof v === "string")
    if (from === null || to === null || to <= from || types.length === 0) continue
    const bold = types.includes("Bold")
    const italic = types.includes("Italic")
    if (!bold && !italic) continue
    ranges.push({ from, to, bold, italic })
  }
  return ranges.sort((a, b) => a.from - b.from || a.to - b.to)
}

function extractEntities(
  target: UnknownRecord,
  details: UnknownRecord | null,
  noteTweetResult: UnknownRecord | null,
  legacy: UnknownRecord | null,
): {
  urls: XLinkEntity[]
  hashtags: string[]
  mentions: string[]
} {
  const noteEntities = asRecord(noteTweetResult?.entity_set)
  const legacyEntities = asRecord(legacy?.entities)

  const rawUrls = [
    ...asArray(noteEntities?.urls),
    ...asArray(target.url_entities),
    ...asArray(legacyEntities?.urls),
  ]
  const urls: XLinkEntity[] = []
  const seenShort = new Set<string>()
  for (const rawUrl of rawUrls) {
    const rec = asRecord(rawUrl)
    const shortUrl = asString(rec?.url)?.trim()
    const expanded = sanitizeHttpUrl(asString(rec?.expanded_url) ?? shortUrl)
    const display = asString(rec?.display_url)?.trim() || expanded || shortUrl || ""
    if (!shortUrl || !expanded || seenShort.has(shortUrl)) continue
    seenShort.add(shortUrl)
    urls.push({ url: shortUrl, expandedUrl: expanded, displayUrl: display })
  }

  const rawHashtags = [
    ...asArray(noteEntities?.hashtags),
    ...asArray(details?.hashtag_entities),
    ...asArray(legacyEntities?.hashtags),
  ]
  const hashtags = Array.from(
    new Set(
      rawHashtags
        .map((item) => asString(asRecord(item)?.text)?.trim())
        .filter((item): item is string => typeof item === "string" && item.length > 0),
    ),
  )

  const rawMentions = [
    ...asArray(noteEntities?.user_mentions),
    ...asArray(target.mention_entities),
    ...asArray(legacyEntities?.user_mentions),
  ]
  const mentions = Array.from(
    new Set(
      rawMentions
        .map((item) => asString(asRecord(item)?.screen_name)?.trim())
        .filter((item): item is string => typeof item === "string" && item.length > 0),
    ),
  )

  return { urls, hashtags, mentions }
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function linkifyPlainSegment(segment: string): string {
  // Single-pass tokenizer for bare URLs, @mentions, and #hashtags so generated HTML
  // attributes are never matched or corrupted by subsequent replacements.
  const tokenPattern =
    /(https?:\/\/[^\s<>()"']+)|((?:^|[^\w/@])@(\w{1,15})\b)|((?:^|[^\w/#&])#([\p{L}\p{N}_]+))/gu

  let out = ""
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = tokenPattern.exec(segment)) !== null) {
    const start = match.index
    if (start > lastIndex) {
      out += escapeHtml(segment.slice(lastIndex, start))
    }

    const bareUrl = match[1]
    const mentionFull = match[2]
    const mentionHandle = match[3]
    const hashtagFull = match[4]
    const hashtagText = match[5]

    if (bareUrl) {
      const cleaned = bareUrl.replace(/[.,!?;:)\]]+$/, "")
      const trailing = bareUrl.slice(cleaned.length)
      const safeHref = sanitizeHttpUrl(cleaned)
      if (safeHref) {
        out += `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(cleaned)}</a>${escapeHtml(trailing)}`
      } else {
        out += escapeHtml(bareUrl)
      }
    } else if (mentionFull && mentionHandle) {
      const prefix = mentionFull.slice(0, mentionFull.indexOf("@"))
      const handleLower = mentionHandle.toLowerCase()
      out += `${escapeHtml(prefix)}<a href="https://x.com/${escapeHtml(handleLower)}" target="_blank" rel="noopener noreferrer">@${escapeHtml(mentionHandle)}</a>`
    } else if (hashtagFull && hashtagText) {
      const prefix = hashtagFull.slice(0, hashtagFull.indexOf("#"))
      out += `${escapeHtml(prefix)}<a href="https://x.com/hashtag/${encodeURIComponent(hashtagText)}" target="_blank" rel="noopener noreferrer">#${escapeHtml(hashtagText)}</a>`
    } else {
      out += escapeHtml(match[0])
    }

    lastIndex = tokenPattern.lastIndex
  }

  if (lastIndex < segment.length) {
    out += escapeHtml(segment.slice(lastIndex))
  }

  return out
}

function renderInlineTextWithLinks(line: string, linkMap: Map<string, XLinkEntity>): string {
  if (!line) return ""
  if (linkMap.size === 0) return linkifyPlainSegment(line)

  const shortUrls = Array.from(linkMap.keys()).sort((a, b) => b.length - a.length)
  const shortUrlRegex = new RegExp(shortUrls.map(escapeRegExp).join("|"), "g")

  let out = ""
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = shortUrlRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      out += linkifyPlainSegment(line.slice(lastIndex, match.index))
    }
    const entity = linkMap.get(match[0])
    if (entity) {
      out += `<a href="${escapeHtml(entity.expandedUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(entity.displayUrl || entity.expandedUrl)}</a>`
    } else {
      out += escapeHtml(match[0])
    }
    lastIndex = shortUrlRegex.lastIndex
  }

  if (lastIndex < line.length) {
    out += linkifyPlainSegment(line.slice(lastIndex))
  }

  return out
}

function renderTweetBodyHtml(
  rawText: string,
  links: XLinkEntity[],
  richTextRanges: RichTextRange[] = [],
): string {
  const linkMap = new Map<string, XLinkEntity>(links.map((item) => [item.url, item]))

  // Apply non-overlapping note_tweet bold/italic spans when present, using code-point offsets.
  if (richTextRanges.length > 0) {
    const codePoints = Array.from(rawText)
    let cursor = 0
    let html = ""
    const chunks: Array<{ text: string; bold: boolean; italic: boolean }> = []
    for (const range of richTextRanges) {
      const from = Math.max(cursor, Math.min(range.from, codePoints.length))
      const to = Math.max(from, Math.min(range.to, codePoints.length))
      if (from > cursor) {
        chunks.push({ text: codePoints.slice(cursor, from).join(""), bold: false, italic: false })
      }
      if (to > from) {
        chunks.push({
          text: codePoints.slice(from, to).join(""),
          bold: range.bold,
          italic: range.italic,
        })
      }
      cursor = to
    }
    if (cursor < codePoints.length) {
      chunks.push({ text: codePoints.slice(cursor).join(""), bold: false, italic: false })
    }

    for (const chunk of chunks) {
      const rendered = chunk.text
        .split("\n")
        .map((line) => renderInlineTextWithLinks(line, linkMap))
        .join("<br />")
      if (chunk.bold && chunk.italic) html += `<strong><em>${rendered}</em></strong>`
      else if (chunk.bold) html += `<strong>${rendered}</strong>`
      else if (chunk.italic) html += `<em>${rendered}</em>`
      else html += rendered
    }
    return html ? `<p>${html}</p>` : ""
  }

  const normalized = rawText.replaceAll("\r\n", "\n").trim()
  if (!normalized) return ""

  const paragraphs = normalized.split(/\n{2,}/)
  return paragraphs
    .map((paragraph) => {
      const lines = paragraph.split("\n")
      const inner = lines.map((line) => renderInlineTextWithLinks(line, linkMap)).join("<br />")
      return `<p>${inner}</p>`
    })
    .join("")
}

function buildPlainText(rawText: string, links: XLinkEntity[]): string {
  let out = rawText.replaceAll("\r\n", "\n")
  for (const link of links) {
    out = out.split(link.url).join(link.expandedUrl)
  }
  return out.replaceAll(/[ \t]+\n/g, "\n").trim()
}

function buildDescription(plainText: string, fallback = ""): string {
  const singleLine = plainText.replaceAll(/\s+/g, " ").trim()
  const source = singleLine || fallback
  if (source.length <= 280) return source
  return `${source.slice(0, 279).trimEnd()}…`
}

const X_ARTICLE_HOSTS = new Set([
  "x.com",
  "www.x.com",
  "mobile.x.com",
  "m.x.com",
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
  "m.twitter.com",
])

const X_ARTICLE_URL_EXTRACT_PATTERN =
  /https?:\/\/(?:(?:www|mobile|m)\.)?(?:x|twitter)\.com\/\w{1,15}\/articles?\/(\d{1,32})(?:[/?#][^\s"'<>)]*)?/i

const X_ARTICLE_URL_GLOBAL_PATTERN =
  /https?:\/\/(?:(?:www|mobile|m)\.)?(?:x|twitter)\.com\/\w{1,15}\/articles?\/(\d{1,32})(?:[/?#][^\s"'<>)]*)?/gi

const X_ARTICLE_ANCHOR_PATTERN =
  /<a\s[^>]*href=(["'])https?:\/\/(?:(?:www|mobile|m)\.)?(?:x|twitter)\.com\/\w{1,15}\/articles?\/\d[^"']*\1[^>]*>[\s\S]*?<\/a>/gi

function isXArticleUrl(raw: string | null | undefined): boolean {
  const safe = sanitizeHttpUrl(raw)
  if (!safe) return false
  try {
    const parsed = new URL(safe)
    if (!X_ARTICLE_HOSTS.has(parsed.hostname.toLowerCase())) return false
    const segments = parsed.pathname.split("/").filter(Boolean)
    return (
      segments.length >= 3 &&
      (segments[1]?.toLowerCase() === "article" || segments[1]?.toLowerCase() === "articles") &&
      /^\d{1,32}$/.test(segments[2] ?? "")
    )
  } catch {
    return false
  }
}

export function detectXArticleLinkInText(
  textOrHtml: string | null | undefined,
): { url: string; articleId: string } | null {
  if (!textOrHtml) return null
  const match = X_ARTICLE_URL_EXTRACT_PATTERN.exec(textOrHtml)
  if (!match?.[0] || !match[1]) return null
  const cleaned = match[0].replace(/[.,!?;:)\]]+$/, "")
  const safeUrl = sanitizeHttpUrl(cleaned)
  if (!safeUrl) return null
  return {
    url: safeUrl,
    articleId: match[1],
  }
}

function stripBareArticleUrlsFromText(text: string): string {
  return text
    .replaceAll(X_ARTICLE_URL_GLOBAL_PATTERN, "")
    .replaceAll(/[ \t]+\n/g, "\n")
    .replaceAll(/\n{3,}/g, "\n\n")
    .trim()
}

function asIdString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim()
    return trimmed || null
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(Math.trunc(value))
  }
  return null
}

function parseArticleMediaInfo(rawMediaInfo: unknown): XMediaItem | null {
  const info = asRecord(rawMediaInfo)
  if (!info) return null

  const typename = asString(info.__typename)?.toLowerCase() ?? ""
  const previewImage = asRecord(info.preview_image)
  const posterUrl = sanitizeHttpUrl(
    asString(previewImage?.original_img_url) ??
      asString(info.original_img_url) ??
      asString(info.media_url_https),
  )
  const width =
    asNumber(info.original_img_width) ?? asNumber(previewImage?.original_img_width) ?? undefined
  const height =
    asNumber(info.original_img_height) ?? asNumber(previewImage?.original_img_height) ?? undefined
  const altText = asString(info.alt_text)?.trim() || undefined

  const variants = asArray(info.variants)
  const videoInfo = asRecord(info.video_info)
  const isVideoOrGif =
    typename === "apivideo" ||
    typename === "apigif" ||
    variants.length > 0 ||
    asArray(videoInfo?.variants).length > 0

  if (isVideoOrGif) {
    const videoUrl = pickBestVideoVariantUrl(variants.length > 0 ? info : videoInfo)
    if (videoUrl) {
      return {
        type: "video",
        url: videoUrl,
        preview_image_url: posterUrl ?? undefined,
        width,
        height,
        mediaKind: typename === "apigif" ? "animated_gif" : "video",
        altText,
        durationMs:
          asNumber(info.duration_millis) ?? asNumber(videoInfo?.duration_millis) ?? undefined,
      }
    }
  }

  if (!posterUrl) return null
  return {
    type: "photo",
    url: posterUrl,
    width,
    height,
    mediaKind: "photo",
    altText,
  }
}

function extractArticleMediaEntities(rawMediaEntities: unknown): {
  media: XMediaItem[]
  mediaById: Map<string, XMediaItem>
} {
  const media: XMediaItem[] = []
  const mediaById = new Map<string, XMediaItem>()
  const seenUrls = new Set<string>()

  for (const rawItem of asArray(rawMediaEntities)) {
    const rec = asRecord(rawItem)
    if (!rec) continue

    const mediaId = asIdString(rec.media_id ?? rec.mediaId ?? rec.id)
    const rawInfo =
      rec.media_info ??
      asRecord(asRecord(rec.media_results)?.result)?.media_info ??
      asRecord(rec.media_results)?.result ??
      rec
    const parsed = parseArticleMediaInfo(rawInfo)
    if (!parsed) continue

    if (mediaId) {
      mediaById.set(mediaId, parsed)
    }
    if (!seenUrls.has(parsed.url)) {
      seenUrls.add(parsed.url)
      media.push(parsed)
    }
  }

  return { media, mediaById }
}

type DraftJsEntity = {
  type: string
  data: UnknownRecord | null
}

function parseDraftJsEntityMap(contentState: UnknownRecord): Map<string, DraftJsEntity> {
  const map = new Map<string, DraftJsEntity>()
  const rawEntityMap = contentState.entity_map ?? contentState.entityMap

  const register = (key: string | null, rawVal: unknown) => {
    if (!key) return
    const valRec = asRecord(rawVal)
    if (!valRec) return
    const inner = asRecord(valRec.value) ?? valRec
    const type = asString(inner.type)?.trim().toUpperCase()
    if (!type) return
    map.set(key, {
      type,
      data: asRecord(inner.data),
    })
  }

  if (Array.isArray(rawEntityMap)) {
    for (const rawEntry of rawEntityMap) {
      const entry = asRecord(rawEntry)
      if (!entry) continue
      register(asIdString(entry.key), entry.value ?? entry)
    }
  } else {
    const obj = asRecord(rawEntityMap)
    if (obj) {
      for (const [key, value] of Object.entries(obj)) {
        register(key, value)
      }
    }
  }

  return map
}

type DraftJsInlineStyle = "bold" | "italic" | "strikethrough" | "code" | "underline"

function normalizeDraftJsStyle(raw: unknown): DraftJsInlineStyle | null {
  const value = asString(raw)?.trim().toLowerCase()
  if (!value) return null
  if (value === "bold") return "bold"
  if (value === "italic") return "italic"
  if (value === "strikethrough") return "strikethrough"
  if (value === "code") return "code"
  if (value === "underline") return "underline"
  return null
}

function renderDraftJsInlineText(
  text: string,
  styleRangesRaw: unknown,
  entityRangesRaw: unknown,
  blockData: UnknownRecord | null,
  entityMap: Map<string, DraftJsEntity>,
): string {
  if (!text) return ""
  const chars = Array.from(text)
  const len = chars.length

  const styleRanges: Array<{ start: number; end: number; style: DraftJsInlineStyle }> = []
  for (const rawRange of asArray(styleRangesRaw)) {
    const rec = asRecord(rawRange)
    if (!rec) continue
    const style = normalizeDraftJsStyle(rec.style)
    const offset = asNumber(rec.offset)
    const length = asNumber(rec.length)
    if (!style || offset === null || length === null || length <= 0) continue
    const start = Math.max(0, Math.min(len, Math.trunc(offset)))
    const end = Math.max(start, Math.min(len, Math.trunc(offset + length)))
    if (end > start) {
      styleRanges.push({ start, end, style })
    }
  }

  const rawLinkSpans: Array<{ start: number; end: number; href: string }> = []
  for (const rawRange of asArray(entityRangesRaw)) {
    const rec = asRecord(rawRange)
    if (!rec) continue
    const key = asIdString(rec.key)
    const offset = asNumber(rec.offset)
    const length = asNumber(rec.length)
    if (!key || offset === null || length === null || length <= 0) continue
    const entity = entityMap.get(key)
    if (!entity || entity.type !== "LINK") continue
    const href = sanitizeHttpUrl(asString(entity.data?.url) ?? asString(entity.data?.href))
    if (!href) continue
    const start = Math.max(0, Math.min(len, Math.trunc(offset)))
    const end = Math.max(start, Math.min(len, Math.trunc(offset + length)))
    if (end > start) {
      rawLinkSpans.push({ start, end, href })
    }
  }

  // Optional fallback for x-web block.data.urls when not already covered by an inline LINK entity.
  for (const rawUrlItem of asArray(blockData?.urls)) {
    const rec = asRecord(rawUrlItem)
    if (!rec) continue
    const href = sanitizeHttpUrl(
      asString(rec.expanded_url) ?? asString(rec.expandedUrl) ?? asString(rec.url),
    )
    if (!href) continue
    const fromIdx = asNumber(rec.fromIndex ?? rec.from_index ?? rec.offset)
    const toIdx =
      asNumber(rec.toIndex ?? rec.to_index) ??
      (fromIdx !== null && asNumber(rec.length) !== null ? fromIdx + asNumber(rec.length)! : null)
    if (fromIdx === null || toIdx === null || toIdx <= fromIdx) continue
    const start = Math.max(0, Math.min(len, Math.trunc(fromIdx)))
    const end = Math.max(start, Math.min(len, Math.trunc(toIdx)))
    if (end <= start) continue
    const overlapsExisting = rawLinkSpans.some((span) => start < span.end && end > span.start)
    if (!overlapsExisting) {
      rawLinkSpans.push({ start, end, href })
    }
  }

  rawLinkSpans.sort((a, b) => a.start - b.start || a.end - b.end)
  const linkSpans: Array<{ start: number; end: number; href: string }> = []
  let linkCursor = 0
  for (const span of rawLinkSpans) {
    const start = Math.max(linkCursor, span.start)
    if (span.end <= start) continue
    linkSpans.push({ start, end: span.end, href: span.href })
    linkCursor = span.end
  }

  const renderStyledSlice = (sliceStart: number, sliceEnd: number): string => {
    if (sliceEnd <= sliceStart) return ""
    const intersecting = styleRanges.filter((r) => r.start < sliceEnd && r.end > sliceStart)
    if (intersecting.length === 0) {
      return escapeHtml(chars.slice(sliceStart, sliceEnd).join("")).replaceAll("\n", "<br />")
    }

    const boundarySet = new Set<number>([sliceStart, sliceEnd])
    for (const r of intersecting) {
      boundarySet.add(Math.max(sliceStart, r.start))
      boundarySet.add(Math.min(sliceEnd, r.end))
    }
    const boundaries = Array.from(boundarySet).sort((a, b) => a - b)

    let out = ""
    for (let i = 0; i < boundaries.length - 1; i++) {
      const a = boundaries[i]!
      const b = boundaries[i + 1]!
      if (b <= a) continue
      let segment = escapeHtml(chars.slice(a, b).join("")).replaceAll("\n", "<br />")
      let hasCode = false
      let hasUnderline = false
      let hasStrikethrough = false
      let hasItalic = false
      let hasBold = false
      for (const r of intersecting) {
        if (r.start <= a && r.end >= b) {
          switch (r.style) {
            case "code": {
              hasCode = true
              break
            }
            case "underline": {
              hasUnderline = true
              break
            }
            case "strikethrough": {
              hasStrikethrough = true
              break
            }
            case "italic": {
              hasItalic = true
              break
            }
            case "bold": {
              hasBold = true
              break
            }
          }
        }
      }
      if (hasCode) segment = `<code>${segment}</code>`
      if (hasUnderline) segment = `<u>${segment}</u>`
      if (hasStrikethrough) segment = `<del>${segment}</del>`
      if (hasItalic) segment = `<em>${segment}</em>`
      if (hasBold) segment = `<strong>${segment}</strong>`
      out += segment
    }
    return out
  }

  let html = ""
  let cursor = 0
  for (const span of linkSpans) {
    if (span.start > cursor) {
      html += renderStyledSlice(cursor, span.start)
    }
    html += `<a href="${escapeHtml(span.href)}" target="_blank" rel="noopener noreferrer">${renderStyledSlice(span.start, span.end)}</a>`
    cursor = span.end
  }
  if (cursor < len) {
    html += renderStyledSlice(cursor, len)
  }
  return html
}

function renderSafeMarkdownEmphasis(text: string): string {
  const emphasisPattern = /\*\*([^*]+)\*\*|__([^_]+)__|~~([^~]+)~~|\*([^\s*](?:[^*]*[^\s*])?)\*/g
  let out = ""
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = emphasisPattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out += escapeHtml(text.slice(lastIndex, match.index))
    }
    if (match[1] !== undefined) {
      out += `<strong>${escapeHtml(match[1])}</strong>`
    } else if (match[2] !== undefined) {
      out += `<strong>${escapeHtml(match[2])}</strong>`
    } else if (match[3] !== undefined) {
      out += `<del>${escapeHtml(match[3])}</del>`
    } else if (match[4] !== undefined) {
      out += `<em>${escapeHtml(match[4])}</em>`
    }
    lastIndex = emphasisPattern.lastIndex
  }

  if (lastIndex < text.length) {
    out += escapeHtml(text.slice(lastIndex))
  }
  return out
}

function renderSafeMarkdownNonCodeSegment(segment: string): string {
  let out = ""
  let i = 0
  let plainStart = 0

  while (i < segment.length) {
    if (segment[i] !== "[") {
      i += 1
      continue
    }
    const closeBracket = segment.indexOf("]", i + 1)
    if (closeBracket === -1 || segment[closeBracket + 1] !== "(") {
      i += 1
      continue
    }

    let depth = 1
    let j = closeBracket + 2
    let hasWhitespace = false
    while (j < segment.length && depth > 0) {
      const ch = segment[j]!
      if (/\s/.test(ch)) {
        hasWhitespace = true
        break
      }
      if (ch === "(") depth += 1
      else if (ch === ")") depth -= 1
      j += 1
    }
    if (hasWhitespace || depth !== 0) {
      i += 1
      continue
    }

    if (i > plainStart) {
      out += renderSafeMarkdownEmphasis(segment.slice(plainStart, i))
    }
    const label = segment.slice(i + 1, closeBracket)
    const rawUrl = segment.slice(closeBracket + 2, j - 1)
    const safeUrl = sanitizeHttpUrl(rawUrl)
    if (safeUrl) {
      out += `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${renderSafeMarkdownEmphasis(label)}</a>`
    } else {
      out += renderSafeMarkdownEmphasis(label)
    }
    i = j
    plainStart = j
  }

  if (plainStart < segment.length) {
    out += renderSafeMarkdownEmphasis(segment.slice(plainStart))
  }
  return out
}

function renderSafeMarkdownInline(line: string): string {
  if (!line) return ""
  const codePattern = /`([^`]+)`/g
  let out = ""
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = codePattern.exec(line)) !== null) {
    if (match.index > lastIndex) {
      out += renderSafeMarkdownNonCodeSegment(line.slice(lastIndex, match.index))
    }
    out += `<code>${escapeHtml(match[1] ?? "")}</code>`
    lastIndex = codePattern.lastIndex
  }

  if (lastIndex < line.length) {
    out += renderSafeMarkdownNonCodeSegment(line.slice(lastIndex))
  }
  return out
}

function renderSafeMarkdownBlockToHtml(markdown: string): string {
  const normalized = markdown.replaceAll("\r\n", "\n").replaceAll("\r", "\n")
  if (!normalized.trim()) return ""

  const lines = normalized.split("\n")
  const out: string[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()

    if (!trimmed) {
      i += 1
      continue
    }

    // Fenced code blocks (```lang or ~~~lang)
    const fenceMatch = /^\s*(?:(`{3,})([^`]*)|(~{3,})([^~]*))$/.exec(line)
    if (fenceMatch) {
      const fenceSeq = fenceMatch[1] ?? fenceMatch[3] ?? "```"
      const fenceInfo = fenceMatch[2] ?? fenceMatch[4] ?? ""
      const fenceChar = fenceSeq[0]!
      const fenceLen = fenceSeq.length
      const rawLang = fenceInfo.trim().split(/\s+/)[0] ?? ""
      const safeLang = /^[\w+-]+$/.test(rawLang) ? rawLang.toLowerCase() : ""
      const closePattern = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`)
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !closePattern.test(lines[i]!)) {
        codeLines.push(lines[i]!)
        i += 1
      }
      if (i < lines.length) i += 1 // consume closing fence
      const langAttr = safeLang ? ` class="language-${escapeHtml(safeLang)}"` : ""
      out.push(`<pre><code${langAttr}>${escapeHtml(codeLines.join("\n"))}</code></pre>`)
      continue
    }

    // Horizontal rule
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push('<hr class="x-article-divider" />')
      i += 1
      continue
    }

    // ATX headings (# .. ######)
    const headingMatch = /^\s*(#{1,6})\s+(\S.*)$/.exec(line)
    if (headingMatch?.[1] && headingMatch[2]) {
      const level = headingMatch[1].length
      const headingText = headingMatch[2].replace(/\s+#*$/, "").trim()
      if (headingText) {
        out.push(`<h${level}>${renderSafeMarkdownInline(headingText)}</h${level}>`)
      }
      i += 1
      continue
    }

    // Blockquote lines
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ""))
        i += 1
      }
      const inner = quoteLines.map((qLine) => renderSafeMarkdownInline(qLine)).join("<br />")
      if (inner.trim()) {
        out.push(`<blockquote><p>${inner}</p></blockquote>`)
      }
      continue
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        const itemText = lines[i]!.replace(/^\s*[-*+]\s+/, "")
        items.push(`<li>${renderSafeMarkdownInline(itemText)}</li>`)
        i += 1
      }
      out.push(`<ul>${items.join("")}</ul>`)
      continue
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i]!)) {
        const itemText = lines[i]!.replace(/^\s*\d+[.)]\s+/, "")
        items.push(`<li>${renderSafeMarkdownInline(itemText)}</li>`)
        i += 1
      }
      out.push(`<ol>${items.join("")}</ol>`)
      continue
    }

    // Paragraph lines until blank line or next block construct
    const paraLines: string[] = []
    while (
      i < lines.length &&
      lines[i]!.trim() !== "" &&
      !/^\s*(?:`{3,}|~{3,})/.test(lines[i]!) &&
      !/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i]!) &&
      !/^\s*#{1,6}\s+/.test(lines[i]!) &&
      !/^\s*>\s?/.test(lines[i]!) &&
      !/^\s*[-*+]\s+/.test(lines[i]!) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!)
      i += 1
    }
    if (paraLines.length > 0) {
      out.push(`<p>${paraLines.map((pLine) => renderSafeMarkdownInline(pLine)).join("<br />")}</p>`)
    }
  }

  return out.join("")
}

function renderImageDimensionAttrs(width?: number | null, height?: number | null): string {
  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return ""
  }
  const w = Math.trunc(width)
  const h = Math.trunc(height)
  if (w <= 0 || h <= 0) return ""
  return ` width="${w}" height="${h}"`
}

function renderArticleMediaFigureHtml(items: XMediaItem[], caption?: string): string {
  const mediaParts: string[] = []
  for (const item of items) {
    const safeUrl = sanitizeHttpUrl(item.url)
    if (!safeUrl) continue
    if (item.type === "video") {
      const safePoster = sanitizeHttpUrl(item.preview_image_url)
      const posterAttr = safePoster ? ` poster="${escapeHtml(safePoster)}"` : ""
      const sourceType = safeUrl.toLowerCase().includes(".m3u8")
        ? "application/x-mpegURL"
        : "video/mp4"
      mediaParts.push(
        `<video controls playsinline${posterAttr}><source src="${escapeHtml(safeUrl)}" type="${sourceType}" /></video>`,
      )
    } else {
      const altAttr = escapeHtml(item.altText ?? caption ?? "")
      const dimAttrs = renderImageDimensionAttrs(item.width, item.height)
      mediaParts.push(
        `<img src="${escapeHtml(safeUrl)}"${dimAttrs} loading="lazy" alt="${altAttr}" />`,
      )
    }
  }
  if (mediaParts.length === 0) return ""
  const captionHtml = caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : ""
  return `<figure class="x-article-media">${mediaParts.join("")}${captionHtml}</figure>`
}

function renderDraftJsAtomicEntity(
  entity: DraftJsEntity,
  mediaById: Map<string, XMediaItem>,
): { html: string; plainText: string } {
  const { type, data } = entity

  if (type === "MEDIA" || type === "IMAGE") {
    const items: XMediaItem[] = []
    const seenUrls = new Set<string>()
    const rawMediaItems = asArray(data?.media_items ?? data?.mediaItems)
    for (const rawItem of rawMediaItems) {
      const rec = asRecord(rawItem)
      const mediaId = asIdString(rec?.media_id ?? rec?.mediaId ?? rec?.id)
      if (!mediaId) continue
      const found = mediaById.get(mediaId)
      if (found && !seenUrls.has(found.url)) {
        seenUrls.add(found.url)
        items.push(found)
      }
    }

    if (items.length === 0) {
      const singleId = asIdString(data?.media_id ?? data?.mediaId)
      const found = singleId ? mediaById.get(singleId) : undefined
      if (found) {
        items.push(found)
      } else {
        const directUrl = sanitizeHttpUrl(asString(data?.url) ?? asString(data?.src))
        if (directUrl) {
          items.push({
            type: "photo",
            url: directUrl,
            mediaKind: "photo",
            altText: asString(data?.alt)?.trim() || undefined,
          })
        }
      }
    }

    const caption = asString(data?.caption)?.trim() || undefined
    return {
      html: renderArticleMediaFigureHtml(items, caption),
      plainText: caption ?? "",
    }
  }

  if (type === "MARKDOWN") {
    const markdown = asString(data?.markdown) ?? ""
    return {
      html: renderSafeMarkdownBlockToHtml(markdown),
      plainText: markdown.trim(),
    }
  }

  if (type === "TWEET") {
    const tweetId = asIdString(data?.tweet_id ?? data?.tweetId ?? data?.id)
    if (!tweetId || !/^\d{1,32}$/.test(tweetId)) return { html: "", plainText: "" }
    const tweetUrl = `https://x.com/i/web/status/${tweetId}`
    return {
      html: `<aside class="x-article-tweet-embed" data-x-embed-tweet-id="${escapeHtml(tweetId)}"><a href="${escapeHtml(tweetUrl)}" target="_blank" rel="noopener noreferrer">查看引用推文 (x.com/i/web/status/${escapeHtml(tweetId)})</a></aside>`,
      plainText: tweetUrl,
    }
  }

  if (type === "LINK") {
    const safeUrl = sanitizeHttpUrl(asString(data?.url) ?? asString(data?.href))
    if (!safeUrl) return { html: "", plainText: "" }
    const title = asString(data?.title)?.trim()
    const caption = asString(data?.caption ?? data?.description)?.trim()
    const label = title || safeUrl
    const captionHtml = caption && caption !== label ? `<p>${escapeHtml(caption)}</p>` : ""
    return {
      html: `<aside class="x-link-card" data-x-card-url="${escapeHtml(safeUrl)}"><a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>${captionHtml}</aside>`,
      plainText: title ? `${title} ${safeUrl}` : safeUrl,
    }
  }

  if (type === "DIVIDER" || type === "HORIZONTAL_RULE" || type === "HR") {
    return {
      html: '<hr class="x-article-divider" />',
      plainText: "",
    }
  }

  return { html: "", plainText: "" }
}

function renderDraftJsContentState(
  contentState: unknown,
  mediaEntities?: unknown,
): { html: string; plainText: string } {
  const state = asRecord(contentState)
  if (!state) return { html: "", plainText: "" }

  const blocks = asArray(state.blocks)
  if (blocks.length === 0) return { html: "", plainText: "" }

  const entityMap = parseDraftJsEntityMap(state)
  const mediaById =
    mediaEntities instanceof Map
      ? mediaEntities
      : extractArticleMediaEntities(mediaEntities).mediaById

  const htmlParts: string[] = []
  const textParts: string[] = []

  let openListTag: "ul" | "ol" | null = null
  let listItems: string[] = []
  let codeLines: string[] = []

  const flushList = () => {
    if (!openListTag || listItems.length === 0) {
      openListTag = null
      listItems = []
      return
    }
    htmlParts.push(`<${openListTag}>${listItems.join("")}</${openListTag}>`)
    openListTag = null
    listItems = []
  }

  const flushCodeBlock = () => {
    if (codeLines.length === 0) return
    htmlParts.push(`<pre><code>${escapeHtml(codeLines.join("\n"))}</code></pre>`)
    codeLines = []
  }

  for (const rawBlock of blocks) {
    const block = asRecord(rawBlock)
    if (!block) continue

    const type = (asString(block.type) ?? "unstyled").trim().toLowerCase()
    const text = asString(block.text) ?? ""
    const blockData = asRecord(block.data)
    const styleRanges = block.inline_style_ranges ?? block.inlineStyleRanges
    const entityRanges = block.entity_ranges ?? block.entityRanges

    if (type === "unordered-list-item" || type === "ordered-list-item") {
      flushCodeBlock()
      const desiredTag = type === "unordered-list-item" ? "ul" : "ol"
      if (openListTag && openListTag !== desiredTag) {
        flushList()
      }
      openListTag = desiredTag
      const inline = renderDraftJsInlineText(text, styleRanges, entityRanges, blockData, entityMap)
      listItems.push(`<li>${inline}</li>`)
      if (text.trim()) textParts.push(text.trim())
      continue
    }

    if (type === "code-block") {
      flushList()
      codeLines.push(text)
      if (text.trim()) textParts.push(text)
      continue
    }

    flushList()
    flushCodeBlock()

    if (type === "atomic") {
      const seenKeys = new Set<string>()
      for (const rawRange of asArray(entityRanges)) {
        const key = asIdString(asRecord(rawRange)?.key)
        if (!key || seenKeys.has(key)) continue
        seenKeys.add(key)
        const entity = entityMap.get(key)
        if (!entity) continue
        const rendered = renderDraftJsAtomicEntity(entity, mediaById)
        if (rendered.html) htmlParts.push(rendered.html)
        if (rendered.plainText) textParts.push(rendered.plainText)
      }
      continue
    }

    if (!text.trim()) continue

    const inline = renderDraftJsInlineText(text, styleRanges, entityRanges, blockData, entityMap)
    textParts.push(text.trim())

    switch (type) {
      case "header-one": {
        htmlParts.push(`<h1>${inline}</h1>`)
        break
      }
      case "header-two": {
        htmlParts.push(`<h2>${inline}</h2>`)
        break
      }
      case "header-three": {
        htmlParts.push(`<h3>${inline}</h3>`)
        break
      }
      case "header-four": {
        htmlParts.push(`<h4>${inline}</h4>`)
        break
      }
      case "header-five": {
        htmlParts.push(`<h5>${inline}</h5>`)
        break
      }
      case "header-six": {
        htmlParts.push(`<h6>${inline}</h6>`)
        break
      }
      case "blockquote": {
        htmlParts.push(`<blockquote><p>${inline}</p></blockquote>`)
        break
      }
      default: {
        htmlParts.push(`<p>${inline}</p>`)
        break
      }
    }
  }

  flushList()
  flushCodeBlock()

  return {
    html: htmlParts.join(""),
    plainText: textParts.join("\n\n").trim(),
  }
}

export function renderDraftJsContentStateToHtml(
  contentState: unknown,
  mediaEntities?: unknown,
): string {
  return renderDraftJsContentState(contentState, mediaEntities).html
}

function renderPlainTextParagraphsHtml(rawText: string): string {
  const normalized = rawText.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim()
  if (!normalized) return ""
  return normalized
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph) => {
      const inner = paragraph
        .split("\n")
        .map((line) => escapeHtml(line))
        .join("<br />")
      return `<p>${inner}</p>`
    })
    .join("")
}

export function extractArticleFromTweet(rawTarget: unknown): XArticleData | null {
  const target = asRecord(rawTarget)
  if (!target) return null

  const articleContainer = asRecord(target.article)
  const rawResult =
    asRecord(asRecord(articleContainer?.article_results)?.result) ??
    asRecord(asRecord(target.article_results)?.result) ??
    asRecord(articleContainer?.result)
  if (!rawResult) return null

  const rawTypename = asString(rawResult.__typename)
  if (rawTypename === "ArticleUnavailable" || rawTypename === "ArticleTombstone") return null

  const entity = asRecord(rawResult.articleEntity) ?? rawResult
  const id = asIdString(entity.rest_id ?? rawResult.rest_id ?? entity.id) ?? ""
  const title = (asString(entity.title) ?? "").trim()
  const previewText = (asString(entity.preview_text) ?? "").trim()
  let plainText = (asString(entity.plain_text) ?? "").trim()

  const coverMediaInfo =
    asRecord(asRecord(entity.cover_media_results)?.result)?.media_info ??
    asRecord(entity.cover_media)?.media_info ??
    asRecord(entity.cover_media_results)?.result
  const coverImage = parseArticleMediaInfo(coverMediaInfo)

  const rawMediaEntities = entity.media_entities ?? entity.mediaEntities
  const { media, mediaById } = extractArticleMediaEntities(rawMediaEntities)

  const contentState = entity.content_state ?? entity.contentState
  const renderedState = renderDraftJsContentState(contentState, mediaById)

  let contentHtml = ""
  let hasFullContent = false

  if (renderedState.html) {
    contentHtml = renderedState.html
    hasFullContent = true
    if (!plainText && renderedState.plainText) {
      plainText = renderedState.plainText
    }
  } else if (plainText) {
    contentHtml = renderPlainTextParagraphsHtml(plainText)
    hasFullContent = Boolean(contentHtml)
  }

  if (!id && !title && !previewText && !plainText && !contentHtml && !coverImage) {
    return null
  }

  const metadata = asRecord(entity.metadata)
  const publishedAt =
    parseXTweetTimestamp(metadata?.first_published_at_secs) ||
    parseXTweetTimestamp(metadata?.created_at_secs) ||
    parseXTweetTimestamp(metadata?.modified_at_secs) ||
    0

  const url = id ? `https://x.com/i/article/${encodeURIComponent(id)}` : ""

  return {
    id,
    url,
    title,
    previewText,
    plainText,
    contentHtml,
    hasFullContent,
    coverImage,
    media,
    publishedAt,
  }
}

function renderArticleSectionHtml(article: XArticleData, fallbackUrl?: string | null): string {
  const parts: string[] = []
  const coverUrl = sanitizeHttpUrl(article.coverImage?.url)
  if (coverUrl) {
    const dimAttrs = renderImageDimensionAttrs(
      article.coverImage?.width,
      article.coverImage?.height,
    )
    parts.push(
      `<figure class="x-article-cover"><img src="${escapeHtml(coverUrl)}"${dimAttrs} loading="lazy" alt="${escapeHtml(article.coverImage?.altText ?? article.title ?? "")}" /></figure>`,
    )
  }
  if (article.title) {
    parts.push(`<h1 class="x-article-title">${escapeHtml(article.title)}</h1>`)
  }

  const safeArticleUrl = sanitizeHttpUrl(article.url) ?? sanitizeHttpUrl(fallbackUrl)
  if (article.hasFullContent && article.contentHtml) {
    parts.push(`<div class="x-article-body">${article.contentHtml}</div>`)
  } else {
    const previewParts: string[] = []
    if (article.previewText) {
      previewParts.push(renderPlainTextParagraphsHtml(article.previewText))
    }
    if (safeArticleUrl) {
      previewParts.push(
        `<p class="x-article-source-link"><a href="${escapeHtml(safeArticleUrl)}" target="_blank" rel="noopener noreferrer">在 X 查看完整文章</a></p>`,
      )
    }
    if (previewParts.length > 0) {
      parts.push(`<div class="x-article-preview">${previewParts.join("")}</div>`)
    }
  }

  const stateAttr = article.hasFullContent ? "full" : "preview"
  const idAttr = article.id ? ` data-x-article-id="${escapeHtml(article.id)}"` : ""
  return `<section class="x-article"${idAttr} data-x-article-state="${stateAttr}">${parts.join("")}</section>`
}

function renderQuoteArticleCoverHtml(article: XArticleData): string {
  const coverUrl = sanitizeHttpUrl(article.coverImage?.url)
  if (!coverUrl) return ""
  const dimAttrs = renderImageDimensionAttrs(article.coverImage?.width, article.coverImage?.height)
  return `<figure class="x-quote-article-cover"><img src="${escapeHtml(coverUrl)}"${dimAttrs} loading="lazy" alt="${escapeHtml(article.coverImage?.altText ?? article.title ?? "")}" /></figure>`
}

function renderQuoteArticlePreviewHtml(article: XArticleData, fallbackUrl?: string | null): string {
  const parts: string[] = []
  const cover = renderQuoteArticleCoverHtml(article)
  if (cover) parts.push(cover)
  const safeUrl = sanitizeHttpUrl(article.url) ?? sanitizeHttpUrl(fallbackUrl)
  if (article.title) {
    parts.push(
      safeUrl
        ? `<div class="x-quote-article-title"><a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer"><strong>${escapeHtml(article.title)}</strong></a></div>`
        : `<div class="x-quote-article-title"><strong>${escapeHtml(article.title)}</strong></div>`,
    )
  }
  const excerpt = article.previewText || buildDescription(article.plainText)
  if (excerpt) {
    parts.push(`<p class="x-quote-article-preview">${escapeHtml(excerpt)}</p>`)
  }
  if (parts.length === 0) return ""
  const idAttr = article.id ? ` data-x-quote-article-id="${escapeHtml(article.id)}"` : ""
  return `<div class="x-quote-article"${idAttr} data-x-quote-article-state="preview">${parts.join("")}</div>`
}

function buildTitleFromTweet(tweet: XNormalizedTweet): string {
  const articleTitle = tweet.article?.title?.replaceAll(/\s+/g, " ").trim()
  if (articleTitle) {
    return articleTitle.length <= 200 ? articleTitle : `${articleTitle.slice(0, 199).trimEnd()}…`
  }
  const firstLine = tweet.text
    .split("\n")
    .map((line) => line.replaceAll(/\s+/g, " ").trim())
    .find(Boolean)
  if (firstLine) {
    return firstLine.length <= 120 ? firstLine : `${firstLine.slice(0, 119).trimEnd()}…`
  }
  if (tweet.quotedTweet) {
    return `Quoted @${tweet.quotedTweet.author.handle}`
  }
  if (tweet.media.length > 0) {
    return `Post by @${tweet.author.handle}`
  }
  return `@${tweet.author.handle}`
}

function renderTweetMediaHtml(media: XMediaItem[]): string {
  if (media.length === 0) return ""
  const parts: string[] = []
  for (const item of media) {
    const safeUrl = sanitizeHttpUrl(item.url)
    if (!safeUrl) continue
    if (item.type === "video") {
      const safePoster = sanitizeHttpUrl(item.preview_image_url)
      const posterAttr = safePoster ? ` poster="${escapeHtml(safePoster)}"` : ""
      const sourceType = safeUrl.toLowerCase().includes(".m3u8")
        ? "application/x-mpegURL"
        : "video/mp4"
      parts.push(
        `<video controls playsinline${posterAttr}><source src="${escapeHtml(safeUrl)}" type="${sourceType}" /></video>`,
      )
    } else {
      const altAttr = escapeHtml(item.altText ?? "")
      const dimAttrs = renderImageDimensionAttrs(item.width, item.height)
      parts.push(`<img src="${escapeHtml(safeUrl)}"${dimAttrs} loading="lazy" alt="${altAttr}" />`)
    }
  }
  if (parts.length === 0) return ""
  return `<figure class="x-tweet-media">${parts.join("")}</figure>`
}

function renderQuoteTweetHtml(quote: XQuotedTweet): string {
  const header = `<header class="x-quote-header"><strong>${escapeHtml(quote.author.name)}</strong> <a href="${escapeHtml(quote.url)}" target="_blank" rel="noopener noreferrer">@${escapeHtml(quote.author.handle)}</a></header>`
  const body = quote.html ? `<div class="x-quote-body">${quote.html}</div>` : ""
  const quoteArticle = quote.article ? renderQuoteArticlePreviewHtml(quote.article, quote.url) : ""
  const nonCoverMedia = quote.article?.coverImage
    ? quote.media.filter((item) => item.url !== quote.article!.coverImage!.url)
    : quote.media
  const media = renderTweetMediaHtml(nonCoverMedia)
  return `<blockquote class="x-quote-tweet" data-x-quote-id="${escapeHtml(quote.id)}">${header}${body}${quoteArticle}${media}</blockquote>`
}

function renderLinkCardHtml(card: XLinkCard): string {
  const safeUrl = sanitizeHttpUrl(card.url)
  const titleHtml = card.title ? `<strong>${escapeHtml(card.title)}</strong>` : ""
  const heading = safeUrl
    ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${titleHtml || escapeHtml(card.domain || safeUrl)}</a>`
    : titleHtml
  const domainHtml = card.domain
    ? `<div class="x-link-card-domain">${escapeHtml(card.domain)}</div>`
    : ""
  const descHtml = card.description ? `<p>${escapeHtml(card.description)}</p>` : ""
  const dataAttr = safeUrl ? ` data-x-card-url="${escapeHtml(safeUrl)}"` : ""
  return `<aside class="x-link-card"${dataAttr}>${domainHtml}${heading}${descHtml}</aside>`
}

function renderSingleTweetInnerHtml(tweet: XNormalizedTweet): string {
  const segments: string[] = []
  if (tweet.html) {
    segments.push(`<div class="x-tweet-body">${tweet.html}</div>`)
  }
  if (tweet.article) {
    segments.push(renderArticleSectionHtml(tweet.article, tweet.url))
  }
  const nonCoverMedia = tweet.article?.coverImage
    ? tweet.media.filter((item) => item.url !== tweet.article!.coverImage!.url)
    : tweet.media
  const mediaHtml = renderTweetMediaHtml(nonCoverMedia)
  if (mediaHtml) {
    segments.push(mediaHtml)
  }
  if (tweet.quotedTweet) {
    segments.push(renderQuoteTweetHtml(tweet.quotedTweet))
  }
  if (tweet.card && (tweet.card.title || tweet.card.url)) {
    segments.push(renderLinkCardHtml(tweet.card))
  }
  return segments.join("")
}

function parseQuotedTweet(raw: unknown, depth: number): XQuotedTweet | null {
  if (depth >= 1) return null
  const tweet = normalizeTweetResult(raw, depth + 1)
  if (!tweet) return null
  return {
    id: tweet.id,
    url: tweet.url,
    author: tweet.author,
    text: tweet.text,
    html: tweet.html,
    publishedAt: tweet.publishedAt,
    media: tweet.media,
    card: tweet.card,
    ...(tweet.article ? { article: tweet.article } : {}),
  }
}

export function normalizeTweetResult(raw: unknown, depth = 0): XNormalizedTweet | null {
  const outer = unwrapTweetResult(raw)
  if (!outer) return null

  const outerLegacy = asRecord(outer.legacy)
  const outerDetails = asRecord(outer.details)
  const outerAuthor = parseUserProfile(asRecord(outer.core)?.user_results)

  // Handle native Retweets (both legacy `retweeted_status_result` and x-web `retweeted_status_results`).
  const retweetedRaw =
    asRecord(outerLegacy?.retweeted_status_result)?.result ??
    asRecord(outerLegacy?.retweeted_status_results)?.result ??
    asRecord(outer.retweeted_status_results)?.result
  let target = outer
  let retweetedBy: XUserProfile | null = null
  let retweetedTweetId: string | null = null

  if (retweetedRaw && depth === 0) {
    const inner = unwrapTweetResult(retweetedRaw)
    if (inner) {
      target = inner
      retweetedBy = outerAuthor
      retweetedTweetId = asString(inner.rest_id) ?? asString(asRecord(inner.legacy)?.id_str) ?? null
    }
  }

  const legacy = asRecord(target.legacy)
  const details = asRecord(target.details)
  const counts = asRecord(target.counts)
  const id = asString(target.rest_id) ?? asString(legacy?.id_str)
  if (!id) return null

  const author = parseUserProfile(asRecord(target.core)?.user_results) ??
    outerAuthor ?? {
      id: asString(legacy?.user_id_str) ?? "unknown",
      handle: "unknown",
      name: "Unknown",
      avatarUrl: null,
    }

  const noteTweetResult = asRecord(asRecord(target.note_tweet)?.note_tweet_results)?.result
  const noteTweetRecord = asRecord(noteTweetResult)
  const noteTweetText = asString(noteTweetRecord?.text)
  const isLongTweet = Boolean(noteTweetText && noteTweetText.trim().length > 0)

  const rawFullText = asString(details?.full_text) ?? asString(legacy?.full_text) ?? ""
  const legacyFullText = decodeLegacyTweetEntities(rawFullText)
  let workingText = isLongTweet ? noteTweetText! : legacyFullText

  const article = extractArticleFromTweet(target)
  const { media: extractedMedia, mediaShortUrls } = extractMediaFromTweet(
    target,
    legacy,
    rawFullText,
    workingText,
  )
  const media =
    extractedMedia.length === 0 && article?.coverImage ? [article.coverImage] : extractedMedia

  const quotedRaw =
    asRecord(target.quoted_tweet_results)?.result ?? asRecord(target.quoted_status_result)?.result
  const quotedTweet = quotedRaw ? parseQuotedTweet(quotedRaw, depth) : null
  const quotePermalinkUrl =
    asString(asRecord(target.quoted_status_permalink)?.url) ??
    asString(asRecord(legacy?.quoted_status_permalink)?.url)

  const {
    urls: allUrls,
    hashtags,
    mentions,
  } = extractEntities(target, details, noteTweetRecord, legacy)

  const urlsToStrip = new Set<string>(mediaShortUrls)
  if (quotePermalinkUrl) urlsToStrip.add(quotePermalinkUrl)

  const visibleLinks: XLinkEntity[] = []
  for (const link of allUrls) {
    if (urlsToStrip.has(link.url)) continue
    if (
      quotedTweet &&
      new RegExp(`/status/${escapeRegExp(quotedTweet.id)}(?:[/?#]|$)`, "i").test(link.expandedUrl)
    ) {
      urlsToStrip.add(link.url)
      continue
    }
    if (article && (isXArticleUrl(link.expandedUrl) || isXArticleUrl(link.url))) {
      urlsToStrip.add(link.url)
      continue
    }
    visibleLinks.push(link)
  }

  for (const stripUrl of urlsToStrip) {
    workingText = workingText.split(stripUrl).join("")
  }
  if (article) {
    workingText = stripBareArticleUrlsFromText(workingText)
  } else {
    workingText = workingText.replaceAll(/[ \t]+\n/g, "\n").trim()
  }

  // Only apply note_tweet richText ranges when we didn't strip leading/interior text offsets.
  const richTextRanges =
    isLongTweet && urlsToStrip.size === 0 && !article ? extractRichTextRanges(noteTweetRecord) : []

  const html = renderTweetBodyHtml(workingText, visibleLinks, richTextRanges)
  const plainText = buildPlainText(workingText, visibleLinks)
  const rawCard = extractCard(target.card)
  const card = article && rawCard && isXArticleUrl(rawCard.url) ? null : rawCard
  const publishedAt =
    parseXTweetTimestamp(details?.created_at_ms) ||
    parseXTweetTimestamp(legacy?.created_at) ||
    parseXTweetTimestamp(outerDetails?.created_at_ms) ||
    parseXTweetTimestamp(outerLegacy?.created_at) ||
    article?.publishedAt ||
    0

  const replyToResults = asRecord(target.reply_to_results)
  const replyToUserResults = asRecord(target.reply_to_user_results)
  const conversationId =
    asString(legacy?.conversation_id_str) ?? asString(target.conversation_id_str) ?? id
  const inReplyToStatusId =
    asString(legacy?.in_reply_to_status_id_str) ??
    asString(replyToResults?.rest_id) ??
    asString(asRecord(replyToResults?.result)?.rest_id) ??
    null
  const inReplyToUserId =
    asString(legacy?.in_reply_to_user_id_str) ??
    asString(replyToUserResults?.rest_id) ??
    asString(asRecord(replyToUserResults?.result)?.rest_id) ??
    null

  const metrics: XEngagementMetrics = {
    likeCount: asNumber(counts?.favorite_count) ?? asNumber(legacy?.favorite_count) ?? 0,
    retweetCount: asNumber(counts?.retweet_count) ?? asNumber(legacy?.retweet_count) ?? 0,
    replyCount: asNumber(counts?.reply_count) ?? asNumber(legacy?.reply_count) ?? 0,
    quoteCount: asNumber(counts?.quote_count) ?? asNumber(legacy?.quote_count) ?? 0,
    bookmarkCount:
      asNumber(counts?.bookmark_count) ?? asNumber(legacy?.bookmark_count) ?? undefined,
    viewCount:
      asNumber(asRecord(target.views)?.count) ??
      asNumber(asRecord(target.view_count)?.count) ??
      undefined,
  }

  const handleSegment = author.handle && author.handle !== "unknown" ? author.handle : "i"
  const url = `https://x.com/${handleSegment}/status/${id}`
  const articleSummary = article?.previewText || article?.plainText || article?.title || ""

  return {
    id,
    conversationId,
    inReplyToStatusId,
    inReplyToUserId,
    url,
    author,
    text: plainText,
    html,
    description: buildDescription(
      plainText || articleSummary,
      articleSummary ||
        quotedTweet?.text ||
        card?.title ||
        (media.length > 0 ? `Media from @${author.handle}` : ""),
    ),
    publishedAt,
    lang: asString(details?.lang) ?? asString(legacy?.lang) ?? null,
    isLongTweet,
    media,
    links: visibleLinks,
    hashtags,
    mentions,
    card,
    ...(article ? { article } : {}),
    quotedTweet,
    retweetedBy,
    retweetedTweetId,
    metrics,
  }
}

function mergeHydratedArticle(
  existing: XArticleData | null | undefined,
  hydrated: XArticleData,
): XArticleData {
  return {
    id: hydrated.id || existing?.id || "",
    url:
      hydrated.url ||
      existing?.url ||
      (hydrated.id ? `https://x.com/i/article/${encodeURIComponent(hydrated.id)}` : ""),
    title: hydrated.title || existing?.title || "",
    previewText: hydrated.previewText || existing?.previewText || "",
    plainText: hydrated.plainText || existing?.plainText || "",
    contentHtml: hydrated.contentHtml || existing?.contentHtml || "",
    hasFullContent: hydrated.hasFullContent || Boolean(existing?.hasFullContent),
    coverImage: hydrated.coverImage ?? existing?.coverImage ?? null,
    media: hydrated.media.length > 0 ? hydrated.media : (existing?.media ?? []),
    publishedAt: hydrated.publishedAt || existing?.publishedAt || 0,
  }
}

export function applyHydratedArticleToQuotedTweet(
  quote: XQuotedTweet,
  hydrated: XArticleData,
): XQuotedTweet {
  const article = mergeHydratedArticle(quote.article, hydrated)
  return {
    ...quote,
    text: stripBareArticleUrlsFromText(quote.text.replaceAll(X_ARTICLE_ANCHOR_PATTERN, "")),
    html: cleanQuoteBodyHtml(quote.html),
    media: quote.media.filter((item) => item.url !== article.coverImage?.url),
    article,
  }
}

export function applyHydratedArticleToTweet(
  tweet: XNormalizedTweet,
  hydrated: XArticleData,
): XNormalizedTweet {
  const mergedArticle = mergeHydratedArticle(tweet.article, hydrated)
  const visibleLinks = tweet.links.filter(
    (link) => !isXArticleUrl(link.expandedUrl) && !isXArticleUrl(link.url),
  )
  const strippedText = stripBareArticleUrlsFromText(tweet.text)
  const textChanged = strippedText !== tweet.text || visibleLinks.length !== tweet.links.length
  const html = textChanged ? renderTweetBodyHtml(strippedText, visibleLinks) : tweet.html
  const plainText = textChanged ? buildPlainText(strippedText, visibleLinks) : tweet.text

  const media =
    tweet.media.length === 0 && mergedArticle.coverImage ? [mergedArticle.coverImage] : tweet.media
  const card = tweet.card && isXArticleUrl(tweet.card.url) ? null : tweet.card
  const articleSummary =
    mergedArticle.previewText || mergedArticle.plainText || mergedArticle.title || ""

  return {
    ...tweet,
    text: plainText,
    html,
    description: buildDescription(plainText || articleSummary, articleSummary || tweet.description),
    media,
    links: visibleLinks,
    card,
    article: mergedArticle,
  }
}

export function parseArticleByTweetIdResponse(
  payload: unknown,
  fallbackTweetId?: string,
): XArticleTweetDetail | null {
  const data = asRecord(asRecord(payload)?.data)
  if (!data) return null

  const rawResult =
    asRecord(data.tweet_result_by_rest_id)?.result ?? asRecord(data.tweetResult)?.result
  const target = unwrapTweetResult(rawResult)
  if (!target) return null

  const article = extractArticleFromTweet(target)
  if (!article) return null

  const legacy = asRecord(target.legacy)
  const tweetId = asString(target.rest_id) ?? asString(legacy?.id_str) ?? fallbackTweetId ?? ""
  const author = parseUserProfile(asRecord(target.core)?.user_results)
  const tweet =
    normalizeTweetResult(rawResult) ??
    (tweetId ? normalizeTweetResult({ ...target, rest_id: tweetId }) : null)

  return {
    tweetId,
    article,
    author,
    tweet,
  }
}

function extractPreservedTweetCommentaryHtml(existingContent: string | null | undefined): string {
  if (!existingContent) return ""
  const articleSectionIdx = existingContent.search(
    /<section\s[^>]*class=(["'])[^"']*\bx-article\b/i,
  )
  const quoteIdx = existingContent.search(/<blockquote\s[^>]*class=(["'])[^"']*\bx-quote-tweet\b/i)
  let prefix = existingContent
  const cutIndices = [articleSectionIdx, quoteIdx].filter((idx) => idx >= 0)
  if (cutIndices.length > 0) {
    prefix = existingContent.slice(0, Math.min(...cutIndices))
  }

  const bodyMatch =
    /<div\s[^>]*class=(["'])[^"']*\bx-tweet-body\b[^"']*\1[^>]*>([\s\S]*?)<\/div>/i.exec(prefix)
  let inner = bodyMatch?.[2] ?? ""
  if (!inner && !/<article\b/i.test(prefix) && !/<section\b/i.test(prefix)) {
    inner = prefix
  }
  const cleaned = stripArticleLinksFromHtml(inner)
  return cleaned ? `<div class="x-tweet-body">${cleaned}</div>` : ""
}

function stripArticleLinksFromHtml(inner: string): string {
  inner = inner.replaceAll(X_ARTICLE_ANCHOR_PATTERN, "")
  // Remove any remaining bare X Article URLs.
  inner = inner.replaceAll(X_ARTICLE_URL_GLOBAL_PATTERN, "")
  // Clean empty paragraphs and dangling line breaks created by URL removal.
  inner = inner
    .replaceAll(/(?:<br\s*\/?>\s*)+(?=<\/p>)/gi, "")
    .replaceAll(/(?<=<p>)\s*(?:<br\s*\/?>\s*)+/gi, "")
    .replaceAll(/[ \t]+(?=<\/p>)/g, "")
    .replaceAll(/(?<=<p>)[ \t]+/g, "")
    .replaceAll(/<p>\s*<\/p>/gi, "")
    .trim()

  const remainingText = inner
    .replaceAll(/<[^>]+>/g, " ")
    .replaceAll(/&nbsp;/gi, " ")
    .replaceAll(/\s+/g, " ")
    .trim()
  return remainingText ? inner : ""
}

function cleanQuoteBodyHtml(html: string): string {
  return stripArticleLinksFromHtml(html)
    .replaceAll(/^(?:\s*<br\s*\/?>)+|(?:<br\s*\/?>\s*)+$/gi, "")
    .trim()
}

function findQuoteOpening(html: string) {
  const opening = /<blockquote\b[^>]*\sclass=(["'])[^"']*\bx-quote-tweet\b[^"']*\1[^>]*>/i.exec(
    html,
  )
  if (!opening) return null
  const start = opening.index + opening[0].length
  const id = /\sdata-x-quote-id=(["'])(\d{1,32})\1/i.exec(opening[0])?.[2]
  return { start, id }
}

function findQuoteEnd(html: string, start: number): number {
  // Full articles can themselves contain Draft.js blockquotes on a forced refresh.
  let depth = 1
  for (const tag of html.slice(start).matchAll(/<\/?blockquote\b[^>]*>/gi)) {
    depth += tag[0].startsWith("</") ? -1 : 1
    if (depth === 0) return start + tag.index
  }
  return -1
}

export function extractQuotedTweetIdFromHtml(html: string | null | undefined): string | null {
  if (!html) return null
  const quote = findQuoteOpening(html)
  if (!quote) return null
  if (quote.id) return quote.id
  const end = findQuoteEnd(html, quote.start)
  if (end < 0) return null
  const inner = html.slice(quote.start, end)
  return /\bhref=(["'])https:\/\/x\.com\/\w+\/status\/(\d{1,32})\1/i.exec(inner)?.[2] ?? null
}

export function renderHydratedQuoteArticleInEntryHtml(params: {
  existingContent: string
  quoteTweetId: string
  article: XArticleData
  fallbackUrl?: string | null
}): string {
  const { existingContent, quoteTweetId, article, fallbackUrl } = params
  const quote = findQuoteOpening(existingContent)
  if (!quote || (quote.id && quote.id !== quoteTweetId)) return existingContent
  const { start } = quote
  const end = findQuoteEnd(existingContent, start)
  if (end < 0) return existingContent
  const inner = existingContent.slice(start, end)
  const header =
    /<header\b[^>]*class=["']x-quote-header["'][^>]*>[\s\S]*?<\/header>/i.exec(inner)?.[0] ?? ""
  const body =
    /<div\b[^>]*class=["']x-quote-body["'][^>]*>([\s\S]*?)<\/div>/i.exec(inner)?.[1] ?? ""
  const commentary = cleanQuoteBodyHtml(body)
  const bodyHtml = commentary ? `<div class="x-quote-body">${commentary}</div>` : ""
  const media =
    inner.match(/<figure\b[^>]*class=["']x-tweet-media["'][^>]*>[\s\S]*?<\/figure>/gi)?.join("") ??
    ""
  const coverUrl = sanitizeHttpUrl(article.coverImage?.url)
  const hasCover =
    coverUrl &&
    Array.from(media.matchAll(/<img\b[^>]*\ssrc=(["'])([^"']+)\1/gi)).some(
      (match) => match[2] === escapeHtml(coverUrl),
    )
  const visibleArticle = hasCover ? { ...article, coverImage: null } : article
  let articleHtml: string
  if (article.hasFullContent && article.contentHtml) {
    const idAttr = article.id ? ` data-x-quote-article-id="${escapeHtml(article.id)}"` : ""
    const cover = renderQuoteArticleCoverHtml(visibleArticle)
    const title = article.title
      ? `<h2 class="x-quote-article-title">${escapeHtml(article.title)}</h2>`
      : ""
    articleHtml = `<section class="x-quote-article"${idAttr} data-x-quote-article-state="full">${cover}${title}<div class="x-quote-article-body">${article.contentHtml}</div></section>`
  } else {
    articleHtml = renderQuoteArticlePreviewHtml(visibleArticle, fallbackUrl)
  }
  return (
    existingContent.slice(0, start) +
    header +
    bodyHtml +
    articleHtml +
    media +
    existingContent.slice(end)
  )
}

export function renderHydratedEntryArticleHtml(params: {
  tweetId: string
  article: XArticleData
  authorHandle?: string | null
  fallbackUrl?: string | null
  existingContent?: string | null
  hydratedTweet?: XNormalizedTweet | null
}): string {
  const existing = params.existingContent ?? ""
  const handleFromExisting =
    /data-x-author-handle=(["'])([^"']+)\1/i.exec(existing)?.[2]?.trim() || null
  const authorHandle =
    params.authorHandle?.trim() ||
    params.hydratedTweet?.author.handle?.trim() ||
    handleFromExisting ||
    "i"

  const retweetBannerMatch =
    /<div\s[^>]*class=(["'])[^"']*\bx-retweet-banner\b[^"']*\1[^>]*>[\s\S]*?<\/div>/i.exec(existing)
  const retweetBanner =
    retweetBannerMatch?.[0] ??
    (params.hydratedTweet?.retweetedBy
      ? `<div class="x-retweet-banner" data-x-retweeted-by="${escapeHtml(params.hydratedTweet.retweetedBy.handle)}">Retweeted by ${escapeHtml(params.hydratedTweet.retweetedBy.name)} (@${escapeHtml(params.hydratedTweet.retweetedBy.handle)})</div>`
      : "")

  const commentaryHtml = params.hydratedTweet?.html
    ? `<div class="x-tweet-body">${params.hydratedTweet.html}</div>`
    : extractPreservedTweetCommentaryHtml(existing)

  const articleSectionHtml = renderArticleSectionHtml(
    params.article,
    params.fallbackUrl ?? params.hydratedTweet?.url ?? null,
  )
  const articleIdAttr = params.article.id
    ? ` data-x-article-id="${escapeHtml(params.article.id)}"`
    : ""

  return `<article class="x-tweet x-article-tweet" data-x-tweet-id="${escapeHtml(params.tweetId)}" data-x-author-handle="${escapeHtml(authorHandle)}"${articleIdAttr}>${retweetBanner}${commentaryHtml}${articleSectionHtml}</article>`
}

export function buildArticleDescription(article: XArticleData, fallback = ""): string {
  return buildDescription(article.previewText || article.plainText || article.title, fallback)
}

function compareTweetsChronologically(a: XNormalizedTweet, b: XNormalizedTweet): number {
  if (a.publishedAt !== b.publishedAt && a.publishedAt > 0 && b.publishedAt > 0) {
    return a.publishedAt - b.publishedAt
  }
  if (/^\d+$/.test(a.id) && /^\d+$/.test(b.id)) {
    const aBig = BigInt(a.id)
    const bBig = BigInt(b.id)
    if (aBig !== bBig) return aBig < bBig ? -1 : 1
  }
  return a.id.localeCompare(b.id)
}

function orderSelfThreadChain(tweets: XNormalizedTweet[]): XNormalizedTweet[] {
  const byId = new Map(tweets.map((tweet) => [tweet.id, tweet]))
  const depthMemo = new Map<string, number>()

  const getDepth = (tweet: XNormalizedTweet, visiting = new Set<string>()): number => {
    const cached = depthMemo.get(tweet.id)
    if (cached !== undefined) return cached
    if (visiting.has(tweet.id)) return 0
    visiting.add(tweet.id)

    let depth = 0
    if (tweet.inReplyToStatusId && byId.has(tweet.inReplyToStatusId)) {
      depth = getDepth(byId.get(tweet.inReplyToStatusId)!, visiting) + 1
    } else if (tweet.id !== tweet.conversationId && tweet.inReplyToUserId === tweet.author.id) {
      // Missing intermediate reply in same self-thread still comes after the root tweet.
      depth = 1
    }
    depthMemo.set(tweet.id, depth)
    return depth
  }

  return [...tweets].sort((a, b) => {
    const depthDiff = getDepth(a) - getDepth(b)
    if (depthDiff !== 0) return depthDiff
    return compareTweetsChronologically(a, b)
  })
}

export function buildThreadEntry(parts: XNormalizedTweet[]): XThreadEntry {
  const ordered = parts.length > 1 ? orderSelfThreadChain(parts) : parts
  const lead = ordered[0]!
  const isThread = ordered.length > 1

  const richMedia: XMediaItem[] = []
  const seenMedia = new Set<string>()
  for (const part of ordered) {
    for (const item of part.media) {
      if (seenMedia.has(item.url)) continue
      seenMedia.add(item.url)
      richMedia.push(item)
    }
  }

  const retweetBanner = lead.retweetedBy
    ? `<div class="x-retweet-banner" data-x-retweeted-by="${escapeHtml(lead.retweetedBy.handle)}">Retweeted by ${escapeHtml(lead.retweetedBy.name)} (@${escapeHtml(lead.retweetedBy.handle)})</div>`
    : ""

  const articleClasses = lead.article ? " x-article-tweet" : ""
  const articleIdAttr = lead.article?.id
    ? ` data-x-article-id="${escapeHtml(lead.article.id)}"`
    : ""

  let contentHtml: string
  if (isThread) {
    const sections = ordered
      .map(
        (part, index) =>
          `<section class="x-thread-part" data-x-part-index="${index + 1}" data-x-tweet-id="${escapeHtml(part.id)}">${renderSingleTweetInnerHtml(part)}</section>`,
      )
      .join('<hr class="x-thread-separator" />')
    contentHtml = `<article class="x-tweet x-thread${articleClasses}" data-x-tweet-id="${escapeHtml(lead.id)}" data-x-author-handle="${escapeHtml(lead.author.handle)}" data-x-thread-parts="${ordered.length}"${articleIdAttr}>${retweetBanner}${sections}</article>`
  } else {
    contentHtml = `<article class="x-tweet${articleClasses}" data-x-tweet-id="${escapeHtml(lead.id)}" data-x-author-handle="${escapeHtml(lead.author.handle)}"${articleIdAttr}>${retweetBanner}${renderSingleTweetInnerHtml(lead)}</article>`
  }

  const combinedText = ordered
    .map((part) => part.text || part.article?.previewText || part.article?.plainText || "")
    .filter(Boolean)
    .join("\n\n")

  const authorHandle = lead.author.handle
  const authorUrl =
    authorHandle && authorHandle !== "unknown"
      ? `https://x.com/${authorHandle.toLowerCase()}`
      : lead.url

  return {
    id: lead.id,
    guid: `x:tweet:${lead.id}`,
    conversationId: lead.conversationId,
    url: lead.url,
    title: buildTitleFromTweet(lead),
    description: buildDescription(combinedText, lead.description),
    contentHtml,
    author: lead.author.name,
    authorHandle,
    authorUrl,
    authorAvatar: lead.author.avatarUrl,
    publishedAt: lead.publishedAt,
    lang: lead.lang,
    media: richMedia.map(toEntryMediaModel),
    richMedia,
    isThread,
    threadTweetIds: ordered.map((part) => part.id),
    partCount: ordered.length,
    retweetedBy: lead.retweetedBy,
    quotedTweet: lead.quotedTweet,
    card: lead.card,
    ...(lead.article ? { article: lead.article } : {}),
    metrics: lead.metrics,
    parts: ordered,
  }
}

/**
 * Merges consecutive author self-replies within the same conversation into structured
 * multi-part `XThreadEntry` records while keeping retweets and replies to other users separate.
 */
export function mergeSelfThreads(tweets: XNormalizedTweet[]): XThreadEntry[] {
  // Deduplicate by tweet id first while preserving timeline order.
  const deduped: XNormalizedTweet[] = []
  const seenIds = new Set<string>()
  for (const tweet of tweets) {
    if (seenIds.has(tweet.id)) continue
    seenIds.add(tweet.id)
    deduped.push(tweet)
  }

  // Group non-retweet tweets by (conversationId, author.id).
  const candidateGroups = new Map<string, number[]>()
  for (const [index, tweet] of deduped.entries()) {
    if (tweet.retweetedBy) continue
    if (!tweet.conversationId || !tweet.author.id) continue
    const key = `${tweet.conversationId}::${tweet.author.id}`
    const indices = candidateGroups.get(key)
    if (indices) indices.push(index)
    else candidateGroups.set(key, [index])
  }

  // Determine connected self-thread clusters for each candidate group.
  const clusterByIndex = new Map<number, number[]>()
  for (const indices of candidateGroups.values()) {
    if (indices.length < 2) continue

    const groupTweets = indices.map((idx) => ({ idx, tweet: deduped[idx]! }))
    const idxByTweetId = new Map(groupTweets.map((item) => [item.tweet.id, item.idx]))

    // Union-Find across indices in this (conversationId, author.id) group.
    const parent = new Map<number, number>(indices.map((idx) => [idx, idx]))
    const find = (x: number): number => {
      const p = parent.get(x)!
      if (p === x) return x
      const root = find(p)
      parent.set(x, root)
      return root
    }
    const union = (a: number, b: number) => {
      const ra = find(a)
      const rb = find(b)
      if (ra !== rb) parent.set(rb, ra)
    }

    const rootItem = groupTweets.find((item) => item.tweet.id === item.tweet.conversationId)

    for (const { idx, tweet } of groupTweets) {
      // Direct parent link within the same author & conversation.
      if (tweet.inReplyToStatusId && idxByTweetId.has(tweet.inReplyToStatusId)) {
        union(idx, idxByTweetId.get(tweet.inReplyToStatusId)!)
        continue
      }
      // Explicit self-reply in the same conversation when an intermediate tweet wasn't in the page.
      if (tweet.inReplyToUserId === tweet.author.id && rootItem && rootItem.idx !== idx) {
        union(idx, rootItem.idx)
      }
    }

    const buckets = new Map<number, number[]>()
    for (const idx of indices) {
      const root = find(idx)
      const list = buckets.get(root)
      if (list) list.push(idx)
      else buckets.set(root, [idx])
    }

    for (const bucket of buckets.values()) {
      if (bucket.length < 2) continue
      const firstIndex = Math.min(...bucket)
      for (const idx of bucket) {
        clusterByIndex.set(idx, bucket)
      }
      // Mark canonical anchor at firstIndex via same array reference.
      clusterByIndex.set(firstIndex, bucket)
    }
  }

  const emittedBuckets = new Set<number[]>()
  const entries: XThreadEntry[] = []

  for (const [index, tweet] of deduped.entries()) {
    const bucket = clusterByIndex.get(index)
    if (bucket) {
      if (emittedBuckets.has(bucket)) continue
      emittedBuckets.add(bucket)
      const parts = bucket.map((idx) => deduped[idx]!)
      entries.push(buildThreadEntry(parts))
    } else {
      entries.push(buildThreadEntry([tweet]))
    }
  }

  return entries
}

function findTimelineInstructions(payload: unknown): unknown[] {
  const root = asRecord(payload)
  const data = asRecord(root?.data)
  if (!data) return []

  const userByScreenNameResult = asRecord(asRecord(data.user_result_by_screen_name)?.result)
  const userResult = asRecord(asRecord(data.user)?.result)

  const candidates: unknown[] = [
    asRecord(asRecord(data.home)?.home_timeline_urt)?.instructions,
    asRecord(asRecord(data.bookmark_timeline_v2)?.timeline)?.instructions,
    asRecord(asRecord(data.bookmark_timeline)?.timeline)?.instructions,
    asRecord(asRecord(userByScreenNameResult?.profile_with_replies_timeline_v2)?.timeline)
      ?.instructions,
    asRecord(asRecord(userByScreenNameResult?.profile_user_originals_timeline)?.timeline)
      ?.instructions,
    asRecord(asRecord(userByScreenNameResult?.timeline_v2)?.timeline)?.instructions,
    asRecord(asRecord(userResult?.timeline_v2)?.timeline)?.instructions,
    asRecord(asRecord(userResult?.timeline)?.timeline)?.instructions,
    asRecord(asRecord(asRecord(data.list_by_rest_id_v2)?.tweets_timeline)?.timeline)?.instructions,
    asRecord(asRecord(asRecord(data.list)?.tweets_timeline)?.timeline)?.instructions,
    asRecord(data.threaded_conversation_with_injections_v2)?.instructions,
    asRecord(asRecord(asRecord(data.viewer_v2)?.list_management_timeline)?.timeline)?.instructions,
    asRecord(asRecord(asRecord(data.viewer)?.list_management_timeline)?.timeline)?.instructions,
    asRecord(asRecord(userByScreenNameResult?.lists_timeline)?.timeline)?.instructions,
  ]

  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate
  }

  return []
}

function extractCursorFromContent(
  content: UnknownRecord | null,
  cursors: XTimelineCursors,
): boolean {
  if (!content) return false
  const entryType = asString(content.entryType) ?? asString(content.__typename)
  const itemContent = getTimelineItemContent(content)
  const itemType = asString(itemContent?.itemType) ?? asString(itemContent?.__typename)

  const cursorSource =
    entryType === "TimelineTimelineCursor"
      ? content
      : itemType === "TimelineTimelineCursor"
        ? itemContent
        : null

  if (!cursorSource) return false
  const cursorType = (
    asString(cursorSource.cursorType) ?? asString(cursorSource.cursor_type)
  )?.toLowerCase()
  const value = asString(cursorSource.value)
  if (!value) return true

  if (cursorType === "top") cursors.top = value
  else if (
    (cursorType === "bottom" || cursorType === "showmore" || cursorType === "showmorethreads") &&
    !cursors.bottom
  )
    cursors.bottom = value
  return true
}

function extractTweetsFromEntry(
  rawEntry: unknown,
  cursors: XTimelineCursors,
): { tweets: XNormalizedTweet[]; promotedCount: number } {
  const entry = asRecord(rawEntry)
  if (!entry) return { tweets: [], promotedCount: 0 }

  const entryId = asString(entry.entryId) ?? asString(entry.entry_id)
  const content = asRecord(entry.content)

  if (extractCursorFromContent(content, cursors)) {
    return { tweets: [], promotedCount: 0 }
  }

  if (isPromotedContent(content, entryId)) {
    return { tweets: [], promotedCount: 1 }
  }

  const tweets: XNormalizedTweet[] = []
  let promotedCount = 0

  // Single tweet item
  const itemContent = getTimelineItemContent(content)
  const directTweetResult = asRecord(itemContent?.tweet_results)?.result
  if (directTweetResult) {
    const normalized = normalizeTweetResult(directTweetResult)
    if (normalized) tweets.push(normalized)
    return { tweets, promotedCount }
  }

  // Conversation / thread module
  const moduleItems = asArray(content?.items)
  for (const rawModItem of moduleItems) {
    const modItem = asRecord(rawModItem)
    if (!modItem) continue
    const modEntryId = asString(modItem.entryId) ?? asString(modItem.entry_id)
    const innerItem = asRecord(modItem.item)
    const modContent = getTimelineItemContent(innerItem)

    if (extractCursorFromContent(modContent, cursors)) continue
    if (isPromotedContent(modItem, modEntryId) || isPromotedContent(innerItem, modEntryId)) {
      promotedCount += 1
      continue
    }

    const tweetResult = asRecord(modContent?.tweet_results)?.result
    if (!tweetResult) continue
    const normalized = normalizeTweetResult(tweetResult)
    if (normalized) tweets.push(normalized)
  }

  return { tweets, promotedCount }
}

export function parseTimelineResponse(payload: unknown, fetchedAt = Date.now()): XTimelinePage {
  const instructions = findTimelineInstructions(payload)
  const cursors: XTimelineCursors = { top: null, bottom: null }
  const rawTweets: XNormalizedTweet[] = []
  let filteredPromotedCount = 0

  for (const rawInstruction of instructions) {
    const instruction = asRecord(rawInstruction)
    if (!instruction) continue

    const type = asString(instruction.type) ?? asString(instruction.__typename)

    if (type === "TimelinePinEntry" && instruction.entry) {
      const extracted = extractTweetsFromEntry(instruction.entry, cursors)
      rawTweets.push(...extracted.tweets)
      filteredPromotedCount += extracted.promotedCount
      continue
    }

    if (type === "TimelineReplaceEntry" && instruction.entry) {
      extractTweetsFromEntry(instruction.entry, cursors)
      continue
    }

    if (type === "TimelineAddEntries" || Array.isArray(instruction.entries)) {
      for (const entry of asArray(instruction.entries)) {
        const extracted = extractTweetsFromEntry(entry, cursors)
        rawTweets.push(...extracted.tweets)
        filteredPromotedCount += extracted.promotedCount
      }
      continue
    }

    if (
      type === "TimelineAddToModule" ||
      Array.isArray(instruction.moduleItems) ||
      Array.isArray(instruction.module_items)
    ) {
      const modItems = Array.isArray(instruction.moduleItems)
        ? instruction.moduleItems
        : asArray(instruction.module_items)
      for (const rawModItem of modItems) {
        const modItem = asRecord(rawModItem)
        if (!modItem) continue
        const modEntryId = asString(modItem.entryId) ?? asString(modItem.entry_id)
        const innerItem = asRecord(modItem.item)
        if (isPromotedContent(modItem, modEntryId) || isPromotedContent(innerItem, modEntryId)) {
          filteredPromotedCount += 1
          continue
        }
        const tweetResult = asRecord(getTimelineItemContent(innerItem)?.tweet_results)?.result
        const normalized = tweetResult ? normalizeTweetResult(tweetResult) : null
        if (normalized) rawTweets.push(normalized)
      }
    }
  }

  const entries = mergeSelfThreads(rawTweets)

  return {
    entries,
    rawTweets,
    cursors,
    filteredPromotedCount,
    fetchedAt,
  }
}

function toReplyItem(tweet: XNormalizedTweet, defaultParentId: string | null): XReplyItem {
  return {
    id: tweet.id,
    parentId: tweet.inReplyToStatusId ?? defaultParentId,
    conversationId: tweet.conversationId,
    url: tweet.url,
    authorName: tweet.author.name,
    authorHandle: tweet.author.handle,
    authorAvatar: tweet.author.avatarUrl,
    text: tweet.text,
    contentHtml: `<article class="x-reply" data-x-tweet-id="${escapeHtml(tweet.id)}" data-x-author-handle="${escapeHtml(tweet.author.handle)}">${renderSingleTweetInnerHtml(tweet)}</article>`,
    media: tweet.media.map(toEntryMediaModel),
    publishedAt: tweet.publishedAt,
    likeCount: tweet.metrics.likeCount,
    replyCount: tweet.metrics.replyCount,
    retweetCount: tweet.metrics.retweetCount,
    lang: tweet.lang,
  }
}

export function parseTweetDetailResponse(
  payload: unknown,
  options?: { focalTweetId?: string; fetchedAt?: number },
): XTweetDetailResult {
  const fetchedAt = options?.fetchedAt ?? Date.now()
  const instructions = findTimelineInstructions(payload)
  const cursors: XTimelineCursors = { top: null, bottom: null }

  const focalCandidates: XNormalizedTweet[] = []
  const replyCandidates: XNormalizedTweet[] = []
  let filteredPromotedCount = 0

  // Live x-web `TweetDetail` may return the focal tweet at `data.tweet_result_by_rest_id.result`.
  const directFocalRaw = asRecord(
    asRecord(asRecord(payload)?.data)?.tweet_result_by_rest_id,
  )?.result
  if (directFocalRaw) {
    const normalizedFocal = normalizeTweetResult(directFocalRaw)
    if (normalizedFocal) focalCandidates.push(normalizedFocal)
  }

  for (const rawInstruction of instructions) {
    const instruction = asRecord(rawInstruction)
    if (!instruction) continue

    const entries = asArray(instruction.entries)
    for (const rawEntry of entries) {
      const entry = asRecord(rawEntry)
      if (!entry) continue
      const entryId = asString(entry.entryId) ?? asString(entry.entry_id) ?? ""
      const extracted = extractTweetsFromEntry(entry, cursors)
      filteredPromotedCount += extracted.promotedCount
      if (extracted.tweets.length === 0) continue

      const isConversationModule = entryId.toLowerCase().startsWith("conversationthread-")
      for (const tweet of extracted.tweets) {
        if (options?.focalTweetId && tweet.id === options.focalTweetId) {
          focalCandidates.push(tweet)
        } else if (!isConversationModule && entryId.toLowerCase().startsWith("tweet-")) {
          focalCandidates.push(tweet)
        } else {
          replyCandidates.push(tweet)
        }
      }
    }
  }

  let primaryFocal: XNormalizedTweet | null = null
  if (options?.focalTweetId) {
    primaryFocal =
      focalCandidates.find((t) => t.id === options.focalTweetId) ??
      replyCandidates.find((t) => t.id === options.focalTweetId) ??
      focalCandidates[0] ??
      null
  } else {
    primaryFocal = focalCandidates[0] ?? replyCandidates[0] ?? null
  }

  // Merge focal author's own consecutive self-thread tweets into `focalTweet`
  // using a small fixed-point pass so chains resolve regardless of arrival order.
  let focalTweet: XThreadEntry | null = null
  const focalTweetIds = new Set<string>()
  const ancestorIds = new Set<string>()
  if (primaryFocal) {
    const allCandidates = [...focalCandidates, ...replyCandidates]
    const byId = new Map<string, XNormalizedTweet>(allCandidates.map((t) => [t.id, t]))

    // Track direct ancestor chain above focal tweet if authored by someone else.
    let parentCursor = primaryFocal.inReplyToStatusId
    const visitedAncestors = new Set<string>()
    while (parentCursor && !visitedAncestors.has(parentCursor)) {
      visitedAncestors.add(parentCursor)
      const parentTweet = byId.get(parentCursor)
      if (!parentTweet) break
      if (parentTweet.author.id !== primaryFocal.author.id) {
        ancestorIds.add(parentTweet.id)
      }
      parentCursor = parentTweet.inReplyToStatusId
    }

    const allForSelfThread: XNormalizedTweet[] = [primaryFocal]
    const seen = new Set<string>([primaryFocal.id])
    let added = true
    while (added) {
      added = false
      for (const candidate of allCandidates) {
        if (seen.has(candidate.id)) continue
        if (
          candidate.retweetedBy ||
          candidate.conversationId !== primaryFocal.conversationId ||
          candidate.author.id !== primaryFocal.author.id
        ) {
          continue
        }
        const linksToSeen =
          (candidate.inReplyToStatusId !== null && seen.has(candidate.inReplyToStatusId)) ||
          allForSelfThread.some((item) => item.inReplyToStatusId === candidate.id) ||
          candidate.inReplyToUserId === primaryFocal.author.id
        if (linksToSeen) {
          seen.add(candidate.id)
          allForSelfThread.push(candidate)
          added = true
        }
      }
    }

    const merged = mergeSelfThreads(allForSelfThread)
    focalTweet =
      merged.find((entry) => entry.threadTweetIds.includes(primaryFocal.id)) ??
      buildThreadEntry([primaryFocal])
    for (const id of focalTweet.threadTweetIds) focalTweetIds.add(id)
  }

  // Build deduplicated top replies excluding focal tweet, its self-thread parts, and ancestors.
  const replies: XReplyItem[] = []
  const seenReplyIds = new Set<string>([...focalTweetIds, ...ancestorIds])
  for (const candidate of [...replyCandidates, ...focalCandidates]) {
    if (seenReplyIds.has(candidate.id)) continue
    seenReplyIds.add(candidate.id)
    replies.push(toReplyItem(candidate, primaryFocal?.id ?? null))
  }

  return {
    focalTweet,
    replies,
    bottomCursor: cursors.bottom,
    filteredPromotedCount,
    fetchedAt,
  }
}

function parseHumanCountContext(raw: string | null): number | null {
  if (!raw) return null
  const match = /([\d,.]+)\s*([kmb])?/i.exec(raw)
  if (!match?.[1]) return null
  const base = Number(match[1].replaceAll(",", ""))
  if (!Number.isFinite(base)) return null
  const suffix = match[2]?.toLowerCase()
  const multiplier = suffix === "b" ? 1e9 : suffix === "m" ? 1e6 : suffix === "k" ? 1e3 : 1
  return Math.round(base * multiplier)
}

function parseListRecord(rawList: unknown): XListSummary | null {
  const list = asRecord(rawList)
  if (!list) return null

  const id = asString(list.rest_id) ?? asString(list.id_str) ?? asString(list.id)
  const name = asString(list.name)?.trim()
  if (!id || !/^\d+$/.test(id) || !name) return null

  const owner = parseUserProfile(
    asRecord(list.owner_results)?.result ?? asRecord(list.user_results)?.result ?? list.user,
  )
  const customBannerInfo = asRecord(
    asRecord(asRecord(list.custom_banner_media_results)?.result)?.media_info,
  )
  const defaultBannerResultsInfo = asRecord(
    asRecord(asRecord(list.default_banner_media_results)?.result)?.media_info,
  )
  const defaultBannerInfo = asRecord(asRecord(list.default_banner_media)?.media_info)
  const banner =
    asString(customBannerInfo?.original_img_url) ??
    asString(defaultBannerResultsInfo?.original_img_url) ??
    asString(defaultBannerInfo?.original_img_url) ??
    null

  return {
    id,
    name,
    description: asString(list.description)?.trim() || null,
    memberCount:
      asNumber(list.member_count) ?? parseHumanCountContext(asString(list.members_context)) ?? 0,
    subscriberCount:
      asNumber(list.subscriber_count) ??
      parseHumanCountContext(asString(list.followers_context)) ??
      0,
    isPrivate:
      asString(list.accessibility)?.toLowerCase() === "private" ||
      asString(list.mode)?.toLowerCase() === "private" ||
      Boolean(list.is_private),
    ownerHandle: owner?.handle ?? null,
    ownerName: owner?.name ?? null,
    bannerUrl: sanitizeHttpUrl(banner),
    sourceUrl: `x://list/${id}`,
    webUrl: `https://x.com/i/lists/${id}`,
  }
}

export function parseUserListsResponse(payload: unknown): XListSummary[] {
  const instructions = findTimelineInstructions(payload)
  const lists: XListSummary[] = []
  const seenIds = new Set<string>()

  const pushList = (rawList: unknown) => {
    const parsed = parseListRecord(rawList)
    if (!parsed || seenIds.has(parsed.id)) return
    seenIds.add(parsed.id)
    lists.push(parsed)
  }

  for (const rawInstruction of instructions) {
    const instruction = asRecord(rawInstruction)
    if (!instruction) continue

    for (const rawEntry of asArray(instruction.entries)) {
      const entry = asRecord(rawEntry)
      const content = asRecord(entry?.content)
      if (!content) continue

      const directList = getTimelineItemContent(content)?.list
      if (directList) pushList(directList)

      for (const rawModItem of asArray(content.items)) {
        const modItem = asRecord(rawModItem)
        const modList = getTimelineItemContent(asRecord(modItem?.item))?.list
        if (modList) pushList(modList)
      }
    }
  }

  // Also support direct `data.viewer.owned_lists` / `data.viewer_v2.owned_lists` fallback shapes.
  const data = asRecord(asRecord(payload)?.data)
  for (const rawList of [
    ...asArray(asRecord(data?.viewer)?.owned_lists),
    ...asArray(asRecord(data?.viewer)?.pinned_lists),
    ...asArray(asRecord(data?.viewer_v2)?.owned_lists),
    ...asArray(asRecord(data?.viewer_v2)?.pinned_lists),
  ]) {
    pushList(rawList)
  }

  return lists
}
