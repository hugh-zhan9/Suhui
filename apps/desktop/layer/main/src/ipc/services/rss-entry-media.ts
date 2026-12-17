type MediaType = "photo" | "video"

type LocalMedia = {
  type: MediaType
  url: string
  preview_image_url?: string | null
}

type LocalAttachment = {
  url: string
  mime_type?: string
}

const decodeHtmlEntities = (value: string) =>
  value
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")

const normalizeUrl = (raw: string, baseUrl?: string | null) => {
  const input = decodeHtmlEntities((raw || "").trim())
  if (!input) return ""
  if (input.startsWith("//")) return `https:${input}`
  if (baseUrl && !/^[a-z][a-z0-9+.-]*:/i.test(input)) {
    try {
      const resolved = new URL(input, baseUrl)
      if (resolved.protocol === "http:" || resolved.protocol === "https:") return resolved.href
    } catch {
      // Keep original value if baseUrl cannot resolve it.
    }
  }
  return input
}

const collectTagSrc = (html: string, tag: string, baseUrl?: string | null) => {
  const re = new RegExp(`<${tag}\\b[^>]*>`, "gi")
  const result: string[] = []
  let match: RegExpExecArray | null
  while ((match = re.exec(html))) {
    const attributes = match[0]
    let src = attributes.match(/\ssrc\s*=\s*(["'])(.*?)\1/i)?.[2]?.trim() || ""
    if (tag === "img" && (!src || /^data:/i.test(src))) {
      src = attributes.match(/\sdata-src\s*=\s*(["'])(.*?)\1/i)?.[2] || src
    }
    const value = normalizeUrl(src, baseUrl)
    if (value) result.push(value)
  }
  return result
}

const collectTagHref = (html: string, tag: string, baseUrl?: string | null) => {
  const re = new RegExp(`<${tag}[^>]+href=["']([^"']+)["'][^>]*>`, "gi")
  const result: string[] = []
  let match: RegExpExecArray | null
  while ((match = re.exec(html))) {
    const value = normalizeUrl(match[1] || "", baseUrl)
    if (value) result.push(value)
  }
  return result
}

const looksLikeVideoLink = (url?: string | null) =>
  !!url &&
  /(?:youtube\.com|youtu\.be|youtube-nocookie\.com|bilibili\.com\/video\/|bilibili\.com\/blackboard\/|player\.bilibili\.com\/player\.html)/i.test(
    url,
  )

const collectPlainVideoUrls = (html: string) => {
  const re =
    /(https?:\/\/[^\s"'<>]*(?:youtube\.com|youtu\.be|youtube-nocookie\.com|bilibili\.com\/video\/|bilibili\.com\/blackboard\/|player\.bilibili\.com\/player\.html)[^\s"'<>]*)/gi
  const result: string[] = []
  let match: RegExpExecArray | null
  while ((match = re.exec(html))) {
    const value = normalizeUrl(match[1] || "")
    if (value) result.push(value)
  }
  return result
}

export const buildEntryMediaPayload = ({
  content,
  url,
}: {
  content?: string | null
  url?: string | null
}) => {
  const decoded = decodeHtmlEntities((content || "").trim())
  const imageUrls = collectTagSrc(decoded, "img", url)
  const videoSources = Array.from(
    decoded.matchAll(
      /<audio\b[^>]*>[\s\S]*?<\/audio\s*>|(<video\b[^>]*>[\s\S]*?<\/video\s*>)|(<source\b[^>]*>)/gi,
    ),
  ).flatMap(([, video, source]) => {
    if (video) return collectTagSrc(video, "source", url)
    if (!source) return []
    return collectTagSrc(source, "source", url).filter(
      (src) =>
        /\stype\s*=\s*["']video\//i.test(source) ||
        /\.(?:mp4|m4v|webm|ogv|mov|avi|mkv|mpe?g)(?=[?#]|$)/i.test(src),
    )
  })
  const videoUrls = Array.from(
    new Set([
      ...collectTagSrc(decoded, "iframe", url),
      ...collectTagSrc(decoded, "video", url),
      ...videoSources,
      ...collectTagHref(decoded, "a", url).filter((item) => looksLikeVideoLink(item)),
      ...collectPlainVideoUrls(decoded),
    ]),
  )

  const media: LocalMedia[] = []
  const seen = new Set<string>()
  const previewImageUrl = imageUrls[0] || null

  for (const videoUrl of videoUrls) {
    const key = `video:${videoUrl}`
    if (seen.has(key)) continue
    seen.add(key)
    media.push({
      type: "video",
      url: videoUrl,
      preview_image_url: previewImageUrl,
    })
  }

  for (const imageUrl of imageUrls) {
    const key = `photo:${imageUrl}`
    if (seen.has(key)) continue
    seen.add(key)
    media.push({
      type: "photo",
      url: imageUrl,
    })
  }

  if (media.length === 0 && looksLikeVideoLink(url)) {
    const normalized = normalizeUrl(url || "")
    if (normalized) {
      media.push({
        type: "video",
        url: normalized,
      })
    }
  }

  const attachments: LocalAttachment[] = videoUrls.map((videoUrl) => ({
    url: videoUrl,
    mime_type: "text/html",
  }))

  return {
    media,
    attachments,
  }
}
