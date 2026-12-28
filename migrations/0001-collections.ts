import type { Db, Document } from "mongodb";
import {
  anomalyReasons,
  endpointEventTypes,
  eventTypeRank,
  eventTypes,
  paymentStates,
  providers,
} from "../src/domain/catalog.ts";

export const migrationId = 1;
export const migrationName = "0001-collections";

const tenant = { bsonType: "string", pattern: "^[a-z0-9][a-z0-9-]{2,39}$" };
const date = { bsonType: "date" };
const long0 = { bsonType: "long", minimum: 0 };
const currency = { bsonType: "string", pattern: "^[A-Z]{3}$" };
const currencyOrNull = { oneOf: [currency, { bsonType: "null" }] };
const text255 = {
  bsonType: "string",
  minLength: 1,
  maxLength: 255,
  pattern: "^[^\\x00-\\x1F\\x7F]+$",
};
const providerType = {
  bsonType: "string",
  minLength: 1,
  maxLength: 100,
  pattern: "^[^\\x00-\\x1F\\x7F]+$",
};
const objectId = { bsonType: "objectId" };
const int0 = { bsonType: "int", minimum: 0 };

const dataObject = {
  bsonType: "object",
  additionalProperties: false,
  required: ["amountMinor", "currency"],
  properties: {
    amountMinor: { oneOf: [long0, { bsonType: "null" }] },
    currency: currencyOrNull,
    captureRef: text255,
    refundRef: text255,
    disputeRef: text255,
  },
};

const captureTypes = [
  "payment.capture_pending",
  "payment.captured",
  "payment.capture_failed",
] as const;
const refundTypes = [
  "payment.refund_pending",
  "payment.refunded",
  "payment.refund_failed",
  "payment.refund_reversed",
] as const;
const disputeTypes = [
  "dispute.opened",
  "dispute.chargeback",
  "dispute.chargeback_reversed",
  "dispute.resolved",
] as const;
const plainTypes = [
  "payment.authorized",
  "payment.failed",
  "payment.voided",
] as const;

function eventBranch(
  type: (typeof eventTypes)[number],
  data: Document,
): Document {
  return {
    properties: {
      type: { enum: [type] },
      typeRank: { enum: [eventTypeRank[type]] },
      data,
    },
  };
}

function dataRequiring(field: string): Document {
  return { ...dataObject, required: ["amountMinor", "currency", field] };
}

const eventSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: [
    "tenantId",
    "connectionId",
    "provider",
    "externalId",
    "type",
    "providerType",
    "typeRank",
    "occurredAt",
    "receivedAt",
    "paymentRef",
    "data",
    "rawPayloadId",
  ],
  properties: {
    tenantId: tenant,
    connectionId: { bsonType: "string", pattern: "^con_[A-Za-z0-9]{16,32}$" },
    provider: { enum: [...providers] },
    externalId: text255,
    type: { enum: [...eventTypes] },
    providerType,
    typeRank: { bsonType: "int", minimum: 10, maximum: 90 },
    occurredAt: date,
    receivedAt: date,
    paymentRef: text255,
    data: {},
    rawPayloadId: objectId,
  },
  oneOf: [
    eventBranch("provider.unsupported", { bsonType: "null" }),
    ...plainTypes.map((type) => eventBranch(type, dataObject)),
    ...captureTypes.map((type) =>
      eventBranch(type, dataRequiring("captureRef")),
    ),
    ...refundTypes.map((type) => eventBranch(type, dataRequiring("refundRef"))),
    ...disputeTypes.map((type) =>
      eventBranch(type, dataRequiring("disputeRef")),
    ),
  ],
};

const typeRankCheck: Document = {
  $expr: {
    $eq: [
      "$typeRank",
      {
        $switch: {
          branches: eventTypes.map((type) => {
            const rankKey = "then";
            const branch: Document = { case: { $eq: ["$type", type] } };
            branch[rankKey] = eventTypeRank[type];
            return branch;
          }),
          default: -1,
        },
      },
    ],
  },
};

function identity(statuses: readonly string[]): Document {
  return {
    bsonType: "object",
    additionalProperties: false,
    required: [
      "ref",
      "status",
      "amountMinor",
      "externalIds",
      "externalIdsOmitted",
    ],
    properties: {
      ref: text255,
      status: { enum: [...statuses] },
      amountMinor: long0,
      externalIds: {
        bsonType: "array",
        minItems: 1,
        maxItems: 20,
        items: text255,
      },
      externalIdsOmitted: int0,
    },
  };
}

const paymentSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: [
    "tenantId",
    "provider",
    "paymentRef",
    "state",
    "currency",
    "currencyConflict",
    "capturedMinor",
    "refundAppliedMinor",
    "refundAwaitingCaptureMinor",
    "chargebackAppliedMinor",
    "netMinor",
    "captures",
    "refunds",
    "disputes",
    "capturesOmitted",
    "refundsOmitted",
    "disputesOmitted",
    "anomalies",
    "anomaliesOmitted",
    "eventCount",
    "projectedEventCount",
    "projectionVersion",
    "lastEventAt",
    "stateVersion",
    "updatedAt",
  ],
  properties: {
    tenantId: tenant,
    provider: { enum: [...providers] },
    paymentRef: text255,
    state: { enum: [...paymentStates] },
    currency: currencyOrNull,
    currencyConflict: { bsonType: "bool" },
    capturedMinor: long0,
    refundAppliedMinor: long0,
    refundAwaitingCaptureMinor: long0,
    chargebackAppliedMinor: long0,
    netMinor: long0,
    captures: {
      bsonType: "array",
      maxItems: 50,
      items: identity(["captured", "capture_failed", "capture_pending"]),
    },
    refunds: {
      bsonType: "array",
      maxItems: 50,
      items: identity([
        "refunded",
        "refund_pending",
        "refund_failed",
        "refund_reversed",
      ]),
    },
    disputes: {
      bsonType: "array",
      maxItems: 50,
      items: identity([
        "opened",
        "chargeback",
        "chargeback_reversed",
        "resolved",
      ]),
    },
    capturesOmitted: int0,
    refundsOmitted: int0,
    disputesOmitted: int0,
    anomalies: {
      bsonType: "array",
      maxItems: 50,
      items: {
        bsonType: "object",
        additionalProperties: false,
        required: ["reason", "externalId"],
        properties: {
          reason: { enum: [...anomalyReasons] },
          externalId: text255,
        },
      },
    },
    anomaliesOmitted: int0,
    eventCount: int0,
    projectedEventCount: { bsonType: "int", minimum: 0, maximum: 200 },
    projectionVersion: { bsonType: "int", minimum: 1 },
    lastEventAt: date,
    stateVersion: int0,
    updatedAt: date,
  },
};

const secretItem: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: [
    "id",
    "keyVersion",
    "iv",
    "ciphertext",
    "tag",
    "createdAt",
    "expiresAt",
  ],
  properties: {
    id: { bsonType: "string", minLength: 1, maxLength: 64 },
    keyVersion: { bsonType: "string", pattern: "^v[0-9]{1,4}$" },
    iv: { bsonType: "binData", minLength: 12, maxLength: 12 },
    ciphertext: { bsonType: "binData", minLength: 32, maxLength: 128 },
    tag: { bsonType: "binData", minLength: 16, maxLength: 16 },
    createdAt: date,
    expiresAt: { oneOf: [date, { bsonType: "null" }] },
  },
};

const endpointSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: [
    "tenantId",
    "url",
    "status",
    "disabledReason",
    "secrets",
    "eventTypes",
    "version",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    tenantId: tenant,
    url: { bsonType: "string", minLength: 1, maxLength: 2048 },
    status: { enum: ["active", "paused", "disabled"] },
    disabledReason: {
      oneOf: [{ bsonType: "string", maxLength: 200 }, { bsonType: "null" }],
    },
    secrets: { bsonType: "array", minItems: 1, maxItems: 2, items: secretItem },
    eventTypes: {
      bsonType: "array",
      minItems: 1,
      maxItems: 50,
      uniqueItems: true,
      items: { enum: [...endpointEventTypes] },
    },
    version: { bsonType: "int", minimum: 1 },
    createdAt: date,
    updatedAt: date,
  },
};

const rawBodyBytes: Document = {
  $expr: { $lte: [{ $binarySize: "$body" }, 262144] },
};

const secretBytes: Document = {
  $expr: {
    $allElementsTrue: {
      $map: {
        input: "$secrets",
        as: "s",
        in: {
          $and: [
            { $eq: [{ $binarySize: "$$s.iv" }, 12] },
            { $eq: [{ $binarySize: "$$s.tag" }, 16] },
            { $gte: [{ $binarySize: "$$s.ciphertext" }, 32] },
            { $lte: [{ $binarySize: "$$s.ciphertext" }, 128] },
          ],
        },
      },
    },
  },
};

const errorKinds = [
  "http_error",
  "timeout",
  "network",
  "redirect",
  "gone",
  "circuit_open",
];

const deliverySchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: [
    "tenantId",
    "eventId",
    "endpointId",
    "status",
    "attemptCount",
    "nextAttemptAt",
    "lockedBy",
    "lockedUntil",
    "leaseToken",
    "kind",
    "replayOf",
    "lastError",
    "createdAt",
    "updatedAt",
  ],
  properties: {
    tenantId: tenant,
    eventId: objectId,
    endpointId: { bsonType: "string", pattern: "^end_[A-Za-z0-9]{16,32}$" },
    status: {
      enum: ["PENDING", "IN_FLIGHT", "SUCCEEDED", "DEAD", "CANCELLED"],
    },
    attemptCount: { bsonType: "int", minimum: 0, maximum: 20 },
    nextAttemptAt: date,
    lockedBy: {
      oneOf: [
        { bsonType: "string", minLength: 1, maxLength: 128 },
        { bsonType: "null" },
      ],
    },
    lockedUntil: { oneOf: [date, { bsonType: "null" }] },
    leaseToken: int0,
    kind: { enum: ["original", "replay"] },
    replayOf: { oneOf: [objectId, { bsonType: "null" }] },
    lastError: {
      oneOf: [
        { bsonType: "null" },
        {
          bsonType: "object",
          additionalProperties: false,
          required: ["kind", "httpStatus", "message"],
          properties: {
            kind: { enum: errorKinds },
            httpStatus: {
              oneOf: [
                { bsonType: "int", minimum: 100, maximum: 599 },
                { bsonType: "null" },
              ],
            },
            message: { bsonType: "string", maxLength: 500 },
          },
        },
      ],
    },
    createdAt: date,
    updatedAt: date,
  },
  oneOf: [
    {
      properties: {
        kind: { enum: ["original"] },
        replayOf: { bsonType: "null" },
      },
    },
    { properties: { kind: { enum: ["replay"] }, replayOf: objectId } },
  ],
};

export type IndexSpec = {
  collection: string;
  name: string;
  keys: Record<string, 1 | -1>;
  unique?: boolean;
  partialFilterExpression?: Document;
  expireAfterSeconds?: number;
};

export const indexPlan: IndexSpec[] = [
  {
    collection: "events",
    name: "uniq_event",
    keys: { tenantId: 1, connectionId: 1, externalId: 1 },
    unique: true,
  },
  {
    collection: "events",
    name: "by_tenant_received",
    keys: { tenantId: 1, receivedAt: -1, _id: -1 },
  },
  {
    collection: "events",
    name: "by_payment",
    keys: {
      tenantId: 1,
      provider: 1,
      paymentRef: 1,
      occurredAt: 1,
      typeRank: 1,
      providerType: 1,
      externalId: 1,
    },
  },
  {
    collection: "payments",
    name: "uniq_payment",
    keys: { tenantId: 1, provider: 1, paymentRef: 1 },
    unique: true,
  },
  {
    collection: "deliveries",
    name: "uniq_delivery",
    keys: { eventId: 1, endpointId: 1 },
    unique: true,
    partialFilterExpression: { kind: "original" },
  },
  {
    collection: "deliveries",
    name: "queue_due",
    keys: { status: 1, nextAttemptAt: 1 },
    partialFilterExpression: { status: "PENDING" },
  },
  {
    collection: "deliveries",
    name: "queue_expired",
    keys: { status: 1, lockedUntil: 1 },
    partialFilterExpression: { status: "IN_FLIGHT" },
  },
  {
    collection: "deliveries",
    name: "by_tenant_status",
    keys: { tenantId: 1, status: 1, updatedAt: -1, _id: -1 },
  },
  {
    collection: "deliveries",
    name: "by_endpoint",
    keys: { tenantId: 1, endpointId: 1, updatedAt: -1 },
  },
  {
    collection: "delivery_attempts",
    name: "uniq_attempt",
    keys: { deliveryId: 1, attemptNo: 1 },
    unique: true,
  },
  {
    collection: "delivery_attempts",
    name: "by_endpoint_time",
    keys: { tenantId: 1, endpointId: 1, startedAt: -1 },
  },
  {
    collection: "discrepancies",
    name: "by_tenant_open",
    keys: { tenantId: 1, resolvedAt: 1, detectedAt: -1 },
  },
  {
    collection: "idempotency_keys",
    name: "uniq_key",
    keys: { tenantId: 1, operation: 1, key: 1 },
    unique: true,
  },
  {
    collection: "raw_payloads",
    name: "ttl_raw",
    keys: { receivedAt: 1 },
    expireAfterSeconds: 604800,
  },
  {
    collection: "idempotency_keys",
    name: "ttl_idem",
    keys: { createdAt: 1 },
    expireAfterSeconds: 86400,
  },
  { collection: "endpoints", name: "by_tenant", keys: { tenantId: 1, _id: 1 } },
  {
    collection: "connections",
    name: "by_tenant",
    keys: { tenantId: 1, _id: 1 },
  },
];

const connectionSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["tenantId", "provider", "status", "signing", "createdAt"],
  properties: {
    tenantId: tenant,
    provider: { enum: [...providers] },
    status: { enum: ["active", "disabled"] },
    signing: {
      bsonType: "object",
      additionalProperties: false,
      required: ["secretRef", "toleranceSec"],
      properties: {
        secretRef: { bsonType: "string", pattern: "^[A-Z][A-Z0-9_]{2,63}$" },
        toleranceSec: { bsonType: "int", minimum: 60, maximum: 900 },
      },
    },
    createdAt: date,
  },
};

const rawSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["tenantId", "eventId", "body", "contentType", "receivedAt"],
  properties: {
    tenantId: tenant,
    eventId: { oneOf: [objectId, { bsonType: "null" }] },
    body: { bsonType: "binData", maxLength: 262144 },
    contentType: { bsonType: "string", minLength: 1, maxLength: 255 },
    receivedAt: date,
  },
};

const attemptSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: [
    "tenantId",
    "deliveryId",
    "endpointId",
    "attemptNo",
    "startedAt",
    "finishedAt",
    "outcome",
    "httpStatus",
    "durationMs",
    "responseSnippet",
  ],
  properties: {
    tenantId: tenant,
    deliveryId: objectId,
    endpointId: { bsonType: "string", pattern: "^end_[A-Za-z0-9]{16,32}$" },
    attemptNo: { bsonType: "int", minimum: 1 },
    startedAt: date,
    finishedAt: date,
    outcome: { enum: ["success", ...errorKinds] },
    httpStatus: {
      oneOf: [
        { bsonType: "int", minimum: 100, maximum: 599 },
        { bsonType: "null" },
      ],
    },
    durationMs: int0,
    responseSnippet: { bsonType: "string", maxLength: 1024 },
  },
};

const discrepancySchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: [
    "tenantId",
    "kind",
    "paymentRef",
    "expected",
    "found",
    "detectedAt",
    "resolvedAt",
  ],
  properties: {
    tenantId: tenant,
    kind: {
      enum: [
        "missing_in_hub",
        "missing_in_gateway",
        "amount_mismatch",
        "status_mismatch",
      ],
    },
    paymentRef: text255,
    expected: { bsonType: "object" },
    found: { bsonType: "object" },
    detectedAt: date,
    resolvedAt: { oneOf: [date, { bsonType: "null" }] },
  },
};

const idempotencySchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: [
    "tenantId",
    "key",
    "operation",
    "requestHash",
    "response",
    "createdAt",
  ],
  properties: {
    tenantId: tenant,
    key: { bsonType: "string", pattern: "^[A-Za-z0-9_-]{16,64}$" },
    operation: {
      enum: [
        "createEndpoint",
        "rotateEndpointSecret",
        "replayEvents",
        "retryDelivery",
      ],
    },
    requestHash: { bsonType: "string", pattern: "^[a-f0-9]{64}$" },
    response: { bsonType: "object" },
    createdAt: date,
  },
};

const tokenSchema: Document = {
  bsonType: "object",
  additionalProperties: false,
  required: ["resumeToken", "updatedAt"],
  properties: {
    resumeToken: { bsonType: "object" },
    updatedAt: date,
  },
};

function withObjectId(schema: Document): Document {
  const properties = schema.properties;
  const current =
    properties !== null && typeof properties === "object" ? properties : {};
  return {
    ...schema,
    properties: { ...current, _id: objectId },
  };
}

export const collectionValidators: Record<string, Document> = {
  connections: {
    $jsonSchema: {
      ...connectionSchema,
      properties: {
        ...connectionSchema.properties,
        _id: { bsonType: "string", pattern: "^con_[A-Za-z0-9]{16,32}$" },
      },
      required: ["_id", ...(connectionSchema.required as string[])],
    },
  },
  endpoints: {
    $and: [
      {
        $jsonSchema: {
          ...endpointSchema,
          properties: {
            ...endpointSchema.properties,
            _id: { bsonType: "string", pattern: "^end_[A-Za-z0-9]{16,32}$" },
          },
          required: ["_id", ...(endpointSchema.required as string[])],
        },
      },
      secretBytes,
    ],
  },
  events: { $and: [{ $jsonSchema: withObjectId(eventSchema) }, typeRankCheck] },
  raw_payloads: {
    $and: [{ $jsonSchema: withObjectId(rawSchema) }, rawBodyBytes],
  },
  payments: { $jsonSchema: withObjectId(paymentSchema) },
  deliveries: { $jsonSchema: withObjectId(deliverySchema) },
  delivery_attempts: { $jsonSchema: withObjectId(attemptSchema) },
  discrepancies: { $jsonSchema: withObjectId(discrepancySchema) },
  idempotency_keys: { $jsonSchema: withObjectId(idempotencySchema) },
  change_stream_tokens: {
    $jsonSchema: {
      ...tokenSchema,
      properties: {
        ...(tokenSchema.properties as Document),
        _id: { bsonType: "string", minLength: 1, maxLength: 64 },
      },
      required: ["_id", ...(tokenSchema.required as string[])],
    },
  },
};

const forbiddenTtl = new Set([
  "events",
  "payments",
  "deliveries",
  "delivery_attempts",
  "discrepancies",
]);

async function ensureCollection(
  db: Db,
  name: string,
  validator: Document,
): Promise<void> {
  const found = await db
    .listCollections({ name }, { nameOnly: true })
    .toArray();
  if (found.length === 0) {
    await db.createCollection(name, {
      validator,
      validationLevel: "strict",
      validationAction: "error",
    });
    return;
  }
  await db.command({
    collMod: name,
    validator,
    validationLevel: "strict",
    validationAction: "error",
  });
}

export async function up(db: Db): Promise<void> {
  for (const [name, validator] of Object.entries(collectionValidators)) {
    await ensureCollection(db, name, validator);
  }
  const migrations = await db
    .listCollections({ name: "_migrations" }, { nameOnly: true })
    .toArray();
  if (migrations.length === 0) {
    await db.createCollection("_migrations");
  }
  for (const spec of indexPlan) {
    if (
      spec.expireAfterSeconds !== undefined &&
      forbiddenTtl.has(spec.collection)
    ) {
      throw new Error(`TTL proibido em ${spec.collection}`);
    }
    await db.collection(spec.collection).createIndex(spec.keys, {
      name: spec.name,
      ...(spec.unique ? { unique: true } : {}),
      ...(spec.partialFilterExpression
        ? { partialFilterExpression: spec.partialFilterExpression }
        : {}),
      ...(spec.expireAfterSeconds !== undefined
        ? { expireAfterSeconds: spec.expireAfterSeconds }
        : {}),
    });
  }
}
