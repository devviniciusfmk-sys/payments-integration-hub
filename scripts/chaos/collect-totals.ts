import { type Db, Long } from "mongodb";
import { ensureFixtureTarget } from "../seed-abe.ts";
import { verifyReport } from "./report.ts";
import { verifyTotals } from "./totals.ts";

export async function collectTotals(
  db: Db,
  env: NodeJS.ProcessEnv,
  runId: string,
) {
  ensureFixtureTarget(env);
  if (!/^[a-f0-9]{24}$/.test(runId)) throw new Error("invalid run ID");
  if (
    env.COMPOSE_PROJECT_NAME !== `hubchaos-${runId}` ||
    db.databaseName !== "hub_chaos"
  )
    throw new Error("unexpected collection target");
  const rows = await db
    .collection("payments")
    .find(
      {
        tenantId: "demo-tenant",
        provider: "stripe",
        paymentRef: { $regex: `^pi_${runId}[0-9]{4}$` },
      },
      { projection: { _id: 0, paymentRef: 1, currency: 1, capturedMinor: 1 } },
    )
    .limit(251)
    .toArray();
  return rows.map((row) => {
    const amount: unknown = row.capturedMinor;
    if (
      !Long.isLong(amount) &&
      !(
        typeof amount === "number" &&
        Number.isSafeInteger(amount) &&
        amount >= 0
      )
    )
      throw new Error("invalid captured amount");
    return {
      paymentRef: row.paymentRef,
      currency: row.currency,
      capturedMinor: String(amount),
    };
  });
}

export async function verifyCollectedTotals(
  db: Db,
  env: NodeJS.ProcessEnv,
  runId: string,
) {
  return verifyTotals(await collectTotals(db, env, runId), runId);
}

export async function verifyCollectedEvidence(
  db: Db,
  env: NodeJS.ProcessEnv,
  runId: string,
  sha: string,
  endpoints: string[],
  report: unknown,
  observations: unknown,
) {
  const deliveries = verifyReport(report, sha, runId, endpoints, observations);
  const totals = await verifyCollectedTotals(db, env, runId);
  return { ...deliveries, ...totals };
}
