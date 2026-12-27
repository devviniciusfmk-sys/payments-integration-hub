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
    {
      encoding: "utf8",
      env: {
        ...process.env,
        CHAOS_SHA: "a".repeat(40),
        HUB_MONGO_SOCKET_DIR: "/tmp/hub-compose-test",
        HUB_MONGO_UID: "1234",
        HUB_MONGO_GID: "1234",
      },
    },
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

test("local compose keeps Mongo on the internal network with a private socket", () => {
  const config = composeConfig(["-f", "docker-compose.local.yml"]);
  const mongo = config.services.mongo;
  expect(mongo.ports ?? []).toEqual([]);
  expect(mongo.user).toBe("1234:1234");
  expect(mongo.tmpfs).toHaveLength(2);
  expect(Object.keys(mongo.networks)).toEqual(["chaosnet"]);
  expect(config.networks.chaosnet.internal).toBe(true);
  expect(mongo.command).toContain("--unixSocketPrefix");
  expect(mongo.command).toContain("127.0.0.1");
  expect(mongo.volumes).toContainEqual(
    expect.objectContaining({
      type: "bind",
      source: "/tmp/hub-compose-test",
      target: "/hub-socket",
    }),
  );
  expect(JSON.stringify(mongo.healthcheck.test)).toContain("127.0.0.1:27017");
});
