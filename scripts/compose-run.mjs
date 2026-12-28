import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const ownerLabel = "hub.run.owner";
const composeLabel = "com.docker.compose.";
const types = {
  container: ["services", "service"],
  network: ["networks", "network"],
  volume: ["volumes", "volume"],
};

export function launch(command, args, options = {}) {
  const { input, capture, ...spawnOptions } = options;
  const child = spawn(command, args, {
    detached: true,
    stdio: [
      input === undefined ? "ignore" : "pipe",
      capture ? "pipe" : "inherit",
      "inherit",
    ],
    ...spawnOptions,
  });
  let output = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
  });
  child.stdin?.on("error", () => {});
  child.stdin?.end(input);
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, output }));
  });
  return { child, done };
}

async function command(executable, args, options) {
  const { code, output } = await launch(executable, args, options).done;
  if (code !== 0) {
    const [kind, action] = args[0] === "--host" ? args.slice(2) : args;
    const operation = kind === "container" ? `container ${action}` : kind;
    throw new Error(`${executable} ${operation} failed`);
  }
  return output.trim();
}

async function localSocket(env) {
  const docker = (args) => command("docker", args, { env, capture: true });
  const context =
    env.DOCKER_CONTEXT ||
    (env.DOCKER_HOST ? "" : await docker(["context", "show"]));
  const host = context
    ? await docker([
        "context",
        "inspect",
        "--format",
        "{{.Endpoints.docker.Host}}",
        context,
      ])
    : env.DOCKER_HOST;
  if (!/^unix:\/\/\/[^\r\n]+$/.test(host ?? ""))
    throw new Error("A local Docker Unix socket is required");
  return host;
}

export async function composeRun({
  repo,
  project,
  sha,
  socket,
  fixtureEnv,
  signal,
}) {
  const sourceEnv = process.env;
  const host = await localSocket(sourceEnv);
  const env = Object.fromEntries(
    Object.entries(sourceEnv).filter(([key]) => !key.startsWith("COMPOSE_")),
  );
  delete env.DOCKER_CONTEXT;
  for (const key of ["HUB_MONGO_SOCKET_DIR", "HUB_MONGO_UID", "HUB_MONGO_GID"])
    delete env[key];
  if (socket) {
    env.HUB_MONGO_SOCKET_DIR = socket.directory;
    env.HUB_MONGO_UID = String(socket.uid);
    env.HUB_MONGO_GID = String(socket.gid);
  }
  Object.assign(env, fixtureEnv, {
    DOCKER_HOST: host,
    COMPOSE_PROJECT_NAME: project,
    CHAOS_SHA: sha,
  });
  const owner = randomBytes(24).toString("hex");
  const dockerArgs = ["--host", host];
  const base = [
    "compose",
    "--env-file",
    `${repo}/.env.example`,
    "--project-name",
    project,
    "-f",
    `${repo}/docker-compose.chaos.yml`,
    ...(socket ? ["-f", `${repo}/docker-compose.local.yml`] : []),
  ];
  const docker = (args, options) =>
    command("docker", [...dockerArgs, ...args], { env, ...options });
  const configArgs = ["--profile", "chaos", "config", "--format", "json"];
  const config = JSON.parse(
    await docker([...base, ...configArgs], { capture: true }),
  );
  if (config.name !== project) throw new Error("Unexpected Compose project");
  if (socket) {
    const mongo = config.services?.mongo;
    const args = mongo?.command ?? [];
    const argValue = (flag) => args[args.indexOf(flag) + 1];
    if (
      !mongo ||
      mongo.ports?.length ||
      (mongo.network_mode && mongo.network_mode !== "none") ||
      mongo.user !== `${socket.uid}:${socket.gid}` ||
      argValue("--bind_ip") !== "127.0.0.1" ||
      argValue("--unixSocketPrefix") !== "/hub-socket" ||
      argValue("--filePermissions") !== "0700" ||
      mongo.volumes?.some((mount) => mount.type === "volume") ||
      !mongo.volumes?.some(
        (mount) =>
          mount.type === "bind" &&
          mount.source === socket.directory &&
          mount.target === "/hub-socket" &&
          mount.bind?.create_host_path === false,
      )
    ) {
      throw new Error(
        "The local MongoDB overlay must use the private socket without publishing ports",
      );
    }
  }
  const overlay = {};
  const expected = {};

  for (const [type, [section]] of Object.entries(types)) {
    overlay[section] = {};
    expected[type] = new Map();
    for (const [key, resource] of Object.entries(config[section] ?? {})) {
      const name =
        type === "container" ? `${project}-${key}-1` : `${project}_${key}`;
      if (
        type === "container"
          ? resource.container_name
          : resource.external || resource.name !== name
      ) {
        throw new Error("Compose resources must use project-scoped names");
      }
      if (
        type === "volume" &&
        (!["mongo-data", "mongo-config"].includes(key) ||
          (resource.driver && resource.driver !== "local") ||
          Object.keys(resource.driver_opts ?? {}).length)
      )
        throw new Error(
          "Compose volume is outside the disposable MongoDB inventory",
        );
      overlay[section][key] = {
        labels: { [ownerLabel]: owner, "hub.chaos": "1", "hub.sha": sha },
      };
      expected[type].set(name, key);
    }
  }

  const input = JSON.stringify(overlay);
  const labeled = [...base, "-f", "-", "--profile", "chaos"];
  const rendered = JSON.parse(
    await docker([...base, "-f", "-", ...configArgs], { input, capture: true }),
  );
  for (const [section] of Object.values(types)) {
    for (const key of Object.keys(overlay[section])) {
      if (rendered[section]?.[key]?.labels?.[ownerLabel] !== owner)
        throw new Error("Compose ownership labels did not apply");
    }
  }

  async function inventory(type, label) {
    const name = type === "container" ? "{{.Names}}" : "{{.Name}}";
    const id = type === "volume" ? name : "{{.ID}}";
    const rows = await docker(
      [
        type,
        "ls",
        ...(type === "container" ? ["--all"] : []),
        ...(type !== "volume" ? ["--no-trunc"] : []),
        ...(label ? ["--filter", `label=${label}`] : []),
        "--format",
        `${id} ${name}`,
      ],
      { capture: true },
    );
    return new Map(
      rows
        .split("\n")
        .filter(Boolean)
        .map((row) => row.split(" ")),
    );
  }

  const before = {};
  for (const type of Object.keys(types)) {
    before[type] = await inventory(type);
    const collisions = await inventory(
      type,
      `${composeLabel}project=${project}`,
    );
    if (
      collisions.size ||
      [...before[type].values()].some((name) => expected[type].has(name))
    ) {
      throw new Error("Compose project collides with existing resources");
    }
  }

  // Docker volumes can report creation times with whole-second precision.
  // The inventory also excludes resources that already existed in that second.
  const clock = Date.parse(
    await docker(["info", "--format", "{{.SystemTime}}"], { capture: true }),
  );
  if (!Number.isFinite(clock))
    throw new Error("Docker creation time could not be recorded");
  const started = Math.floor(clock / 1000) * 1000;
  const observed = new Map();

  async function visitOwnedResources(visit) {
    let failed = false;
    for (const [type, [, role]] of Object.entries(types)) {
      try {
        const marked = await inventory(type, `${ownerLabel}=${owner}`);
        const current = await inventory(type);
        const candidates = new Set(marked.keys());
        for (const [id, name] of current) {
          if (expected[type].has(name)) candidates.add(id);
        }
        for (const id of candidates) {
          try {
            const [resource] = JSON.parse(
              await docker([type, "inspect", id], { capture: true }),
            );
            const name = resource.Name?.replace(/^\//, "");
            const labels = resource.Config?.Labels ?? resource.Labels;
            const key = expected[type].get(name);
            const actualId =
              type === "volume" ? name : (resource.Id ?? resource.ID);
            const createdAt = resource.CreatedAt ?? resource.Created;
            if (
              !key ||
              id !== actualId ||
              before[type].has(id) ||
              !(Date.parse(createdAt) >= started) ||
              labels?.[ownerLabel] !== owner ||
              labels["hub.chaos"] !== "1" ||
              labels["hub.sha"] !== sha ||
              labels[`${composeLabel}project`] !== project ||
              labels[`${composeLabel}${role}`] !== key
            ) {
              throw new Error("Resource ownership could not be verified");
            }
            await visit(type, name, id, createdAt);
          } catch {
            failed = true;
          }
        }
      } catch {
        failed = true;
      }
    }
    return !failed;
  }

  async function captureIdentities() {
    const complete = await visitOwnedResources((type, name, id, createdAt) => {
      observed.set(`${type}:${name}`, { id, createdAt });
    });
    if (!complete)
      throw new Error(
        `Resource identities could not be recorded for ${project}`,
      );
  }

  async function cleanup() {
    const complete = await visitOwnedResources(
      async (type, name, id, createdAt) => {
        const original = observed.get(`${type}:${name}`);
        if (!original || original.id !== id || original.createdAt !== createdAt)
          throw new Error("Resource identity could not be verified");
        await docker([
          type,
          "rm",
          ...(type === "container" ? ["--force"] : []),
          id,
        ]);
      },
    );
    if (!complete)
      throw new Error(
        `Cleanup incomplete for ${project}; inspect its labeled resources on the original socket`,
      );
  }

  const recovered = new Map();

  async function inspectObserved(type, name) {
    signal?.throwIfAborted();
    const original = observed.get(`${type}:${name}`);
    if (!original) throw new Error(`Missing startup identity for ${name}`);
    const [row] = JSON.parse(
      await docker([type, "inspect", original.id], { capture: true }),
    );
    const id = type === "volume" ? row?.Name : (row?.Id ?? row?.ID);
    const key = expected[type].get(name);
    const [, role] = types[type];
    const labels = row?.Config?.Labels ?? row?.Labels;
    if (
      id !== original.id ||
      row?.Name?.replace(/^\//, "") !== name ||
      (row.CreatedAt ?? row.Created) !== original.createdAt ||
      labels?.[ownerLabel] !== owner ||
      labels["hub.chaos"] !== "1" ||
      labels["hub.sha"] !== sha ||
      labels[`${composeLabel}project`] !== project ||
      labels[`${composeLabel}${role}`] !== key
    )
      throw new Error(`Resource identity changed for ${name}`);
    return row;
  }

  async function container(service) {
    if (socket)
      throw new Error("Chaos actions are unavailable in local demo mode");
    const networkName = `${project}_chaosnet`;
    const network = await inspectObserved("network", networkName);
    const target = await inspectObserved(
      "container",
      `${project}-${service}-1`,
    );
    const networks = target.NetworkSettings?.Networks ?? {};
    const networkId = network.Id ?? network.ID;
    const attachedId = networks[networkName]?.NetworkID;
    if (
      network.Internal !== true ||
      target.HostConfig?.NetworkMode !== networkName ||
      Object.keys(target.HostConfig?.PortBindings ?? {}).length ||
      Object.keys(networks).some((name) => name !== networkName) ||
      (attachedId && attachedId !== networkId) ||
      (target.State?.Running && attachedId !== networkId)
    )
      throw new Error(`Unsafe chaos network for ${service}`);
    return target;
  }

  async function faultTarget(service, runId) {
    const target = await container(service);
    const { checkTarget } = await import("./chaos/preflight.ts");
    if (service === "worker") {
      const { workerSourcesFromConfig } = await import(
        "./chaos/interrupt-worker.ts"
      );
      const sources = workerSourcesFromConfig(
        config,
        repo,
        env.CHAOS_AUTH_TOKENS_FILE ?? "",
      );
      checkTarget(
        project,
        runId,
        service,
        target.Id,
        target,
        undefined,
        undefined,
        sources,
      );
    } else {
      const volumes = [];
      for (const key of ["mongo-data", "mongo-config"]) {
        const name = `${project}_${key}`;
        const inspect = await inspectObserved("volume", name);
        const consumers = await docker(
          ["ps", "-aq", "--no-trunc", "--filter", `volume=${name}`],
          { capture: true },
        );
        volumes.push({
          inspect,
          consumers: consumers.split("\n").filter(Boolean),
        });
      }
      checkTarget(
        project,
        runId,
        service,
        target.Id,
        target,
        `${repo}/docker/mongo-healthcheck.js`,
        volumes,
      );
    }
    return target;
  }

  async function requireRecovered(service, id) {
    const baseline = recovered.get(service);
    if (!baseline || baseline.id !== id)
      throw new Error(`Missing ${service} recovery`);
    const target = await faultTarget(service, baseline.runId);
    if (
      !target.State?.Running ||
      target.State.StartedAt !== baseline.startedAt ||
      (service === "mongo" && target.State.Health?.Status !== "healthy")
    )
      throw new Error(`${service} recovery could not be verified`);
  }

  return {
    cleanup,
    async chaosExec(service, entry, args = [], input) {
      const target = await container(service);
      if (!target.State?.Running) throw new Error(`${service} is unavailable`);
      signal?.throwIfAborted();
      return docker(
        [
          "container",
          "exec",
          ...(input === undefined ? [] : ["-i"]),
          target.Id,
          "node",
          entry,
          ...args,
        ],
        { capture: true, input, signal },
      );
    },
    async chaosFault(service, runId, whileDown, afterStart) {
      if (service !== "worker" && service !== "mongo")
        throw new Error("Invalid chaos fault target");
      const initial = await faultTarget(service, runId);
      const id = initial.Id;
      if (
        !initial.State?.Running ||
        !initial.State.StartedAt ||
        (service === "mongo" && initial.State.Health?.Status !== "healthy")
      )
        throw new Error(`${service} was not ready before interruption`);
      signal?.throwIfAborted();
      await docker(["container", "kill", "--signal", "KILL", id], {
        capture: true,
      });

      const stopped = await faultTarget(service, runId);
      if (
        stopped.State?.Running !== false ||
        stopped.State.Status !== "exited" ||
        stopped.State.ExitCode !== 137 ||
        stopped.State.StartedAt !== initial.State.StartedAt
      )
        throw new Error(`${service} interruption was not observed`);
      const unavailableAt = new Date().toISOString();
      await whileDown();
      await sleep(1000, undefined, { signal });

      const beforeStart = await faultTarget(service, runId);
      if (
        beforeStart.State?.Running !== false ||
        beforeStart.State.Status !== "exited" ||
        beforeStart.State.FinishedAt !== stopped.State.FinishedAt
      )
        throw new Error(`${service} changed during the outage`);
      signal?.throwIfAborted();
      await docker(["container", "start", id], { capture: true });

      const deadline = performance.now() + 60_000;
      let startedAt;
      for (;;) {
        const current = await faultTarget(service, runId);
        if (
          !current.State?.Running ||
          !current.State.StartedAt ||
          current.State.StartedAt === initial.State.StartedAt
        )
          throw new Error(
            `${service} did not return on the original container`,
          );
        startedAt ??= current.State.StartedAt;
        if (startedAt !== current.State.StartedAt)
          throw new Error(`${service} restarted again during recovery`);
        if (service !== "mongo" || current.State.Health?.Status === "healthy")
          break;
        if (performance.now() >= deadline)
          throw new Error("MongoDB recovery timed out");
        await sleep(500, undefined, { signal });
      }
      if (afterStart) await afterStart();
      recovered.set(service, { id, startedAt, runId });
      await requireRecovered(service, id);
      return {
        targetId: id,
        unavailableAt,
        healthyAt: new Date().toISOString(),
      };
    },
    requireRecovered,
    async up(services) {
      try {
        await docker(
          [
            ...labeled,
            "up",
            "-d",
            "--wait",
            "--wait-timeout",
            "150",
            "--no-build",
            "--pull",
            "never",
            ...services,
          ],
          { input },
        );
      } finally {
        // An unsuccessful start can still have created resources.
        await captureIdentities();
      }
    },
  };
}
