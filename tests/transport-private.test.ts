import { beforeEach, expect, test, vi } from "vitest";
import { send } from "../src/worker/transport.ts";

type Address = { address: string; family: number };
type LookupCallback = (err: null, address: string, family: number) => void;

const dns = vi.hoisted(() => ({
  lookup:
    vi.fn<(host: string, options: { all: boolean }) => Promise<Address[]>>(),
}));
const sockets = vi.hoisted(() => ({
  http: vi.fn(),
  https: vi.fn(),
}));

vi.mock("node:dns/promises", () => ({ lookup: dns.lookup }));
vi.mock("node:http", () => ({ request: sockets.http }));
vi.mock("node:https", () => ({ request: sockets.https }));

const url = "https://hooks.example/payments";
const body = "{}";

beforeEach(() => {
  dns.lookup.mockReset();
  sockets.http.mockReset();
  sockets.https.mockReset();
});

test("refuses plain HTTP while private destinations are off", async () => {
  const reply = await send(
    "http://hooks.example/payments",
    {},
    body,
    false,
    1000,
  );
  expect(reply).toMatchObject({ outcome: "network", httpStatus: null });
  expect(dns.lookup).not.toHaveBeenCalled();
  expect(sockets.http).not.toHaveBeenCalled();
  expect(sockets.https).not.toHaveBeenCalled();
});

test("refuses a name that resolves only to a private address", async () => {
  dns.lookup.mockResolvedValue([{ address: "10.1.2.3", family: 4 }]);
  const reply = await send(url, {}, body, false, 1000);
  expect(reply).toMatchObject({ outcome: "network", httpStatus: null });
  expect(dns.lookup).toHaveBeenCalledWith("hooks.example", { all: true });
  expect(sockets.https).not.toHaveBeenCalled();
});

test("refuses a mixed answer that includes a private address", async () => {
  dns.lookup.mockResolvedValue([
    { address: "1.1.1.1", family: 4 },
    { address: "192.168.0.10", family: 4 },
  ]);
  const reply = await send(url, {}, body, false, 1000);
  expect(reply).toMatchObject({ outcome: "network", httpStatus: null });
  expect(sockets.https).not.toHaveBeenCalled();
  expect(sockets.http).not.toHaveBeenCalled();
});

test("connects to the validated address after DNS changes", async () => {
  dns.lookup
    .mockResolvedValueOnce([{ address: "1.1.1.1", family: 4 }])
    .mockResolvedValue([{ address: "10.0.0.8", family: 4 }]);
  let connected: Address | undefined;
  sockets.https.mockImplementation(
    (
      _target: URL,
      options: {
        agent: false;
        family: number;
        lookup: (name: string, opts: unknown, cb: LookupCallback) => void;
      },
      onResponse: (res: {
        statusCode: number;
        headers: Record<string, string>;
        on: (event: string, cb: () => void) => unknown;
        destroy: () => void;
      }) => void,
    ) => {
      expect(options.agent).toBe(false);
      expect(options.family).toBe(4);
      const req = {
        on() {
          return req;
        },
        off() {
          return req;
        },
        end() {
          options.lookup("other.example", {}, (_err, address, family) => {
            connected = { address, family };
            const res = {
              statusCode: 204,
              headers: {},
              on(event: string, cb: () => void) {
                if (event === "end") cb();
                return res;
              },
              destroy() {},
            };
            onResponse(res);
          });
        },
      };
      return req;
    },
  );

  const reply = await send(url, { "webhook-id": "msg_1" }, body, false, 1000);
  expect(reply.outcome).toBe("success");
  expect(reply.httpStatus).toBe(204);
  expect(connected).toEqual({ address: "1.1.1.1", family: 4 });
  expect(dns.lookup).toHaveBeenCalledTimes(1);
  expect(sockets.http).not.toHaveBeenCalled();
});
