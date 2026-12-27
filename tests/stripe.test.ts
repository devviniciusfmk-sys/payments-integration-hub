import { createHmac, randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import { stripe } from "../src/providers/stripe/index.ts";

const secret = randomBytes(32).toString("hex");
const now = 1800000000;
const captured = {
  id: "evt_12345678",
  type: "charge.captured",
  created: now,
  data: {
    object: {
      id: "ch_local",
      payment_intent: "pi_local",
      amount_captured: 325,
      currency: "usd",
    },
  },
};
function signed(raw = JSON.stringify(captured), timestamp = now) {
  const body = Buffer.from(raw);
  const signature = createHmac("sha256", secret)
    .update(`${String(timestamp)}.`)
    .update(body)
    .digest("hex");
  return {
    provider: "stripe" as const,
    body,
    receivedAt: new Date(now * 1000),
    secret,
    toleranceSec: 300,
    headers: { "stripe-signature": `t=${timestamp},v1=${signature}` },
  };
}
test("Stripe authenticates original bytes and accepts a matching rotation signature", () => {
  const input = signed();
  input.headers["stripe-signature"] += `,v1=${"f".repeat(64)}`;
  expect(() => stripe.verify(input)).not.toThrow();
  expect(() =>
    stripe.verify({
      ...input,
      body: Buffer.concat([input.body, Buffer.from(" ")]),
    }),
  ).toThrow("invalid_signature");
  for (const delta of [-301, 301])
    expect(() => stripe.verify(signed(undefined, now + delta))).toThrow(
      "timestamp_out_of_tolerance",
    );
  expect(() => stripe.verify(signed(undefined, now - 300))).not.toThrow();
});
test("captured charges use payment intent, capture ID and captured minor units", () => {
  expect(stripe.normalize(signed())[0]).toMatchObject({
    type: "payment.captured",
    paymentRef: "pi_local",
    data: { captureRef: "ch_local", amountMinor: 325n, currency: "USD" },
  });
});
test("unsupported events have no financial effect, including the second capture notification", () => {
  const event = { ...captured, type: "payment_intent.succeeded" };
  expect(stripe.normalize(signed(JSON.stringify(event)))[0]).toMatchObject({
    type: "provider.unsupported",
    data: null,
  });
});
test("malformed input has stable errors after verification", () => {
  const withObject = (patch: Record<string, unknown>) =>
    signed(
      JSON.stringify({
        ...captured,
        data: { object: { ...captured.data.object, ...patch } },
      }),
    );
  expect(() => stripe.normalize(signed("{"))).toThrow("invalid_json");
  expect(() =>
    stripe.normalize(signed(`${"[".repeat(33)}0${"]".repeat(33)}`)),
  ).toThrow("invalid_json");
  expect(() => stripe.normalize(withObject({ amount_captured: 1.5 }))).toThrow(
    "invalid_amount",
  );
  expect(() => stripe.normalize(withObject({ currency: "ZZZ" }))).toThrow(
    "invalid_currency",
  );
  expect(() => stripe.normalize(withObject({ payment_intent: null }))).toThrow(
    "invalid_event",
  );
});

test("unknown Stripe events keep the first valid reference", () => {
  for (const [object, expected] of [
    [{ payment_intent: { id: "pi_expanded" }, id: "ch_demo" }, "ch_demo"],
    [{ payment_intent: {}, id: 13 }, captured.id],
  ] as const) {
    const event = { ...captured, type: "unhandled.type", data: { object } };
    expect(stripe.normalize(signed(JSON.stringify(event)))[0]).toMatchObject({
      type: "provider.unsupported",
      paymentRef: expected,
      data: null,
    });
  }
});
