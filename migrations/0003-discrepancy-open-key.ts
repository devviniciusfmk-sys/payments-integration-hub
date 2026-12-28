import { type Db, type Document, MongoServerError } from "mongodb";
import { providers } from "../src/domain/catalog.ts";
import { collectionValidators } from "./0001-collections.ts";

export const migrationId = 3;
export const migrationName = "0003-discrepancy-open-key";
export const openDiscrepancyIndex = "uniq_open_discrepancy";
export const openDiscrepancy = { resolvedAt: { $type: "null" } } as const;

const provider = { enum: [...providers] };
const discrepancySchema = collectionValidators.discrepancies.$jsonSchema;
const fenceValidator: Document = {
  $jsonSchema: {
    bsonType: "object",
    additionalProperties: false,
    required: ["_id", "tenantId", "provider", "asOf", "updatedAt"],
    properties: {
      _id: {
        bsonType: "string",
        pattern: "^[a-z0-9][a-z0-9-]{2,39}:(stripe|adyen|paypal)$",
      },
      tenantId: discrepancySchema.properties.tenantId,
      provider,
      asOf: { bsonType: "date" },
      updatedAt: { bsonType: "date" },
    },
  },
};

export async function up(db: Db) {
  const discrepancies = db.collection("discrepancies");
  const missingProvider = await discrepancies.countDocuments(
    { ...openDiscrepancy, provider: { $exists: false } },
    { limit: 1 },
  );
  if (missingProvider > 0) {
    throw new Error("0003: open discrepancies without provider require review");
  }
  // Build the unique index before changing the validator. A failed build
  // leaves preexisting duplicates and the original validator intact.
  try {
    await discrepancies.createIndex(
      { tenantId: 1, provider: 1, paymentRef: 1, kind: 1 },
      {
        name: openDiscrepancyIndex,
        unique: true,
        partialFilterExpression: openDiscrepancy,
      },
    );
  } catch (error) {
    if (!(error instanceof MongoServerError) || error.code !== 11000)
      throw error;
    throw new Error("0003: duplicate open discrepancies require review");
  }
  await db.command({
    collMod: "discrepancies",
    validationLevel: "strict",
    validationAction: "error",
    validator: {
      $jsonSchema: {
        ...discrepancySchema,
        properties: { ...discrepancySchema.properties, provider },
      },
    },
  });
  try {
    await db.createCollection("reconciliation_runs", {
      validator: fenceValidator,
    });
  } catch (error) {
    if (!(error instanceof MongoServerError) || error.code !== 48) throw error;
    await db.command({
      collMod: "reconciliation_runs",
      validator: fenceValidator,
      validationLevel: "strict",
      validationAction: "error",
    });
  }
}
