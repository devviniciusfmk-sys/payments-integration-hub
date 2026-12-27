import { type Db, MongoServerError } from "mongodb";

export const migrationId = 500;
export const migrationName = "0500-by-payment-k";

export const byPaymentKIndexName = "by_payment_k";
export const byPaymentKKeys = {
  tenantId: 1,
  provider: 1,
  paymentRef: 1,
  occurredAt: 1,
  typeRank: 1,
  providerType: 1,
  externalId: 1,
  connectionId: 1,
} as const;

function isMissingIndexError(error: unknown): boolean {
  return (
    error instanceof MongoServerError &&
    (error.code === 27 || error.code === 26)
  );
}

/**
 * Adds connectionId as the 5th canonical key term (Nota 06 §2) without
 * modifying migration 0001 (whose checksum is already frozen).
 */
export async function up(db: Db): Promise<void> {
  const events = db.collection("events");
  await events.createIndex(byPaymentKKeys, { name: byPaymentKIndexName });
  try {
    await events.dropIndex("by_payment");
  } catch (error) {
    if (!isMissingIndexError(error)) {
      throw error;
    }
  }
}
