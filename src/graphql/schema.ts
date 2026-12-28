import SchemaBuilder, { type ObjectRef, type SchemaTypes } from "@pothos/core";
import RelayPlugin, { encodeGlobalID } from "@pothos/plugin-relay";
import ScopeAuthPlugin from "@pothos/plugin-scope-auth";
import { GraphQLError, Kind, type ValueNode } from "graphql";
import { ObjectId } from "mongodb";
import { z } from "zod";
import {
  type AnomalyReason,
  anomalyReasons,
  type EventType,
  endpointEventTypes,
  eventTypes,
  graphqlEventName,
  type PaymentState,
  type Provider,
  paymentStates,
  providers,
} from "../domain/catalog.ts";
import type { Conflict, Missing } from "./commands.ts";
import {
  endpointHealth,
  type HealthWindow,
  healthWindows,
} from "./endpoint-health.ts";
import {
  createEndpoint,
  type InvalidTransition,
  type InvalidUrl,
  type Issued,
  type RotationBusy,
  rotateEndpointSecret,
  type Transition,
  transition,
} from "./endpoints.ts";
import {
  badInput,
  type Connection,
  connection,
  type PageArgs,
  pageArgs,
} from "./pagination.ts";
import {
  type AttemptRow,
  type DeliveryRow,
  type DiscrepancyRow,
  type EventRow,
  paymentView,
  type RawPayloadRow,
  type ReadContext,
  readId,
  statuses,
} from "./read-store.ts";
import {
  type NotFound,
  type NotRetryable,
  type Replay,
  type Retried,
  replayEvents,
  retryDelivery,
  type TooLarge,
} from "./redelivery.ts";
import { subscribeUpdates, type Update } from "./updates.ts";

export type MovementView = {
  ref: string;
  status: string;
  amountMinor: string;
  externalIds: string[];
  externalIdsOmitted: number;
};

export type PaymentView = {
  id: string;
  provider: Provider;
  paymentRef: string;
  state: PaymentState;
  currency: string | null;
  currencyConflict: boolean;
  capturedMinor: string;
  refundAppliedMinor: string;
  refundAwaitingCaptureMinor: string;
  chargebackAppliedMinor: string;
  netMinor: string;
  captures: MovementView[];
  refunds: MovementView[];
  disputes: MovementView[];
  capturesOmitted: number;
  refundsOmitted: number;
  disputesOmitted: number;
  anomaliesOmitted: number;
  eventCount: number;
  projectedEventCount: number;
  projectionVersion: number;
  lastEventAt: string;
  anomalies: { reason: AnomalyReason; externalId: string }[];
};

export type EventView = {
  id: string;
  type: EventType;
  provider: Provider;
  providerType: string;
  typeRank: number;
  paymentRef: string;
};

export const builder = new SchemaBuilder<{
  Context: ReadContext;
  AuthScopes: { operator: boolean };
  Scalars: {
    Long: { Input: string; Output: string };
    CurrencyCode: { Input: string; Output: string };
    DateTime: { Input: string; Output: string };
  };
}>({
  plugins: [RelayPlugin, ScopeAuthPlugin],
  relay: { nodeQueryOptions: false, nodesQueryOptions: false },
  scopeAuth: {
    authScopes: (context) => ({ operator: context.role === "operator" }),
    unauthorizedError: () =>
      new GraphQLError("Forbidden", { extensions: { code: "FORBIDDEN" } }),
  },
});

function enumValues<T extends string>(
  names: readonly T[],
  label: (value: T) => string,
) {
  return Object.fromEntries(names.map((value) => [label(value), { value }]));
}

function longValue(value: unknown): string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new GraphQLError("Long");
  }
  return value;
}

function currencyValue(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Z]{3}$/.test(value)) {
    throw new GraphQLError("CurrencyCode");
  }
  return value;
}

const isoDate = z.iso.datetime({ offset: true });

function dateTimeValue(value: unknown): string {
  if (typeof value !== "string" || !isoDate.safeParse(value).success) {
    throw badInput("DateTime is invalid");
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw badInput("DateTime is invalid");
  }
  return date.toISOString();
}

function literalString(ast: ValueNode): string | null {
  if (ast.kind !== Kind.STRING) {
    return null;
  }
  return ast.value;
}

const LongScalar = builder.scalarType("Long", {
  serialize: longValue,
  parseValue: longValue,
  parseLiteral: (ast) => {
    const text = literalString(ast);
    if (text === null) {
      throw new GraphQLError("Long");
    }
    return longValue(text);
  },
});

const CurrencyCode = builder.scalarType("CurrencyCode", {
  serialize: currencyValue,
  parseValue: currencyValue,
  parseLiteral: (ast) => {
    const text = literalString(ast);
    if (text === null) {
      throw new GraphQLError("CurrencyCode");
    }
    return currencyValue(text);
  },
});

const DateTime = builder.scalarType("DateTime", {
  serialize: dateTimeValue,
  parseValue: dateTimeValue,
  parseLiteral: (ast) => {
    const text = literalString(ast);
    if (text === null) {
      throw new GraphQLError("DateTime");
    }
    return dateTimeValue(text);
  },
});

const ProviderEnum = builder.enumType("Provider", {
  values: enumValues(providers, (value) => value.toUpperCase()),
});

const PaymentStateEnum = builder.enumType("PaymentState", {
  values: enumValues(paymentStates, (value) => value.toUpperCase()),
});

const EventTypeEnum = builder.enumType("EventType", {
  values: enumValues(eventTypes, (value) => graphqlEventName[value]),
});

const EndpointEventType = builder.enumType("EndpointEventType", {
  values: enumValues(endpointEventTypes, (value) => graphqlEventName[value]),
});

const AnomalyReasonEnum = builder.enumType("AnomalyReason", {
  values: enumValues(anomalyReasons, (value) => value.toUpperCase()),
});

const Anomaly = builder
  .objectRef<{ reason: AnomalyReason; externalId: string }>("Anomaly")
  .implement({
    fields: (t) => ({
      reason: t.expose("reason", { type: AnomalyReasonEnum, nullable: false }),
      externalId: t.exposeString("externalId", { nullable: false }),
    }),
  });

const Movement = builder.objectRef<MovementView>("PaymentMovement").implement({
  fields: (t) => ({
    ref: t.exposeString("ref", { nullable: false }),
    status: t.exposeString("status", { nullable: false }),
    amountMinor: t.expose("amountMinor", { type: LongScalar, nullable: false }),
    externalIds: t.stringList({
      nullable: false,
      resolve: (parent) => parent.externalIds,
    }),
    externalIdsOmitted: t.exposeInt("externalIdsOmitted", { nullable: false }),
  }),
});

const PaymentRef = builder.objectRef<PaymentView>("Payment").implement({
  fields: (t) => ({
    id: t.exposeID("id", { nullable: false }),
    provider: t.expose("provider", { type: ProviderEnum, nullable: false }),
    paymentRef: t.exposeString("paymentRef", { nullable: false }),
    state: t.expose("state", { type: PaymentStateEnum, nullable: false }),
    currency: t.expose("currency", { type: CurrencyCode, nullable: true }),
    currencyConflict: t.exposeBoolean("currencyConflict", { nullable: false }),
    capturedMinor: t.expose("capturedMinor", {
      type: LongScalar,
      nullable: false,
    }),
    refundAppliedMinor: t.expose("refundAppliedMinor", {
      type: LongScalar,
      nullable: false,
    }),
    refundAwaitingCaptureMinor: t.expose("refundAwaitingCaptureMinor", {
      type: LongScalar,
      nullable: false,
    }),
    chargebackAppliedMinor: t.expose("chargebackAppliedMinor", {
      type: LongScalar,
      nullable: false,
    }),
    netMinor: t.expose("netMinor", { type: LongScalar, nullable: false }),
    captures: t.expose("captures", { type: [Movement], nullable: false }),
    refunds: t.expose("refunds", { type: [Movement], nullable: false }),
    disputes: t.expose("disputes", { type: [Movement], nullable: false }),
    capturesOmitted: t.exposeInt("capturesOmitted", { nullable: false }),
    refundsOmitted: t.exposeInt("refundsOmitted", { nullable: false }),
    disputesOmitted: t.exposeInt("disputesOmitted", { nullable: false }),
    anomaliesOmitted: t.exposeInt("anomaliesOmitted", { nullable: false }),
    eventCount: t.exposeInt("eventCount", { nullable: false }),
    projectedEventCount: t.exposeInt("projectedEventCount", {
      nullable: false,
    }),
    projectionVersion: t.exposeInt("projectionVersion", { nullable: false }),
    lastEventAt: t.expose("lastEventAt", { type: DateTime, nullable: false }),
    anomalies: t.expose("anomalies", { type: [Anomaly], nullable: false }),
  }),
});

const EventRef = builder.objectRef<EventRow>("PaymentEvent");
const Delivery = builder.objectRef<DeliveryRow>("Delivery");
const Attempt = builder.objectRef<AttemptRow>("DeliveryAttempt");
const Discrepancy = builder.objectRef<DiscrepancyRow>("Discrepancy");
const Status = builder.enumType("DeliveryStatus", { values: statuses });
const maxEventWindowMs = 31 * 86_400_000;
const Window = builder.enumType("HealthWindow", {
  values: Object.keys(healthWindows) as HealthWindow[],
});

const PageInfo = builder
  .objectRef<Connection<unknown>["pageInfo"]>("PageInfo")
  .implement({
    fields: (t) => ({
      hasPreviousPage: t.exposeBoolean("hasPreviousPage", { nullable: false }),
      hasNextPage: t.exposeBoolean("hasNextPage", { nullable: false }),
      startCursor: t.exposeString("startCursor"),
      endCursor: t.exposeString("endCursor"),
    }),
  });

type ConnectionRow = { _id: ObjectId };

function connectionType<Types extends SchemaTypes>(
  ref: ObjectRef<Types, ConnectionRow>,
  name: string,
) {
  const Edge = builder
    .objectRef<Connection<ConnectionRow>["edges"][number]>(`${name}Edge`)
    .implement({
      fields: (t) => ({
        cursor: t.exposeString("cursor", { nullable: false }),
        node: t.expose("node", { type: ref, nullable: false }),
      }),
    });
  return builder
    .objectRef<Connection<ConnectionRow>>(`${name}Connection`)
    .implement({
      fields: (t) => ({
        edges: t.expose("edges", { type: [Edge], nullable: false }),
        pageInfo: t.expose("pageInfo", { type: PageInfo, nullable: false }),
      }),
    });
}

const EventConnection = connectionType(EventRef, "PaymentEvent");
const DeliveryConnection = connectionType(Delivery, "Delivery");
const AttemptConnection = connectionType(Attempt, "DeliveryAttempt");
const DiscrepancyConnection = connectionType(Discrepancy, "Discrepancy");
const pageArg = builder.args((t) => ({ first: t.int(), after: t.string() }));

const RawPayload = builder.objectRef<RawPayloadRow>("RawPayload").implement({
  fields: (t) => ({
    contentType: t.exposeString("contentType", { nullable: false }),
    sizeBytes: t.exposeInt("sizeBytes", { nullable: false }),
    receivedAt: t.field({
      type: DateTime,
      nullable: false,
      resolve: (row) => row.receivedAt.toISOString(),
    }),
    bodyBase64: t.string({
      authScopes: { operator: true },
      resolve: (row) =>
        row.body ? Buffer.from(row.body.value()).toString("base64") : null,
    }),
  }),
});

EventRef.implement({
  fields: (t) => ({
    id: t.id({
      nullable: false,
      resolve: (row) => encodeGlobalID("PaymentEvent", row._id.toHexString()),
    }),
    type: t.expose("type", { type: EventTypeEnum, nullable: false }),
    provider: t.expose("provider", { type: ProviderEnum, nullable: false }),
    providerType: t.exposeString("providerType", { nullable: false }),
    typeRank: t.exposeInt("typeRank", { nullable: false }),
    paymentRef: t.exposeString("paymentRef", { nullable: false }),
    receivedAt: t.field({
      type: DateTime,
      nullable: false,
      resolve: (row) => row.receivedAt.toISOString(),
    }),
    occurredAt: t.field({
      type: DateTime,
      nullable: false,
      resolve: (row) => row.occurredAt.toISOString(),
    }),
    rawPayload: t.field({
      type: RawPayload,
      resolve: (row, _, ctx) => ctx.reads.rawPayload.load(row),
    }),
    deliveries: t.field({
      type: DeliveryConnection,
      nullable: false,
      args: pageArg,
      async resolve(row, args, ctx) {
        const scope = ["event.deliveries", row._id.toHexString()];
        const page = pageArgs(ctx, scope, args);
        const rows = await ctx.reads.eventDeliveries.load({
          parent: row._id,
          page,
        });
        return connection(ctx, scope, page, rows, (delivery) =>
          delivery.createdAt.getTime(),
        );
      },
    }),
  }),
});

Delivery.implement({
  fields: (t) => ({
    id: t.id({
      nullable: false,
      resolve: (row) => encodeGlobalID("Delivery", row._id.toHexString()),
    }),
    endpointId: t.id({
      nullable: false,
      resolve: (row) => encodeGlobalID("Endpoint", row.endpointId),
    }),
    status: t.expose("status", { type: Status, nullable: false }),
    attemptCount: t.exposeInt("attemptCount", { nullable: false }),
    updatedAt: t.field({
      type: DateTime,
      nullable: false,
      resolve: (row) => row.updatedAt.toISOString(),
    }),
    event: t.field({
      type: EventRef,
      nullable: false,
      async resolve(row, _, ctx) {
        const event = await ctx.reads.event.load(row.eventId);
        if (!event) {
          throw new GraphQLError("NotFound");
        }
        return event;
      },
    }),
    attempts: t.field({
      type: AttemptConnection,
      nullable: false,
      args: pageArg,
      async resolve(row, args, ctx) {
        const scope = ["delivery.attempts", row._id.toHexString()];
        const page = pageArgs(ctx, scope, args);
        const rows = await ctx.reads.deliveryAttempts.load({
          parent: row._id,
          page,
        });
        return connection(
          ctx,
          scope,
          page,
          rows,
          (attempt) => attempt.attemptNo,
        );
      },
    }),
  }),
});

Attempt.implement({
  fields: (t) => ({
    id: t.id({
      nullable: false,
      resolve: (row) =>
        encodeGlobalID("DeliveryAttempt", row._id.toHexString()),
    }),
    attemptNo: t.exposeInt("attemptNo", { nullable: false }),
    outcome: t.exposeString("outcome", { nullable: false }),
    httpStatus: t.exposeInt("httpStatus"),
    durationMs: t.exposeInt("durationMs", { nullable: false }),
    startedAt: t.field({
      type: DateTime,
      nullable: false,
      resolve: (row) => row.startedAt.toISOString(),
    }),
    finishedAt: t.field({
      type: DateTime,
      nullable: false,
      resolve: (row) => row.finishedAt.toISOString(),
    }),
  }),
});

Discrepancy.implement({
  fields: (t) => ({
    id: t.id({
      nullable: false,
      resolve: (row) => encodeGlobalID("Discrepancy", row._id.toHexString()),
    }),
    kind: t.exposeString("kind", { nullable: false }),
    paymentRef: t.exposeString("paymentRef", { nullable: false }),
    detectedAt: t.field({
      type: DateTime,
      nullable: false,
      resolve: (row) => row.detectedAt.toISOString(),
    }),
    resolvedAt: t.field({
      type: DateTime,
      resolve: (row) => row.resolvedAt?.toISOString() ?? null,
    }),
  }),
});

const Health = builder
  .objectRef<
    NonNullable<Awaited<ReturnType<typeof endpointHealth>>> & {
      endpointId: string;
    }
  >("EndpointHealth")
  .implement({
    fields: (t) => ({
      endpointId: t.exposeID("endpointId", { nullable: false }),
      window: t.expose("window", { type: Window, nullable: false }),
      from: t.expose("from", { type: DateTime, nullable: false }),
      to: t.expose("to", { type: DateTime, nullable: false }),
      attempts: t.exposeInt("attempts", { nullable: false }),
      attemptsSucceeded: t.exposeInt("attemptsSucceeded", { nullable: false }),
      attemptsFailed: t.exposeInt("attemptsFailed", { nullable: false }),
      attemptDurationP95Ms: t.exposeInt("attemptDurationP95Ms"),
      deliveriesSucceeded: t.exposeInt("deliveriesSucceeded", {
        nullable: false,
      }),
      deliveriesDead: t.exposeInt("deliveriesDead", { nullable: false }),
      successRate: t.exposeFloat("successRate"),
      lagP95Ms: t.expose("lagP95Ms", { type: LongScalar }),
    }),
  });

const EventFilter = builder.inputType("EventFilter", {
  fields: (t) => ({
    type: t.field({ type: EventTypeEnum }),
    receivedFrom: t.field({ type: DateTime }),
    receivedTo: t.field({ type: DateTime }),
  }),
});
const DeliveryFilter = builder.inputType("DeliveryFilter", {
  fields: (t) => ({ status: t.field({ type: Status }) }),
});
const DiscrepancyFilter = builder.inputType("DiscrepancyFilter", {
  fields: (t) => ({ open: t.boolean() }),
});

function eventPage(
  ctx: ReadContext,
  args: PageArgs,
  from: string | null | undefined,
  to: string | null | undefined,
  type: EventType | null | undefined,
) {
  const end = to ? new Date(to) : undefined;
  const start = from
    ? new Date(from)
    : end && new Date(end.getTime() - maxEventWindowMs);
  const scope = [
    "events",
    type ?? null,
    start?.toISOString() ?? null,
    end?.toISOString() ?? null,
  ];
  const page = pageArgs(ctx, scope, args);
  if (!start) {
    return { page, scope };
  }
  const upper = end ?? new Date(page.windowEnd ?? ctx.now());
  if (upper < start || upper.getTime() - start.getTime() > maxEventWindowMs) {
    throw badInput("invalid window");
  }
  if (!end) {
    page.windowEnd = upper.getTime();
  }
  return { page, scope, start, end: upper };
}

builder.queryType({
  fields: (t) => ({
    payment: t.field({
      type: PaymentRef,
      nullable: true,
      args: { id: t.arg.id({ required: true }) },
      async resolve(_, { id }, ctx) {
        const value = readId(id, "Payment");
        const row = value
          ? await ctx.reads.payment.load(new ObjectId(value))
          : null;
        return row ? paymentView(row) : null;
      },
    }),
    event: t.field({
      type: EventRef,
      nullable: true,
      args: { id: t.arg.id({ required: true }) },
      resolve(_, { id }, ctx) {
        const value = readId(id, "PaymentEvent");
        return value ? ctx.reads.event.load(new ObjectId(value)) : null;
      },
    }),
    delivery: t.field({
      type: Delivery,
      args: { id: t.arg.id({ required: true }) },
      resolve(_, { id }, ctx) {
        const value = readId(id, "Delivery");
        return value ? ctx.reads.delivery.load(new ObjectId(value)) : null;
      },
    }),
    events: t.field({
      type: EventConnection,
      nullable: false,
      args: { ...pageArg, filter: t.arg({ type: EventFilter }) },
      async resolve(_, { filter, ...args }, ctx) {
        const { receivedFrom, receivedTo, type } = filter ?? {};
        const { page, scope, start, end } = eventPage(
          ctx,
          args,
          receivedFrom,
          receivedTo,
          type,
        );
        const rows = await ctx.reads.events(page, { start, end, type });
        return connection(ctx, scope, page, rows, (row) =>
          row.receivedAt.getTime(),
        );
      },
    }),
    deliveries: t.field({
      type: DeliveryConnection,
      nullable: false,
      args: { ...pageArg, filter: t.arg({ type: DeliveryFilter }) },
      async resolve(_, { filter, ...args }, ctx) {
        const scope = ["deliveries", filter?.status ?? null];
        const page = pageArgs(ctx, scope, args);
        const rows = await ctx.reads.deliveries(page, filter?.status);
        return connection(ctx, scope, page, rows, (row) =>
          row.updatedAt.getTime(),
        );
      },
    }),
    discrepancies: t.field({
      type: DiscrepancyConnection,
      nullable: false,
      args: { ...pageArg, filter: t.arg({ type: DiscrepancyFilter }) },
      async resolve(_, { filter, ...args }, ctx) {
        const scope = ["discrepancies", filter?.open ?? null];
        const page = pageArgs(ctx, scope, args);
        const rows = await ctx.reads.discrepancies(page, filter?.open);
        return connection(ctx, scope, page, rows, (row) =>
          row.detectedAt.getTime(),
        );
      },
    }),
    endpointHealth: t.field({
      type: Health,
      args: {
        endpointId: t.arg.id({ required: true }),
        window: t.arg({ type: Window, required: true }),
      },
      async resolve(_, { endpointId, window }, ctx) {
        const value = readId(
          endpointId,
          "Endpoint",
          /^end_[A-Za-z0-9]{16,32}$/,
        );
        const result = value
          ? await endpointHealth(ctx.db, ctx.tenantId, value, window)
          : null;
        return result ? { ...result, endpointId: String(endpointId) } : null;
      },
    }),
  }),
});

const SecretReceipt = builder.objectRef<Issued>("EndpointSecret").implement({
  fields: (t) => ({
    endpointId: t.exposeID("endpointId", { nullable: false }),
    description: t.string({ resolve: (r) => r.description ?? null }),
    secret: t.exposeString("secret"),
  }),
});
const BadUrl = builder.objectRef<InvalidUrl>("InvalidEndpointUrl").implement({
  fields: (t) => ({ reason: t.exposeString("reason", { nullable: false }) }),
});
const KeyConflict = builder
  .objectRef<Conflict>("IdempotencyKeyConflict")
  .implement({
    fields: (t) => ({
      code: t.string({
        nullable: false,
        resolve: () => "IDEMPOTENCY_KEY_CONFLICT",
      }),
    }),
  });
const AbsentEndpoint = builder
  .objectRef<Missing>("EndpointNotFound")
  .implement({
    fields: (t) => ({
      code: t.string({ nullable: false, resolve: () => "NOT_FOUND" }),
    }),
  });
const Rotating = builder
  .objectRef<RotationBusy>("RotationInProgress")
  .implement({
    fields: (t) => ({
      code: t.string({
        nullable: false,
        resolve: () => "ROTATION_IN_PROGRESS",
      }),
    }),
  });
const Changed = builder.objectRef<Transition>("EndpointChanged").implement({
  fields: (t) => ({
    endpointId: t.exposeID("endpointId", { nullable: false }),
    status: t.exposeString("status", { nullable: false }),
  }),
});
const BadTransition = builder
  .objectRef<InvalidTransition>("InvalidTransition")
  .implement({
    fields: (t) => ({
      from: t.exposeString("from", { nullable: false }),
      to: t.exposeString("to", { nullable: false }),
    }),
  });
const RetriedDelivery = builder
  .objectRef<Retried>("DeliveryRetried")
  .implement({
    fields: (t) => ({
      deliveryId: t.exposeID("deliveryId", { nullable: false }),
    }),
  });
const AbsentDelivery = builder
  .objectRef<NotFound>("DeliveryNotFound")
  .implement({
    fields: (t) => ({
      code: t.string({ nullable: false, resolve: () => "NOT_FOUND" }),
    }),
  });
const BadRetry = builder
  .objectRef<NotRetryable>("DeliveryNotRetryable")
  .implement({
    fields: (t) => ({
      status: t.expose("status", { type: Status, nullable: false }),
    }),
  });
const Replayed = builder.objectRef<Replay>("ReplayResult").implement({
  fields: (t) => ({
    count: t.exposeInt("count", { nullable: false }),
    dryRun: t.exposeBoolean("dryRun", { nullable: false }),
  }),
});
const Excess = builder.objectRef<TooLarge>("ReplayTooLarge").implement({
  fields: (t) => ({
    count: t.exposeInt("count", { nullable: false }),
    max: t.exposeInt("max", { nullable: false }),
  }),
});
const ReplayFilter = builder.inputType("ReplayFilter", {
  fields: (t) => ({
    endpointId: t.id(),
    receivedFrom: t.field({ type: DateTime }),
    receivedTo: t.field({ type: DateTime }),
    eventIds: t.idList(),
  }),
});
const CreateResult = builder.unionType("CreateEndpointResult", {
  types: [SecretReceipt, BadUrl, KeyConflict],
  resolveType: (r) => r.__typename,
});
const RotateResult = builder.unionType("RotateEndpointSecretResult", {
  types: [SecretReceipt, AbsentEndpoint, Rotating, KeyConflict],
  resolveType: (r) => r.__typename,
});
const ChangeResult = builder.unionType("EndpointTransitionResult", {
  types: [Changed, BadTransition, AbsentEndpoint],
  resolveType: (r) => r.__typename,
});
const RetryResult = builder.unionType("RetryDeliveryResult", {
  types: [RetriedDelivery, AbsentDelivery, BadRetry, KeyConflict],
  resolveType: (r) => r.__typename,
});
const ReplayResponse = builder.unionType("ReplayEventsResult", {
  types: [Replayed, Excess, AbsentEndpoint, KeyConflict],
  resolveType: (r) => r.__typename,
});

builder.mutationType({
  fields: (t) => ({
    createEndpoint: t.field({
      type: CreateResult,
      authScopes: { operator: true },
      args: {
        url: t.arg.string({ required: true }),
        eventTypes: t.arg({ type: [EndpointEventType], required: true }),
        description: t.arg.string(),
        idempotencyKey: t.arg.string({ required: true }),
      },
      resolve: (_, args, ctx) => createEndpoint(ctx, args),
    }),
    rotateEndpointSecret: t.field({
      type: RotateResult,
      authScopes: { operator: true },
      args: {
        endpointId: t.arg.id({ required: true }),
        overlapHours: t.arg.int({ defaultValue: 24 }),
        idempotencyKey: t.arg.string({ required: true }),
      },
      resolve: (_, args, ctx) => rotateEndpointSecret(ctx, args),
    }),
    pauseEndpoint: t.field({
      type: ChangeResult,
      authScopes: { operator: true },
      args: { endpointId: t.arg.id({ required: true }) },
      resolve: (_, { endpointId }, ctx) =>
        transition(ctx, endpointId, "paused"),
    }),
    resumeEndpoint: t.field({
      type: ChangeResult,
      authScopes: { operator: true },
      args: { endpointId: t.arg.id({ required: true }) },
      resolve: (_, { endpointId }, ctx) =>
        transition(ctx, endpointId, "active"),
    }),
    retryDelivery: t.field({
      type: RetryResult,
      authScopes: { operator: true },
      args: {
        deliveryId: t.arg.id({ required: true }),
        idempotencyKey: t.arg.string({ required: true }),
      },
      resolve: (_, args, ctx) => retryDelivery(ctx, args),
    }),
    replayEvents: t.field({
      type: ReplayResponse,
      authScopes: { operator: true },
      args: {
        filter: t.arg({ type: ReplayFilter, required: true }),
        dryRun: t.arg.boolean({ defaultValue: false }),
        idempotencyKey: t.arg.string({ required: true }),
      },
      resolve: (_, args, ctx) => replayEvents(ctx, args),
    }),
  }),
});

const DeliveryUpdate = builder.objectRef<Update>("DeliveryUpdate").implement({
  fields: (t) => ({
    kind: t.exposeString("kind", { nullable: false }),
    deliveryId: t.exposeID("deliveryId"),
    endpointId: t.exposeID("endpointId"),
    status: t.expose("status", { type: Status }),
    updatedAt: t.expose("updatedAt", { type: DateTime }),
  }),
});
builder.subscriptionType({
  fields: (t) => ({
    deliveryUpdated: t.field({
      type: DeliveryUpdate,
      nullable: false,
      args: { endpointId: t.arg.id(), consumerId: t.arg.string() },
      subscribe: (_, { endpointId, consumerId }, ctx) =>
        subscribeUpdates(ctx, endpointId, consumerId),
      resolve: (update) => update as Update,
    }),
  }),
});
export const schema = builder.toSchema();
