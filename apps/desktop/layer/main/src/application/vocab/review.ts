export type VocabReviewRating = "again" | "hard" | "good" | "easy"
export type VocabMasteryStatus = "new" | "learning" | "mastered"

export interface VocabReviewState {
  status: VocabMasteryStatus
  reviewCount: number
  lapses: number
  stability: number
  difficulty: number
  dueAt: number | null
  lastReviewedAt: number | null
}

export interface ScheduleReviewInput {
  state?: Partial<VocabReviewState> | null
  rating: VocabReviewRating
  now?: number
  requestRetention?: number
}

export interface ScheduleReviewResult extends VocabReviewState {
  dueAt: number
  lastReviewedAt: number
  intervalDays: number
  retrievability: number
}

const DAY_MS = 86_400_000
const RELEARN_STEP_MS = 10 * 60 * 1000 // 10 minutes
const RELEARN_INTERVAL_DAYS = RELEARN_STEP_MS / DAY_MS

const MIN_STABILITY_DAYS = 0.4
const MAX_STABILITY_DAYS = 3650
const MIN_DIFFICULTY = 1
const MAX_DIFFICULTY = 10
const DEFAULT_DIFFICULTY = 5
const DEFAULT_RETENTION = 0.9

const MASTERED_STABILITY_DAYS = 21
const EASY_MASTERED_STABILITY_DAYS = 14

// FSRS-4.5 power-law forgetting curve constants: R(S, S) = (1 + 19/81)^(-0.5) = 0.9
const FSRS_FACTOR = 19 / 81
const FSRS_DECAY = -0.5

const INITIAL_STABILITY: Record<VocabReviewRating, number> = {
  again: 0.4,
  hard: 1,
  good: 3,
  easy: 7,
}

const INITIAL_DIFFICULTY: Record<VocabReviewRating, number> = {
  again: 7.2,
  hard: 6,
  good: 5,
  easy: 3.2,
}

const DIFFICULTY_DELTA: Record<VocabReviewRating, number> = {
  again: 1.5,
  hard: 0.6,
  good: -0.15,
  easy: -0.9,
}

const VALID_RATINGS = new Set<VocabReviewRating>(["again", "hard", "good", "easy"])

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

export function createInitialReviewState(): VocabReviewState {
  return {
    status: "new",
    reviewCount: 0,
    lapses: 0,
    stability: 0,
    difficulty: DEFAULT_DIFFICULTY,
    dueAt: null,
    lastReviewedAt: null,
  }
}

/**
 * FSRS power-law retrievability in `[0, 1]`.
 * At `elapsedDays === stabilityDays`, returns exactly `0.9`.
 */
export function computeRetrievability(elapsedDays: number, stabilityDays: number): number {
  if (!Number.isFinite(stabilityDays) || stabilityDays <= 0) return 0
  const elapsed = Math.max(0, Number.isFinite(elapsedDays) ? elapsedDays : 0)
  return Math.pow(1 + (FSRS_FACTOR * elapsed) / stabilityDays, FSRS_DECAY)
}

/**
 * Inverse of `computeRetrievability`: days until retrievability drops to `requestRetention`.
 * At `requestRetention === 0.9`, returns `stabilityDays`.
 */
export function computeIntervalDays(
  stabilityDays: number,
  requestRetention = DEFAULT_RETENTION,
): number {
  if (!Number.isFinite(requestRetention) || requestRetention <= 0 || requestRetention >= 1) {
    throw new RangeError("requestRetention must be strictly between 0 and 1")
  }
  const factor = (Math.pow(requestRetention, 1 / FSRS_DECAY) - 1) / FSRS_FACTOR
  return clamp(stabilityDays * factor, MIN_STABILITY_DAYS, MAX_STABILITY_DAYS)
}

function normalizeState(input?: Partial<VocabReviewState> | null): VocabReviewState {
  const base = createInitialReviewState()
  if (!input) return base
  const reviewCount =
    typeof input.reviewCount === "number" &&
    Number.isFinite(input.reviewCount) &&
    input.reviewCount >= 0
      ? Math.trunc(input.reviewCount)
      : 0
  const lapses =
    typeof input.lapses === "number" && Number.isFinite(input.lapses) && input.lapses >= 0
      ? Math.trunc(input.lapses)
      : 0
  const stability =
    typeof input.stability === "number" && Number.isFinite(input.stability) && input.stability > 0
      ? clamp(input.stability, MIN_STABILITY_DAYS, MAX_STABILITY_DAYS)
      : 0
  const difficulty =
    typeof input.difficulty === "number" && Number.isFinite(input.difficulty)
      ? clamp(input.difficulty, MIN_DIFFICULTY, MAX_DIFFICULTY)
      : DEFAULT_DIFFICULTY
  const status: VocabMasteryStatus =
    input.status === "new" || input.status === "learning" || input.status === "mastered"
      ? input.status
      : reviewCount === 0
        ? "new"
        : stability >= MASTERED_STABILITY_DAYS
          ? "mastered"
          : "learning"
  return {
    status,
    reviewCount,
    lapses,
    stability,
    difficulty,
    dueAt: typeof input.dueAt === "number" && Number.isFinite(input.dueAt) ? input.dueAt : null,
    lastReviewedAt:
      typeof input.lastReviewedAt === "number" && Number.isFinite(input.lastReviewedAt)
        ? input.lastReviewedAt
        : null,
  }
}

function resolveNextStatus(
  prevStatus: VocabMasteryStatus,
  rating: VocabReviewRating,
  nextStability: number,
): VocabMasteryStatus {
  if (rating === "again") return "learning"
  if (nextStability >= MASTERED_STABILITY_DAYS) return "mastered"
  if (rating === "easy" && prevStatus !== "new" && nextStability >= EASY_MASTERED_STABILITY_DAYS) {
    return "mastered"
  }
  return "learning"
}

/**
 * Deterministic lightweight FSRS 4-rating scheduler (`again | hard | good | easy`).
 */
export function scheduleVocabReview(input: ScheduleReviewInput): ScheduleReviewResult {
  const { rating } = input
  if (!VALID_RATINGS.has(rating)) {
    throw new RangeError(`Unsupported vocab review rating: "${String(rating)}"`)
  }
  const now = input.now ?? Date.now()
  if (!Number.isFinite(now)) {
    throw new RangeError("Review timestamp `now` must be a finite number")
  }
  const requestRetention = input.requestRetention ?? DEFAULT_RETENTION
  if (!Number.isFinite(requestRetention) || requestRetention <= 0 || requestRetention >= 1) {
    throw new RangeError("requestRetention must be strictly between 0 and 1")
  }

  const prev = normalizeState(input.state)
  const isFirstReview = prev.reviewCount === 0 || prev.stability <= 0

  if (isFirstReview) {
    const nextStability = round4(INITIAL_STABILITY[rating])
    const nextDifficulty = round4(INITIAL_DIFFICULTY[rating])
    const nextLapses = prev.lapses + (rating === "again" ? 1 : 0)
    const intervalDays =
      rating === "again"
        ? round4(RELEARN_INTERVAL_DAYS)
        : round4(computeIntervalDays(nextStability, requestRetention))
    const dueAt =
      rating === "again" ? now + RELEARN_STEP_MS : now + Math.round(intervalDays * DAY_MS)

    return {
      status: resolveNextStatus("new", rating, nextStability),
      reviewCount: prev.reviewCount + 1,
      lapses: nextLapses,
      stability: nextStability,
      difficulty: nextDifficulty,
      dueAt,
      lastReviewedAt: now,
      intervalDays,
      retrievability: 1,
    }
  }

  const elapsedDays =
    prev.lastReviewedAt !== null ? Math.max(0, (now - prev.lastReviewedAt) / DAY_MS) : 0
  const retrievability = round4(computeRetrievability(elapsedDays, prev.stability))

  // Mean-reverting FSRS difficulty update toward DEFAULT_DIFFICULTY (5.0)
  const rawDifficulty = prev.difficulty + DIFFICULTY_DELTA[rating]
  const nextDifficulty = round4(
    clamp(
      rawDifficulty - 0.1 * (rawDifficulty - DEFAULT_DIFFICULTY),
      MIN_DIFFICULTY,
      MAX_DIFFICULTY,
    ),
  )

  let nextStability: number
  let nextLapses = prev.lapses
  let intervalDays: number
  let dueAt: number

  if (rating === "again") {
    nextLapses += 1
    const lapseStability =
      1.2 *
      Math.pow(prev.stability, 0.25) *
      ((11 - nextDifficulty) / 10) *
      Math.exp(0.3 * (1 - retrievability))
    nextStability = round4(
      clamp(Math.min(prev.stability * 0.5, lapseStability), MIN_STABILITY_DAYS, MAX_STABILITY_DAYS),
    )
    intervalDays = round4(RELEARN_INTERVAL_DAYS)
    dueAt = now + RELEARN_STEP_MS
  } else {
    const ratingMultiplier = rating === "hard" ? 0.35 : rating === "good" ? 1 : 1.6
    const baseGrowth =
      0.28 *
      (11 - nextDifficulty) *
      Math.pow(Math.max(prev.stability, 0.5), -0.15) *
      (Math.exp(0.9 * (1 - retrievability)) - 0.15)
    const growthFactor = 1 + Math.max(0.05, baseGrowth) * ratingMultiplier
    nextStability = round4(
      clamp(prev.stability * growthFactor, MIN_STABILITY_DAYS, MAX_STABILITY_DAYS),
    )
    intervalDays = round4(computeIntervalDays(nextStability, requestRetention))
    dueAt = now + Math.round(intervalDays * DAY_MS)
  }

  return {
    status: resolveNextStatus(prev.status, rating, nextStability),
    reviewCount: prev.reviewCount + 1,
    lapses: nextLapses,
    stability: nextStability,
    difficulty: nextDifficulty,
    dueAt,
    lastReviewedAt: now,
    intervalDays,
    retrievability,
  }
}

export function isVocabDueForReview(
  state: Pick<VocabReviewState, "status" | "dueAt">,
  now = Date.now(),
): boolean {
  if (state.status === "new" || state.dueAt === null) return true
  return state.dueAt <= now
}

export function previewVocabReviewSchedule(
  state?: Partial<VocabReviewState> | null,
  now = Date.now(),
  requestRetention = DEFAULT_RETENTION,
): Record<VocabReviewRating, ScheduleReviewResult> {
  return {
    again: scheduleVocabReview({ state, rating: "again", now, requestRetention }),
    hard: scheduleVocabReview({ state, rating: "hard", now, requestRetention }),
    good: scheduleVocabReview({ state, rating: "good", now, requestRetention }),
    easy: scheduleVocabReview({ state, rating: "easy", now, requestRetention }),
  }
}
