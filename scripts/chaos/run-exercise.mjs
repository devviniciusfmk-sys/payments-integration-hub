import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function chaosFixtures(directory) {
  const auth = join(directory, "auth.json");
  const tokenHash = createHash("sha256").update(randomBytes(32)).digest("hex");
  writeFileSync(
    auth,
    JSON.stringify({
      [tokenHash]: { tenantId: "demo-tenant", role: "operator" },
    }),
    { flag: "wx", mode: 0o600 },
  );
  return {
    CHAOS_AUTH_TOKENS_FILE: auth,
    ADYEN_FIXTURE_HMAC_KEY: "",
    ENCRYPTION_KEYS: `v1:${randomBytes(32).toString("base64")}`,
    ENCRYPTION_ACTIVE_KEY: "v1",
    STRIPE_FIXTURE_SECRET: randomBytes(32).toString("hex"),
    CURSOR_HMAC_SECRET: randomBytes(32).toString("hex"),
    FAKE_RECEIVER_SECRET: randomBytes(32).toString("base64"),
    FAKE_RECEIVER_SCRIPT: '[{"status":200}]',
  };
}

export async function runExercise(cycle, runId, sha, signal) {
  const startedAt = new Date().toISOString();
  const api = (step, args = [], input) =>
    cycle.chaosExec(
      "api",
      "scripts/chaos/exercise.ts",
      [step, runId, ...args],
      input,
    );
  const emit = (from, to) => api("emit", [String(from), String(to)]);
  await cycle.chaosExec("api", "scripts/seed-abe.ts");
  await emit(0, 100);
  await api("wait", ["0", "1", "1"]);
  const workerExit = await cycle.chaosFault(
    "worker",
    runId,
    () => emit(100, 200),
    () => api("wait", ["100", "200", "1"]),
  );
  const mongoUnavailable = await cycle.chaosFault("mongo", runId, () =>
    api("probe", ["200"]),
  );
  await emit(200, 1000);
  await api("wait", ["0", "1000", "1000"]);
  await cycle.requireRecovered("worker", workerExit.targetId);
  await cycle.requireRecovered("mongo", mongoUnavailable.targetId);

  const receipts = JSON.parse(
    await cycle.chaosExec("fake-receiver", "scripts/chaos/read-receipts.ts"),
  );
  const observations = {
    sha,
    runId,
    startedAt,
    completedAt: new Date().toISOString(),
    workerExit,
    mongoUnavailable,
  };
  const { report, summary, budget } = JSON.parse(
    await api("verify", [], JSON.stringify({ receipts, observations })),
  );
  signal.throwIfAborted();
  const directory = mkdtempSync(join(tmpdir(), "hub-chaos-evidence."));
  const checksums = [];
  for (const [name, data] of Object.entries({
    report,
    observations: { ...observations, ...budget },
    summary,
  })) {
    const file = `${name}.json`;
    const content = `${JSON.stringify(data, null, 2)}\n`;
    writeFileSync(join(directory, file), content, { flag: "wx", mode: 0o600 });
    checksums.push(
      `${createHash("sha256").update(content).digest("hex")}  ${file}`,
    );
  }
  writeFileSync(join(directory, "SHA256SUMS"), `${checksums.join("\n")}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  return { directory, summary };
}
