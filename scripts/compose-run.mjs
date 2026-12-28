import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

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
  if (code !== 0)
    throw new Error(
      `${executable} ${args.includes("compose") ? "compose" : args[0]} failed`,
    );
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

export async function composeRun({ repo, project, sha, socket }) {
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
  Object.assign(env, {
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

  return {
    env,
    cleanup,
    async interruptWorker(runId) {
      if (socket)
        throw new Error(
          "Worker interruption is unavailable in local demo mode",
        );
      const { interruptVerifiedWorker, workerSourcesFromConfig } = await import(
        "./chaos/interrupt-worker.ts"
      );
      const name = `${project}-worker-1`;
      const identity = observed.get(`container:${name}`);
      if (!identity)
        throw new Error("Worker identity was not captured at startup");
      const sources = workerSourcesFromConfig(
        config,
        repo,
        env.CHAOS_AUTH_TOKENS_FILE ?? "",
      );
      await interruptVerifiedWorker({
        project,
        runId,
        id: identity.id,
        sha,
        owner,
        sources,
        async inspect() {
          const rows = JSON.parse(
            await docker(["container", "inspect", identity.id], {
              capture: true,
            }),
          );
          if (
            !Array.isArray(rows) ||
            rows.length !== 1 ||
            rows[0].Name !== `/${name}` ||
            rows[0].Created !== identity.createdAt
          )
            throw new Error("Worker identity changed");
          return rows[0];
        },
        async interrupt(id) {
          await docker(["container", "kill", "--signal", "KILL", id], {
            capture: true,
          });
        },
      });
    },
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
