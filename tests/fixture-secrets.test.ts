import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";

test("local fixture generation stores only a token digest in auth and keeps secrets out of stdout", () => {
  const cwd = mkdtempSync(join(tmpdir(), "hub-fixtures-"));
  try {
    const output = execFileSync(
      process.execPath,
      [resolve("scripts/fixtures.ts")],
      { cwd, encoding: "utf8" },
    );
    const tokenPath = join(cwd, "fixtures/secrets/local-token");
    const envPath = join(cwd, ".env.test.local");
    const token = readFileSync(tokenPath, "utf8").trim();
    const key = readFileSync(envPath, "utf8").match(
      /^ENCRYPTION_KEYS=v1:(.+)$/m,
    )?.[1];
    expect(key).toBeTruthy();
    expect(Buffer.from(key ?? "", "base64").length).toBe(32);
    const auth = readFileSync(join(cwd, "fixtures/auth.local.json"), "utf8");
    expect(Object.keys(JSON.parse(auth))).toEqual([
      createHash("sha256").update(token).digest("hex"),
    ]);
    for (const value of [token, key ?? ""])
      expect(output + auth).not.toContain(value);
    for (const file of [tokenPath, envPath])
      expect(statSync(file).mode & 0o777).toBe(0o600);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
