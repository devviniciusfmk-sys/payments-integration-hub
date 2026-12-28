import { createHmac, randomBytes } from "node:crypto";

// Build the signed bytes in memory for the two-event fixture.
export function signedStripePair(
  secret: string,
  canary = randomBytes(16).toString("hex"),
) {
  if (typeof secret !== "string" || Buffer.byteLength(secret) < 32)
    throw new Error("Invalid Stripe fixture configuration");
  const stamp = Math.floor(Date.now() / 1000);
  return ["evt_fixture00", "evt_fixture01"].map((id) => {
    const body = JSON.stringify({
      id,
      type: "charge.captured",
      created: stamp,
      data: {
        object: {
          id: "ch_fixture",
          payment_intent: `pi_${canary}`,
          amount_captured: 123,
          currency: "usd",
        },
      },
    });
    const signature = createHmac("sha256", secret)
      .update(`${stamp}.${body}`)
      .digest("hex");
    return {
      body,
      headers: {
        "content-type": "application/json",
        "stripe-signature": `t=${stamp},v1=${signature}`,
        "x-e10-canary": canary,
      },
    };
  });
}
