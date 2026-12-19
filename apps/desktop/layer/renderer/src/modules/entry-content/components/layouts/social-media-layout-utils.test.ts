import { describe, expect, it } from "vitest"

import { shouldDisableInlineMediaInSocialLayout } from "./social-media-layout-utils"

describe("shouldDisableInlineMediaInSocialLayout", () => {
  it("always disables inline media when noMedia is true (including X Articles)", () => {
    expect(
      shouldDisableInlineMediaInSocialLayout({
        noMedia: true,
        mediaCount: 0,
        isXArticle: false,
      }),
    ).toBe(true)
    expect(
      shouldDisableInlineMediaInSocialLayout({
        noMedia: true,
        mediaCount: 3,
        isXArticle: true,
      }),
    ).toBe(true)
  })

  it("preserves inline media for X Articles even when structured media array is non-empty", () => {
    expect(
      shouldDisableInlineMediaInSocialLayout({
        noMedia: false,
        mediaCount: 4,
        isXArticle: true,
      }),
    ).toBe(false)
    expect(
      shouldDisableInlineMediaInSocialLayout({
        noMedia: false,
        mediaCount: 0,
        isXArticle: true,
      }),
    ).toBe(false)
  })

  it("keeps standard tweet deduplication behavior unchanged for non-article social entries", () => {
    expect(
      shouldDisableInlineMediaInSocialLayout({
        noMedia: false,
        mediaCount: 2,
        isXArticle: false,
      }),
    ).toBe(true)
    expect(
      shouldDisableInlineMediaInSocialLayout({
        noMedia: false,
        mediaCount: 2,
      }),
    ).toBe(true)
    expect(
      shouldDisableInlineMediaInSocialLayout({
        noMedia: false,
        mediaCount: 0,
      }),
    ).toBe(false)
  })
})
