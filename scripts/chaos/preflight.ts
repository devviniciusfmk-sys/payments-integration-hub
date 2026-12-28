import { isAbsolute } from "node:path";
import { z } from "zod";

// Feed fresh inspect output immediately before each action.
export function checkTarget(
  project: string,
  run: string,
  service: string,
  expectedId: string,
  raw: unknown,
  approvedHealthcheck?: string,
  volumeEvidence?: unknown,
  workerSources?: { app: string; auth: string },
) {
  const target = z
    .object({
      Id: z.string().regex(/^[0-9a-f]{64}$/),
      Config: z.object({ Labels: z.record(z.string(), z.string()) }),
      HostConfig: z.object({
        NanoCpus: z.number().positive(),
        Memory: z.number().positive(),
        PidsLimit: z.number().int().positive(),
        Privileged: z.literal(false),
        PidMode: z.literal(""),
        IpcMode: z.enum(["", "private", "none"]),
        UsernsMode: z.literal(""),
        CapAdd: z.array(z.never()).nullable(),
        Devices: z.array(z.never()).nullable(),
        DeviceRequests: z.array(z.never()).nullable(),
        SecurityOpt: z
          .array(z.enum(["no-new-privileges", "no-new-privileges:true"]))
          .nullable(),
        NetworkMode: z.string(),
        PortBindings: z.record(z.string(), z.unknown()).nullable(),
      }),
      Mounts: z.array(
        z.object({
          Type: z.string(),
          Name: z.string().optional(),
          Destination: z.string(),
          RW: z.boolean(),
          Source: z.string(),
        }),
      ),
    })
    .parse(raw);
  const labels = target.Config.Labels;
  if (
    !/^hubchaos-[a-z0-9]{6,32}$/.test(project) ||
    project !== `hubchaos-${run}` ||
    target.Id !== expectedId ||
    !["worker", "mongo"].includes(service) ||
    labels["com.docker.compose.project"] !== project ||
    labels["com.docker.compose.service"] !== service ||
    labels["hub.chaos"] !== "1"
  )
    throw new Error("unknown target");
  if (
    target.HostConfig.NetworkMode !== `${project}_chaosnet` ||
    Object.keys(target.HostConfig.PortBindings ?? {}).length
  )
    throw new Error("unsafe network");
  const remaining = new Map([
    ["/data/db", "mongo-data"],
    ["/data/configdb", "mongo-config"],
  ]);
  const volumes =
    service === "mongo"
      ? z
          .array(
            z.object({
              inspect: z.object({
                Name: z.string(),
                Driver: z.literal("local"),
                Scope: z.literal("local"),
                Options: z.record(z.string(), z.never()).nullable(),
                Mountpoint: z.string(),
                Labels: z.record(z.string(), z.string()),
              }),
              consumers: z.tuple([z.literal(expectedId)]),
            }),
          )
          .length(2)
          .parse(volumeEvidence)
      : [];
  if (new Set(volumes.map((v) => v.inspect.Mountpoint)).size !== volumes.length)
    throw new Error("shared volume mountpoint");
  let healthchecks = 0;
  const workerMounts = new Map<string, string>();
  if (service === "worker") {
    if (
      !workerSources ||
      !isAbsolute(workerSources.app) ||
      !isAbsolute(workerSources.auth) ||
      workerSources.app === workerSources.auth
    )
      throw new Error("worker mount sources not verified");
    workerMounts.set("/app", workerSources.app);
    workerMounts.set("/run/hub/auth.json", workerSources.auth);
  }
  for (const mount of target.Mounts) {
    if (
      service === "mongo" &&
      mount.Type === "volume" &&
      remaining.has(mount.Destination) &&
      mount.RW
    ) {
      const key = remaining.get(mount.Destination);
      const name = `${project}_${key}`;
      const volume = volumes.find((v) => v.inspect.Name === name)?.inspect;
      if (
        !volume ||
        mount.Name !== name ||
        !isAbsolute(mount.Source) ||
        volume.Mountpoint !== mount.Source ||
        volume.Labels["com.docker.compose.project"] !== project ||
        volume.Labels["com.docker.compose.volume"] !== key
      )
        throw new Error("unexpected volume identity");
      remaining.delete(mount.Destination);
    } else if (
      service === "worker" &&
      mount.Type === "bind" &&
      !mount.RW &&
      workerMounts.get(mount.Destination) === mount.Source
    ) {
      workerMounts.delete(mount.Destination);
    } else if (
      service === "mongo" &&
      approvedHealthcheck &&
      isAbsolute(approvedHealthcheck) &&
      mount.Type === "bind" &&
      mount.Source === approvedHealthcheck &&
      mount.Destination === "/healthcheck.js" &&
      !mount.RW
    ) {
      healthchecks++;
    } else {
      throw new Error("unexpected mount");
    }
  }
  if (
    (service === "mongo" && remaining.size !== 0) ||
    (service === "worker" && workerMounts.size !== 0) ||
    healthchecks !==
      Number(service === "mongo" && approvedHealthcheck !== undefined)
  )
    throw new Error("invalid mount inventory");
}
