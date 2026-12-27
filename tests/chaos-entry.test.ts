import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";

const wrapper = resolve("scripts/chaos-entry.ts");
const validEnv = {
  ...process.env,
  NODE_ENV: "test",
  CHAOS_ENABLED: "1",
  COMPOSE_PROJECT_NAME: "hubchaos-abcdef",
  MONGODB_URI: "mongodb://mongo:27017/?replicaSet=rs0",
};
function fixture(source: string): string {
  const dir = mkdtempSync(join(tmpdir(), "hub-entry-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/main.ts"), source);
  return dir;
}
function invoke(cwd: string, entry: string, env = validEnv) {
  return spawnSync(
    process.execPath,
    ["--experimental-strip-types", wrapper, entry],
    {
      cwd,
      env,
      encoding: "utf8",
      timeout: 5000,
    },
  );
}

test("allowed entry is reached and its output and exit code are preserved", () => {
  const dir = fixture(
    'console.log("fixture-ok"); console.error("fixture-error"); process.exitCode = 23;',
  );
  const result = invoke(dir, "src/main.ts");
  expect(result.status).toBe(23);
  expect(result.stdout).toContain("fixture-ok");
  expect(result.stderr).toContain("fixture-error");
});

test("entry outside allowlist is refused", () => {
  const result = invoke(fixture(""), "src/other.ts");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("invalid chaos entry");
});

test("Mongo host outside isolated network is refused", () => {
  const result = invoke(fixture(""), "src/main.ts", {
    ...validEnv,
    MONGODB_URI: "mongodb://other:27017/?replicaSet=rs0",
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("URI is outside the chaos environment");
});

test.each(["SIGTERM", "SIGINT"] as const)(
  "forwards %s and preserves graceful child output and exit code",
  async (signal) => {
    const dir = fixture(`
process.on("${signal}", () => { console.log("graceful-${signal}"); process.exit(42); });
console.log("ready");
setInterval(() => {}, 1000);
`);
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", wrapper, "src/main.ts"],
      {
        cwd: dir,
        env: validEnv,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes("ready") && !stdout.includes("graceful-"))
        child.kill(signal);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const result = await new Promise<number | null>((resolveResult, reject) => {
      const timeout = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("timeout awaiting graceful exit"));
      }, 5000);
      child.on("error", reject);
      child.on("close", (code) => {
        clearTimeout(timeout);
        resolveResult(code);
      });
    });
    expect(stderr).toBe("");
    expect(stdout).toContain(`graceful-${signal}`);
    expect(result).toBe(42);
  },
);
