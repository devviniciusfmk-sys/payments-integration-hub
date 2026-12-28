import type { Db, Document } from "mongodb";

export const healthWindows = {
  H1: 3_600_000,
  H24: 86_400_000,
  D7: 604_800_000,
} as const;
export type HealthWindow = keyof typeof healthWindows;

type Counts = { attempts: number; attemptsSucceeded: number };
type Value = { value: number };
type AttemptFacets = { counts: Counts[]; duration: Value[]; lag: Value[] };

function exactP95(field: string): Document[] {
  return [
    {
      $setWindowFields: {
        sortBy: { [field]: 1 },
        output: {
          position: { $documentNumber: {} },
          total: {
            $count: {},
            window: { documents: ["unbounded", "unbounded"] },
          },
        },
      },
    },
    {
      $match: {
        $expr: {
          $eq: [
            "$position",
            { $ceil: { $divide: [{ $multiply: ["$total", 95] }, 100] } },
          ],
        },
      },
    },
    { $project: { _id: 0, value: `$${field}` } },
  ];
}

function successfulLag(tenantId: string): Document[] {
  return [
    { $match: { outcome: "success" } },
    {
      $lookup: {
        from: "deliveries",
        localField: "deliveryId",
        foreignField: "_id",
        pipeline: [
          { $match: { tenantId } },
          {
            $lookup: {
              from: "events",
              localField: "eventId",
              foreignField: "_id",
              pipeline: [
                { $match: { tenantId } },
                { $project: { receivedAt: 1 } },
              ],
              as: "event",
            },
          },
          { $unwind: "$event" },
          { $project: { receivedAt: "$event.receivedAt" } },
        ],
        as: "delivery",
      },
    },
    { $unwind: "$delivery" },
    {
      $project: { lag: { $subtract: ["$finishedAt", "$delivery.receivedAt"] } },
    },
    ...exactP95("lag"),
  ];
}

// Also used by the SLO check, which supplies its own window boundaries.
export async function endpointMetrics(
  db: Db,
  tenantId: string,
  endpointId: string,
  from: Date,
  to: Date,
) {
  const interval = { $gte: from, $lt: to };
  const endpoint = { tenantId, endpointId };
  const [summary, deliveries] = await Promise.all([
    db
      .collection("delivery_attempts")
      .aggregate<AttemptFacets>([
        { $match: { ...endpoint, startedAt: interval } },
        {
          $facet: {
            counts: [
              {
                $group: {
                  _id: null,
                  attempts: { $sum: 1 },
                  attemptsSucceeded: {
                    $sum: { $cond: [{ $eq: ["$outcome", "success"] }, 1, 0] },
                  },
                },
              },
            ],
            duration: exactP95("durationMs"),
            lag: successfulLag(tenantId),
          },
        },
      ])
      .next(),
    db
      .collection("deliveries")
      .aggregate<{ _id: "SUCCEEDED" | "DEAD"; count: number }>([
        {
          $match: {
            ...endpoint,
            updatedAt: interval,
            status: { $in: ["SUCCEEDED", "DEAD"] },
          },
        },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ])
      .toArray(),
  ]);
  const { attempts, attemptsSucceeded } = summary?.counts[0] ?? {
    attempts: 0,
    attemptsSucceeded: 0,
  };
  const byStatus = new Map(deliveries.map(({ _id, count }) => [_id, count]));
  const deliveriesSucceeded = byStatus.get("SUCCEEDED") ?? 0;
  const deliveriesDead = byStatus.get("DEAD") ?? 0;
  const completed = deliveriesSucceeded + deliveriesDead;
  return {
    attempts,
    attemptsSucceeded,
    attemptsFailed: attempts - attemptsSucceeded,
    attemptDurationP95Ms: summary?.duration[0]?.value ?? null,
    deliveriesSucceeded,
    deliveriesDead,
    successRate: completed ? deliveriesSucceeded / completed : null,
    lagP95Ms: summary?.lag[0]?.value.toString() ?? null,
  };
}

export async function endpointHealth(
  db: Db,
  tenantId: string,
  endpointId: string,
  window: HealthWindow,
) {
  const endpoint = await db
    .collection<{ _id: string }>("endpoints")
    .aggregate<{ to: Date }>([
      { $match: { _id: endpointId, tenantId } },
      { $project: { _id: 0, to: "$$NOW" } },
    ])
    .next();
  if (!endpoint) {
    return null;
  }
  const { to } = endpoint;
  const from = new Date(to.getTime() - healthWindows[window]);
  return {
    ...(await endpointMetrics(db, tenantId, endpointId, from, to)),
    from: from.toISOString(),
    to: to.toISOString(),
    window,
  };
}
