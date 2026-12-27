import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { encodeGlobalID } from "@pothos/plugin-relay";
import { type Endpoint, encryptSecret } from "../worker/secrets.ts";
import { isPublicAddress } from "../worker/transport.ts";
import { type Missing, once } from "./commands.ts";
import { badInput } from "./pagination.ts";
import { type ReadContext, readId } from "./read-store.ts";

export type Issued = {
  __typename: "EndpointSecret";
  endpointId: string;
  secret: string | null;
  description?: string | null;
};
export type InvalidUrl = {
  __typename: "InvalidEndpointUrl";
  reason: "SCHEME" | "CREDENTIALS" | "PORT" | "PRIVATE_ADDRESS" | "DNS_FAILED";
};
export type RotationBusy = { __typename: "RotationInProgress" };
export type Transition = {
  __typename: "EndpointChanged";
  endpointId: string;
  status: string;
};
export type InvalidTransition = {
  __typename: "InvalidTransition";
  from: string;
  to: string;
};
export const missing: Missing = { __typename: "EndpointNotFound" };
export function endpointKey(id: string | number) {
  return readId(id, "Endpoint", /^end_[A-Za-z0-9]{16,32}$/);
}
export async function destinationError(
  text: string,
  allowPrivate: boolean,
): Promise<InvalidUrl["reason"] | null> {
  if (text.length > 2048 || !URL.canParse(text) || !/^https?:\/\//i.test(text))
    return "SCHEME";
  const url = new URL(text);
  if (url.protocol !== "https:" && !(allowPrivate && url.protocol === "http:"))
    return "SCHEME";
  if (url.username || url.password) return "CREDENTIALS";
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  if (port !== 443 && port < 1024) return "PORT";
  if (isIP(url.hostname.replace(/^\[|\]$/g, ""))) return "PRIVATE_ADDRESS";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const records = await Promise.race([
      lookup(url.hostname, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("DNS timeout")), 3000);
      }),
    ]);
    if (!records.length) return "DNS_FAILED";
    if (
      !allowPrivate &&
      records.some((r) => !isPublicAddress(r.address, r.family))
    )
      return "PRIVATE_ADDRESS";
    return null;
  } catch {
    return "DNS_FAILED";
  } finally {
    clearTimeout(timer);
  }
}

function issue(ctx: ReadContext, id: string, now: Date) {
  const raw = randomBytes(32);
  try {
    const encrypted = encryptSecret(
      ctx.writes,
      ctx.tenantId,
      id,
      randomBytes(16).toString("hex"),
      raw,
      now,
    );
    const receipt: Issued = {
      __typename: "EndpointSecret",
      endpointId: encodeGlobalID("Endpoint", id),
      secret: "whsec_" + raw.toString("base64"),
    };
    return { encrypted, receipt };
  } finally {
    raw.fill(0);
  }
}

export function createEndpoint(
  ctx: ReadContext,
  args: {
    url: string;
    eventTypes: readonly string[];
    description?: string | null;
    idempotencyKey: string;
  },
) {
  const { url, eventTypes, description } = args;
  if (
    !eventTypes.length ||
    eventTypes.length > 50 ||
    new Set(eventTypes).size !== eventTypes.length
  )
    throw badInput("Invalid event types");
  if (description && (description.length > 200 || /\p{Cc}/u.test(description)))
    throw badInput("Invalid description");
  return once<Issued | InvalidUrl>(
    ctx,
    "createEndpoint",
    args,
    async (session) => {
      const now = new Date();
      const _id = "end_" + randomBytes(12).toString("hex");
      const { encrypted, receipt } = issue(ctx, _id, now);
      const endpoint = {
        _id,
        tenantId: ctx.tenantId,
        url,
        status: "active",
        disabledReason: null,
        secrets: [encrypted],
        eventTypes,
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      await ctx.db
        .collection<typeof endpoint>("endpoints")
        .insertOne(endpoint, { session });
      // The endpoint validator is closed. The optional label belongs to the creation receipt.
      return { ...receipt, description: description ?? null };
    },
    async () => {
      const reason = await destinationError(
        url,
        ctx.writes.allowPrivateDestinations,
      );
      return reason ? { __typename: "InvalidEndpointUrl", reason } : null;
    },
  );
}

export function rotateEndpointSecret(
  ctx: ReadContext,
  args: {
    endpointId: string | number;
    overlapHours?: number | null;
    idempotencyKey: string;
  },
) {
  const hours = args.overlapHours ?? 24;
  if (hours < 1 || hours > 168) throw badInput("Invalid overlap");
  return once<Issued | Missing | RotationBusy>(
    ctx,
    "rotateEndpointSecret",
    args,
    async (session) => {
      const _id = endpointKey(args.endpointId);
      if (!_id) return missing;
      const endpoints = ctx.db.collection<Endpoint>("endpoints");
      const scope = { _id, tenantId: ctx.tenantId };
      const endpoint = await endpoints.findOne(scope, { session });
      if (!endpoint || endpoint.status === "disabled") return missing;
      const now = new Date();
      const active = endpoint.secrets.filter(
        (s) => s.expiresAt === null || s.expiresAt > now,
      );
      if (active.length !== 1 || !active[0] || active[0].expiresAt !== null)
        return { __typename: "RotationInProgress" };
      const { encrypted, receipt } = issue(ctx, _id, now);
      const previous = {
        ...active[0],
        expiresAt: new Date(now.getTime() + hours * 3600000),
      };
      await endpoints.updateOne(
        scope,
        {
          $set: { secrets: [previous, encrypted], updatedAt: now },
          $inc: { version: 1 },
        },
        { session },
      );
      return receipt;
    },
  );
}

export async function transition(
  ctx: ReadContext,
  id: string | number,
  to: "active" | "paused",
): Promise<Transition | Missing | InvalidTransition> {
  const _id = endpointKey(id);
  if (!_id) return missing;
  const endpoints = ctx.db.collection<Endpoint>("endpoints");
  const scope = { _id, tenantId: ctx.tenantId };
  return ctx.db.client.withSession((session) =>
    session.withTransaction(async () => {
      const endpoint = await endpoints.findOne(scope, {
        session,
        projection: { status: 1 },
      });
      if (!endpoint) return missing;
      if (endpoint.status === "disabled" || endpoint.status === to)
        return {
          __typename: "InvalidTransition",
          from: endpoint.status,
          to,
        } as const;
      await endpoints.updateOne(
        scope,
        { $set: { status: to, updatedAt: new Date() }, $inc: { version: 1 } },
        { session },
      );
      return {
        __typename: "EndpointChanged",
        endpointId: String(id),
        status: to,
      } as const;
    }),
  );
}
