import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { availableParallelism, cpus, release, totalmem } from "node:os";
import { z } from "zod";

export function cleanGitSha() {
  const git = (...args: string[]) =>
    execFileSync("git", args, { encoding: "utf8" }).trim();
  assert.equal(
    git("status", "--porcelain"),
    "",
    "Bench requires a clean checkout",
  );
  return git("rev-parse", "HEAD");
}

const inspectSchema = z.tuple([
  z.int().positive(),
  z.record(
    z.string(),
    z.array(z.object({ HostIp: z.string(), HostPort: z.string() })).nullable(),
  ),
  z.int().nonnegative(),
  z.int().nonnegative(),
  z.int(),
  z.int().nonnegative(),
  z.string(),
]);

export function benchMachine(uri: string, container: string | undefined) {
  assert(
    container && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(container),
    "Set BENCH_MONGO_CONTAINER to the dedicated MongoDB container name",
  );
  assert.equal(
    process.platform,
    "linux",
    "MongoDB CPU measurement requires Linux",
  );

  const info = execFileSync(
    "docker",
    [
      "inspect",
      "--type",
      "container",
      "--format",
      "[{{json .State.Pid}},{{json .NetworkSettings.Ports}},{{json .HostConfig.NanoCpus}},{{json .HostConfig.Memory}},{{json .HostConfig.CpuQuota}},{{json .HostConfig.CpuPeriod}},{{json .Image}}]",
      container,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  const [mongoPid, ports, nanoCpus, memoryBytes, quota, period, image] =
    inspectSchema.parse(JSON.parse(info));
  const port = new URL(uri).port;
  assert(
    Object.values(ports).some((bindings) =>
      bindings?.some(
        (binding) =>
          binding.HostIp === "127.0.0.1" && binding.HostPort === port,
      ),
    ),
    "MongoDB port does not match the dedicated loopback container",
  );

  return {
    mongoPid,
    report: {
      platform: process.platform,
      architecture: process.arch,
      osRelease: release(),
      cpuModel: cpus()[0]?.model ?? "unknown",
      availableLogicalCpus: availableParallelism(),
      hostMemoryBytes: totalmem(),
      nodeVersion: process.version,
      mongoContainerImage: image,
      mongoCpuLimitCores: nanoCpus
        ? nanoCpus / 1e9
        : quota > 0 && period > 0
          ? quota / period
          : null,
      mongoMemoryLimitBytes: memoryBytes || null,
    },
  };
}
