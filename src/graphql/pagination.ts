import { createHmac, timingSafeEqual } from "node:crypto";
import { GraphQLError } from "graphql";
import { ObjectId } from "mongodb";
import { z } from "zod";

export const defaultPageSize = 20;
export const maxPageSize = 100;

const cursorBody = z.object({
  v: z.literal(1),
  k: z.tuple([z.number().int(), z.string().regex(/^[a-f0-9]{24}$/)]),
  windowEnd: z.number().int().optional(),
});

export type PageArgs = { first?: number | null; after?: string | null };
export type Page = {
  first: number;
  after?: { sortKey: number; id: ObjectId };
  windowEnd?: number;
};
export type PageContext = { tenantId: string; cursorKey: Uint8Array };
export type CursorScope = readonly (string | boolean | null)[];
export type Connection<T> = {
  edges: { cursor: string; node: T }[];
  pageInfo: {
    hasNextPage: boolean;
    hasPreviousPage: boolean;
    startCursor: string | null;
    endCursor: string | null;
  };
};

export function badInput(message: string): GraphQLError {
  return new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

function sign(context: PageContext, scope: CursorScope, body: string): Buffer {
  return createHmac("sha256", context.cursorKey)
    .update(JSON.stringify([context.tenantId, scope, body]))
    .digest();
}

export function pageArgs(
  context: PageContext,
  scope: CursorScope,
  args: PageArgs,
): Page {
  const first = args.first ?? defaultPageSize;
  if (!Number.isInteger(first) || first < 1 || first > maxPageSize) {
    throw badInput("first must be between 1 and 100");
  }
  if (args.after == null) {
    return { first };
  }
  if (!/^[A-Za-z0-9_-]{1,160}\.[A-Za-z0-9_-]{43}$/.test(args.after)) {
    throw badInput("invalid cursor");
  }
  const [body, encodedMac] = args.after.split(".");
  const mac = Buffer.from(encodedMac, "base64url");
  if (
    mac.toString("base64url") !== encodedMac ||
    !timingSafeEqual(sign(context, scope, body), mac)
  ) {
    throw badInput("invalid cursor");
  }
  const bytes = Buffer.from(body, "base64url");
  if (bytes.toString("base64url") !== body) {
    throw badInput("invalid cursor");
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw badInput("invalid cursor");
  }
  const result = cursorBody.safeParse(decoded);
  if (!result.success) {
    throw badInput("invalid cursor");
  }
  const [sortKey, id] = result.data.k;
  return {
    first,
    after: { sortKey, id: new ObjectId(id) },
    windowEnd: result.data.windowEnd,
  };
}

export function connection<T extends { _id: ObjectId }>(
  context: PageContext,
  scope: CursorScope,
  page: Page,
  rows: T[],
  keyOf: (value: T) => number,
): Connection<T> {
  const edges = rows.slice(0, page.first).map((node) => {
    const payload = {
      v: 1,
      k: [keyOf(node), node._id.toHexString()],
      windowEnd: page.windowEnd,
    };
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const mac = sign(context, scope, body).toString("base64url");
    return { cursor: `${body}.${mac}`, node };
  });
  return {
    edges,
    pageInfo: {
      hasNextPage: rows.length > page.first,
      hasPreviousPage: page.after !== undefined,
      startCursor: edges[0]?.cursor ?? null,
      endCursor: edges.at(-1)?.cursor ?? null,
    },
  };
}
