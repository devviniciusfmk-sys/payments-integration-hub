import { expect, test, vi } from "vitest";
import { optionalSpan } from "../src/telemetry.ts";
import { prepareSourceExport } from "../src/telemetry-export.ts";

test("drains both operations started before sealing and catches the late rejection", async () => {
  const resolvers: Array<{ ok: () => void; fail: () => void }> = [];
  const source = prepareSourceExport({
    add() {},
    span() {
      return new Promise<void>((resolve, reject) =>
        resolvers.push({
          ok: resolve,
          fail: () => reject(new Error("synthetic")),
        }),
      );
    },
  });
  const first = source.telemetry.start("webhook");
  const second = source.telemetry.start("webhook");
  first.end("ok");
  const completion = source.sourceComplete(1000);
  second.end("ok");
  resolvers[0].ok();
  let finished = false;
  void completion.then(() => {
    finished = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(finished).toBe(false);
  resolvers[1].fail();
  expect(await completion).toBe(false);
  expect(() => source.telemetry.start("webhook")).toThrow("closed");
});

test("a hung callback fails at the deadline and closure remains permanent", async () => {
  vi.useFakeTimers();
  try {
    const source = prepareSourceExport({
      add() {},
      span() {
        return new Promise<void>(() => {});
      },
    });
    source.telemetry.start("webhook").end("ok");
    const completion = source.sourceComplete(20);
    await vi.advanceTimersByTimeAsync(20);
    expect(await completion).toBe(false);
    expect(await source.sourceComplete(1000)).toBe(false);
    expect(() => source.telemetry.start("webhook")).toThrow("closed");
  } finally {
    vi.useRealTimers();
  }
});

test("unfinished operation fails at deadline; late end does not emit", async () => {
  vi.useFakeTimers();
  try {
    const span = vi.fn();
    const add = vi.fn();
    const source = prepareSourceExport({ add, span });
    const op = source.telemetry.start("webhook");
    const completion = source.sourceComplete(20);
    await vi.advanceTimersByTimeAsync(20);
    expect(await completion).toBe(false);
    op.end("ok");
    expect(span).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test("completion awaits an in-flight operation that finishes successfully", async () => {
  const span = vi.fn();
  const source = prepareSourceExport({ add() {}, span });
  const op = source.telemetry.start("webhook");
  const completion = source.sourceComplete(1000);
  op.end("ok");
  expect(await completion).toBe(true);
  expect(span).toHaveBeenCalledTimes(1);
});

test("monotonic deadline rejects emission when timer is delayed", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const clock = vi.spyOn(performance, "now");
  try {
    clock.mockReturnValue(100);
    const add = vi.fn();
    const span = vi.fn();
    const source = prepareSourceExport({ add, span });
    const op = source.telemetry.start("webhook");
    const completion = source.sourceComplete(10);
    clock.mockReturnValue(135);
    op.end("ok");
    expect(add).not.toHaveBeenCalled();
    expect(span).not.toHaveBeenCalled();
    expect(await completion).toBe(false);
    expect(await source.sourceComplete()).toBe(false);
  } finally {
    clock.mockRestore();
    vi.useRealTimers();
  }
});

test("promise settled after absolute deadline cannot succeed before timer runs", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const clock = vi.spyOn(performance, "now");
  try {
    clock.mockReturnValue(200);
    let resolve!: () => void;
    const source = prepareSourceExport({
      add() {},
      span() {
        return new Promise<void>((r) => {
          resolve = r;
        });
      },
    });
    source.telemetry.start("webhook").end("ok");
    const completion = source.sourceComplete(10);
    clock.mockReturnValue(210);
    resolve();
    expect(await completion).toBe(false);
  } finally {
    clock.mockRestore();
    vi.useRealTimers();
  }
});

test("operation and callback within monotonic deadline succeed", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const clock = vi.spyOn(performance, "now");
  try {
    clock.mockReturnValue(300);
    const span = vi.fn();
    const source = prepareSourceExport({ add() {}, span });
    const op = source.telemetry.start("webhook");
    const completion = source.sourceComplete(10);
    clock.mockReturnValue(309);
    op.end("ok");
    expect(await completion).toBe(true);
    expect(span).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
    vi.useRealTimers();
  }
});

test("optional late start during closing invalidates the measurement", async () => {
  const source = prepareSourceExport({ add() {}, span() {} });
  const active = source.telemetry.start("webhook");
  const done = source.sourceComplete(1500);
  expect(optionalSpan(() => source.telemetry.start("webhook"))).toBeUndefined();
  active.end("ok");
  expect(await done).toBe(false);
  expect(source.measurementValid()).toBe(false);
});

test("late start after completion invalidates acceptance despite settled promise", async () => {
  const source = prepareSourceExport({ add() {}, span() {} });
  const active = source.telemetry.start("webhook");
  const done = source.sourceComplete(1500);
  active.end("ok");
  expect(await done).toBe(true);
  expect(source.measurementValid()).toBe(true);
  expect(optionalSpan(() => source.telemetry.start("webhook"))).toBeUndefined();
  expect(source.measurementValid()).toBe(false);
});
