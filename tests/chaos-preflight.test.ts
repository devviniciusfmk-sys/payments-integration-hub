import { expect, test } from "vitest";
import { checkTarget } from "../scripts/chaos/preflight.ts";

const project = "hubchaos-run123";
const id = "1".repeat(64);
function fixture() {
  return {
    Id: id,
    Config: {
      Labels: {
        "com.docker.compose.project": project,
        "com.docker.compose.service": "mongo",
        "hub.chaos": "1",
      },
    },
    HostConfig: {
      NanoCpus: 1000000000,
      Memory: 536870912,
      PidsLimit: 256,
      PidMode: "",
      IpcMode: "private",
      UsernsMode: "",
      Devices: null,
      DeviceRequests: null,
      SecurityOpt: null,
      CapAdd: null,
      Privileged: false,
      NetworkMode: `${project}_chaosnet`,
      PortBindings: {},
    },
    Mounts: [
      {
        Type: "volume",
        Name: `${project}_mongo-data`,
        Destination: "/data/db",
        RW: true,
        Source: "/example/data",
      },
      {
        Type: "volume",
        Name: `${project}_mongo-config`,
        Destination: "/data/configdb",
        RW: true,
        Source: "/example/config",
      },
    ],
  };
}
function volumes() {
  return ["mongo-data", "mongo-config"].map((key, i) => ({
    inspect: {
      Name: `${project}_${key}`,
      Driver: "local",
      Scope: "local",
      Options: {},
      Mountpoint: i === 0 ? "/example/data" : "/example/config",
      Labels: {
        "com.docker.compose.project": project,
        "com.docker.compose.volume": key,
      },
    },
    consumers: [id],
  }));
}
function verify(raw: unknown, evidence: unknown = volumes()) {
  checkTarget(project, "run123", "mongo", id, raw, undefined, evidence);
}
test("accepts owned limited Mongo", () =>
  expect(() => verify(fixture())).not.toThrow());

test("worker requires its two independently verified read-only bind mounts", () => {
  const raw = fixture();
  raw.Config.Labels["com.docker.compose.service"] = "worker";
  raw.Mounts = [
    {
      Type: "bind",
      Name: "",
      Source: "/approved/app",
      Destination: "/app",
      RW: false,
    },
    {
      Type: "bind",
      Name: "",
      Source: "/approved/auth.json",
      Destination: "/run/hub/auth.json",
      RW: false,
    },
  ];
  const paths = { app: "/approved/app", auth: "/approved/auth.json" };
  const check = () =>
    checkTarget(
      project,
      "run123",
      "worker",
      id,
      raw,
      undefined,
      undefined,
      paths,
    );
  expect(check).not.toThrow();
  raw.Mounts[0].RW = true;
  expect(check).toThrow();
  raw.Mounts[0].RW = false;
  raw.Mounts[1].Source = "/foreign/auth.json";
  expect(check).toThrow();
  raw.Mounts.pop();
  expect(check).toThrow();
});
test.each(["NanoCpus", "Memory", "PidsLimit"] as const)(
  "requires effective %s",
  (key) => {
    const r = fixture();
    r.HostConfig[key] = 0;
    expect(() => verify(r)).toThrow();
  },
);
test("rejects substituted container and volume", () => {
  const r = fixture();
  expect(() => verify({ ...r, Id: "2".repeat(64) })).toThrow();
  r.Mounts[0].Name = "other";
  expect(() => verify(r)).toThrow();
});

test.each([
  { PidMode: "host" },
  { IpcMode: "host" },
  { UsernsMode: "host" },
  { CapAdd: ["SYS_ADMIN"] },
  { Devices: [{}] },
  { DeviceRequests: [{}] },
  { SecurityOpt: ["seccomp=unconfined"] },
  { SecurityOpt: undefined },
])("rejects unsafe or incomplete host configuration %j", (override) => {
  const r = fixture();
  expect(() =>
    verify({ ...r, HostConfig: { ...r.HostConfig, ...override } }),
  ).toThrow();
});

test("only the independently approved read-only healthcheck can be bound", () => {
  const r = fixture();
  const path = "/approved/docker/mongo-healthcheck.js";
  const mount = {
    Type: "bind",
    Source: path,
    Destination: "/healthcheck.js",
    RW: false,
  };
  function check(overrides: Partial<typeof mount>) {
    checkTarget(
      project,
      "run123",
      "mongo",
      id,
      { ...r, Mounts: [...r.Mounts, { ...mount, ...overrides }] },
      path,
      volumes(),
    );
  }
  expect(() =>
    checkTarget(project, "run123", "mongo", id, r, path, volumes()),
  ).toThrow();
  expect(() => check({})).not.toThrow();
  for (const Source of ["/", "/var/lib/docker", "/other/mongo-healthcheck.js"])
    expect(() => check({ Source })).toThrow();
  expect(() => check({ RW: true })).toThrow();
  expect(() => check({ Destination: "/other" })).toThrow();
});

test("rejects anonymous config, missing volumes, foreign owner and extra consumers", () => {
  const r = fixture();
  r.Mounts[1].Name = "a".repeat(64);
  expect(() => verify(r)).toThrow();
  expect(() => verify({ ...r, Mounts: r.Mounts.slice(0, 1) })).toThrow();
  const foreign = volumes();
  foreign[1].inspect.Labels["com.docker.compose.project"] = "other";
  expect(() => verify(fixture(), foreign)).toThrow();
  const shared = volumes();
  shared[1].consumers.push("b".repeat(64));
  expect(() => verify(fixture(), shared)).toThrow();
  expect(() => verify(fixture(), [])).toThrow();
});

test("rejects duplicate, substituted and additional mounts even with valid ownership evidence", () => {
  const r = fixture();
  for (const mounts of [
    [...r.Mounts, r.Mounts[1]],
    [r.Mounts[0], { ...r.Mounts[1], Name: r.Mounts[0].Name }],
    [r.Mounts[0], { ...r.Mounts[1], Source: r.Mounts[0].Source }],
    [...r.Mounts, { ...r.Mounts[1], Destination: "/extra" }],
  ])
    expect(() => verify({ ...r, Mounts: mounts })).toThrow();
});
