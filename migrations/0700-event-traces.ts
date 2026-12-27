import type { Db } from "mongodb";

export const migrationId = 700;
export const migrationName = "0700-event-traces";
const name = "event_traces";
const options = {
  validator: {
    $jsonSchema: {
      bsonType: "object",
      additionalProperties: false,
      required: ["_id", "tenantId", "traceparent"],
      properties: {
        _id: { bsonType: "objectId" },
        tenantId: { bsonType: "string", pattern: "^[a-z0-9][a-z0-9-]{2,39}$" },
        traceparent: {
          bsonType: "string",
          minLength: 55,
          maxLength: 55,
          pattern: "^00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-0[01]$",
        },
      },
    },
  },
  validationLevel: "strict",
  validationAction: "error",
} as const;
export async function up(db: Db) {
  if (await db.listCollections({ name }, { nameOnly: true }).hasNext()) {
    const indexes = await db.collection(name).indexes();
    if (indexes.some((index) => index.expireAfterSeconds !== undefined))
      throw new Error("TTL prohibited on event_traces");
    await db.command({ collMod: name, ...options });
  } else {
    await db.createCollection(name, options);
  }
}
