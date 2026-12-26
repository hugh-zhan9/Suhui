import { it } from "vitest"

import { exerciseReplica } from "./replica-sync.integration"

it("SQLite Hub ↔ SQLite Replica over authenticated HTTP and SSE", () => exerciseReplica(), 60000)
