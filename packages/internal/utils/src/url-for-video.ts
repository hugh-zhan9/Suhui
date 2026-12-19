export const transformVideoUrl = ({
  url,
  mini = false,
  isIframe = false,
  attachments,
  lang,
  autoPlay = true,
}: {
  url: string
  mini?: boolean
  isIframe?: boolean
  attachments?:
    | {
        url: string
        mime_type?: string
      }[]
    | null
  lang?: string
  autoPlay?: boolean
}): string | null => {
  const parseYoutubeVideoId = (input: string) => {
    try {
      const parsed = new URL(input)
      const host = parsed.hostname.toLowerCase()
      if (host === "youtu.be") {
        return parsed.pathname.replace(/^\/+/, "").split("/")[0] || null
      }
      if (host === "youtube.com" || host === "www.youtube.com" || host === "m.youtube.com") {
        if (parsed.pathname.startsWith("/watch")) {
          return parsed.searchParams.get("v")
        }
        if (parsed.pathname.startsWith("/shorts/")) {
          return parsed.pathname.split("/")[2] || null
        }
        if (parsed.pathname.startsWith("/embed/")) {
          return parsed.pathname.split("/")[2] || null
        }
      }
      if (host === "www.youtube-nocookie.com" && parsed.pathname.startsWith("/embed/")) {
        return parsed.pathname.split("/")[2] || null
      }
      return null
    } catch {
      return null
    }
  }

  if (
    url?.match(
      /\/\/(?:www\.bilibili\.com\/blackboard\/html5mobileplayer\.html|www\.bilibili\.com\/blackboard\/newplayer\.html|player\.bilibili\.com\/player\.html)\?/,
    )
  ) {
    return autoPlay ? url : disableEmbedAutoPlay(url)
  }

  if (url?.match(/\/\/www.bilibili.com\/video\/BV\w+/)) {
    const player = isIframe
      ? "https://player.bilibili.com/player.html"
      : "https://www.bilibili.com/blackboard/newplayer.html"
    return `${player}?${new URLSearchParams({
      isOutside: "true",
      autoplay: String(autoPlay),
      danmaku: "true",
      muted: mini ? "true" : "false",
      highQuality: "true",
      bvid: url.match(/\/\/www.bilibili.com\/video\/(BV\w+)/)?.[1] || "",
    }).toString()}`
  }

  const youtubeVideoId = parseYoutubeVideoId(url)
  if (youtubeVideoId) {
    return `https://www.youtube-nocookie.com/embed/${youtubeVideoId}?${new URLSearchParams({
      controls: mini ? "0" : "1",
      autoplay: autoPlay ? "1" : "0",
      mute: mini ? "1" : "0",
      hl: lang ?? "en-US",
      cc_lang_pref: lang ?? "en-US",
    }).toString()}`
  }

  if (url?.match(/\/\/www.pornhub.com\/view_video.php\?viewkey=\w+/)) {
    if (mini) {
      return null
    } else {
      return `https://www.pornhub.com/embed/${url.match(/\/\/www.pornhub.com\/view_video.php\?viewkey=(\w+)/)?.[1]}?${new URLSearchParams(
        {
          autoplay: autoPlay ? "1" : "0",
        },
      ).toString()}`
    }
  }

  if (attachments) {
    return attachments.find((attachment) => attachment.mime_type === "text/html")?.url ?? null
  }
  return null
}

// Players that entry bodies embed directly, and the query value that keeps each one paused
const embedPlayers: { host: RegExp; path?: RegExp; autoplayOff: string }[] = [
  // Bilibili starts playing unless autoplay is "false"
  { host: /^player\.bilibili\.com$/, autoplayOff: "false" },
  { host: /^(?:www\.)?bilibili\.com$/, path: /^\/blackboard\//, autoplayOff: "false" },
  { host: /^(?:www\.)?youtube(?:-nocookie)?\.com$/, path: /^\/embed\//, autoplayOff: "0" },
  { host: /^player\.vimeo\.com$/, autoplayOff: "0" },
  { host: /^player\.twitch\.tv$/, autoplayOff: "false" },
  { host: /^(?:www\.)?pornhub\.com$/, path: /^\/embed\//, autoplayOff: "0" },
]

/**
 * Turns autoplay off in the src of a known video player iframe. Other URLs are returned as is.
 */
export const disableEmbedAutoPlay = (src: string): string => {
  let url: URL
  try {
    url = new URL(src.startsWith("//") ? `https:${src}` : src)
  } catch {
    return src
  }

  const player = embedPlayers.find(
    ({ host, path }) => host.test(url.hostname) && (!path || path.test(url.pathname)),
  )
  if (!player) return src

  url.searchParams.set("autoplay", player.autoplayOff)
  return url.toString()
}
