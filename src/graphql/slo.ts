import type { Db } from "mongodb";
import { z } from "zod";
import type { Endpoint } from "../worker/secrets.ts";
import { endpointMetrics, healthWindows } from "./endpoint-health.ts";

export function objectives(env: NodeJS.ProcessEnv) {
  return z
    .object({
      SLO_LAG_P95_MS: z.coerce
        .number()
        .int()
        .min(1000)
        .max(3600000)
        .default(60000),
      SLO_SUCCESS_RATE: z.coerce.number().min(0.5).max(1).default(0.99),
      SLO_DEAD_MAX_15M: z
        .string()
        .regex(/^\d+$/)
        .default("0")
        .transform(Number)
        .pipe(z.number().int().max(1000)),
    })
    .parse(env);
}

export async function checkEndpoint(
  db: Db,
  endpoint: Pick<Endpoint, "_id" | "tenantId" | "status">,
  to: Date,
  limits: ReturnType<typeof objectives>,
) {
  const { tenantId, _id: endpointId, status } = endpoint;
  const window = (ms: number) =>
    endpointMetrics(db, tenantId, endpointId, new Date(to.getTime() - ms), to);
  const hour = await window(healthWindows.H1);
  const day = await window(healthWindows.H24);
  const recent = await window(15 * 60000);
  const alerts: string[] = [];
  if (hour.lagP95Ms !== null && Number(hour.lagP95Ms) > limits.SLO_LAG_P95_MS)
    alerts.push("lag");
  if (
    status !== "disabled" &&
    day.successRate !== null &&
    day.successRate < limits.SLO_SUCCESS_RATE
  )
    alerts.push("success");
  if (recent.deliveriesDead > limits.SLO_DEAD_MAX_15M) alerts.push("dead");
  return {
    tenantId,
    endpointId,
    status,
    to: to.toISOString(),
    lagP95Ms: hour.lagP95Ms,
    attemptDurationP95Ms: hour.attemptDurationP95Ms,
    successRate1h: hour.successRate,
    successRate24h: day.successRate,
    dead15m: recent.deliveriesDead,
    alerts,
  };
}
