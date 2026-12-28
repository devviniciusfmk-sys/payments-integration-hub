import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";

const id = z.string().min(1);
const timestamp = z.iso.datetime();
const targetId = z.string().regex(/^[a-f0-9]{64}$/);
const observation = z.object({
  targetId,
  unavailableAt: timestamp,
  healthyAt: timestamp,
});
const evidenceSchema = z.object({
  sha: z.string(),
  runId: z.string(),
  startedAt: timestamp,
  completedAt: timestamp,
  deliveryTimeoutMs: z.number().int().min(1000).max(30000).default(10000),
  workerExit: observation,
  mongoUnavailable: observation,
  maxAttempts: z.number().int().min(1).max(20),
});

const reportSchema = z.object({
  runId: z.string().regex(/^[a-z0-9]{6,32}$/),
  sha: z.string().regex(/^[a-f0-9]{40}$/),
  events: z.array(id),
  deliveries: z.array(
    z.object({
      eventId: id,
      endpointId: id,
      webhookId: id,
      status: id,
      leaseToken: z.number().int().positive(),
    }),
  ),
  receipts: z.array(
    z.object({
      endpointId: id,
      webhookId: id,
      receivedAt: timestamp,
    }),
  ),
  attempts: z.array(
    z.object({
      webhookId: id,
      attemptNo: z.number().int().positive(),
      outcome: z.enum([
        "success",
        "http_error",
        "gone",
        "timeout",
        "network",
        "redirect",
        "circuit_open",
      ]),
      startedAt: timestamp,
      finishedAt: timestamp,
    }),
  ),
});

function unique(values: string[], label: string) {
  const set = new Set(values);
  if (set.size !== values.length) throw new Error(`duplicate ${label}`);
  return set;
}

function same(expected: Set<string>, actual: Set<string>, label: string) {
  if (
    expected.size !== actual.size ||
    [...expected].some((value) => !actual.has(value))
  )
    throw new Error(`mismatched ${label}`);
}

export function verifyReport(
  input: unknown,
  sha: string,
  runId: string,
  endpoints: string[],
  observations: unknown,
) {
  const r = reportSchema.parse(input);
  const evidence = evidenceSchema.parse(observations);
  if (
    evidence.sha !== sha ||
    evidence.runId !== runId ||
    evidence.workerExit.targetId === evidence.mongoUnavailable.targetId
  )
    throw new Error("unrelated fault observations");
  for (const fault of [evidence.workerExit, evidence.mongoUnavailable]) {
    const down = Date.parse(fault.unavailableAt);
    const up = Date.parse(fault.healthyAt);
    if (
      !(
        Date.parse(evidence.startedAt) <= down &&
        down < up &&
        up <= Date.parse(evidence.completedAt)
      )
    )
      throw new Error("invalid fault or recovery window");
  }
  if (
    Date.parse(evidence.mongoUnavailable.healthyAt) -
      Date.parse(evidence.mongoUnavailable.unavailableAt) <
    1000
  )
    throw new Error("Mongo outage shorter than one second");
  if (sha !== r.sha || runId !== r.runId) throw new Error("wrong execution");
  if (!endpoints.length || endpoints.some((x) => !x))
    throw new Error("missing endpoints");
  unique(endpoints, "endpoint");
  const events = Array.from(
    { length: 1000 },
    (_, i) => `evt_${runId}${String(i).padStart(4, "0")}`,
  );
  same(new Set(events), unique(r.events, "event"), "events");
  const pairs = events.flatMap((event) =>
    endpoints.map((endpoint) => JSON.stringify([event, endpoint])),
  );
  same(
    new Set(pairs),
    unique(
      r.deliveries.map((d) => JSON.stringify([d.eventId, d.endpointId])),
      "delivery",
    ),
    "deliveries",
  );
  if (r.deliveries.some((d) => d.status !== "SUCCEEDED"))
    throw new Error("unfinished delivery");
  const webhooks = unique(
    r.deliveries.map((d) => d.webhookId),
    "webhook-id",
  );
  const receipts = new Set(
    r.receipts.map((d) => JSON.stringify([d.endpointId, d.webhookId])),
  );
  same(
    new Set(
      r.deliveries.map((d) => JSON.stringify([d.endpointId, d.webhookId])),
    ),
    receipts,
    "receipts",
  );
  const history = new Map<string, typeof r.attempts>();
  for (const attempt of r.attempts) {
    if (!webhooks.has(attempt.webhookId)) throw new Error("unknown attempt");
    const rows = history.get(attempt.webhookId) ?? [];
    rows.push(attempt);
    history.set(attempt.webhookId, rows);
  }
  const arrivals = new Map<string, number[]>();
  for (const receipt of r.receipts) {
    const times = arrivals.get(receipt.webhookId) ?? [];
    times.push(Date.parse(receipt.receivedAt));
    arrivals.set(receipt.webhookId, times);
  }
  const windows = [evidence.workerExit, evidence.mongoUnavailable].map(
    (fault) => ({
      from: Date.parse(fault.unavailableAt) - evidence.deliveryTimeoutMs,
      to: Date.parse(fault.healthyAt),
    }),
  );
  for (const delivery of r.deliveries) {
    const rows = history.get(delivery.webhookId) ?? [];
    const times = arrivals.get(delivery.webhookId) ?? [];
    times.sort((a, b) => a - b);
    // Each cursor records how many receipts one valid assignment consumed.
    // Equal timestamps can belong to either of two adjacent closed intervals.
    let cursors = new Set([0]);
    let previousNo = 0;
    let previousEnd = Date.parse(evidence.startedAt);
    let sends = 0;
    for (const row of rows) {
      const start = Date.parse(row.startedAt);
      const end = Date.parse(row.finishedAt);
      if (
        row.attemptNo <= previousNo ||
        row.attemptNo > delivery.leaseToken ||
        start < previousEnd ||
        end < start ||
        end > Date.parse(evidence.completedAt) ||
        (row.outcome === "success") !== (row.attemptNo === delivery.leaseToken)
      )
        throw new Error("invalid attempt history");
      if (row.outcome !== "circuit_open" && ++sends > evidence.maxAttempts)
        throw new Error("invalid attempt history");
      const next = new Set<number>();
      for (const cursor of cursors) {
        let index = cursor;
        while (index < times.length && times[index] < start) {
          const time = times[index];
          if (
            index - cursor >= row.attemptNo - previousNo - 1 ||
            (previousNo === 0 ? time < previousEnd : time <= previousEnd) ||
            !windows.some((w) => time >= w.from && time <= w.to)
          )
            break;
          index++;
        }
        if (index < times.length && times[index] < start) continue;
        if (
          row.outcome === "circuit_open" ||
          row.outcome === "network" ||
          row.outcome === "timeout"
        )
          next.add(index);
        if (
          row.outcome !== "circuit_open" &&
          index < times.length &&
          times[index] <= end
        )
          next.add(index + 1);
      }
      cursors = next;
      previousNo = row.attemptNo;
      previousEnd = end;
    }
    if (rows.at(-1)?.outcome !== "success" || !cursors.has(times.length))
      throw new Error("unmatched HTTP receipt");
  }
  return {
    events: events.length,
    deliveries: pairs.length,
    repeatedReceipts: r.receipts.length - receipts.size,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [file, observations, sha, run, ...endpoints] = process.argv.slice(2);
  console.log(
    JSON.stringify(
      verifyReport(
        JSON.parse(readFileSync(file, "utf8")),
        sha,
        run,
        endpoints,
        JSON.parse(readFileSync(observations, "utf8")),
      ),
    ),
  );
}
