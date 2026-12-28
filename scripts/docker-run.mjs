import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { chaosFixtures, runExercise } from "./chaos/run-exercise.mjs";
import { composeRun, launch } from "./compose-run.mjs";
import { demoMongoUri, prepareDemoMongoSocket } from "./demo-mongo-socket.ts";

const [mode, ...workload] = process.argv.slice(2);
const local = mode === "local";
const repo = fileURLToPath(new URL("../", import.meta.url));
process.chdir(repo);
process.umask(0o077);

const active = new Set();
let shutdown;
let forceStop;
let runDir;
let cycle;
let socket;
let attempted = false;
const stopChaos = new AbortController();

function stopChildren(signal) {
  for (const pid of active) {
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
}

function terminateChildren(signal) {
  if (!active.size) return;
  stopChildren(signal);
  forceStop ??= setTimeout(() => stopChildren("SIGKILL"), 40_000).unref();
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    shutdown ??= signal;
    stopChaos.abort(new Error("Chaos exercise interrupted"));
    // A closed terminal uses the same graceful shutdown as SIGTERM.
    terminateChildren(signal === "SIGHUP" ? "SIGTERM" : signal);
  });
}

function status({ code, signal }) {
  return code ?? (signal ? 128 + constants.signals[signal] : 1);
}

function running(command, args, options = {}) {
  const { child, done } = launch(command, args, options);
  if (child.pid) active.add(child.pid);
  return done.finally(() => active.delete(child.pid));
}

async function demo(path, uri) {
  const env = { PATH: process.env.PATH };
  runDir = mkdtempSync(join(tmpdir(), "payments-hub."));
  const fixture = await running(
    process.execPath,
    [join(repo, "scripts/fixtures.ts")],
    {
      cwd: runDir,
      env,
      capture: true,
    },
  );
  if (shutdown || status(fixture)) return status(fixture);
  const appEnv = {
    ...env,
    ...parseEnv(readFileSync(".env.example", "utf8")),
    ...parseEnv(readFileSync(join(runDir, ".env.test.local"), "utf8")),
    AUTH_TOKENS_FILE: join(runDir, "fixtures/auth.local.json"),
    MONGODB_URI: uri,
    GRAPHQL_INTROSPECTION: "true",
  };
  const runApp = (entry) => running(process.execPath, [entry], { env: appEnv });
  const migration = await runApp("src/db/migrate.ts");
  if (shutdown || status(migration)) return status(migration);

  console.log(
    `GraphiQL Bearer token file: ${join(runDir, "fixtures/secrets/local-token")}`,
  );
  console.log(
    `Demo command: H_TEST_MONGO_SOCKET=${path} npm run test:handoff:mongo`,
  );
  const apps = [runApp("src/main.ts"), runApp("src/worker/main.ts")];
  const results = Promise.allSettled(apps);
  try {
    const first = status(await Promise.race(apps));
    // Both processes are expected to stay up until the launcher is stopped.
    return first || 1;
  } finally {
    if (!shutdown) terminateChildren("SIGTERM");
    await results;
  }
}

async function main() {
  if ((!local && mode !== "chaos") || workload.length) {
    throw new Error("Use start-local.sh or npm run chaos without arguments");
  }
  if (!existsSync("node_modules"))
    throw new Error("Install the dependencies before starting a run");

  const git = spawnSync("git", ["rev-parse", "--verify", "HEAD"], {
    encoding: "utf8",
  });
  const sha = git.stdout?.trim();
  if (git.status !== 0 || !/^[0-9a-f]{40}$/.test(sha ?? ""))
    throw new Error("A checked-out Git commit is required");
  if (!local) {
    const clean = spawnSync(
      "git",
      ["status", "--porcelain", "--untracked-files=normal"],
      {
        encoding: "utf8",
      },
    );
    if (clean.status !== 0 || clean.stdout?.trim())
      throw new Error("A clean Git checkout is required for chaos evidence");
  }
  const run = randomBytes(12).toString("hex");
  const project = `hubchaos-${run}`;
  if (local) socket = prepareDemoMongoSocket();
  else runDir = mkdtempSync(join(tmpdir(), "hub-chaos-fixture."));
  cycle = await composeRun({
    repo: repo.replace(/\/$/, ""),
    project,
    sha,
    socket,
    fixtureEnv: local ? undefined : chaosFixtures(runDir),
    signal: stopChaos.signal,
  });
  if (shutdown) return 1;

  console.log(`Compose project: ${project}`);
  attempted = true;
  await cycle.up(local ? ["mongo"] : ["api", "worker", "fake-receiver"]);
  socket?.observe();
  if (shutdown) return 1;

  if (socket) return demo(socket.path, demoMongoUri(socket.path));
  const { directory, summary } = await runExercise(
    cycle,
    run,
    sha,
    stopChaos.signal,
  );
  console.log(JSON.stringify({ sha, runId: run, ...summary }));
  console.log(`Private chaos evidence: ${directory}`);
  return 0;
}

let code = 1;
try {
  code = await main();
} catch (error) {
  console.error(error.message);
} finally {
  try {
    // The Compose startup command has settled before cleanup can begin.
    if (attempted) await cycle.cleanup();
  } catch (error) {
    console.error(error.message);
    code ||= 1;
  }
  try {
    socket?.cleanup();
  } catch (error) {
    console.error(error.message);
    code ||= 1;
  }
  try {
    if (runDir) rmSync(runDir, { recursive: true });
  } catch {
    console.error("The private fixture directory could not be cleaned");
    code ||= 1;
  }
  clearTimeout(forceStop);
  process.exitCode = shutdown ? 128 + constants.signals[shutdown] : code;
}
