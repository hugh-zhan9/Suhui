import { createHash } from "node:crypto"

export const computeTranslationSourceHash = (entry: {
  title?: string | null
  description?: string | null
  content?: string | null
  readabilityContent?: string | null
}) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        entry.title ?? null,
        entry.description ?? null,
        entry.content ?? null,
        entry.readabilityContent ?? null,
      ]),
    )
    .digest("hex")
