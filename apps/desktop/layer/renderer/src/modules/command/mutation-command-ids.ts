import { COMMAND_ID } from "./commands/id"
import type { FollowCommandId } from "./types"

const MUTATION_COMMAND_IDS = new Set<FollowCommandId>([
  COMMAND_ID.entry.star,
  COMMAND_ID.entry.read,
  COMMAND_ID.entry.delete,
  COMMAND_ID.entry.readability,
  COMMAND_ID.integration.custom,
])

const MUTATION_PREFIXES = ["integration:custom:"]

export const isMutationCommandId = (id: string | undefined) => {
  if (!id) return false
  if (MUTATION_COMMAND_IDS.has(id as FollowCommandId)) {
    return true
  }
  return MUTATION_PREFIXES.some((prefix) => id.startsWith(prefix))
}
