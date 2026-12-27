import { expect, test, vi } from "vitest";
import {
  createStageSource,
  type Result,
  type Telemetry,
} from "../src/telemetry.ts";

// Independent expectation from the E10 matrix, indexed by result.
const expectedStages = {
  ok: [1, 2],
  error: [1, 2, 3],
  duplicate: [2],
  success: [3],
  http_error: [3],
  gone: [3],
  timeout: [3],
  network: [3],
  redirect: [3],
  lost_lease: [3],
  paused: [3],
  disabled: [3],
  signing_unavailable: [3],
  circuit_open: [3],
} satisfies Record<Result, number[]>;
const parent = `00-${"1".repeat(32)}-${"2".repeat(16)}-01`;
const stageCases = [
  { number: 1, name: "ingress", start: (t: Telemetry) => t.start("webhook") },
  {
    number: 2,
    name: "persist",
    start: (t: Telemetry) => t.start("event", parent),
  },
  {
    number: 3,
    name: "delivery",
    start: (t: Telemetry) => t.start("delivery", parent, 1),
  },
];
for (const stage of stageCases) {
  test.each([...Object.entries(expectedStages), ["unknown", []]] as [
    string,
    number[],
  ][])(`stage ${stage.number} / %s`, (result, permitted) => {
    const emit = vi.fn();
    const source = createStageSource(emit);
    const span = stage.start(source.telemetry);
    const before = source.metrics();
    const end = () => span.end(result as Result);
    if (!permitted.includes(stage.number)) {
      expect(end).toThrow("Invalid stage result");
      expect(emit).not.toHaveBeenCalled();
      expect(source.metrics()).toEqual(before);
      return;
    }
    end();
    end();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toMatchObject({
      name: stage.name,
      attributes: { "hub.stage": stage.number },
    });
    expect(source.delta(before, source.metrics())).toEqual({
      [`${stage.number}/${result}`]: 1,
    });
  });
}
