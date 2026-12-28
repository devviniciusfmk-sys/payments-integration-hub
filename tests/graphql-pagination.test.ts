import { randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import { describe, expect, test } from "vitest";
import { connection, pageArgs } from "../src/graphql/pagination.ts";

const context = { tenantId: "tenant-a", cursorKey: randomBytes(32) };
const scope = ["events", null];
const date = new Date("2026-12-26T12:00:00Z");
const rows = [
  { _id: new ObjectId(), date },
  { _id: new ObjectId(), date },
];

describe("GraphQL page cursor", () => {
  test("signs both keyset fields and permits changing page size", () => {
    const result = connection(context, scope, { first: 1 }, rows, (row) =>
      row.date.getTime(),
    );
    expect(result.pageInfo).toMatchObject({
      hasNextPage: true,
      hasPreviousPage: false,
    });
    const after = result.pageInfo.endCursor;
    expect(pageArgs(context, scope, { first: 100, after })).toEqual({
      first: 100,
      after: { sortKey: date.getTime(), id: rows[0]._id },
    });
  });

  test("rejects edited cursors, a different tenant and a changed filter", () => {
    const { pageInfo } = connection(context, scope, { first: 1 }, rows, (row) =>
      row.date.getTime(),
    );
    const after = pageInfo.endCursor ?? "";
    const altered = `${after.startsWith("A") ? "B" : "A"}${after.slice(1)}`;
    expect(() => pageArgs(context, scope, { after: altered })).toThrow(
      "invalid cursor",
    );
    expect(() =>
      pageArgs({ ...context, tenantId: "tenant-b" }, scope, { after }),
    ).toThrow("invalid cursor");
    expect(() =>
      pageArgs(context, ["events", "payment.captured"], { after }),
    ).toThrow("invalid cursor");
  });

  test.each([0, 101])("rejects first=%s", (first) => {
    expect(() => pageArgs(context, scope, { first })).toThrow(
      "first must be between 1 and 100",
    );
  });
});
