import type {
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

  if (candidate.legacy || candidate.rest_id || candidate.details) {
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
      const bitrate = asNumber(variant.bitrate) ?? 0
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

function buildTitleFromTweet(tweet: XNormalizedTweet): string {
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
      parts.push(`<img src="${escapeHtml(safeUrl)}" loading="lazy" alt="${altAttr}" />`)
    }
  }
  if (parts.length === 0) return ""
  return `<figure class="x-tweet-media">${parts.join("")}</figure>`
}

function renderQuoteTweetHtml(quote: XQuotedTweet): string {
  const header = `<header class="x-quote-header"><strong>${escapeHtml(quote.author.name)}</strong> <a href="${escapeHtml(quote.url)}" target="_blank" rel="noopener noreferrer">@${escapeHtml(quote.author.handle)}</a></header>`
  const body = quote.html ? `<div class="x-quote-body">${quote.html}</div>` : ""
  const media = renderTweetMediaHtml(quote.media)
  return `<blockquote class="x-quote-tweet" data-x-quote-id="${escapeHtml(quote.id)}">${header}${body}${media}</blockquote>`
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
  const mediaHtml = renderTweetMediaHtml(tweet.media)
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

  const { media, mediaShortUrls } = extractMediaFromTweet(target, legacy, rawFullText, workingText)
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
    visibleLinks.push(link)
  }

  for (const stripUrl of urlsToStrip) {
    workingText = workingText.split(stripUrl).join("")
  }
  workingText = workingText.replaceAll(/[ \t]+\n/g, "\n").trim()

  // Only apply note_tweet richText ranges when we didn't strip leading/interior text offsets.
  const richTextRanges =
    isLongTweet && urlsToStrip.size === 0 ? extractRichTextRanges(noteTweetRecord) : []

  const html = renderTweetBodyHtml(workingText, visibleLinks, richTextRanges)
  const plainText = buildPlainText(workingText, visibleLinks)
  const card = extractCard(target.card)
  const publishedAt =
    parseXTweetTimestamp(details?.created_at_ms) ||
    parseXTweetTimestamp(legacy?.created_at) ||
    parseXTweetTimestamp(outerDetails?.created_at_ms) ||
    parseXTweetTimestamp(outerLegacy?.created_at)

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
      plainText,
      quotedTweet?.text || card?.title || (media.length > 0 ? `Media from @${author.handle}` : ""),
    ),
    publishedAt,
    lang: asString(details?.lang) ?? asString(legacy?.lang) ?? null,
    isLongTweet,
    media,
    links: visibleLinks,
    hashtags,
    mentions,
    card,
    quotedTweet,
    retweetedBy,
    retweetedTweetId,
    metrics,
  }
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

  let contentHtml: string
  if (isThread) {
    const sections = ordered
      .map(
        (part, index) =>
          `<section class="x-thread-part" data-x-part-index="${index + 1}" data-x-tweet-id="${escapeHtml(part.id)}">${renderSingleTweetInnerHtml(part)}</section>`,
      )
      .join('<hr class="x-thread-separator" />')
    contentHtml = `<article class="x-tweet x-thread" data-x-tweet-id="${escapeHtml(lead.id)}" data-x-author-handle="${escapeHtml(lead.author.handle)}" data-x-thread-parts="${ordered.length}">${retweetBanner}${sections}</article>`
  } else {
    contentHtml = `<article class="x-tweet" data-x-tweet-id="${escapeHtml(lead.id)}" data-x-author-handle="${escapeHtml(lead.author.handle)}">${retweetBanner}${renderSingleTweetInnerHtml(lead)}</article>`
  }

  const combinedText = ordered
    .map((part) => part.text)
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
