import { expect, test } from "vitest";
import { migrationDecision } from "../src/db/migrate.ts";

test("checksum decision", () => {
  expect(migrationDecision(undefined, "abc")).toBe("apply");
  expect(migrationDecision("abc", "abc")).toBe("nothing");
  expect(migrationDecision("abc", "abd")).toBe("mismatch");
});
