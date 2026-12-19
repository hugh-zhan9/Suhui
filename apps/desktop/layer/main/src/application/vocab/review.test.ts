import { describe, expect, it } from "vitest"

import {
  computeIntervalDays,
  computeRetrievability,
  createInitialReviewState,
  isVocabDueForReview,
  previewVocabReviewSchedule,
  scheduleVocabReview,
} from "./review"

const DAY_MS = 86_400_000
const T0 = Date.UTC(2026, 0, 1, 12, 0, 0)

describe("lightweight FSRS vocab review scheduler", () => {
  it("computes power-law retrievability with R(S, S) === 0.9", () => {
    expect(computeRetrievability(0, 5)).toBe(1)
    expect(computeRetrievability(5, 5)).toBeCloseTo(0.9, 6)
    expect(computeRetrievability(10, 5)).toBeLessThan(0.9)
    expect(computeIntervalDays(10, 0.9)).toBeCloseTo(10, 6)
    expect(computeIntervalDays(10, 0.85)).toBeGreaterThan(computeIntervalDays(10, 0.9))
    expect(computeIntervalDays(10, 0.95)).toBeLessThan(computeIntervalDays(10, 0.9))
  })

  it("is strictly deterministic and monotonic across all 4 ratings on a new card", () => {
    const initial = createInitialReviewState()
    expect(initial.status).toBe("new")
    expect(isVocabDueForReview(initial, T0)).toBe(true)

    const previewA = previewVocabReviewSchedule(initial, T0)
    const previewB = previewVocabReviewSchedule(initial, T0)
    expect(previewA).toEqual(previewB)

    // Stability and dueAt strictly increase: again < hard < good < easy
    expect(previewA.again.stability).toBeLessThan(previewA.hard.stability)
    expect(previewA.hard.stability).toBeLessThan(previewA.good.stability)
    expect(previewA.good.stability).toBeLessThan(previewA.easy.stability)

    expect(previewA.again.dueAt).toBeLessThan(previewA.hard.dueAt)
    expect(previewA.hard.dueAt).toBeLessThan(previewA.good.dueAt)
    expect(previewA.good.dueAt).toBeLessThan(previewA.easy.dueAt)

    // Difficulty strictly decreases: again > hard > good > easy
    expect(previewA.again.difficulty).toBeGreaterThan(previewA.hard.difficulty)
    expect(previewA.hard.difficulty).toBeGreaterThan(previewA.good.difficulty)
    expect(previewA.good.difficulty).toBeGreaterThan(previewA.easy.difficulty)

    // Relearn step for `again` is 10 minutes
    expect(previewA.again.dueAt - T0).toBe(10 * 60 * 1000)
    expect(previewA.again.lapses).toBe(1)
    expect(previewA.good.lapses).toBe(0)
    expect(previewA.good.status).toBe("learning")
    expect(isVocabDueForReview(previewA.good, T0 + DAY_MS)).toBe(false)
    expect(isVocabDueForReview(previewA.good, previewA.good.dueAt)).toBe(true)
  })

  it("progresses from new -> learning -> mastered and demotes back to learning on lapse", () => {
    let state = scheduleVocabReview({ state: createInitialReviewState(), rating: "good", now: T0 })
    expect(state.status).toBe("learning")
    expect(state.reviewCount).toBe(1)

    // Review on due date repeatedly with `good` until mastered
    let now = state.dueAt
    state = scheduleVocabReview({ state, rating: "good", now })
    expect(state.status).toBe("learning")
    expect(state.stability).toBeGreaterThan(5)

    now = state.dueAt
    state = scheduleVocabReview({ state, rating: "good", now })
    // Verify monotonic preview on established card too
    const midPreview = previewVocabReviewSchedule(state, state.dueAt)
    expect(midPreview.again.stability).toBeLessThan(midPreview.hard.stability)
    expect(midPreview.hard.stability).toBeLessThan(midPreview.good.stability)
    expect(midPreview.good.stability).toBeLessThan(midPreview.easy.stability)
    expect(midPreview.again.dueAt).toBeLessThan(midPreview.hard.dueAt)
    expect(midPreview.hard.dueAt).toBeLessThan(midPreview.good.dueAt)
    expect(midPreview.good.dueAt).toBeLessThan(midPreview.easy.dueAt)

    while (state.status !== "mastered" && state.reviewCount < 6) {
      now = state.dueAt
      state = scheduleVocabReview({ state, rating: "good", now })
    }
    expect(state.status).toBe("mastered")
    expect(state.stability).toBeGreaterThanOrEqual(21)

    // Forgetting a mastered card demotes it back to learning, reduces stability, and increments lapses
    const masteredStability = state.stability
    const lapsed = scheduleVocabReview({ state, rating: "again", now: state.dueAt })
    expect(lapsed.status).toBe("learning")
    expect(lapsed.lapses).toBe(1)
    expect(lapsed.stability).toBeLessThan(masteredStability * 0.5 + 0.001)
    expect(lapsed.dueAt - state.dueAt).toBe(10 * 60 * 1000)
  })

  it("validates invalid ratings, retention values, and timestamps", () => {
    expect(() => scheduleVocabReview({ rating: "invalid" as never, now: T0 })).toThrow(RangeError)
    expect(() => scheduleVocabReview({ rating: "good", now: T0, requestRetention: 1 })).toThrow(
      RangeError,
    )
    expect(() => scheduleVocabReview({ rating: "good", now: T0, requestRetention: 0 })).toThrow(
      RangeError,
    )
    expect(() => scheduleVocabReview({ rating: "good", now: Number.NaN })).toThrow(RangeError)
  })
})
