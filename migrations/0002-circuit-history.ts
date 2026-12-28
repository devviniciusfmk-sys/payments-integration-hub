import type { Db } from "mongodb";

export const migrationId = 2;
export const migrationName = "0002-circuit-history";
export const circuitIndex = "by_endpoint_finished";
export const attemptedOutcomes = [
  "success",
  "http_error",
  "gone",
  "timeout",
  "network",
  "redirect",
];

export async function up(db: Db) {
  await db.collection("delivery_attempts").createIndex(
    { tenantId: 1, endpointId: 1, finishedAt: -1, _id: -1 },
    {
      name: circuitIndex,
      partialFilterExpression: { outcome: { $in: attemptedOutcomes } },
    },
  );
}
