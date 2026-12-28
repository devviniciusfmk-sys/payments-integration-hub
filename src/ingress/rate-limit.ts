import { isIPv6 } from "node:net";

type Bucket = { tokens: number; updated: number };

const sourceCapacity = 600;
const totalCapacity = 6000;
const refillPeriodMs = 60000;
const maxSources = 4096;

function available(bucket: Bucket, capacity: number, now: number): number {
  return Math.min(
    capacity,
    bucket.tokens + ((now - bucket.updated) * capacity) / refillPeriodMs,
  );
}

function socketKey(address: string): string {
  if (!isIPv6(address)) return address;
  const withoutZone = address.split("%", 1)[0];
  const canonical = new URL(`http://[${withoutZone}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(canonical);
  if (mapped) {
    const high = Number.parseInt(mapped[1], 16);
    const low = Number.parseInt(mapped[2], 16);
    return [high >>> 8, high & 255, low >>> 8, low & 255].join(".");
  }
  const [left, right] = canonical.split("::");
  const prefix = left ? left.split(":") : [];
  const suffix = right ? right.split(":") : [];
  const zeros = Array(8 - prefix.length - suffix.length).fill("0");
  return `${[...prefix, ...zeros, ...suffix].slice(0, 4).join(":")}::/64`;
}

// One gate per webhook listener. Return whole seconds until another attempt.
export function webhookRateLimit(clock = () => performance.now()) {
  const sources = new Map<string, Bucket>();
  let total = { tokens: totalCapacity, updated: clock() };
  return (address: string): number => {
    const now = clock();
    const globalTokens = available(total, totalCapacity, now);
    if (globalTokens < 1)
      return Math.ceil(
        ((1 - globalTokens) * refillPeriodMs) / totalCapacity / 1000,
      );

    // Entries are ordered by the last admitted request. An idle bucket is full.
    for (const [key, bucket] of sources) {
      if (now - bucket.updated < refillPeriodMs) break;
      sources.delete(key);
    }
    const key = socketKey(address);
    const previous = sources.get(key);
    if (!previous && sources.size >= maxSources) {
      const oldest = sources.keys().next();
      if (!oldest.done) sources.delete(oldest.value);
    }
    const remaining = previous
      ? available(previous, sourceCapacity, now)
      : sourceCapacity;
    if (remaining < 1)
      return Math.ceil(
        ((1 - remaining) * refillPeriodMs) / sourceCapacity / 1000,
      );
    total = { tokens: globalTokens - 1, updated: now };
    sources.delete(key);
    sources.set(key, { tokens: remaining - 1, updated: now });
    return 0;
  };
}
