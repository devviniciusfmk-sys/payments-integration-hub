import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { type Db, Long } from "mongodb";

export function p95(samples: readonly number[]): number {
  assert(samples.length > 0, "No latency samples");
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.95) - 1];
}

const operations = [
  "insert",
  "query",
  "update",
  "delete",
  "getmore",
  "command",
] as const;

export function mongoCounters(input: unknown) {
  assert(input && typeof input === "object", "MongoDB opcounters unavailable");
  return operations.map((key) => {
    const value = (input as Record<string, unknown>)[key];
    const count = Number(value);
    assert(
      (typeof value === "number" ||
        typeof value === "bigint" ||
        Long.isLong(value)) &&
        Number.isSafeInteger(count) &&
        count >= 0,
      "Invalid MongoDB opcounters",
    );
    return [key, count] as const;
  });
}

function procSnapshot(hostPid: number, serverPid: number) {
  const status = readFileSync(`/proc/${hostPid}/status`, "utf8");
  assert.match(status, /^Name:\s+mongod\s*$/m);
  const namespace = /^NSpid:\s+(.+)$/m.exec(status)?.[1];
  assert.equal(
    Number(namespace?.trim().split(/\s+/).at(-1)),
    serverPid,
    "MongoDB process does not match the selected container",
  );
  const stat = readFileSync(`/proc/${hostPid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const ticks = Number(fields[11]) + Number(fields[12]);
  assert(
    Number.isSafeInteger(ticks) && ticks >= 0 && fields[19],
    "Invalid MongoDB process statistics",
  );
  return { ticks, startTime: fields[19] };
}

export function mongoMeter(db: Db, pid: number) {
  const clockHz = Number(
    execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim(),
  );
  assert(
    Number.isSafeInteger(clockHz) && clockHz > 0,
    "Invalid CPU clock frequency",
  );
  return async () => {
    const info = await db.admin().serverStatus();
    const serverPid = Number(info.pid);
    assert(
      Number.isSafeInteger(serverPid) && serverPid > 0,
      "MongoDB server PID unavailable",
    );
    return {
      version: String(info.version),
      serverPid,
      ...procSnapshot(pid, serverPid),
      monotonicMs: performance.now(),
      clockHz,
      counters: mongoCounters(info.opcounters),
    };
  };
}

type Sample = Awaited<ReturnType<ReturnType<typeof mongoMeter>>>;

export function mongoDelta(before: Sample, after: Sample) {
  const elapsedMs = after.monotonicMs - before.monotonicMs;
  assert(
    before.serverPid === after.serverPid &&
      before.startTime === after.startTime &&
      after.ticks >= before.ticks &&
      elapsedMs > 0,
    "MongoDB process changed during measurement",
  );
  const cpuSeconds = (after.ticks - before.ticks) / before.clockHz;
  return {
    sampleElapsedMs: elapsedMs,
    cpuSeconds,
    cpuPercentOfOneCore: (100 * cpuSeconds * 1000) / elapsedMs,
    opcounters: Object.fromEntries(
      after.counters.map(([key, count], index) => {
        const change = count - before.counters[index][1];
        assert(change >= 0, "MongoDB opcounters reset during measurement");
        return [key, change];
      }),
    ),
  };
}
