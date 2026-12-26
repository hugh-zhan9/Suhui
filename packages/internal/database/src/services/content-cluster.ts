import { and, eq, inArray, isNull } from "drizzle-orm"

import { db } from "../db"
import {
  contentClusterExclusionsTable,
  contentClusterMembersTable,
  contentClustersTable,
} from "../schemas"
import type { ContentClusterMemberSchema, ContentClusterSchema } from "../schemas/types"
import { writeRows } from "./internal/write"

class ContentClusterServiceStatic {
  async upsertCluster(cluster: ContentClusterSchema) {
    await writeRows(contentClustersTable, (tx) =>
      tx
        .insert(contentClustersTable)
        .values(cluster)
        .onConflictDoUpdate({
          target: contentClustersTable.id,
          set: {
            updatedAt: cluster.updatedAt,
          },
        }),
    )
  }

  async upsertMembers(members: ContentClusterMemberSchema[]) {
    if (members.length === 0) return
    await Promise.all(
      members.map((member) =>
        writeRows(contentClusterMembersTable, (tx) =>
          tx
            .insert(contentClusterMembersTable)
            .values(member)
            .onConflictDoUpdate({
              target: contentClusterMembersTable.entryId,
              set: {
                clusterId: member.clusterId,
                fingerprint: member.fingerprint,
                basis: member.basis,
                algorithmVersion: member.algorithmVersion,
              },
            }),
        ),
      ),
    )
  }

  getMembersByEntryIds(entryIds: string[]) {
    if (entryIds.length === 0) return Promise.resolve([])
    return db.query.contentClusterMembersTable.findMany({
      where: inArray(contentClusterMembersTable.entryId, entryIds),
    })
  }

  getMembersByFingerprint(fingerprint: string) {
    return db.query.contentClusterMembersTable.findMany({
      where: eq(contentClusterMembersTable.fingerprint, fingerprint),
    })
  }

  getCluster(clusterId: string) {
    return db.query.contentClustersTable.findFirst({
      where: eq(contentClustersTable.id, clusterId),
    })
  }

  getClustersByIds(clusterIds: string[]) {
    if (clusterIds.length === 0) return Promise.resolve([])
    return db.query.contentClustersTable.findMany({
      where: inArray(contentClustersTable.id, clusterIds),
    })
  }

  getExclusions(entryIds: string[]) {
    if (entryIds.length === 0) return Promise.resolve([])
    return db.query.contentClusterExclusionsTable.findMany({
      where: and(
        inArray(contentClusterExclusionsTable.entryId, entryIds),
        isNull(contentClusterExclusionsTable.deletedAt),
      ),
    })
  }

  async excludeMember(entryId: string, fingerprint: string, createdAt: number) {
    const now = Date.now()
    await writeRows(contentClusterExclusionsTable, (tx) =>
      tx
        .insert(contentClusterExclusionsTable)
        .values({ entryId, fingerprint, createdAt, updatedAt: now, deletedAt: null })
        .onConflictDoUpdate({
          target: contentClusterExclusionsTable.entryId,
          set: { fingerprint, createdAt, updatedAt: now, deletedAt: null },
        }),
    )
    await writeRows(
      contentClusterMembersTable,
      (tx) =>
        tx
          .delete(contentClusterMembersTable)
          .where(eq(contentClusterMembersTable.entryId, entryId)),
      { remove: true },
    )
  }

  async setManualRepresentative(clusterId: string, entryId: string | null, updatedAt: number) {
    await writeRows(contentClustersTable, (tx) =>
      tx
        .update(contentClustersTable)
        .set({ manualRepresentativeEntryId: entryId, updatedAt })
        .where(eq(contentClustersTable.id, clusterId)),
    )
  }

  async removeMembers(entryIds: string[]) {
    if (entryIds.length === 0) return
    await writeRows(
      contentClusterMembersTable,
      (tx) =>
        tx
          .delete(contentClusterMembersTable)
          .where(inArray(contentClusterMembersTable.entryId, entryIds)),
      { remove: true },
    )
  }
}

export const ContentClusterService = new ContentClusterServiceStatic()
