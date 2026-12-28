import { expect, test } from "vitest";
import { readReceipts } from "../scripts/chaos/read-receipts.ts";

const env = {
  NODE_ENV: "test",
  CHAOS_ENABLED: "1",
  COMPOSE_PROJECT_NAME: "hubchaos-abcdef",
  MONGODB_URI: "mongodb://mongo:27017/?replicaSet=rs0",
  CHAOS_RECEIPT_EXPORT: "1",
};

test("reads only the receiver loopback and rejects incomplete exports", async () => {
  const request: typeof fetch = async (input) => {
    expect(String(input)).toBe("http://127.0.0.1:8080/internal/receipts");
    return Response.json([
      {
        id: `msg_${"a".repeat(24)}`,
        receivedAt: "2026-12-28T14:00:00Z",
        signatureValid: true,
        status: 200,
      },
    ]);
  };
  await expect(readReceipts(env, request)).resolves.toHaveLength(1);
  await expect(
    readReceipts(env, async () => new Response("[]", { status: 507 })),
  ).rejects.toThrow("HTTP 507");
  await expect(
    readReceipts({ ...env, CHAOS_ENABLED: "0" }, request),
  ).rejects.toThrow();
});
