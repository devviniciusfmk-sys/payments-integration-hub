import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { IngressError } from "../../src/ingress/adapter.ts";
import { adyenIngress } from "../../src/ingress/adyen.ts";
import {
  buildSignedAdyenBody,
  buildSignedAdyenItem,
  generateSyntheticAdyenKey,
} from "../../src/providers/adyen/fixtures.ts";

const secret = generateSyntheticAdyenKey();
const signed = buildSignedAdyenItem(
  { eventDate: new Date().toISOString() },
  secret,
);
const input = {
  body: buildSignedAdyenBody([signed]),
  provider: "adyen" as const,
  secret,
  headers: {},
  toleranceSec: 300,
  receivedAt: new Date(),
};

function refusal(body: Uint8Array, key = secret) {
  try {
    adyenIngress.verify({ ...input, body, secret: key });
  } catch (error) {
    if (error instanceof IngressError) return [error.status, error.message];
    throw error;
  }
  throw new Error("An unauthenticated batch reached normalization");
}

describe("Adyen ingress contract", () => {
  test("uses the ingress type without coercing the gateway", () => {
    const source = readFileSync(
      new URL("../../src/ingress/adyen.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/\bas\s+(?:unknown|any|IngressAdapter)\b/);
    expect(adyenIngress.verify(input)).toBeUndefined();
    expect(adyenIngress.normalize(input)).toHaveLength(1);
    expect(adyenIngress.acknowledgment).toBe("[accepted]");
  });

  test("rejects a mixed batch, missing signature and malformed envelope before audit", () => {
    const second = buildSignedAdyenItem({ pspReference: "second" }, secret);
    for (const item of [
      { ...second, merchantReference: "changed" },
      { ...second, additionalData: {} },
      { ...second, eventDate: "", additionalData: {} },
    ]) {
      expect(refusal(buildSignedAdyenBody([signed, item]))).toEqual([
        401,
        "invalid_signature",
      ]);
    }
    expect(refusal(Buffer.from("{"))).toEqual([401, "invalid_signature"]);
    expect(refusal(input.body, "z".repeat(64))).toEqual([503, "retry_later"]);
  });

  test("a signed invalid success flag reaches only the authenticated audit path", () => {
    const body = buildSignedAdyenBody([
      signed,
      buildSignedAdyenItem({ pspReference: "bad", success: "invalid" }, secret),
    ]);
    expect(adyenIngress.verify({ ...input, body })).toBeUndefined();
    expect(() => adyenIngress.normalize({ ...input, body })).toThrowError(
      expect.objectContaining({ status: 422, message: "invalid_payload" }),
    );
  });
});
