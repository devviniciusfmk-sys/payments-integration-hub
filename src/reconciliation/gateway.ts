import { z } from "zod";
import { paymentStates, providers } from "../domain/catalog.ts";
import { isSupportedCurrency } from "../ingress/normalized-event.ts";

export const tenantPattern = /^[a-z0-9][a-z0-9-]{2,39}$/;
export const scopeSchema = z.object({
  tenantId: z.string().regex(tenantPattern),
  provider: z.enum(providers),
});
export type Scope = z.infer<typeof scopeSchema>;

export const fakePaymentSchema = scopeSchema
  .extend({
    connectionId: z.string().regex(/^con_[A-Za-z0-9]{16,32}$/),
    paymentRef: z.string().refine((value) => {
      const chars = Array.from(value);
      return (
        value.trim().length > 0 &&
        chars.length <= 255 &&
        chars.every(
          (char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127,
        )
      );
    }),
    amountMinor: z.int().min(0).max(1000000000000),
    currency: z.string().refine(isSupportedCurrency),
    status: z.enum(paymentStates),
    occurredAt: z.iso.datetime({ offset: true }),
  })
  .strict();

export type FakePayment = z.infer<typeof fakePaymentSchema>;

export type Gateway = {
  list(window: {
    connectionId: string;
    from: string;
    to: string;
  }): Promise<readonly unknown[]> | readonly unknown[];
};

export const epoch = new Date(0).toISOString();

export function fileGateway(text: string): Gateway {
  const rows = z.array(fakePaymentSchema).parse(JSON.parse(text));
  const seen = new Set<string>();
  for (const row of rows) {
    const identity = JSON.stringify([row.connectionId, row.paymentRef]);
    if (seen.has(identity))
      throw new Error("Duplicate gateway payment reference");
    seen.add(identity);
  }
  return {
    list({ connectionId, from, to }) {
      const start = Date.parse(from);
      const end = Date.parse(to);
      return rows.filter((row) => {
        const date = Date.parse(row.occurredAt);
        return row.connectionId === connectionId && date >= start && date < end;
      });
    },
  };
}
