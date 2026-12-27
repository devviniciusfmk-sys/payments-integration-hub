import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";

function composeConfig(extraFiles: string[]) {
  const config = execFileSync(
    "docker",
    [
      "compose",
      "-p",
      "hubchaos-config1",
      "-f",
      "docker-compose.chaos.yml",
      ...extraFiles,
      "--profile",
      "chaos",
      "config",
      "--format",
      "json",
    ],
    { encoding: "utf8", env: { ...process.env, CHAOS_SHA: "a".repeat(40) } },
  );
  return JSON.parse(config);
}

test("isolated compose keeps Mongo on an internal network without ports", () => {
  const config = composeConfig([]);
  expect(config.services.mongo.ports ?? []).toEqual([]);
  expect(Object.keys(config.services.mongo.networks)).toEqual(["chaosnet"]);
  expect(config.networks.chaosnet.internal).toBe(true);
  expect(config.networks.localmongo).toBeUndefined();
});

test("local compose publishes Mongo on a dedicated bridge and IPv4 loopback", () => {
  const config = composeConfig(["-f", "docker-compose.local.yml"]);
  expect(config.services.mongo.ports).toEqual([
    expect.objectContaining({
      host_ip: "127.0.0.1",
      published: "27017",
      target: 27017,
      protocol: "tcp",
    }),
  ]);
  expect(config.services.mongo.networks.localmongo).toBeDefined();
  expect(config.networks.localmongo.driver).toBe("bridge");
  expect(config.networks.localmongo.internal).not.toBe(true);
  expect(config.networks.chaosnet.internal).toBe(true);
  for (const name of ["migrate", "api", "worker", "fake-receiver"]) {
    expect(config.services[name].networks.localmongo).toBeUndefined();
  }
});
