import { expect, test, vi } from "vitest";
import {
  interruptVerifiedWorker,
  workerSourcesFromConfig,
} from "../scripts/chaos/interrupt-worker.ts";

test("worker interruption refuses mounts changed after startup", async () => {
  const runId = "a".repeat(24),
    project = `hubchaos-${runId}`,
    id = "b".repeat(64),
    sha = "c".repeat(40),
    owner = "d".repeat(48);
  const volumes = [
    { type: "bind", source: "/approved/app", target: "/app", read_only: true },
    {
      type: "bind",
      source: "/approved/auth",
      target: "/run/hub/auth.json",
      read_only: true,
    },
  ];
  const sources = workerSourcesFromConfig(
    { services: { worker: { volumes } } },
    "/approved/app",
    "/approved/auth",
  );
  const raw = {
    Id: id,
    Config: {
      Labels: {
        "com.docker.compose.project": project,
        "com.docker.compose.service": "worker",
        "hub.chaos": "1",
        "hub.sha": sha,
        "hub.run.owner": owner,
      },
    },
    HostConfig: {
      NanoCpus: 1,
      Memory: 1,
      PidsLimit: 1,
      Privileged: false,
      PidMode: "",
      IpcMode: "private",
      UsernsMode: "",
      CapAdd: null,
      Devices: null,
      DeviceRequests: null,
      SecurityOpt: null,
      NetworkMode: `${project}_chaosnet`,
      PortBindings: {},
    },
    Mounts: volumes.map((v) => ({
      Type: "bind",
      Source: v.source,
      Destination: v.target,
      RW: false,
    })),
  };
  const interrupt = vi.fn(async (_id: string) => {});
  const opts = {
    project,
    runId,
    id,
    sha,
    owner,
    sources,
    inspect: async () => raw,
    interrupt,
  };
  raw.Mounts[1].Source = "/foreign/auth";
  await expect(interruptVerifiedWorker(opts)).rejects.toThrow();
  expect(interrupt).not.toHaveBeenCalled();
  raw.Mounts[1].Source = "/approved/auth";
  await interruptVerifiedWorker(opts);
  expect(interrupt).toHaveBeenCalledExactlyOnceWith(id);
});
