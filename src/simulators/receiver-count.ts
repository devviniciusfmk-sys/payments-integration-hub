import { randomUUID } from "node:crypto";

export function createArrivalCounter() {
  const generation = randomUUID();
  let total = 0;
  return {
    record() {
      total++;
    },
    snapshot() {
      return `${generation} ${total}`;
    },
  };
}

// Only the delta leaves the comparison process. Missing snapshots are not zero.
export function arrivalDelta(
  before?: string,
  after?: string,
): number | undefined {
  if (!before || !after) return undefined;
  const pattern =
    /^([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}) (0|[1-9][0-9]{0,15})$/;
  const start = pattern.exec(before);
  const end = pattern.exec(after);
  if (!start || !end || start[1] !== end[1])
    throw new Error("Invalid receiver window");
  const a = Number(start[2]);
  const b = Number(end[2]);
  if (
    !Number.isSafeInteger(a) ||
    !Number.isSafeInteger(b) ||
    b < a ||
    b - a > 999999
  )
    throw new Error("Invalid receiver count");
  return b - a;
}
