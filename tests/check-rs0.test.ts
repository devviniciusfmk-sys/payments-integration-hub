import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

test("check-rs0 rejects a project outside the chaos pattern before docker", () => {
  const script = readFileSync("scripts/check-rs0.sh", "utf8");
  expect(script).not.toContain("payments-hub");
  expect(script).toContain(`$\{project}_chaosnet`);
  const bin = mkdtempSync(join(tmpdir(), "hub-docker-"));
  const marker = join(bin, "called");
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh\necho called >> '${marker}'\nexit 99\n`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  try {
    execFileSync("bash", ["scripts/check-rs0.sh"], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        COMPOSE_PROJECT_NAME: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    throw new Error("the script accepted an empty project");
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "the script accepted an empty project"
    ) {
      throw error;
    }
    const failed = error as { status?: number; stderr?: string };
    expect(failed.status).toBe(1);
    expect(failed.stderr ?? "").toContain("invalid chaos project name");
  }
  expect(existsSync(marker)).toBe(false);
});
