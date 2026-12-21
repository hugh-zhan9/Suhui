import { describe, expect, it } from "vitest"

import { articleText } from "~/application/annotations/anchor"

import {
  applyHydratedArticleToQuotedTweet,
  applyHydratedArticleToTweet,
  buildThreadEntry,
  detectXArticleLinkInText,
  extractArticleFromTweet,
  extractQuotedTweetIdFromHtml,
  extractUserProfileFromResponse,
  mergeSelfThreads,
  normalizeTweetResult,
  parseArticleByTweetIdResponse,
  parseTimelineResponse,
  parseTweetDetailResponse,
  parseUserListsResponse,
  renderDraftJsContentStateToHtml,
  renderHydratedEntryArticleHtml,
  renderHydratedQuoteArticleInEntryHtml,
} from "./parser"

function makeUser(overrides: {
  id: string
  handle: string
  name: string
  avatar?: string
  useCoreShape?: boolean
}) {
  if (overrides.useCoreShape) {
    return {
      __typename: "User",
      rest_id: overrides.id,
      core: {
        screen_name: overrides.handle,
        name: overrides.name,
      },
      avatar: {
        image_url:
          overrides.avatar ?? `https://pbs.twimg.com/profile_images/${overrides.id}/avatar.jpg`,
      },
      legacy: {
        description: `Bio for ${overrides.name}`,
        followers_count: 1200,
        friends_count: 150,
      },
    }
  }
  return {
    __typename: "User",
    rest_id: overrides.id,
    is_blue_verified: true,
    legacy: {
      screen_name: overrides.handle,
      name: overrides.name,
      profile_image_url_https:
        overrides.avatar ?? `https://pbs.twimg.com/profile_images/${overrides.id}/avatar.jpg`,
      description: `Bio for ${overrides.name}`,
      followers_count: 5000,
      friends_count: 200,
    },
  }
}

function makeTweet(opts: {
  id: string
  conversationId?: string
  inReplyToStatusId?: string
  inReplyToUserId?: string
  user: ReturnType<typeof makeUser>
  fullText: string
  createdAt?: string
  lang?: string
  noteTweet?: {
    text: string
    urls?: Array<{ url: string; expanded_url: string; display_url: string }>
    hashtags?: Array<{ text: string }>
    richtextTags?: Array<{ from_index: number; to_index: number; richtext_types: string[] }>
  }
  urls?: Array<{ url: string; expanded_url: string; display_url: string }>
  hashtags?: Array<{ text: string }>
  mentions?: Array<{ screen_name: string }>
  media?: unknown[]
  quotedTweet?: unknown
  quotedPermalinkUrl?: string
  retweetedTweet?: unknown
  card?: unknown
  favoriteCount?: number
  retweetCount?: number
  replyCount?: number
  quoteCount?: number
  viewsCount?: string
  wrapWithVisibilityResults?: boolean
}) {
  const tweet: Record<string, unknown> = {
    __typename: "Tweet",
    rest_id: opts.id,
    core: {
      user_results: {
        result: opts.user,
      },
    },
    legacy: {
      id_str: opts.id,
      conversation_id_str: opts.conversationId ?? opts.id,
      in_reply_to_status_id_str: opts.inReplyToStatusId,
      in_reply_to_user_id_str: opts.inReplyToUserId,
      created_at: opts.createdAt ?? "Fri Dec 18 14:30:00 +0000 2026",
      full_text: opts.fullText,
      lang: opts.lang ?? "en",
      favorite_count: opts.favoriteCount ?? 10,
      retweet_count: opts.retweetCount ?? 2,
      reply_count: opts.replyCount ?? 1,
      quote_count: opts.quoteCount ?? 0,
      entities: {
        urls: opts.urls ?? [],
        hashtags: opts.hashtags ?? [],
        user_mentions: opts.mentions ?? [],
        media: opts.media ? opts.media.slice(0, 1) : [],
      },
      ...(opts.media ? { extended_entities: { media: opts.media } } : {}),
      ...(opts.quotedPermalinkUrl
        ? { quoted_status_permalink: { url: opts.quotedPermalinkUrl } }
        : {}),
      ...(opts.retweetedTweet ? { retweeted_status_result: { result: opts.retweetedTweet } } : {}),
    },
    ...(opts.viewsCount ? { views: { count: opts.viewsCount } } : {}),
    ...(opts.quotedTweet ? { quoted_status_result: { result: opts.quotedTweet } } : {}),
    ...(opts.card ? { card: opts.card } : {}),
    ...(opts.noteTweet
      ? {
          note_tweet: {
            is_expandable: true,
            note_tweet_results: {
              result: {
                text: opts.noteTweet.text,
                entity_set: {
                  urls: opts.noteTweet.urls ?? [],
                  hashtags: opts.noteTweet.hashtags ?? [],
                  user_mentions: [],
                },
                ...(opts.noteTweet.richtextTags
                  ? { richtext: { richtext_tags: opts.noteTweet.richtextTags } }
                  : {}),
              },
            },
          },
        }
      : {}),
  }

  if (opts.wrapWithVisibilityResults) {
    return {
      __typename: "TweetWithVisibilityResults",
      tweet,
    }
  }
  return tweet
}

describe("X GraphQL response parser", () => {
  const alice = makeUser({ id: "u_alice", handle: "alice_dev", name: "Alice Chen" })
  const bob = makeUser({ id: "u_bob", handle: "bob_ml", name: "Bob Lin", useCoreShape: true })
  const promoUser = makeUser({ id: "u_ad", handle: "promoted_brand", name: "Ad Corp" })

  it("strips promoted/ad entries across standalone items and conversation modules", () => {
    const organic = makeTweet({
      id: "10001",
      user: alice,
      fullText: "Real engineering post about SQLite WAL checkpoints &amp; caching.",
    })
    const adByEntryId = makeTweet({
      id: "90001",
      user: promoUser,
      fullText: "Buy our cloud widget today!",
    })
    const adByMetadata = makeTweet({
      id: "90002",
      user: promoUser,
      fullText: "Sponsored AI tool!",
    })
    const adInModule = makeTweet({
      id: "90003",
      user: promoUser,
      fullText: "Sponsored inside module",
    })

    const payload = {
      data: {
        home: {
          home_timeline_urt: {
            instructions: [
              {
                type: "TimelineAddEntries",
                entries: [
                  {
                    entryId: "cursor-top-1",
                    content: {
                      entryType: "TimelineTimelineCursor",
                      cursorType: "Top",
                      value: "TOP_CURSOR_ABC",
                    },
                  },
                  {
                    entryId: "promoted-tweet-90001",
                    content: {
                      entryType: "TimelineTimelineItem",
                      itemContent: {
                        tweet_results: { result: adByEntryId },
                      },
                    },
                  },
                  {
                    entryId: "tweet-10001",
                    content: {
                      entryType: "TimelineTimelineItem",
                      itemContent: {
                        tweet_results: { result: organic },
                      },
                    },
                  },
                  {
                    entryId: "tweet-90002",
                    content: {
                      entryType: "TimelineTimelineItem",
                      itemContent: {
                        promotedMetadata: { impressionId: "imp_123" },
                        tweet_results: { result: adByMetadata },
                      },
                    },
                  },
                  {
                    entryId: "home-conversation-mod-1",
                    content: {
                      entryType: "TimelineTimelineModule",
                      items: [
                        {
                          entryId: "home-conversation-mod-1-promoted-90003",
                          item: {
                            itemContent: {
                              promotedMetadata: { impressionId: "imp_456" },
                              tweet_results: { result: adInModule },
                            },
                          },
                        },
                      ],
                    },
                  },
                  {
                    entryId: "cursor-bottom-1",
                    content: {
                      entryType: "TimelineTimelineCursor",
                      cursorType: "Bottom",
                      value: "BOTTOM_CURSOR_XYZ",
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    }

    const page = parseTimelineResponse(payload, 1_760_000_000_000)
    expect(page.filteredPromotedCount).toBe(3)
    expect(page.entries).toHaveLength(1)
    expect(page.entries[0]!.id).toBe("10001")
    expect(page.entries[0]!.description).toContain("SQLite WAL checkpoints & caching.")
    expect(page.entries[0]!.contentHtml).toContain("checkpoints &amp; caching.")
    expect(page.cursors).toEqual({
      top: "TOP_CURSOR_ABC",
      bottom: "BOTTOM_CURSOR_XYZ",
    })
  })

  it("extracts full note_tweet long posts with entities and rich text formatting", () => {
    const longText =
      "Deep dive into local-first readers:\n\n1. Zero cloud lock-in with SQLite.\n2. Read the spec at https://t.co/spec123 #LocalFirst"
    const tweet = makeTweet({
      id: "20001",
      user: alice,
      fullText: "Deep dive into local-first readers: 1. Zero cloud...",
      noteTweet: {
        text: longText,
        urls: [
          {
            url: "https://t.co/spec123",
            expanded_url: "https://suhui.dev/docs/local-first",
            display_url: "suhui.dev/docs/local-first",
          },
        ],
        hashtags: [{ text: "LocalFirst" }],
        richtextTags: [{ from_index: 0, to_index: 9, richtext_types: ["Bold"] }],
      },
    })

    const normalized = normalizeTweetResult(tweet)!
    expect(normalized.isLongTweet).toBe(true)
    expect(normalized.text).toContain("Zero cloud lock-in with SQLite.")
    expect(normalized.text).toContain("https://suhui.dev/docs/local-first")
    expect(normalized.text).not.toContain("https://t.co/spec123")
    expect(normalized.hashtags).toEqual(["LocalFirst"])
    expect(normalized.html).toContain("<strong>Deep dive</strong>")
    expect(normalized.html).toContain('href="https://suhui.dev/docs/local-first"')
    expect(normalized.html).toContain(">suhui.dev/docs/local-first</a>")
    expect(normalized.html).toContain('href="https://x.com/hashtag/LocalFirst"')
  })

  it("extracts photos, highest-bitrate MP4 videos, and animated GIFs matching Suhui EntryModel media", () => {
    const tweet = makeTweet({
      id: "30001",
      user: bob,
      fullText: "Demo clip + screenshot https://t.co/media999",
      media: [
        {
          type: "photo",
          url: "https://t.co/media999",
          media_url_https: "https://pbs.twimg.com/media/photo1.jpg",
          original_info: { width: 1600, height: 900 },
          ext_alt_text: "Architecture diagram",
        },
        {
          type: "video",
          url: "https://t.co/media999",
          media_url_https: "https://pbs.twimg.com/ext_tw_video_thumb/poster.jpg",
          original_info: { width: 1280, height: 720 },
          video_info: {
            duration_millis: 15400,
            variants: [
              {
                content_type: "application/x-mpegURL",
                url: "https://video.twimg.com/ext_tw_video/1/pl/master.m3u8",
              },
              {
                bitrate: 432000,
                content_type: "video/mp4",
                url: "https://video.twimg.com/ext_tw_video/1/vid/480x270/low.mp4",
              },
              {
                bitrate: 2176000,
                content_type: "video/mp4",
                url: "https://video.twimg.com/ext_tw_video/1/vid/1280x720/high.mp4",
              },
            ],
          },
        },
        {
          type: "animated_gif",
          url: "https://t.co/media999",
          media_url_https: "https://pbs.twimg.com/tweet_video_thumb/gif.jpg",
          original_info: { width: 498, height: 280 },
          video_info: {
            variants: [
              {
                bitrate: 0,
                content_type: "video/mp4",
                url: "https://video.twimg.com/tweet_video/loop.mp4",
              },
            ],
          },
        },
      ],
    })

    const normalized = normalizeTweetResult(tweet)!
    expect(normalized.text).toBe("Demo clip + screenshot")
    expect(normalized.media).toEqual([
      {
        type: "photo",
        url: "https://pbs.twimg.com/media/photo1.jpg",
        width: 1600,
        height: 900,
        mediaKind: "photo",
        altText: "Architecture diagram",
      },
      {
        type: "video",
        url: "https://video.twimg.com/ext_tw_video/1/vid/1280x720/high.mp4",
        preview_image_url: "https://pbs.twimg.com/ext_tw_video_thumb/poster.jpg",
        width: 1280,
        height: 720,
        mediaKind: "video",
        altText: undefined,
        durationMs: 15400,
      },
      {
        type: "video",
        url: "https://video.twimg.com/tweet_video/loop.mp4",
        preview_image_url: "https://pbs.twimg.com/tweet_video_thumb/gif.jpg",
        width: 498,
        height: 280,
        mediaKind: "animated_gif",
        altText: undefined,
        durationMs: undefined,
      },
    ])

    const [entry] = mergeSelfThreads([normalized])
    // EntryModel media stays strictly aligned with Suhui MediaModel keys.
    expect(entry!.media).toEqual([
      {
        type: "photo",
        url: "https://pbs.twimg.com/media/photo1.jpg",
        width: 1600,
        height: 900,
      },
      {
        type: "video",
        url: "https://video.twimg.com/ext_tw_video/1/vid/1280x720/high.mp4",
        preview_image_url: "https://pbs.twimg.com/ext_tw_video_thumb/poster.jpg",
        width: 1280,
        height: 720,
      },
      {
        type: "video",
        url: "https://video.twimg.com/tweet_video/loop.mp4",
        preview_image_url: "https://pbs.twimg.com/tweet_video_thumb/gif.jpg",
        width: 498,
        height: 280,
      },
    ])
  })

  it("extracts retweet metadata, embedded quote tweets, and link summary cards safely", () => {
    const quoted = makeTweet({
      id: "40000",
      user: bob,
      fullText: "Original insight with <script>alert(1)</script> safely escaped.",
      wrapWithVisibilityResults: true,
    })

    const originalWithQuote = makeTweet({
      id: "40001",
      user: alice,
      fullText: "Great take by @bob_ml! https://t.co/quote40000",
      urls: [
        {
          url: "https://t.co/quote40000",
          expanded_url: "https://x.com/bob_ml/status/40000",
          display_url: "x.com/bob_ml/status/…",
        },
      ],
      quotedTweet: quoted,
      quotedPermalinkUrl: "https://t.co/quote40000",
      card: {
        legacy: {
          binding_values: [
            { key: "title", value: { string_value: "Designing Local-First Apps" } },
            { key: "description", value: { string_value: "Practical SQLite patterns" } },
            { key: "vanity_url", value: { string_value: "suhui.dev" } },
            { key: "card_url", value: { string_value: "https://suhui.dev/blog/sqlite" } },
          ],
        },
      },
    })

    const retweetWrapper = makeTweet({
      id: "40002",
      user: bob,
      fullText: "RT @alice_dev: Great take...",
      retweetedTweet: originalWithQuote,
    })

    const normalized = normalizeTweetResult(retweetWrapper)!
    expect(normalized.id).toBe("40001")
    expect(normalized.author.handle).toBe("alice_dev")
    expect(normalized.retweetedBy?.handle).toBe("bob_ml")
    expect(normalized.text).toBe("Great take by @bob_ml!")
    expect(normalized.quotedTweet?.id).toBe("40000")
    expect(normalized.card).toMatchObject({
      title: "Designing Local-First Apps",
      domain: "suhui.dev",
      url: "https://suhui.dev/blog/sqlite",
    })

    const [entry] = mergeSelfThreads([normalized])
    expect(entry!.contentHtml).toContain('class="x-retweet-banner"')
    expect(entry!.contentHtml).toContain("Retweeted by Bob Lin (@bob_ml)")
    expect(entry!.contentHtml).toContain('class="x-quote-tweet"')
    expect(entry!.contentHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;")
    expect(entry!.contentHtml).not.toContain("<script>")
    expect(entry!.contentHtml).toContain('class="x-link-card"')
    expect(entry!.authorUrl).toBe("https://x.com/alice_dev")
  })

  it("merges author self-threads into multi-part HTML without merging replies to other authors or retweets", () => {
    const part1 = normalizeTweetResult(
      makeTweet({
        id: "50001",
        conversationId: "50001",
        user: alice,
        fullText: "1/ Here is how we built zero-Electron X fetching.",
        createdAt: "Fri Dec 18 10:00:00 +0000 2026",
        media: [
          {
            type: "photo",
            url: "https://t.co/p1",
            media_url_https: "https://pbs.twimg.com/media/part1.jpg",
          },
        ],
      }),
    )!
    const part2 = normalizeTweetResult(
      makeTweet({
        id: "50002",
        conversationId: "50001",
        inReplyToStatusId: "50001",
        inReplyToUserId: "u_alice",
        user: alice,
        fullText: "2/ Credentials are encrypted with AES-256-GCM.",
        createdAt: "Fri Dec 18 10:01:00 +0000 2026",
      }),
    )!
    const part3 = normalizeTweetResult(
      makeTweet({
        id: "50003",
        conversationId: "50001",
        inReplyToStatusId: "50002",
        inReplyToUserId: "u_alice",
        user: alice,
        fullText: "3/ Polling is strictly read-only and throttled.",
        createdAt: "Fri Dec 18 10:02:00 +0000 2026",
        media: [
          {
            type: "photo",
            url: "https://t.co/p3",
            media_url_https: "https://pbs.twimg.com/media/part3.jpg",
          },
        ],
      }),
    )!

    // Alice replying to Bob in the same conversation must NOT merge into Alice's self-thread.
    const aliceReplyToBob = normalizeTweetResult(
      makeTweet({
        id: "50010",
        conversationId: "50001",
        inReplyToStatusId: "50009",
        inReplyToUserId: "u_bob",
        user: alice,
        fullText: "@bob_ml Thanks for the question!",
        createdAt: "Fri Dec 18 10:15:00 +0000 2026",
      }),
    )!

    // Bob's reply in the same conversation must stay separate too.
    const bobReply = normalizeTweetResult(
      makeTweet({
        id: "50009",
        conversationId: "50001",
        inReplyToStatusId: "50003",
        inReplyToUserId: "u_alice",
        user: bob,
        fullText: "Nice architecture!",
        createdAt: "Fri Dec 18 10:10:00 +0000 2026",
      }),
    )!

    // Feed arrives in reverse chronological order (typical for UserTweets / HomeLatestTimeline).
    const entries = mergeSelfThreads([aliceReplyToBob, bobReply, part3, part2, part1])
    expect(entries).toHaveLength(3)

    const thread = entries.find((item) => item.id === "50001")!
    expect(thread.isThread).toBe(true)
    expect(thread.partCount).toBe(3)
    expect(thread.threadTweetIds).toEqual(["50001", "50002", "50003"])
    expect(thread.media.map((m) => m.url)).toEqual([
      "https://pbs.twimg.com/media/part1.jpg",
      "https://pbs.twimg.com/media/part3.jpg",
    ])
    expect(thread.contentHtml).toContain('class="x-tweet x-thread"')
    expect(thread.contentHtml).toContain('data-x-part-index="1"')
    expect(thread.contentHtml).toContain('data-x-part-index="2"')
    expect(thread.contentHtml).toContain('data-x-part-index="3"')
    expect(thread.contentHtml.match(/<hr class="x-thread-separator" \/>/g)).toHaveLength(2)

    // Verify clean HighlightAnchor plain-text projection compatibility.
    expect(articleText(thread.contentHtml)).toBe(
      "1/ Here is how we built zero-Electron X fetching. 2/ Credentials are encrypted with AES-256-GCM. 3/ Polling is strictly read-only and throttled.",
    )
  })

  it("extracts focal tweet self-thread and structured top replies from TweetDetail responses", () => {
    const focal1 = makeTweet({
      id: "60001",
      conversationId: "60001",
      user: alice,
      fullText: "Launching our new reader engine today!",
      createdAt: "Fri Dec 18 12:00:00 +0000 2026",
      favoriteCount: 500,
    })
    const focal2 = makeTweet({
      id: "60002",
      conversationId: "60001",
      inReplyToStatusId: "60001",
      inReplyToUserId: "u_alice",
      user: alice,
      fullText: "Open source repo link in the thread.",
      createdAt: "Fri Dec 18 12:01:00 +0000 2026",
    })
    const topReply = makeTweet({
      id: "60010",
      conversationId: "60001",
      inReplyToStatusId: "60001",
      inReplyToUserId: "u_alice",
      user: bob,
      fullText: "Congrats! Does it work headless on Linux servers?",
      createdAt: "Fri Dec 18 12:05:00 +0000 2026",
      favoriteCount: 84,
      replyCount: 3,
      retweetCount: 5,
    })
    const promotedReply = makeTweet({
      id: "60099",
      conversationId: "60001",
      user: promoUser,
      fullText: "Sponsored reply ad",
    })

    const detailPayload = {
      data: {
        threaded_conversation_with_injections_v2: {
          instructions: [
            {
              type: "TimelineAddEntries",
              entries: [
                {
                  entryId: "tweet-60001",
                  content: {
                    entryType: "TimelineTimelineItem",
                    itemContent: {
                      tweet_results: { result: focal1 },
                    },
                  },
                },
                {
                  entryId: "conversationthread-60002",
                  content: {
                    entryType: "TimelineTimelineModule",
                    items: [
                      {
                        entryId: "conversationthread-60002-tweet-60002",
                        item: {
                          itemContent: {
                            tweet_results: { result: focal2 },
                          },
                        },
                      },
                    ],
                  },
                },
                {
                  entryId: "conversationthread-60010",
                  content: {
                    entryType: "TimelineTimelineModule",
                    items: [
                      {
                        entryId: "conversationthread-60010-tweet-60010",
                        item: {
                          itemContent: {
                            tweet_results: { result: topReply },
                          },
                        },
                      },
                      {
                        entryId: "conversationthread-60010-promoted-60099",
                        item: {
                          itemContent: {
                            promotedMetadata: { impressionId: "ad_reply_1" },
                            tweet_results: { result: promotedReply },
                          },
                        },
                      },
                    ],
                  },
                },
                {
                  entryId: "cursor-bottom-replies",
                  content: {
                    entryType: "TimelineTimelineCursor",
                    cursorType: "Bottom",
                    value: "REPLIES_NEXT_CURSOR",
                  },
                },
              ],
            },
          ],
        },
      },
    }

    const detail = parseTweetDetailResponse(detailPayload, {
      focalTweetId: "60001",
      fetchedAt: 1_760_000_500_000,
    })

    expect(detail.filteredPromotedCount).toBe(1)
    expect(detail.focalTweet?.isThread).toBe(true)
    expect(detail.focalTweet?.threadTweetIds).toEqual(["60001", "60002"])
    expect(detail.replies).toHaveLength(1)
    expect(detail.replies[0]).toMatchObject({
      id: "60010",
      parentId: "60001",
      authorName: "Bob Lin",
      authorHandle: "bob_ml",
      likeCount: 84,
      replyCount: 3,
      retweetCount: 5,
    })
    expect(detail.replies[0]!.contentHtml).toContain("headless on Linux servers?")
    expect(detail.bottomCursor).toBe("REPLIES_NEXT_CURSOR")
  })

  it("parses user lists and user profile responses and uses 0 for missing timestamps", () => {
    const listsPayload = {
      data: {
        viewer: {
          list_management_timeline: {
            timeline: {
              instructions: [
                {
                  type: "TimelineAddEntries",
                  entries: [
                    {
                      entryId: "list-module-1",
                      content: {
                        items: [
                          {
                            item: {
                              itemContent: {
                                list: {
                                  id_str: "123456789",
                                  name: "AI Researchers",
                                  description: "Core ML papers & discussion",
                                  member_count: 48,
                                  subscriber_count: 120,
                                  mode: "Private",
                                  user_results: { result: alice },
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    }

    const lists = parseUserListsResponse(listsPayload)
    expect(lists).toEqual([
      {
        id: "123456789",
        name: "AI Researchers",
        description: "Core ML papers & discussion",
        memberCount: 48,
        subscriberCount: 120,
        isPrivate: true,
        ownerHandle: "alice_dev",
        ownerName: "Alice Chen",
        bannerUrl: null,
        sourceUrl: "x://list/123456789",
        webUrl: "https://x.com/i/lists/123456789",
      },
    ])

    const profile = extractUserProfileFromResponse({
      data: { user: { result: bob } },
    })
    expect(profile).toMatchObject({
      id: "u_bob",
      handle: "bob_ml",
      name: "Bob Lin",
    })

    // Missing/invalid timestamp must resolve to 0 (never Date.now()).
    const undated = normalizeTweetResult(
      makeTweet({ id: "70001", user: alice, fullText: "Undated", createdAt: "" }),
    )!
    expect(undated.publishedAt).toBe(0)
  })

  it('embeds <figure class="x-tweet-media"> inline in contentHtml for photos, videos, threads, and quoted tweets while keeping media array intact', () => {
    const quotedWithPhoto = makeTweet({
      id: "80000",
      user: bob,
      fullText: "Quoted visual https://t.co/qpic",
      media: [
        {
          type: "photo",
          url: "https://t.co/qpic",
          media_url_https: "https://pbs.twimg.com/media/quoted-chart.jpg",
          original_info: { width: 1000, height: 600 },
          ext_alt_text: "Quarterly chart",
        },
      ],
    })

    const rootWithPhotoAndVideo = makeTweet({
      id: "80001",
      conversationId: "80001",
      user: alice,
      fullText: "Part 1 with media https://t.co/p1m",
      createdAt: "Fri Dec 18 16:00:00 +0000 2026",
      media: [
        {
          type: "photo",
          url: "https://t.co/p1m",
          media_url_https: "https://pbs.twimg.com/media/root-photo.jpg",
          original_info: { width: 1200, height: 800 },
        },
        {
          type: "video",
          url: "https://t.co/p1m",
          media_url_https: "https://pbs.twimg.com/ext_tw_video_thumb/demo-poster.jpg",
          original_info: { width: 1280, height: 720 },
          video_info: {
            duration_millis: 9200,
            variants: [
              {
                bitrate: 2176000,
                content_type: "video/mp4",
                url: "https://video.twimg.com/ext_tw_video/80001/high.mp4",
              },
            ],
          },
        },
      ],
      quotedTweet: quotedWithPhoto,
    })

    const threadPart2TextOnly = makeTweet({
      id: "80002",
      conversationId: "80001",
      inReplyToStatusId: "80001",
      inReplyToUserId: "u_alice",
      user: alice,
      fullText: "Part 2 text only without media.",
      createdAt: "Fri Dec 18 16:01:00 +0000 2026",
    })

    const [entry] = mergeSelfThreads([
      normalizeTweetResult(rootWithPhotoAndVideo)!,
      normalizeTweetResult(threadPart2TextOnly)!,
    ])

    // Root/thread media rendered inline for iOS & Remote Web readers.
    expect(entry!.contentHtml).toContain(
      '<figure class="x-tweet-media"><img src="https://pbs.twimg.com/media/root-photo.jpg" width="1200" height="800" loading="lazy" alt="" /><video controls playsinline poster="https://pbs.twimg.com/ext_tw_video_thumb/demo-poster.jpg"><source src="https://video.twimg.com/ext_tw_video/80001/high.mp4" type="video/mp4" /></video></figure>',
    )
    // Quoted tweet media rendered inline inside blockquote.
    expect(entry!.contentHtml).toContain(
      '<figure class="x-tweet-media"><img src="https://pbs.twimg.com/media/quoted-chart.jpg" width="1000" height="600" loading="lazy" alt="Quarterly chart" /></figure></blockquote>',
    )
    // Entry media array remains strictly unchanged for Desktop gallery (`noMedia={mediaCount > 0}`).
    expect(entry!.media).toEqual([
      {
        type: "photo",
        url: "https://pbs.twimg.com/media/root-photo.jpg",
        width: 1200,
        height: 800,
      },
      {
        type: "video",
        url: "https://video.twimg.com/ext_tw_video/80001/high.mp4",
        preview_image_url: "https://pbs.twimg.com/ext_tw_video_thumb/demo-poster.jpg",
        width: 1280,
        height: 720,
      },
    ])

    // Text-only tweet omits <figure class="x-tweet-media"> completely.
    const [textOnlyEntry] = mergeSelfThreads([normalizeTweetResult(threadPart2TextOnly)!])
    expect(textOnlyEntry!.contentHtml).not.toContain('class="x-tweet-media"')
  })

  it("parses live x-web Relay response shapes (details, counts, media_entities2, listsManagementQuery, ListTimeline, UserTweets, TweetDetail)", () => {
    const relayTweet = {
      __typename: "Tweet",
      rest_id: "2133310413286822280",
      core: {
        user_results: {
          result: {
            __typename: "User",
            rest_id: "783214",
            core: { name: "X", screen_name: "X" },
            avatar: { image_url: "https://pbs.twimg.com/profile_images/x.jpg" },
            profile_bio: { description: "what's happening?!" },
            relationship_counts: { followers: 60545004, following: 1 },
            verification: { is_blue_verified: true },
          },
        },
      },
      details: {
        created_at_ms: 1797455812000,
        full_text: "i’m evolving\n\n@XMoney now available  https://t.co/DkfoglxHUy",
        hashtag_entities: [{ text: "XMoney", indices: [0, 7] }],
      },
      counts: {
        favorite_count: 6781,
        retweet_count: 742,
        reply_count: 785,
        quote_count: 176,
        bookmark_count: 487,
      },
      legacy: { entities: {}, lang: "en" },
      mention_entities: [{ screen_name: "XMoney" }],
      url_entities: [],
      media_entities2: [
        {
          type: "video",
          indices: [37, 60],
          media_url_https:
            "https://pbs.twimg.com/amplify_video_thumb/2133286423922892801/poster.jpg",
          original_info: { width: 1920, height: 1080 },
          video_info: {
            duration_millis: 44533,
            variants: [
              {
                bitrate: 2176000,
                content_type: "video/mp4",
                url: "https://video.twimg.com/amplify_video/2133286423922892801/vid/1280x720.mp4",
              },
            ],
          },
        },
      ],
      views: { count: "2718796" },
    }

    // 1. UserTweets (`user_result_by_screen_name.result.profile_with_replies_timeline_v2`)
    const userTweetsPayload = {
      data: {
        user_result_by_screen_name: {
          result: {
            __typename: "User",
            profile_with_replies_timeline_v2: {
              timeline: {
                instructions: [
                  {
                    __typename: "TimelineAddEntries",
                    entries: [
                      {
                        entry_id: "tweet-2133310413286822280",
                        content: {
                          __typename: "TimelineTimelineItem",
                          itemContent: {
                            __typename: "TimelineTweet",
                            tweet_results: { result: relayTweet },
                          },
                        },
                      },
                      {
                        entry_id: "cursor-bottom-1",
                        content: {
                          __typename: "TimelineTimelineCursor",
                          cursor_type: "Bottom",
                          value: "RELAY_BOTTOM_CURSOR",
                        },
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
      },
    }

    const userPage = parseTimelineResponse(userTweetsPayload, 1_760_000_000_000)
    expect(userPage.entries).toHaveLength(1)
    expect(userPage.cursors.bottom).toBe("RELAY_BOTTOM_CURSOR")
    expect(userPage.entries[0]!).toMatchObject({
      id: "2133310413286822280",
      author: "X",
      authorHandle: "X",
      publishedAt: 1797455812000,
    })
    expect(userPage.rawTweets[0]!.text).toBe("i’m evolving\n\n@XMoney now available")
    expect(userPage.rawTweets[0]!.metrics).toMatchObject({
      likeCount: 6781,
      retweetCount: 742,
      replyCount: 785,
      quoteCount: 176,
      bookmarkCount: 487,
      viewCount: 2718796,
    })
    expect(userPage.entries[0]!.media).toEqual([
      {
        type: "video",
        url: "https://video.twimg.com/amplify_video/2133286423922892801/vid/1280x720.mp4",
        preview_image_url:
          "https://pbs.twimg.com/amplify_video_thumb/2133286423922892801/poster.jpg",
        width: 1920,
        height: 1080,
      },
    ])

    // 2. ListTimeline (`data.list_by_rest_id_v2.tweets_timeline.timeline.instructions`)
    const listPage = parseTimelineResponse({
      data: {
        list_by_rest_id_v2: {
          tweets_timeline: {
            timeline: {
              instructions: [
                {
                  __typename: "TimelineAddEntries",
                  entries: [
                    {
                      entry_id: "tweet-2133310413286822280",
                      content: {
                        __typename: "TimelineTimelineItem",
                        itemContent: { tweet_results: { result: relayTweet } },
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    })
    expect(listPage.entries).toHaveLength(1)

    // 3. listsManagementQuery (`data.viewer_v2.list_management_timeline` with `rest_id`, `accessibility`, `members_context`, `owner_results`)
    const relayLists = parseUserListsResponse({
      data: {
        viewer_v2: {
          list_management_timeline: {
            timeline: {
              instructions: [
                {
                  __typename: "TimelineAddEntries",
                  entries: [
                    {
                      entry_id: "owned-subscribed-list-module",
                      content: {
                        __typename: "TimelineTimelineModule",
                        items: [
                          {
                            entry_id: "list-item-1",
                            item: {
                              itemContent: {
                                __typename: "TimelineTwitterList",
                                list: {
                                  rest_id: "987654321",
                                  name: "AI Builders",
                                  accessibility: "Private",
                                  members_context: "1.2K members",
                                  followers_context: "450 followers",
                                  owner_results: {
                                    result: {
                                      __typename: "User",
                                      rest_id: "u_owner",
                                      core: { screen_name: "builder", name: "Builder" },
                                    },
                                  },
                                  default_banner_media_results: {
                                    result: {
                                      media_info: {
                                        original_img_url: "https://pbs.twimg.com/list-banner.jpg",
                                      },
                                    },
                                  },
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    })
    expect(relayLists).toEqual([
      {
        id: "987654321",
        name: "AI Builders",
        description: null,
        memberCount: 1200,
        subscriberCount: 450,
        isPrivate: true,
        ownerHandle: "builder",
        ownerName: "Builder",
        bannerUrl: "https://pbs.twimg.com/list-banner.jpg",
        sourceUrl: "x://list/987654321",
        webUrl: "https://x.com/i/lists/987654321",
      },
    ])

    // 4. TweetDetail returning focal tweet at `data.tweet_result_by_rest_id.result`
    const detail = parseTweetDetailResponse(
      {
        data: {
          tweet_result_by_rest_id: { result: relayTweet },
          threaded_conversation_with_injections_v2: {
            instructions: [
              {
                __typename: "TimelineAddEntries",
                entries: [
                  {
                    entry_id: "conversationthread-90001",
                    content: {
                      __typename: "TimelineTimelineModule",
                      items: [
                        {
                          entry_id: "conversationthread-90001-tweet-90001",
                          item: {
                            itemContent: {
                              tweet_results: {
                                result: {
                                  __typename: "Tweet",
                                  rest_id: "90001",
                                  core: {
                                    user_results: { result: bob },
                                  },
                                  details: {
                                    created_at_ms: 1797455900000,
                                    full_text: "Great launch!",
                                  },
                                  counts: { favorite_count: 15, reply_count: 1, retweet_count: 2 },
                                  reply_to_results: { rest_id: "2133310413286822280" },
                                },
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                ],
              },
            ],
          },
        },
      },
      { focalTweetId: "2133310413286822280", fetchedAt: 1_760_000_000_000 },
    )
    expect(detail.focalTweet?.id).toBe("2133310413286822280")
    expect(detail.replies).toHaveLength(1)
    expect(detail.replies[0]).toMatchObject({
      id: "90001",
      parentId: "2133310413286822280",
      authorHandle: "bob_ml",
      likeCount: 15,
    })
  })

  it("handles unaliased TimelineTimelineItem.content (tweets, promoted filtering, cursors, TimelineAddToModule, and lists) and entity-shifted media_entities2 indices", () => {
    const rawEntityText = "R&amp;D &lt;v2&gt; photo https://t.co/entity123"
    const tcoStart = rawEntityText.indexOf("https://t.co/entity123")
    const tcoEnd = rawEntityText.length

    const tweetWithEntityMedia = {
      __typename: "Tweet",
      rest_id: "91001",
      core: {
        user_results: { result: alice },
      },
      details: {
        created_at_ms: 1797456000000,
        full_text: rawEntityText,
        lang: "en",
      },
      counts: { favorite_count: 42, reply_count: 3, retweet_count: 5, quote_count: 1 },
      media_entities2: [
        {
          type: "photo",
          indices: [tcoStart, tcoEnd],
          media_url_https: "https://pbs.twimg.com/media/rd-photo.jpg",
          original_info: { width: 800, height: 600 },
        },
      ],
    }

    const moduleReplyTweet = {
      __typename: "Tweet",
      rest_id: "91002",
      core: {
        user_results: { result: bob },
      },
      details: {
        created_at_ms: 1797456060000,
        full_text: "Follow-up inside unaliased module item",
        lang: "en",
      },
      counts: { favorite_count: 7, reply_count: 0, retweet_count: 1, quote_count: 0 },
    }

    const promotedTweet = {
      __typename: "Tweet",
      rest_id: "91999",
      core: {
        user_results: { result: promoUser },
      },
      details: {
        created_at_ms: 1797456100000,
        full_text: "Ad under unaliased content.content",
      },
    }

    const unaliasedTimelinePayload = {
      data: {
        home: {
          home_timeline_urt: {
            instructions: [
              {
                __typename: "TimelineAddEntries",
                entries: [
                  {
                    entry_id: "tweet-91001",
                    content: {
                      __typename: "TimelineTimelineItem",
                      content: {
                        __typename: "TimelineTweet",
                        tweet_results: { result: tweetWithEntityMedia },
                      },
                    },
                  },
                  {
                    entry_id: "tweet-91999",
                    content: {
                      __typename: "TimelineTimelineItem",
                      content: {
                        __typename: "TimelineTweet",
                        promoted_metadata: { impression_id: "imp_unaliased_1" },
                        tweet_results: { result: promotedTweet },
                      },
                    },
                  },
                  {
                    entry_id: "cursor-bottom-unaliased",
                    content: {
                      __typename: "TimelineTimelineItem",
                      content: {
                        __typename: "TimelineTimelineCursor",
                        cursor_type: "Bottom",
                        value: "UNALIASED_BOTTOM_CURSOR",
                      },
                    },
                  },
                ],
              },
              {
                __typename: "TimelineAddToModule",
                module_items: [
                  {
                    entry_id: "mod-item-91002",
                    item: {
                      __typename: "TimelineTimelineItem",
                      content: {
                        __typename: "TimelineTweet",
                        tweet_results: { result: moduleReplyTweet },
                      },
                    },
                  },
                  {
                    entry_id: "mod-item-91998",
                    item: {
                      __typename: "TimelineTimelineItem",
                      content: {
                        __typename: "TimelineTweet",
                        promoted_metadata: { impression_id: "imp_unaliased_mod" },
                        tweet_results: { result: promotedTweet },
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      },
    }

    const page = parseTimelineResponse(unaliasedTimelinePayload, 1_760_000_000_000)
    expect(page.filteredPromotedCount).toBe(2)
    expect(page.cursors.bottom).toBe("UNALIASED_BOTTOM_CURSOR")
    expect(page.entries.map((entry) => entry.id)).toEqual(["91001", "91002"])
    expect(page.rawTweets[0]!.text).toBe("R&D <v2> photo")
    expect(page.rawTweets[0]!.text).not.toContain("t.co/entity123")
    expect(page.rawTweets[0]!.lang).toBe("en")
    expect(page.entries[0]!.media).toEqual([
      {
        type: "photo",
        url: "https://pbs.twimg.com/media/rd-photo.jpg",
        width: 800,
        height: 600,
      },
    ])

    const unaliasedLists = parseUserListsResponse({
      data: {
        viewer_v2: {
          list_management_timeline: {
            timeline: {
              instructions: [
                {
                  __typename: "TimelineAddEntries",
                  entries: [
                    {
                      entry_id: "list-direct-1",
                      content: {
                        __typename: "TimelineTimelineItem",
                        content: {
                          __typename: "TimelineTwitterList",
                          list: {
                            rest_id: "111222333",
                            name: "Direct List",
                            accessibility: "Public",
                            members_context: "12 members",
                            followers_context: "3 followers",
                          },
                        },
                      },
                    },
                    {
                      entry_id: "list-module-unaliased",
                      content: {
                        __typename: "TimelineTimelineModule",
                        items: [
                          {
                            entry_id: "list-mod-item-2",
                            item: {
                              __typename: "TimelineTimelineItem",
                              content: {
                                __typename: "TimelineTwitterList",
                                list: {
                                  rest_id: "444555666",
                                  name: "Module List",
                                  accessibility: "Private",
                                  members_context: "80 members",
                                  followers_context: "20 followers",
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    })

    expect(unaliasedLists.map((l) => ({ id: l.id, name: l.name, isPrivate: l.isPrivate }))).toEqual(
      [
        { id: "111222333", name: "Direct List", isPrivate: false },
        { id: "444555666", name: "Module List", isPrivate: true },
      ],
    )
  })

  it("extracts optional following relationship state from UserByScreenName responses", () => {
    const relayProfile = extractUserProfileFromResponse({
      data: {
        user_result_by_screen_name: {
          result: {
            __typename: "User",
            rest_id: "44196397",
            core: { screen_name: "karpathy", name: "Andrej Karpathy" },
            relationship_perspectives: { following: true },
          },
        },
      },
    })
    expect(relayProfile).toMatchObject({
      id: "44196397",
      handle: "karpathy",
      name: "Andrej Karpathy",
      following: true,
    })

    const legacyProfile = extractUserProfileFromResponse({
      data: {
        user: {
          result: {
            __typename: "User",
            rest_id: "999",
            legacy: {
              screen_name: "not_followed",
              name: "Not Followed",
              following: false,
            },
          },
        },
      },
    })
    expect(legacyProfile).toMatchObject({
      id: "999",
      handle: "not_followed",
      following: false,
    })

    const unknownFollowing = extractUserProfileFromResponse({
      data: {
        user: {
          result: {
            __typename: "User",
            rest_id: "1000",
            legacy: { screen_name: "plain_user", name: "Plain User" },
          },
        },
      },
    })
    expect(unknownFollowing?.following).toBeUndefined()
  })

  describe("X Articles parsing & safe Draft.js rendering", () => {
    it("renders Draft.js blocks, grouped lists/code, inline styles/links, CJK+emoji code-point offsets, and atomic entities safely", () => {
      const contentState = {
        blocks: [
          { key: "h1", text: "架构总览", type: "header-one" },
          { key: "h2", text: "核心原理", type: "header-two" },
          { key: "h3", text: "细节分析", type: "header-three" },
          { key: "h4", text: "补充说明", type: "header-four" },
          {
            key: "p1",
            text: "🔥你好 World 链接与样式",
            type: "unstyled",
            inline_style_ranges: [
              // Code-point offsets: 🔥(0) 你(1) 好(2) space(3) W(4)..d(8)
              { offset: 0, length: 3, style: "Bold" },
              { offset: 4, length: 5, style: "ITALIC" },
              { offset: 4, length: 5, style: "Underline" },
              { offset: 10, length: 2, style: "Code" },
              { offset: 13, length: 2, style: "Strikethrough" },
            ],
            entity_ranges: [{ key: 0, offset: 10, length: 2 }],
          },
          { key: "spacer", text: "   ", type: "unstyled" },
          { key: "bq", text: "Local-first software lasts longer.", type: "blockquote" },
          { key: "ul1", text: "Bullet A", type: "unordered-list-item" },
          { key: "ul2", text: "Bullet B", type: "unordered-list-item" },
          { key: "ol1", text: "Step 1", type: "ordered-list-item" },
          { key: "ol2", text: "Step 2", type: "ordered-list-item" },
          { key: "cb1", text: "const x = 1 < 2;", type: "code-block" },
          { key: "cb2", text: "console.log(x);", type: "code-block" },
          {
            key: "a_media",
            text: " ",
            type: "atomic",
            entity_ranges: [{ key: 1, offset: 0, length: 1 }],
          },
          {
            key: "a_video",
            text: " ",
            type: "atomic",
            entity_ranges: [{ key: 2, offset: 0, length: 1 }],
          },
          {
            key: "a_md",
            text: " ",
            type: "atomic",
            entity_ranges: [{ key: 3, offset: 0, length: 1 }],
          },
          {
            key: "a_tweet",
            text: " ",
            type: "atomic",
            entity_ranges: [{ key: 4, offset: 0, length: 1 }],
          },
          {
            key: "a_link",
            text: " ",
            type: "atomic",
            entity_ranges: [{ key: 5, offset: 0, length: 1 }],
          },
          {
            key: "a_div",
            text: " ",
            type: "atomic",
            entity_ranges: [{ key: 6, offset: 0, length: 1 }],
          },
        ],
        entity_map: [
          {
            key: "0",
            value: { type: "LINK", data: { url: "https://suhui.app/docs?a=1&b=2" } },
          },
          {
            key: "1",
            value: {
              type: "MEDIA",
              data: {
                caption: 'Diagram <1> "alpha"',
                media_items: [{ media_id: "img_1", media_category: "DraftTweetImage" }],
              },
            },
          },
          {
            key: "2",
            value: {
              type: "MEDIA",
              data: {
                caption: "Demo clip",
                media_items: [{ media_id: "vid_1", media_category: "DraftTweetVideo" }],
              },
            },
          },
          {
            key: "3",
            value: {
              type: "MARKDOWN",
              data: {
                markdown: [
                  "### Code Sample",
                  "",
                  "```ts",
                  'const tag = "<script>alert(1)</script>";',
                  "```",
                  "",
                  "- Item **one** with [safe](https://example.com) and `code`",
                  "- Item [bad](javascript:alert(1)) & <b>raw</b>",
                ].join("\n"),
              },
            },
          },
          {
            key: "4",
            value: { type: "TWEET", data: { tweet_id: "1899999999999" } },
          },
          {
            key: "5",
            value: {
              type: "LINK",
              data: {
                url: "https://sqlite.org/wal.html",
                title: "SQLite WAL",
                caption: "Write-Ahead Logging",
              },
            },
          },
          {
            key: "6",
            value: { type: "DIVIDER", data: {} },
          },
        ],
      }

      const mediaEntities = [
        {
          media_id: "img_1",
          media_info: {
            __typename: "ApiImage",
            original_img_url: "https://pbs.twimg.com/media/article-diagram.png",
            alt_text: 'Arch "v2"',
            original_img_width: 1600,
            original_img_height: 900,
          },
        },
        {
          media_id: "vid_1",
          media_info: {
            __typename: "ApiVideo",
            preview_image: { original_img_url: "https://pbs.twimg.com/media/video-poster.jpg" },
            variants: [
              {
                bit_rate: 832000,
                content_type: "video/mp4",
                url: "https://video.twimg.com/low.mp4",
              },
              {
                bit_rate: 2176000,
                content_type: "video/mp4",
                url: "https://video.twimg.com/high.mp4",
              },
            ],
          },
        },
      ]

      const html = renderDraftJsContentStateToHtml(contentState, mediaEntities)

      expect(html).toContain("<h1>架构总览</h1><h2>核心原理</h2><h3>细节分析</h3><h4>补充说明</h4>")
      // CJK + emoji surrogate pair must remain intact inside <strong>
      expect(html).toContain("<strong>🔥你好</strong>")
      expect(html).toContain("<em><u>World</u></em>")
      expect(html).toContain(
        '<a href="https://suhui.app/docs?a=1&amp;b=2" target="_blank" rel="noopener noreferrer"><code>链接</code></a>',
      )
      expect(html).toContain("<del>样式</del>")
      expect(html).toContain("<blockquote><p>Local-first software lasts longer.</p></blockquote>")
      expect(html).toContain("<ul><li>Bullet A</li><li>Bullet B</li></ul>")
      expect(html).toContain("<ol><li>Step 1</li><li>Step 2</li></ol>")
      expect(html).toContain("<pre><code>const x = 1 &lt; 2;\nconsole.log(x);</code></pre>")
      expect(html).toContain(
        '<figure class="x-article-media"><img src="https://pbs.twimg.com/media/article-diagram.png" width="1600" height="900" loading="lazy" alt="Arch &quot;v2&quot;" /><figcaption>Diagram &lt;1&gt; &quot;alpha&quot;</figcaption></figure>',
      )
      expect(html).toContain(
        '<figure class="x-article-media"><video controls playsinline poster="https://pbs.twimg.com/media/video-poster.jpg"><source src="https://video.twimg.com/high.mp4" type="video/mp4" /></video><figcaption>Demo clip</figcaption></figure>',
      )
      expect(html).toContain(
        '<h3>Code Sample</h3><pre><code class="language-ts">const tag = &quot;&lt;script&gt;alert(1)&lt;/script&gt;&quot;;</code></pre>',
      )
      expect(html).toContain(
        '<li>Item <strong>one</strong> with <a href="https://example.com/" target="_blank" rel="noopener noreferrer">safe</a> and <code>code</code></li>',
      )
      // Unsafe javascript: links and raw HTML in markdown must never pass through unescaped
      expect(html).not.toContain("javascript:")
      expect(html).not.toContain("<script>")
      expect(html).not.toContain("<b>raw</b>")
      expect(html).toContain("<li>Item bad &amp; &lt;b&gt;raw&lt;/b&gt;</li>")
      expect(html).toContain(
        '<aside class="x-article-tweet-embed" data-x-embed-tweet-id="1899999999999"><a href="https://x.com/i/web/status/1899999999999" target="_blank" rel="noopener noreferrer">查看引用推文 (x.com/i/web/status/1899999999999)</a></aside>',
      )
      expect(html).toContain(
        '<aside class="x-link-card" data-x-card-url="https://sqlite.org/wal.html"><a href="https://sqlite.org/wal.html" target="_blank" rel="noopener noreferrer">SQLite WAL</a><p>Write-Ahead Logging</p></aside>',
      )
      expect(html).toContain('<hr class="x-article-divider" />')
    })

    it("blocks XSS payloads in Draft.js text, attributes, entity links, and markdown blocks", () => {
      const xssHtml = renderDraftJsContentStateToHtml({
        blocks: [
          {
            key: "b1",
            text: "<img src=x onerror=alert(1)> Click",
            type: "unstyled",
            entityRanges: [{ key: 0, offset: 29, length: 5 }],
          },
          {
            key: "b2",
            text: " ",
            type: "atomic",
            entityRanges: [{ key: 1, offset: 0, length: 1 }],
          },
          {
            key: "b3",
            text: " ",
            type: "atomic",
            entityRanges: [{ key: 2, offset: 0, length: 1 }],
          },
        ],
        entityMap: {
          "0": { type: "LINK", data: { url: "javascript:alert(document.cookie)" } },
          "1": {
            type: "MARKDOWN",
            data: {
              markdown:
                '```js" onload="alert(1)\n<svg/onload=alert(1)>\n```\n<script>evil()</script>',
            },
          },
          "2": {
            type: "IMAGE",
            data: {
              url: "data:text/html,<script>alert(1)</script>",
              caption: "<script>bad</script>",
            },
          },
        },
      })

      expect(xssHtml).toBe(
        "<p>&lt;img src=x onerror=alert(1)&gt; Click</p><pre><code>&lt;svg/onload=alert(1)&gt;</code></pre><p>&lt;script&gt;evil()&lt;/script&gt;</p>",
      )
      expect(xssHtml).not.toContain("<script")
      expect(xssHtml).not.toContain("<img")
      expect(xssHtml).not.toContain("<svg")
      expect(xssHtml).not.toContain("<a ")
      expect(xssHtml).not.toContain("javascript:")
      expect(xssHtml).not.toContain("data:")
    })

    it("normalizes timeline article tweets with real title, stripped /i/article/ link, non-duplicated cover media, and quote article preview", () => {
      const quotedArticleTweet = {
        ...makeTweet({
          id: "88002",
          user: bob,
          fullText: "https://t.co/quoteArt",
          urls: [
            {
              url: "https://t.co/quoteArt",
              expanded_url: "https://x.com/i/article/77002",
              display_url: "x.com/i/article/77002",
            },
          ],
        }),
        article_results: {
          result: {
            articleEntity: {
              rest_id: "77002",
              title: "Quoted Deep Dive",
              preview_text: "A concise preview of the quoted article.",
              cover_media: {
                media_info: {
                  __typename: "ApiImage",
                  original_img_url: "https://pbs.twimg.com/media/quoted-cover.jpg",
                  original_img_width: 1200,
                  original_img_height: 630,
                },
              },
            },
          },
        },
      }

      const mainArticleTweet = {
        ...makeTweet({
          id: "88001",
          user: alice,
          fullText: "https://t.co/artMain",
          urls: [
            {
              url: "https://t.co/artMain",
              expanded_url: "https://x.com/i/article/77001",
              display_url: "x.com/i/article/77001",
            },
          ],
          quotedTweet: quotedArticleTweet,
        }),
        article: {
          article_results: {
            result: {
              rest_id: "77001",
              title: "Building Local-First Readers in 2026",
              preview_text: "Why local SQLite beats cloud sync for personal reading.",
              metadata: { first_published_at_secs: 1766000000 },
              cover_media_results: {
                result: {
                  media_info: {
                    __typename: "ApiImage",
                    original_img_url: "https://pbs.twimg.com/media/main-cover.jpg",
                    alt_text: "Cover banner",
                    original_img_width: 1600,
                    original_img_height: 900,
                  },
                },
              },
            },
          },
        },
      }

      const normalized = normalizeTweetResult(mainArticleTweet)!
      expect(normalized.text).toBe("")
      expect(normalized.links).toEqual([])
      expect(normalized.article).toMatchObject({
        id: "77001",
        url: "https://x.com/i/article/77001",
        title: "Building Local-First Readers in 2026",
        previewText: "Why local SQLite beats cloud sync for personal reading.",
        hasFullContent: false,
        publishedAt: 1766000000 * 1000,
      })
      // Cover attached to media for list thumbnails / iOS
      expect(normalized.media).toEqual([
        {
          type: "photo",
          url: "https://pbs.twimg.com/media/main-cover.jpg",
          width: 1600,
          height: 900,
          mediaKind: "photo",
          altText: "Cover banner",
        },
      ])

      const entry = buildThreadEntry([normalized])
      expect(entry.title).toBe("Building Local-First Readers in 2026")
      expect(entry.description).toBe("Why local SQLite beats cloud sync for personal reading.")
      expect(entry.contentHtml).toContain(
        '<article class="x-tweet x-article-tweet" data-x-tweet-id="88001" data-x-author-handle="alice_dev" data-x-article-id="77001">',
      )
      expect(entry.contentHtml).toContain(
        '<section class="x-article" data-x-article-id="77001" data-x-article-state="preview">',
      )
      expect(entry.contentHtml).toContain("在 X 查看完整文章")
      // Cover renders inside x-article-cover, NOT duplicated in x-tweet-media
      expect(entry.contentHtml).toContain(
        '<figure class="x-article-cover"><img src="https://pbs.twimg.com/media/main-cover.jpg" width="1600" height="900" loading="lazy" alt="Cover banner" /></figure>',
      )
      expect(entry.contentHtml).not.toContain('<figure class="x-tweet-media">')
      expect(entry.contentHtml).not.toContain("https://t.co/artMain")
      // Quoted article renders compact preview card with quote-scoped attributes & classes
      expect(entry.contentHtml).toContain(
        '<div class="x-quote-article" data-x-quote-article-id="77002" data-x-quote-article-state="preview">',
      )
      expect(entry.contentHtml).toContain(
        '<figure class="x-quote-article-cover"><img src="https://pbs.twimg.com/media/quoted-cover.jpg" width="1200" height="630" loading="lazy" alt="Quoted Deep Dive" /></figure>',
      )
      expect(entry.contentHtml).toContain('<div class="x-quote-article-title">')
      expect(entry.contentHtml).toContain('<p class="x-quote-article-preview">')
      expect(entry.contentHtml).toContain("Quoted Deep Dive")
      expect(entry.contentHtml).toContain("A concise preview of the quoted article.")
      expect(entry.media).toEqual([
        {
          url: "https://pbs.twimg.com/media/main-cover.jpg",
          type: "photo",
          width: 1600,
          height: 900,
        },
      ])

      // A normal photo/video tweet quoting an X Article must NOT emit top-level X Article markers
      const normalTweetQuotingArticle = normalizeTweetResult(
        makeTweet({
          id: "88003",
          user: alice,
          fullText: "Great write-up! https://t.co/pic88003",
          media: [
            {
              type: "photo",
              url: "https://t.co/pic88003",
              media_url_https: "https://pbs.twimg.com/media/outer-photo.jpg",
              original_info: { width: 1000, height: 600 },
            },
          ],
          quotedTweet: quotedArticleTweet,
        }),
      )!
      const normalEntry = buildThreadEntry([normalTweetQuotingArticle])
      expect(normalEntry.contentHtml).toContain('data-x-quote-article-id="77002"')
      expect(normalEntry.contentHtml).not.toContain("data-x-article-id=")
      expect(normalEntry.contentHtml).not.toContain("x-article-tweet")
      expect(normalEntry.contentHtml).not.toContain('class="x-article')
    })

    it("reads the quote ID in either attribute order or from a permalink inside the quote", () => {
      const link = '<a href="https://x.com/alice/status/42">@alice</a>'
      expect(
        extractQuotedTweetIdFromHtml(
          `<blockquote class="x-quote-tweet" data-x-quote-id="123">${link}</blockquote>`,
        ),
      ).toBe("123")
      expect(
        extractQuotedTweetIdFromHtml(
          "<blockquote data-x-quote-id='456' class='extra x-quote-tweet'></blockquote>",
        ),
      ).toBe("456")
      expect(
        extractQuotedTweetIdFromHtml(`<blockquote class="x-quote-tweet">${link}</blockquote>`),
      ).toBe("42")
      expect(
        extractQuotedTweetIdFromHtml(`<blockquote class="x-quote-tweet"></blockquote>${link}`),
      ).toBeNull()
      expect(extractQuotedTweetIdFromHtml(null)).toBeNull()
    })

    it("merges quoted article fields and removes article links and redundant cover media", () => {
      const url = "https://x.com/i/article/9001"
      const quote = normalizeTweetResult(makeTweet({ id: "42", user: alice, fullText: url }))!
      const cover = { type: "photo" as const, url: "https://pbs.twimg.com/cover.jpg" }
      const article = extractArticleFromTweet({
        article: {
          article_results: { result: { rest_id: "9001", title: "Title", plain_text: "Body" } },
        },
      })!
      expect(applyHydratedArticleToQuotedTweet(quote, article)).toMatchObject({
        text: "",
        html: "",
        article,
      })
      const merged = applyHydratedArticleToQuotedTweet(
        {
          ...quote,
          text: `Worth reading!\n${url}`,
          html: `<p>Worth reading!<br /><a href="${url}">link</a></p><p>${url}</p>`,
          article: { ...article, coverImage: cover, hasFullContent: false, contentHtml: "" },
          media: [cover, { type: "video", url: "https://example.com/video.mp4" }],
        },
        article,
      )
      expect(merged).toMatchObject({
        text: "Worth reading!",
        html: "<p>Worth reading!</p>",
        article: { coverImage: cover, hasFullContent: true, contentHtml: "<p>Body</p>" },
        media: [{ type: "video", url: "https://example.com/video.mp4" }],
      })
    })

    it("replaces bare links, previews and full articles strictly inside the quote", () => {
      const prefix =
        '<article class="x-tweet"><div class="x-retweet-banner">RT</div>  <div class="x-tweet-body">Outer</div><figure class="x-tweet-media"><img src="outer.jpg" /></figure>'
      const suffix = "\n<aside>Outer card</aside></article>"
      const header =
        '<blockquote data-x-quote-id="42" class="x-quote-tweet"><header class="x-quote-header">Alice</header>'
      const media =
        '<figure class="x-tweet-media"><img src="https://pbs.twimg.com/cover.jpg" /><img src="other.jpg" /></figure>'
      const body =
        '<div class="x-quote-body"><p><a href="https://x.com/alice/articles/9001">Read</a><br /></p></div>'
      const existingContent = prefix + header + body + media + "</blockquote>" + suffix
      const article = {
        ...extractArticleFromTweet({
          article: {
            article_results: {
              result: { rest_id: "9001", title: "A & B", preview_text: "Excerpt" },
            },
          },
        })!,
        coverImage: { type: "photo" as const, url: "https://pbs.twimg.com/cover.jpg" },
      }
      const preview = renderHydratedQuoteArticleInEntryHtml({
        existingContent,
        quoteTweetId: "42",
        article,
      })
      expect(preview).toContain('data-x-quote-article-state="preview"')
      expect(preview).not.toContain("x-quote-body")
      const params = {
        quoteTweetId: "42",
        article: {
          ...article,
          hasFullContent: true,
          contentHtml: "<blockquote>Nested</blockquote><p>Body</p>",
        },
      }
      const full = renderHydratedQuoteArticleInEntryHtml({ ...params, existingContent: preview })
      expect(full).toBe(
        prefix +
          header +
          '<section class="x-quote-article" data-x-quote-article-id="9001" data-x-quote-article-state="full"><h2 class="x-quote-article-title">A &amp; B</h2><div class="x-quote-article-body"><blockquote>Nested</blockquote><p>Body</p></div></section>' +
          media +
          "</blockquote>" +
          suffix,
      )
      expect(full).not.toMatch(/data-x-article-|x-article-tweet|class="x-article"/)
      expect(renderHydratedQuoteArticleInEntryHtml({ ...params, existingContent })).toBe(full)
      expect(renderHydratedQuoteArticleInEntryHtml({ ...params, existingContent: full })).toBe(full)
      expect(
        renderHydratedQuoteArticleInEntryHtml({ ...params, existingContent: prefix + suffix }),
      ).toBe(prefix + suffix)
      const commented = renderHydratedQuoteArticleInEntryHtml({
        ...params,
        existingContent: existingContent
          .replace(media, "")
          .replace(
            body,
            '<div class="x-quote-body"><p>Note<br />https://x.com/i/article/9001</p></div>',
          ),
      })
      expect(commented).toContain('<div class="x-quote-body"><p>Note</p></div>')
      expect(commented).toContain('<figure class="x-quote-article-cover">')
    })

    it("parses ArticleByTweetId responses (including TweetWithVisibilityResults & plain_text fallback) and hydrates stub entries preserving commentary", () => {
      const payload = {
        data: {
          tweet_result_by_rest_id: {
            result: {
              __typename: "TweetWithVisibilityResults",
              tweet: {
                __typename: "Tweet",
                rest_id: "99001",
                core: { user_results: { result: alice } },
                article: {
                  article_results: {
                    result: {
                      rest_id: "55001",
                      title: "Plain Text Fallback Article",
                      plain_text: "First paragraph.\n\nSecond paragraph with <tags>.",
                      cover_media_results: {
                        result: {
                          media_info: {
                            __typename: "ApiImage",
                            original_img_url: "https://pbs.twimg.com/media/fallback-cover.jpg",
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      }

      const detail = parseArticleByTweetIdResponse(payload, "99001")
      expect(detail).not.toBeNull()
      expect(detail!.tweetId).toBe("99001")
      expect(detail!.article.hasFullContent).toBe(true)
      expect(detail!.article.contentHtml).toBe(
        "<p>First paragraph.</p><p>Second paragraph with &lt;tags&gt;.</p>",
      )

      expect(extractArticleFromTweet({ rest_id: "1" })).toBeNull()
      expect(
        parseArticleByTweetIdResponse({
          data: { tweet_result_by_rest_id: { result: { __typename: "Tweet", rest_id: "1" } } },
        }),
      ).toBeNull()

      expect(detectXArticleLinkInText("Read https://x.com/i/article/55001 now")).toEqual({
        url: "https://x.com/i/article/55001",
        articleId: "55001",
      })
      expect(
        detectXArticleLinkInText(
          '<p><a href="https://twitter.com/alice/article/55002?s=20">link</a></p>',
        ),
      ).toEqual({
        url: "https://twitter.com/alice/article/55002?s=20",
        articleId: "55002",
      })

      // Apply hydrated article to a bare-link timeline tweet
      const stubTweet = normalizeTweetResult(
        makeTweet({
          id: "99001",
          user: alice,
          fullText: "Read this: https://t.co/stubArt",
          urls: [
            {
              url: "https://t.co/stubArt",
              expanded_url: "https://x.com/i/article/55001",
              display_url: "x.com/i/article/55001",
            },
          ],
        }),
      )!
      const upgraded = applyHydratedArticleToTweet(stubTweet, detail!.article)
      expect(upgraded.text).toBe("Read this:")
      expect(upgraded.links).toEqual([])
      expect(upgraded.article?.hasFullContent).toBe(true)
      expect(upgraded.media).toHaveLength(1)
      expect(buildThreadEntry([upgraded]).title).toBe("Plain Text Fallback Article")

      // Hydrating existing SQLite HTML preserves real commentary, strips bare /i/article/ link
      const withCommentary = renderHydratedEntryArticleHtml({
        tweetId: "99001",
        article: detail!.article,
        authorHandle: "alice_dev",
        existingContent:
          '<article class="x-tweet" data-x-tweet-id="99001" data-x-author-handle="alice_dev"><div class="x-tweet-body"><p>Worth reading: <a href="https://x.com/i/article/55001">x.com/i/article/55001</a></p></div></article>',
      })
      expect(withCommentary).toContain('<div class="x-tweet-body"><p>Worth reading:</p></div>')
      expect(withCommentary).toContain('data-x-article-state="full"')
      expect(withCommentary).not.toContain('href="https://x.com/i/article/55001"')

      const bareOnly = renderHydratedEntryArticleHtml({
        tweetId: "99001",
        article: detail!.article,
        authorHandle: "alice_dev",
        existingContent:
          '<article class="x-tweet" data-x-tweet-id="99001" data-x-author-handle="alice_dev"><div class="x-tweet-body"><p><a href="https://x.com/i/article/55001">x.com/i/article/55001</a></p></div></article>',
      })
      expect(bareOnly).not.toContain("x-tweet-body")
      expect(bareOnly).toContain(
        '<section class="x-article" data-x-article-id="55001" data-x-article-state="full">',
      )
    })

    it("omits width/height attributes on img tags when dimensions are missing, zero, or negative and truncates positive floats", () => {
      const tweetWithMixedDims = makeTweet({
        id: "99100",
        user: alice,
        fullText: "Images with edge dimensions https://t.co/dims",
        media: [
          {
            type: "photo",
            url: "https://t.co/dims",
            media_url_https: "https://pbs.twimg.com/media/no-dims.jpg",
          },
          {
            type: "photo",
            url: "https://t.co/dims",
            media_url_https: "https://pbs.twimg.com/media/zero-dims.jpg",
            original_info: { width: 0, height: 600 },
          },
          {
            type: "photo",
            url: "https://t.co/dims",
            media_url_https: "https://pbs.twimg.com/media/neg-dims.jpg",
            original_info: { width: -100, height: 400 },
          },
          {
            type: "photo",
            url: "https://t.co/dims",
            media_url_https: "https://pbs.twimg.com/media/float-dims.jpg",
            original_info: { width: 1080.9, height: 720.4 },
          },
        ],
      })

      const entry = buildThreadEntry([normalizeTweetResult(tweetWithMixedDims)!])
      expect(entry.contentHtml).toContain(
        '<img src="https://pbs.twimg.com/media/no-dims.jpg" loading="lazy" alt="" />',
      )
      expect(entry.contentHtml).toContain(
        '<img src="https://pbs.twimg.com/media/zero-dims.jpg" loading="lazy" alt="" />',
      )
      expect(entry.contentHtml).toContain(
        '<img src="https://pbs.twimg.com/media/neg-dims.jpg" loading="lazy" alt="" />',
      )
      expect(entry.contentHtml).toContain(
        '<img src="https://pbs.twimg.com/media/float-dims.jpg" width="1080" height="720" loading="lazy" alt="" />',
      )
    })
  })
})
