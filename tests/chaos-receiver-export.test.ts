import { expect, test } from "vitest";
import { createReceiver } from "../src/simulators/receiver.ts";

function invoke(enabled: boolean, address: string) {
  const receiver = createReceiver(
    `whsec_${Buffer.alloc(32).toString("base64")}`,
    undefined,
    { exportReceipts: enabled },
  );
  let status = 0;
  let body = "";
  const response = {
    writeHead(code: number) {
      status = code;
      return this;
    },
    end(value = "") {
      body = value;
      return this;
    },
  };
  receiver.server.emit(
    "request",
    {
      method: "GET",
      url: "/internal/receipts",
      socket: { remoteAddress: address },
    },
    response,
  );
  return { status, body };
}

test("receipt export is opt-in and local to the receiver process", () => {
  expect(invoke(true, "127.0.0.1")).toEqual({ status: 200, body: "[]" });
  expect(invoke(false, "127.0.0.1").status).toBe(404);
  expect(invoke(true, "172.20.0.2").status).toBe(404);
});
