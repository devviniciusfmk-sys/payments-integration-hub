import { type Db, Long } from "mongodb";
import { expect, test } from "vitest";
import { verifyCollectedEvidence } from "../scripts/chaos/collect-totals.ts";
import { emitEvents } from "../scripts/chaos/emitter.ts";
import { verifyReport } from "../scripts/chaos/report.ts";
import {
  type ProjectableEvent,
  projectPayment,
} from "../src/domain/project.ts";
import { stripe } from "../src/providers/stripe/index.ts";

const sha = "a".repeat(40);
const run = "run123";
function observations() {
  const outage = {
    unavailableAt: "2026-12-26T12:00:02Z",
    healthyAt: "2026-12-26T12:00:05Z",
  };
  return {
    sha,
    runId: run,
    maxAttempts: 8,
    startedAt: "2026-12-26T12:00:00Z",
    completedAt: "2026-12-26T12:00:10Z",
    workerExit: { ...outage, targetId: "1".repeat(64) },
    mongoUnavailable: { ...outage, targetId: "2".repeat(64) },
  };
}
function fixture() {
  const events = Array.from(
    { length: 1000 },
    (_, i) => `evt_${run}${String(i).padStart(4, "0")}`,
  );
  const deliveries = events.map((eventId) => ({
    eventId,
    endpointId: "dest",
    webhookId: `hook-${eventId}`,
    status: "SUCCEEDED",
    leaseToken: 1,
  }));
  const receipts = deliveries.map(({ endpointId, webhookId }) => ({
    endpointId,
    webhookId,
    receivedAt: "2026-12-26T12:00:08Z",
  }));
  const attempts = receipts.map(({ webhookId }) => ({
    webhookId,
    attemptNo: 1,
    outcome: "success",
    startedAt: "2026-12-26T12:00:08Z",
    finishedAt: "2026-12-26T12:00:08Z",
  }));
  return { events, deliveries, receipts, attempts, sha, runId: run };
}
test("complete evidence rejects bad collected totals despite valid deliveries", async () => {
  const runId = "a".repeat(24);
  const report = fixture();
  report.runId = runId;
  report.events = report.events.map((id) => id.replace(run, runId));
  report.deliveries = report.deliveries.map((row) => ({
    ...row,
    eventId: row.eventId.replace(run, runId),
  }));
  const evidence = { ...observations(), runId };
  const env = {
    NODE_ENV: "test",
    CHAOS_ENABLED: "1",
    COMPOSE_PROJECT_NAME: `hubchaos-${runId}`,
    MONGODB_URI: "mongodb://mongo:27017/?replicaSet=rs0",
    MONGODB_DB: "hub_chaos",
  };
  const groups = new Map<string, ProjectableEvent[]>();
  const now = Date.parse("2026-12-26T12:00:00Z");
  await emitEvents({
    runId,
    secret: "x".repeat(32),
    now: () => now,
    sleep: async () => {},
    request: async (_url, init) => {
      const event = stripe.normalize({
        provider: "stripe",
        body: Buffer.from(String(init?.body)),
        receivedAt: new Date(now),
      })[0];
      const group = groups.get(event.paymentRef) ?? [];
      group.push({ ...event, tenantId: "demo-tenant" });
      groups.set(event.paymentRef, group);
      return new Response(null, { status: 200 });
    },
  });
  expect(groups.size).toBe(250);
  const rows = [...groups.values()].map((events) => {
    expect(events).toHaveLength(4);
    expect(new Set(events.map((event) => event.data?.captureRef)).size).toBe(4);
    const projection = projectPayment(events);
    return {
      paymentRef: projection.paymentRef,
      currency: projection.currency,
      capturedMinor: Long.fromString(projection.capturedMinor.toString()),
    };
  });
  const db = {
    databaseName: "hub_chaos",
    collection: () => ({
      find: () => ({ limit: () => ({ toArray: async () => rows }) }),
    }),
  } as unknown as Db;
  const verify = () =>
    verifyCollectedEvidence(db, env, runId, sha, ["dest"], report, evidence);
  await expect(verify()).resolves.toMatchObject({
    events: 1000,
    payments: 250,
    capturedMinor: "400000",
  });
  const receipt = report.receipts.pop();
  await expect(verify()).rejects.toThrow();
  if (!receipt) throw new Error("missing fixture receipt");
  report.receipts.push(receipt);
  const mongo = evidence.mongoUnavailable;
  evidence.mongoUnavailable = { ...mongo, healthyAt: mongo.unavailableAt };
  await expect(verify()).rejects.toThrow();
  evidence.mongoUnavailable = mongo;
  const first = rows[0];
  rows[0] = rows[1];
  await expect(verify()).rejects.toThrow();
  rows[0] = { ...first, capturedMinor: Long.fromNumber(1599) };
  await expect(verify()).rejects.toThrow();
});
test("event IDs follow Stripe format and distinguish runs and indices", () => {
  const ids = ["run123", "run1230"].flatMap((runId) =>
    Array.from(
      { length: 1000 },
      (_, i) => `evt_${runId}${String(i).padStart(4, "0")}`,
    ),
  );
  expect(new Set(ids).size).toBe(2000);
  expect(ids.every((id) => /^evt_[A-Za-z0-9]{8,}$/.test(id))).toBe(true);
});
test("counts repeated HTTP receipts separately", () => {
  const r = fixture();
  r.receipts.push({ ...r.receipts[0] });
  r.deliveries[0].leaseToken = 2;
  r.attempts.push({ ...r.attempts[0], attemptNo: 2 });
  r.attempts[0].outcome = "http_error";
  expect(
    verifyReport(r, sha, run, ["dest"], observations()).repeatedReceipts,
  ).toBe(1);
});
type Report = ReturnType<typeof fixture>;
const corruptions: Record<string, (r: Report) => void> = {
  "extra receipt": (r) => {
    r.receipts.push(r.receipts[0]);
  },
  "receipt without attempt": (r) => {
    r.receipts.push({ ...r.receipts[0] });
  },
  "attempt 99": (r) => {
    r.attempts[0].attemptNo = 99;
  },
  "attempt exceeds persisted lease": (r) => {
    r.attempts.push({ ...r.attempts[0], attemptNo: 3 });
  },
  "id substitution": (r) => {
    r.events[0] = "unexpected";
  },
  "duplicate event": (r) => {
    r.events.push(r.events[0]);
  },
  "duplicate delivery": (r) => {
    r.deliveries[0] = r.deliveries[1];
  },
  "missing receipt with same count": (r) => {
    r.receipts[1] = r.receipts[0];
  },
  "wrong destination": (r) => {
    r.receipts[0].endpointId = "other";
  },
  "unfinished delivery": (r) => {
    r.deliveries[0].status = "waiting";
  },
  "duplicate attempt": (r) => {
    r.attempts.push(r.attempts[0]);
  },
  "missing attempt": (r) => {
    r.attempts.pop();
  },
  "wrong SHA": (r) => {
    r.sha = "b".repeat(40);
  },
};
test.each(Object.entries(corruptions))("rejects %s", (_, mutate) => {
  const r = fixture();
  mutate(r);
  expect(() => verifyReport(r, sha, run, ["dest"], observations())).toThrow();
});

test.each([
  undefined,
  { ...observations(), mongoUnavailable: undefined },
  {
    ...observations(),
    workerExit: { ...observations().workerExit, healthyAt: undefined },
  },
  {
    ...observations(),
    workerExit: {
      ...observations().workerExit,
      healthyAt: observations().startedAt,
    },
  },
  { ...observations(), completedAt: observations().startedAt },
  { ...observations(), runId: "other1" },
  { ...observations(), mongoUnavailable: observations().workerExit },
])(
  "requires both outages and observed recoveries in the same run",
  (evidence) => {
    expect(() =>
      verifyReport(fixture(), sha, run, ["dest"], evidence),
    ).toThrow();
  },
);

test.each([false, true])(
  "accepts lease recovery with an unrecorded send: %s",
  (sent) => {
    const r = fixture();
    r.deliveries[0].leaseToken = 2;
    r.attempts[0].attemptNo = 2;
    if (sent)
      r.receipts.push({
        ...r.receipts[0],
        receivedAt: observations().workerExit.unavailableAt,
      });
    expect(
      verifyReport(r, sha, run, ["dest"], observations()).repeatedReceipts,
    ).toBe(Number(sent));
  },
);

test.each([
  ["04", true],
  ["19", true],
  ["03", false],
  ["18", false],
  ["31", false],
])(
  "matches receipt at second %s to the observed outage",
  (second, accepted) => {
    const r = fixture();
    const at = (s: string) => `2026-12-26T12:00:${s}Z`;
    const e = observations();
    const evidence = {
      ...e,
      deliveryTimeoutMs: 1000,
      completedAt: at("45"),
      workerExit: {
        ...e.workerExit,
        unavailableAt: at("05"),
        healthyAt: at("10"),
      },
      mongoUnavailable: {
        ...e.mongoUnavailable,
        unavailableAt: at("20"),
        healthyAt: at("30"),
      },
    };
    r.deliveries[0].leaseToken = 2;
    r.attempts[0].attemptNo = 2;
    r.receipts[0].receivedAt = at("40");
    r.attempts[0].startedAt = r.attempts[0].finishedAt = at("40");
    r.receipts.push({ ...r.receipts[0], receivedAt: at(String(second)) });
    const verify = () => verifyReport(r, sha, run, ["dest"], evidence);
    if (accepted) expect(verify().repeatedReceipts).toBe(1);
    else expect(verify).toThrow("unmatched HTTP receipt");
  },
);

test("a circuit-open record uses a lease without sending", () => {
  const r = fixture();
  r.deliveries[0].leaseToken = 2;
  const attempts = [
    { ...r.attempts[0], outcome: "circuit_open" },
    { ...r.attempts[0], attemptNo: 2 },
    ...r.attempts.slice(1),
  ];
  const verify = () =>
    verifyReport({ ...r, attempts }, sha, run, ["dest"], {
      ...observations(),
      maxAttempts: 1,
    });
  expect(verify().repeatedReceipts).toBe(0);
  r.receipts.push({
    ...r.receipts[0],
    receivedAt: observations().workerExit.unavailableAt,
  });
  expect(verify).toThrow("unmatched HTTP receipt");
});

test("a legitimate receipt during the outage cannot hide an unexplained later receipt", () => {
  const r = fixture();
  r.deliveries[0].leaseToken = r.attempts[0].attemptNo = 2;
  r.attempts[0].startedAt =
    r.attempts[0].finishedAt =
    r.receipts[0].receivedAt =
      observations().workerExit.unavailableAt;
  r.receipts.push({ ...r.receipts[0], receivedAt: "2026-12-26T12:00:09Z" });
  expect(() => verifyReport(r, sha, run, ["dest"], observations())).toThrow(
    "unmatched HTTP receipt",
  );
});

// The v2 acceptance matrix uses independent UTC clocks with millisecond
// precision on one host. Each scenario starts from two destinations per event.
type Slot = [number, string, number, number];
function matrix(
  slots: Slot[],
  receipts: number[],
  token = slots.at(-1)?.[0] ?? 1,
  timeout = 10000,
  faults = [5, 10, 20, 30],
) {
  const at = (seconds: number) =>
    new Date(
      Date.UTC(2026, 11, 26, 12) + Math.round(seconds * 1000),
    ).toISOString();
  const r = fixture();
  const extra = r.deliveries.map((d) => ({
    ...d,
    endpointId: "other",
    webhookId: `other-${d.webhookId}`,
  }));
  r.deliveries.push(...extra);
  r.receipts.push(
    ...extra.map((d) => ({
      endpointId: d.endpointId,
      webhookId: d.webhookId,
      receivedAt: at(2),
    })),
  );
  for (const receipt of r.receipts) receipt.receivedAt = at(2);
  r.attempts = r.receipts.map(({ webhookId }) => ({
    webhookId,
    attemptNo: 1,
    outcome: "success",
    startedAt: at(1),
    finishedAt: at(3),
  }));
  const first = r.receipts.shift();
  if (!first) throw new Error("missing fixture");
  r.receipts.push(...receipts.map((t) => ({ ...first, receivedAt: at(t) })));
  r.attempts.splice(
    0,
    1,
    ...slots.map(([attemptNo, outcome, start, end]) => ({
      webhookId: first.webhookId,
      attemptNo,
      outcome,
      startedAt: at(start),
      finishedAt: at(end),
    })),
  );
  r.deliveries[0].leaseToken = token;
  const e = observations();
  const proof = {
    ...e,
    startedAt: at(0),
    completedAt: at(59),
    deliveryTimeoutMs: timeout,
    workerExit: {
      ...e.workerExit,
      unavailableAt: at(faults[0]),
      healthyAt: at(faults[1]),
    },
    mongoUnavailable: {
      ...e.mongoUnavailable,
      unavailableAt: at(faults[2]),
      healthyAt: at(faults[3]),
    },
  };
  return {
    r,
    verify: () => verifyReport(r, sha, run, ["dest", "other"], proof),
  };
}
const finalSlot: Slot = [2, "success", 39, 41];
type MatrixCase = [
  string,
  Slot[],
  number[],
  number | string,
  number?,
  number?,
  number[]?,
];
const extraReceipt = "unmatched HTTP receipt";
const invalidHistory = "invalid attempt history";
const cases: MatrixCase[] = [
  ["R00", [[1, "success", 1, 3]], [2], 0],
  ["R01", [[1, "success", 6, 8]], [7, 55], invalidHistory, 2],
  ["R02", [[2, "success", 18, 19.5]], [19, 55], extraReceipt],
  ["R03", [finalSlot], [4], extraReceipt],
  ["R04", [finalSlot], [4, 7, 40], extraReceipt],
  ["R04 equal", [finalSlot], [4, 4, 40], extraReceipt],
  ["R05", [[1, "success", 39, 41]], [7, 40], extraReceipt],
  ["R06", [[1, "circuit_open", 6, 8], finalSlot], [7, 40], extraReceipt],
  ["R07", [finalSlot], [30, 40], 1],
  ["R07 +1ms", [finalSlot], [30.001, 40], extraReceipt],
  ["R07 +1s", [finalSlot], [31, 40], extraReceipt],
  ["R11", [finalSlot], [40], 0],
  ["R12", [[3, "success", 39, 41]], [4, 19, 40], 2],
  ["R15", [finalSlot], [8, 9, 40], extraReceipt, 2, 1000, [5, 10, 8, 12]],
];
for (const [time, expected] of [
  [22, extraReceipt],
  [22.001, 2],
] as const)
  cases.push([
    "F2 gap after timeout",
    [
      [1, "timeout", 20, 22],
      [3, "success", 39, 41],
    ],
    [22, time, 40],
    expected,
  ]);
for (const t of [4, 7, 19]) cases.push(["R11", [finalSlot], [t, 40], 1]);
for (const [seconds, timeout, falls] of [
  [15, 10000, [25, 28, 35, 40]],
  [5, 30000, [35, 38, 45, 48]],
] as const) {
  for (const delta of [0, -0.001])
    cases.push([
      "R08",
      [[2, "success", 49, 51]],
      [seconds + delta, 50],
      delta === 0 ? 1 : extraReceipt,
      2,
      timeout,
      [...falls],
    ]);
}
for (const [times, expected] of [
  [[30, 31, 40], extraReceipt],
  [[29.5, 30, 40], extraReceipt],
  [[28.999, 30, 40], 2],
] as const)
  cases.push([
    "R14",
    [
      [2, "timeout", 29, 32],
      [3, "success", 39, 41],
    ],
    [...times],
    expected,
  ]);
for (const [times, expected] of [
  [[15, 25], extraReceipt],
  [[10, 25], 1],
  [[25], 0],
] as const)
  cases.push(["R16", [[2, "success", 24, 26]], [...times], expected, 2, 1000]);
for (const outcome of ["timeout", "network"]) {
  cases.push([
    "R17 shared boundary",
    [
      [1, outcome, 11, 13],
      [2, "success", 13, 15],
    ],
    [13],
    0,
  ]);
  cases.push([
    "R17 both adjacent sends",
    [
      [1, outcome, 11, 13],
      [2, "success", 13, 15],
    ],
    [13, 14],
    1,
  ]);
  for (const [times, expected] of [
    [[40], 0],
    [[12, 40], 1],
    [[11.5, 12, 40], extraReceipt],
    [[13.001, 40], extraReceipt],
  ] as const)
    cases.push([
      "R17",
      [[1, outcome, 11, 13], finalSlot],
      [...times],
      expected,
    ]);
}
for (const count of [8, 9]) {
  const slots: Slot[] = [
    [1, "circuit_open", 0, 1],
    [2, "circuit_open", 1, 2],
  ];
  const receipts: number[] = [];
  for (let i = 0; i < count; i++) {
    slots.push([
      i + 3,
      i === count - 1 ? "success" : "http_error",
      i + 3,
      i + 3,
    ]);
    receipts.push(i + 3);
  }
  cases.push(["R13", slots, receipts, count === 8 ? 7 : invalidHistory]);
}
test.each(cases)(
  "%s checks %j with receipts %j",
  (_name, slots, times, expected, token, timeout, faults) => {
    const { r, verify } = matrix(slots, times, token, timeout, faults);
    for (let order = 0; order < 2; order++) {
      if (typeof expected === "number")
        expect(verify()).toEqual({
          events: 1000,
          deliveries: 2000,
          repeatedReceipts: expected,
        });
      else expect(verify).toThrow(expected);
      r.receipts.reverse();
    }
  },
);
test("R09 rejects invalid evidence and lease order", () => {
  for (const field of ["outcome", "startedAt", "finishedAt"] as const) {
    const { r, verify } = matrix([finalSlot], [40]);
    Reflect.deleteProperty(r.attempts[0], field);
    expect(verify).toThrowError(
      expect.objectContaining({
        name: "ZodError",
        issues: expect.arrayContaining([
          expect.objectContaining({ path: ["attempts", 0, field] }),
        ]),
      }),
    );
  }
  expect(matrix([[2, "bad", 39, 41]], [40], 2).verify).toThrowError(
    expect.objectContaining({
      name: "ZodError",
      issues: expect.arrayContaining([
        expect.objectContaining({ path: ["attempts", 0, "outcome"] }),
      ]),
    }),
  );
  for (const slots of [
    [[2, "success", 41, 39]],
    [[2, "success", 39, 60]],
    [[3, "success", 39, 41]],
    [
      [1, "timeout", 11, 13],
      [1, "success", 39, 41],
    ],
    [finalSlot, [1, "timeout", 11, 13]],
  ] as Slot[][]) {
    expect(matrix(slots, [40], 2).verify).toThrow(/^invalid attempt history$/);
  }
});
test("R10 rejects receipt assigned to the wrong destination or webhook", () => {
  for (const field of ["endpointId", "webhookId"] as const) {
    const { r, verify } = matrix([finalSlot], [4, 40]);
    const receipt = r.receipts.at(-2);
    if (!receipt) throw new Error("missing fixture");
    receipt[field] =
      field === "endpointId"
        ? r.deliveries[1000].endpointId
        : r.deliveries[1].webhookId;
    expect(verify).toThrow(
      field === "endpointId"
        ? /^mismatched receipts$/
        : /^unmatched HTTP receipt$/,
    );
  }
});
