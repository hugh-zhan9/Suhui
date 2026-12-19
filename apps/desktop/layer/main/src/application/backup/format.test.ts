import { createHash } from "node:crypto"

import { describe, expect, it } from "vitest"

import type { BackupRecord } from "./format"
import { validateBackupBundle, writeBackupBundle } from "./format"

const collect = async (chunks: AsyncIterable<string>) => {
  const result: string[] = []
  for await (const chunk of chunks) result.push(chunk)
  return result
}

const records: BackupRecord[] = [
  { type: "record", entity: "settings", key: "main", value: { appearance: "dark" } },
  { type: "record", entity: "feeds", key: '["feed-1"]', value: { id: "feed-1" } },
  {
    type: "record",
    entity: "vocab_items",
    key: '["vocab-1"]',
    value: { id: "vocab-1", lang: "en", term: "serendipity", lemma: "serendipity" },
  },
  {
    type: "record",
    entity: "vocab_contexts",
    key: '["ctx-1"]',
    value: { id: "ctx-1", vocab_id: "vocab-1", entry_id: "entry-1", sentence: "Pure serendipity." },
  },
]

describe("Suhui backup bundle format", () => {
  it("writes and validates a versioned streaming bundle", async () => {
    const lines = await collect(writeBackupBundle({ createdAt: 123, appVersion: "1.2.3", records }))

    const result = await validateBackupBundle(lines)

    expect(result.manifest).toMatchObject({
      format: "suhui-backup",
      version: 3,
      createdAt: 123,
    })
    expect(result.footer.recordCount).toBe(4)
    expect(result.footer.entityCounts).toEqual({
      settings: 1,
      feeds: 1,
      vocab_items: 1,
      vocab_contexts: 1,
    })
  })

  it("rejects tampering before records are exposed for restore", async () => {
    const lines = await collect(writeBackupBundle({ createdAt: 123, records }))
    lines[1] = lines[1]!.replace("dark", "light")

    await expect(validateBackupBundle(lines)).rejects.toThrow("checksum")
  })

  it("rejects duplicate entity keys", async () => {
    const lines = await collect(
      writeBackupBundle({ createdAt: 123, records: [records[0]!, records[0]!] }),
    )

    await expect(validateBackupBundle(lines)).rejects.toThrow("duplicate key")
  })
  it("reads legacy v1 and v2 bundles lacking vocab records and rejects unsupported future formats", async () => {
    const legacyRecords = records.slice(0, 2)
    const lines = await collect(writeBackupBundle({ records: legacyRecords }))

    for (const legacyVersion of [1, 2] as const) {
      const candidate = [...lines]
      candidate[0] = candidate[0]!.replace('"version":3', `"version":${legacyVersion}`)
      const footer = JSON.parse(candidate.at(-1)!)
      footer.sha256 = createHash("sha256").update(candidate.slice(0, -1).join("")).digest("hex")
      candidate[candidate.length - 1] = `${JSON.stringify(footer)}\n`
      const validated = await validateBackupBundle(candidate)
      expect(validated.manifest.version).toBe(legacyVersion)
      expect(validated.footer.entityCounts).toEqual({ settings: 1, feeds: 1 })
    }

    lines[0] = lines[0]!.replace('"version":3', '"version":999')
    await expect(validateBackupBundle(lines)).rejects.toThrow()
  })
})
