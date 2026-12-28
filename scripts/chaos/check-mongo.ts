// Read-only, invoked by the designated operator, immediately
// before each intervention. Read inspect directly to retain every mount.
import { execFileSync } from "node:child_process";
import { checkTarget } from "./preflight.ts";

function docker(args: string[]) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
function inspect(args: string[]): unknown {
  const values: unknown = JSON.parse(docker(args));
  if (!Array.isArray(values) || values.length !== 1) throw new Error();
  return values[0];
}
try {
  const [project, run, id, healthcheck, ...extra] = process.argv.slice(2);
  if (
    !/^[a-z0-9]{6,32}$/.test(run) ||
    project !== `hubchaos-${run}` ||
    !/^[0-9a-f]{64}$/.test(id) ||
    !healthcheck ||
    extra.length
  )
    throw new Error();
  const target = inspect(["container", "inspect", id]);
  const volumes = ["mongo-data", "mongo-config"].map((key) => {
    const name = `${project}_${key}`;
    return {
      inspect: inspect(["volume", "inspect", name]),
      consumers: docker([
        "ps",
        "-aq",
        "--no-trunc",
        "--filter",
        `volume=${name}`,
      ]).split("\n"),
    };
  });
  checkTarget(project, run, "mongo", id, target, healthcheck, volumes);
  console.log("Mongo target verified");
} catch {
  console.error("Mongo target rejected");
  process.exitCode = 1;
}
