import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";

function dockerReady(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test.skipIf(!dockerReady())(
  "chaos compose config has no published port",
  () => {
    const rendered = execFileSync(
      "docker",
      [
        "compose",
        "-f",
        "docker-compose.chaos.yml",
        "--profile",
        "chaos",
        "-p",
        "hubchaos-cfgonly1",
        "config",
      ],
      { encoding: "utf8", env: { ...process.env, CHAOS_SHA: "a".repeat(40) } },
    );
    expect(rendered).not.toContain("tmpfs");
    expect(rendered).not.toContain("docker.sock");
    expect(rendered).toContain("mongo-data");
    expect(rendered).not.toMatch(/^\s*ports:/m);
    expect(rendered).not.toContain("external: true");
    expect(rendered).toMatch(/internal: true/);
    expect(rendered).toContain("cpus: 1");
    expect(rendered).toContain('mem_limit: "1073741824"');
    expect(rendered).toContain("pids_limit: 256");
  },
);

test("receiver script survives compose rendering for absent, empty and valid values", async () => {
  const { receiverScriptFromEnv } = await import(
    "../src/simulators/receiver-script.ts"
  );
  const render = (value: string | undefined) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CHAOS_SHA: "a".repeat(40),
    };
    delete env.FAKE_RECEIVER_SCRIPT;
    if (value !== undefined) env.FAKE_RECEIVER_SCRIPT = value;
    const result = JSON.parse(
      execFileSync(
        "docker",
        [
          "compose",
          "-f",
          "docker-compose.chaos.yml",
          "--profile",
          "chaos",
          "-p",
          "hubchaos-cfgonly1",
          "config",
          "--format",
          "json",
        ],
        { encoding: "utf8", env },
      ),
    );
    return (
      result.services["fake-receiver"].environment.FAKE_RECEIVER_SCRIPT ??
      undefined
    );
  };
  expect(receiverScriptFromEnv(render(undefined))).toEqual([{ status: 200 }]);
  expect(() => receiverScriptFromEnv(render(""))).toThrow(
    "invalid receiver script JSON",
  );
  expect(receiverScriptFromEnv(render('[{"status":429}]'))).toEqual([
    { status: 429 },
  ]);
});

test("chaos entry refuses an unapproved project before launching an entry", () => {
  expect(() =>
    execFileSync(
      process.execPath,
      ["--experimental-strip-types", "scripts/chaos-entry.ts", "src/main.ts"],
      {
        env: {
          ...process.env,
          NODE_ENV: "test",
          CHAOS_ENABLED: "1",
          COMPOSE_PROJECT_NAME: "ordinary-project",
          MONGODB_URI: "mongodb://mongo:27017/?replicaSet=rs0",
        },
        stdio: "pipe",
      },
    ),
  ).toThrow();
});

test("compose requires the SHA and labels each resource without changing its project", () => {
  const args = [
    "compose",
    "-f",
    "docker-compose.chaos.yml",
    "--profile",
    "chaos",
    "-p",
    "hubchaos-labeltest",
    "config",
    "--format",
    "json",
  ];
  const env = { ...process.env };
  delete env.CHAOS_SHA;
  expect(() => execFileSync("docker", args, { env, stdio: "pipe" })).toThrow();
  expect(() =>
    execFileSync("docker", args, {
      env: { ...env, CHAOS_SHA: "" },
      stdio: "pipe",
    }),
  ).toThrow();
  const sha = "a".repeat(40);
  const config = JSON.parse(
    execFileSync("docker", args, {
      encoding: "utf8",
      env: { ...env, CHAOS_SHA: sha },
    }),
  );
  expect(config.name).toBe("hubchaos-labeltest");
  const resources = [
    ...Object.values(config.services),
    ...Object.values(config.networks),
    ...Object.values(config.volumes),
  ] as Array<{ labels: Record<string, string> }>;
  expect(resources).toHaveLength(8);
  for (const resource of resources) {
    expect(resource.labels["hub.chaos"]).toBe("1");
    expect(resource.labels["hub.sha"]).toBe(sha);
  }
});
