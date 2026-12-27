import type { Db } from "mongodb";

export const migrationId = 400;
export const migrationName = "0400-graphql-indexes";

export async function up(db: Db): Promise<void> {
  await db.collection("discrepancies").createIndexes([
    {
      name: "graphql_open_detected",
      key: { tenantId: 1, resolvedAt: 1, detectedAt: -1, _id: -1 },
    },
    {
      name: "graphql_by_detected",
      key: { tenantId: 1, detectedAt: -1, _id: -1 },
    },
  ]);
  await db
    .collection("deliveries")
    .createIndex(
      { eventId: 1, tenantId: 1, createdAt: 1, _id: 1 },
      { name: "graphql_by_event_created" },
    );
}
