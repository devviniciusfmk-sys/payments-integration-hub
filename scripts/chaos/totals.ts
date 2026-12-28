import { z } from "zod";

const payment = z.object({
  paymentRef: z.string(),
  currency: z.literal("USD"),
  capturedMinor: z.string().regex(/^(0|[1-9][0-9]*)$/),
});

// Values are decimal strings so BSON 64-bit amounts never lose precision in JSON.
export function verifyTotals(input: unknown, runId: string) {
  if (!/^[a-f0-9]{24}$/.test(runId)) throw new Error("invalid run ID");
  const payments = z.array(payment).parse(input);
  if (payments.length !== 250) throw new Error("incorrect payment count");
  const expected = new Set(
    Array.from(
      { length: 250 },
      (_, i) => `pi_${runId}${String(i).padStart(4, "0")}`,
    ),
  );
  let total = 0n;
  for (const row of payments) {
    if (!expected.delete(row.paymentRef)) throw new Error("unexpected payment");
    if (BigInt(row.capturedMinor) !== 1600n)
      throw new Error("incorrect payment total");
    total += BigInt(row.capturedMinor);
  }
  if (expected.size || total !== 400000n) throw new Error("incorrect total");
  return { payments: payments.length, capturedMinor: total.toString() };
}
