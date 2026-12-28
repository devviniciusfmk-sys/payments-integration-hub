import {
  createStageSource,
  type InternalSpan,
  type Result,
  type StageName,
  type Telemetry,
} from "./telemetry.ts";

// Local adapter contract, independent of the SDK version. A real adapter must
// also disable resource detection, exemplars and automatic instrumentation.
type ExportSink = {
  span(value: InternalSpan): void | Promise<void>;
  add?(
    name: "hub.operations",
    unit: "1",
    increment: 1,
    attributes: { "hub.stage": StageName; "hub.result": Result },
  ): void | Promise<void>;
};
export function prepareSourceExport(sink: ExportSink) {
  let failed = false;
  let state: "open" | "closing" | "closed" = "open";
  let active = 0;
  let deadline = Number.POSITIVE_INFINITY;
  const expired = () => state === "closing" && performance.now() >= deadline;
  let wake: (() => void) | undefined;
  const changed = () => wake?.();
  const pending = new Set<Promise<void>>();
  function dispatch(send: () => void | Promise<void>) {
    if (state === "closed" || expired()) {
      failed = true;
      return;
    }
    try {
      const result = send();
      if (!result) return;
      const done = Promise.resolve(result).catch(() => {
        failed = true;
      });
      pending.add(done);
      void done.then(() => {
        pending.delete(done);
        changed();
      });
    } catch {
      failed = true;
    }
  }
  const source = createStageSource(
    (span) => dispatch(() => sink.span(span)),
    (attributes) =>
      dispatch(() => sink.add?.("hub.operations", "1", 1, attributes)),
  );
  const telemetry = {
    start(...args: Parameters<Telemetry["start"]>) {
      if (state !== "open") {
        failed = true;
        throw new Error("Telemetry source closed");
      }
      // The overloads are validated by the original source at runtime.
      const span = (
        source.telemetry.start as (
          ...a: typeof args
        ) => ReturnType<Telemetry["start"]>
      )(...args);
      active++;
      let ended = false;
      return {
        traceparent: span.traceparent,
        end(result: Result) {
          if (ended) return;
          ended = true;
          try {
            span.end(result);
          } catch (error) {
            failed = true;
            throw error;
          } finally {
            active--;
            changed();
          }
        },
      };
    },
  } as Telemetry;
  let completion: Promise<boolean> | undefined;
  return {
    ...source,
    telemetry,
    // Must be checked at acceptance after all producers have stopped.
    measurementValid(): boolean {
      return state === "closed" && !failed;
    },
    // Seals starts immediately, drains operations already started and their
    // callbacks, and fails closed at the deadline. This is not SDK flush.
    sourceComplete(timeoutMs = 5000): Promise<boolean> {
      if (completion) return completion;
      if (
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 1 ||
        timeoutMs > 60000
      )
        throw new Error("Invalid telemetry deadline");
      deadline = performance.now() + timeoutMs;
      state = "closing";
      completion = new Promise<boolean>((resolve) => {
        const finish = (ok: boolean) => {
          clearTimeout(timer);
          wake = undefined;
          state = "closed";
          if (!ok) failed = true;
          resolve(ok && !failed);
        };
        const check = () => {
          if (expired()) finish(false);
          else if (active === 0 && pending.size === 0) finish(true);
        };
        const timer = setTimeout(() => finish(false), timeoutMs);
        wake = check;
        check();
      });
      return completion;
    },
  };
}
