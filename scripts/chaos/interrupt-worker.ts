import { isAbsolute } from "node:path";
import { z } from "zod";
import { checkTarget } from "./preflight.ts";

const config = z.object({
  services: z.object({
    worker: z.object({
      volumes: z.array(
        z.object({
          type: z.literal("bind"),
          source: z.string(),
          target: z.string(),
          read_only: z.literal(true),
        }),
      ),
    }),
  }),
});

// The approved paths come from the rendered startup configuration, never inspect.
export function workerSourcesFromConfig(
  raw: unknown,
  app: string,
  auth: string,
) {
  if (!isAbsolute(app) || !isAbsolute(auth) || app === auth)
    throw new Error("invalid approved sources");
  const mounts = config.parse(raw).services.worker.volumes;
  if (
    mounts.length !== 2 ||
    !mounts.some((m) => m.source === app && m.target === "/app") ||
    !mounts.some((m) => m.source === auth && m.target === "/run/hub/auth.json")
  )
    throw new Error("worker startup mounts differ from approved sources");
  return { app, auth };
}

export async function interruptVerifiedWorker(options: {
  project: string;
  runId: string;
  id: string;
  sha: string;
  owner: string;
  sources: { app: string; auth: string };
  inspect: () => Promise<unknown>;
  interrupt: (id: string) => Promise<void>;
}) {
  const raw = await options.inspect();
  const metadata = z
    .object({ Config: z.object({ Labels: z.record(z.string(), z.string()) }) })
    .parse(raw);
  if (
    !/^[a-f0-9]{40}$/.test(options.sha) ||
    !/^[a-f0-9]{48}$/.test(options.owner) ||
    metadata.Config.Labels["hub.sha"] !== options.sha ||
    metadata.Config.Labels["hub.run.owner"] !== options.owner
  )
    throw new Error("worker identity mismatch");
  checkTarget(
    options.project,
    options.runId,
    "worker",
    options.id,
    raw,
    undefined,
    undefined,
    options.sources,
  );
  await options.interrupt(options.id);
}
