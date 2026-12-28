import { expect, test, vi } from "vitest";
import {
  createStageSource,
  type Result,
  type Telemetry,
} from "../src/telemetry.ts";

// Independent expectation from the E10 matrix, indexed by result.
const expectedStages = {
  ok: ["ingress", "persist"],
  error: ["ingress", "persist", "delivery"],
  duplicate: ["persist"],
  success: ["delivery"],
  http_error: ["delivery"],
  gone: ["delivery"],
  timeout: ["delivery"],
  network: ["delivery"],
  redirect: ["delivery"],
  lost_lease: ["delivery"],
  paused: ["delivery"],
  disabled: ["delivery"],
  signing_unavailable: ["delivery"],
  circuit_open: ["delivery"],
} satisfies Record<Result, string[]>;
const parent = `00-${"1".repeat(32)}-${"2".repeat(16)}-01`;
const stageCases = [
  { name: "ingress", start: (t: Telemetry) => t.start("webhook") },
  {
    name: "persist",
    start: (t: Telemetry) => t.start("event", parent),
  },
  {
    name: "delivery",
    start: (t: Telemetry) => t.start("delivery", parent, 1),
  },
];
for (const stage of stageCases) {
  test.each([...Object.entries(expectedStages), ["unknown", []]] as [
    string,
    string[],
  ][])(`stage ${stage.name} / %s`, (result, permitted) => {
    const emit = vi.fn();
    const source = createStageSource(emit);
    const span = stage.start(source.telemetry);
    const before = source.metrics();
    const end = () => span.end(result as Result);
    if (!permitted.includes(stage.name)) {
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
      attributes: { "hub.stage": stage.name },
    });
    expect(source.delta(before, source.metrics())).toEqual({
      [`${stage.name}/${result}`]: 1,
    });
  });
}
