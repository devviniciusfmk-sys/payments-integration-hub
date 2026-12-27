import { expect, test } from "vitest";
import { mongoCounters, mongoDelta, p95 } from "../scripts/bench/measure.ts";

test("uses the observed nearest-rank p95 and leaves samples intact", () => {
  const samples = Array.from({ length: 20 }, (_, index) => 20 - index);
  expect(p95(samples)).toBe(19);
  expect(samples[0]).toBe(20);
  expect(p95([2])).toBe(2);
  expect(() => p95([])).toThrow("No latency samples");
});

test("measures phase-local MongoDB counters and CPU", () => {
  const counts = {
    insert: 1,
    query: 2,
    update: 3,
    delete: 4,
    getmore: 5,
    command: 6,
  };
  const before = {
    version: "fixture",
    serverPid: 1,
    ticks: 700,
    startTime: "100",
    clockHz: 100,
    monotonicMs: 100,
    counters: mongoCounters(counts),
  };
  const after = {
    ...before,
    monotonicMs: 1100,
    ticks: 750,
    counters: mongoCounters({ ...counts, query: 8 }),
  };
  expect(mongoDelta(before, after)).toEqual({
    sampleElapsedMs: 1000,
    cpuSeconds: 0.5,
    cpuPercentOfOneCore: 50,
    opcounters: {
      insert: 0,
      query: 6,
      update: 0,
      delete: 0,
      getmore: 0,
      command: 0,
    },
  });
  expect(() => mongoDelta(after, before)).toThrow("process changed");
  expect(() =>
    mongoDelta(after, { ...before, ticks: 751, monotonicMs: 2100 }),
  ).toThrow("opcounters reset");
  expect(() => mongoCounters({})).toThrow("Invalid MongoDB opcounters");
});
