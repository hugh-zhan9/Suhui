import { describe, expect, it, vi } from "vitest"

import { groupParagraphs, TranslationRequestPool } from "./request-pool"

describe("article translation request pool", () => {
  it("starts five requests, queues the sixth, and releases slots after failure", async () => {
    const pool = new TranslationRequestPool()
    const started: number[] = []
    const finish: Array<() => void> = []
    const requests = Array.from({ length: 7 }, (_, index) =>
      pool.run(async () => {
        started.push(index)
        await new Promise<void>((resolve) => {
          finish[index] = resolve
        })
        if (index === 0) throw new Error("failed request")
        return index
      }),
    )
    const all = Promise.allSettled(requests)
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3, 4]))
    finish[0]!()
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3, 4, 5]))
    finish[1]!()
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3, 4, 5, 6]))
    finish.slice(2).forEach((resolve) => resolve())
    expect((await all).filter((result) => result.status === "fulfilled")).toHaveLength(6)
    await expect(pool.run(async () => "available")).resolves.toBe("available")
  })
})

it("coalesces only consecutive short body paragraphs after the first two missing ones", () => {
  const tasks = Array.from({ length: 25 }, (_, i) => ({
    batchIndex: i + 1,
    target: "content",
    texts: ["paragraph"],
    values: undefined as string[] | undefined,
  }))
  tasks[0]!.target = "title"
  tasks[2]!.values = ["already translated"]
  tasks[12]!.texts = ["x".repeat(1200)]
  tasks[13]!.texts = ["x".repeat(900)]
  tasks[14]!.texts = ["y".repeat(900)]
  tasks[16]!.texts = ["literal </SEG>"]
  tasks[19]!.texts = ["two", "items"]
  tasks.splice(22, 1)
  expect(groupParagraphs(tasks).map((group) => group.map((task) => task.batchIndex))).toEqual([
    [1],
    [2],
    [3],
    [4],
    [5, 6, 7, 8, 9, 10, 11, 12],
    [13],
    [14, 15],
    [16],
    [17],
    [18, 19],
    [20],
    [21, 22],
    [24, 25],
  ])
  expect(
    groupParagraphs(
      Array.from({ length: 178 }, (_, i) => ({
        target: "content",
        batchIndex: i + 1,
        texts: ["short"],
      })),
    ),
  ).toHaveLength(24)
})
