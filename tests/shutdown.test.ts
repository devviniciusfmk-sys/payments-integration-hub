import { spawn } from "node:child_process";
import { expect, test } from "vitest";
import { shutdownBudgetMs } from "../src/shutdown.ts";

async function run(entry: string, scenario: string) {
  const child = spawn(
    process.execPath,
    ["--import", "./tests/ingress/webhook-sigterm.ts", entry],
    {
      env: { ...process.env, SHUTDOWN_CASE: scenario },
      timeout: shutdownBudgetMs + 5000,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  return { code, output };
}

test("API drains the signed webhook on SIGTERM and finalizes once despite SIGINT", async () => {
  const { code, output } = await run("src/main.ts", "drain");
  expect(code, output).toBe(0);
  expect(output).toContain("http-200");
  expect(output.match(/Telemetry drain accepted/g)).toHaveLength(1);
  expect(output.match(/persist|ingress|finalize|valid|mongo-close/g)).toEqual([
    "persist",
    "ingress",
    "finalize",
    "valid",
    "mongo-close",
  ]);
});
test.each(["src/main.ts", "src/worker/main.ts"])(
  "%s rejects a measured run interrupted during startup",
  async (entry) => {
    const { code, output } = await run(entry, "boot");
    expect(code, output).toBe(1);
    expect(output).toContain("before readiness");
    expect(output).not.toContain("hub ready");
    expect(output).not.toContain("valid\n");
    expect(output.match(/mongo-close/g)).toHaveLength(1);
  },
);
test.concurrent.each(["src/main.ts", "src/worker/main.ts"])(
  "%s exits 1 when active work never finishes",
  async (entry) => {
    const { code, output } = await run(entry, "hang");
    expect(code, output).toBe(1);
    expect(output).toContain("draining");
    expect(output).toContain("shutdown deadline exceeded");
    expect(output).not.toContain("finalize");
    expect(output.match(/mongo-close/g)).toHaveLength(1);
  },
  shutdownBudgetMs + 7000,
);

for (const entry of ["src/main.ts", "src/worker/main.ts"]) {
  test.each(["finalize-failed", "measurement-invalid"])(
    entry + " rejects %s and closes once",
    async (scenario) => {
      const { code, output } = await run(entry, scenario);
      expect(code, output).toBe(1);
      const expected =
        scenario === "finalize-failed"
          ? ["finalize", "mongo-close"]
          : ["finalize", "valid", "mongo-close"];
      expect(output.match(/^(?:finalize|valid|mongo-close)$/gm)).toEqual(
        expected,
      );
    },
  );
}

test("worker completes the active delivery after SIGTERM without reserving another", async () => {
  const { code, output } = await run("src/worker/main.ts", "drain");
  expect(code, output).toBe(0);
  expect(output.match(/Telemetry drain accepted/g)).toHaveLength(1);
  expect(
    output.match(
      /^(?:delivery-start|delivery-complete|finalize|valid|mongo-close)$/gm,
    ),
  ).toEqual([
    "delivery-start",
    "delivery-complete",
    "finalize",
    "valid",
    "mongo-close",
  ]);
});

test.each(["close-failed", "finalize-and-close-failed"])(
  "worker reports %s safely and attempts database close once",
  async (scenario) => {
    const { code, output } = await run("src/worker/main.ts", scenario);
    expect(code).toBe(1);
    expect(output.match(/^mongo-close$/gm)).toHaveLength(1);
    expect(output.match(/^Worker database close failed$/gm)).toHaveLength(1);
    expect(output.includes("Worker telemetry finalization failed")).toBe(
      scenario === "finalize-and-close-failed",
    );
    expect(output).not.toMatch(/synthetic-private-driver-detail|^\s+at /m);
  },
);

test("worker startup failure still closes resources without accepting the measurement", async () => {
  const { code, output } = await run(
    "src/worker/main.ts",
    "metrics-start-failed",
  );
  expect(code).toBe(1);
  expect(output).toContain("Worker startup failed");
  expect(output).toContain("finalize");
  expect(output).toContain("mongo-close");
  expect(output).not.toMatch(
    /Telemetry drain accepted|synthetic-private-driver-detail/,
  );
});

test.each(["api-listen-failed", "close-failed"])(
  "API rejects %s without accepting the drain",
  async (scenario) => {
    const { code, output } = await run("src/main.ts", scenario);
    expect(code).toBe(1);
    expect(output).toContain(
      scenario === "api-listen-failed"
        ? "Hub startup failed"
        : "Hub shutdown failed",
    );
    expect(output.match(/^mongo-close$/gm)).toHaveLength(1);
    expect(output).toContain("finalize");
    expect(output).not.toMatch(
      /Telemetry drain accepted|synthetic-private-driver-detail/,
    );
  },
);

test.each(["slot-during", "slot-after"])(
  "%s retries the saturated endpoint before the idle timer expires",
  async (scenario) => {
    const { code, output } = await run("src/worker/main.ts", scenario);
    expect(code, output).toBe(0);
    expect(output.match(/^claim-.*$/gm)).toEqual([
      "claim-1:",
      "claim-2:busy",
      "claim-3:",
    ]);
    expect(output).not.toContain("poll-expired");
  },
);
test("empty worker backs off between claims", async () => {
  const { code, output } = await run("src/worker/main.ts", "slot-idle");
  expect(code, output).toBe(0);
  expect(output).toContain("claim-1:\npoll-expired\nclaim-2:");
});
