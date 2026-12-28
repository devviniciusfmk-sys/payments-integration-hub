import { readFileSync } from "node:fs";
import { printSchema } from "graphql";
import { expect, test } from "vitest";
import { schema } from "../src/graphql/schema.ts";

test("published schema matches the generated UTF-8 bytes with one final LF", () => {
  const actual = readFileSync("schema.graphql");
  const expected = Buffer.from(`${printSchema(schema)}\n`, "utf8");
  expect(actual.equals(expected)).toBe(true);
});
