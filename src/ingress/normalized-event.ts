import { z } from "zod";
import {
  eventTypeRank,
  eventTypes,
  type Provider,
  providers,
} from "../domain/catalog.ts";

// Freeze the demo currency catalogue so every deployment normalizes identically.
const currencies: ReadonlySet<string> = new Set(
  [
    "AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND",
    "BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNY COP CRC CUC CUP CVE CZK",
    "DJF DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD",
    "HKD HNL HRK HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY KES KGS KHR KMF",
    "KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP",
    "MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP",
    "PKR PLN PYG QAR RON RSD RUB RWF SAR SBD SCR SDG SEK SGD SHP SLE SLL SOS",
    "SRD SSP STN SVC SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX USD",
    "UYU UZS VES VND VUV WST XAF XCD XCG XDR XOF XPF XSU YER ZAR ZMW ZWG ZWL",
  ]
    .join(" ")
    .split(" "),
);
export function isSupportedCurrency(value: string): boolean {
  return currencies.has(value);
}

function textField(limit: number) {
  return z
    .string()
    .min(1)
    .refine((value) => {
      const chars = Array.from(value);
      return (
        chars.length <= limit &&
        chars.every(
          (char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127,
        )
      );
    });
}
const reference = textField(255);
const amount = z.strictObject({
  amountMinor: z
    .bigint()
    .min(0n)
    .max(1000000000000n)
    .nullish()
    .transform((value) => value ?? null),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .refine(isSupportedCurrency)
    .nullish()
    .transform((value) => value ?? null),
  captureRef: reference.optional(),
  refundRef: reference.optional(),
  disputeRef: reference.optional(),
});
export const NormalizedEventSchema = z
  .strictObject({
    provider: z.enum(providers),
    externalId: reference,
    providerType: textField(100),
    paymentRef: reference,
    type: z.enum(eventTypes),
    typeRank: z.int(),
    occurredAt: z.date().min(new Date("2010-01-01T00:00:00.000Z")),
    data: amount.nullable(),
  })
  .refine((event) => {
    if (event.typeRank !== eventTypeRank[event.type]) return false;
    if (event.type === "provider.unsupported") return event.data === null;
    if (!event.data) return false;
    if (event.type.startsWith("payment.capture"))
      return event.data.captureRef !== undefined;
    if (event.type.startsWith("payment.refund"))
      return event.data.refundRef !== undefined;
    if (event.type.startsWith("dispute."))
      return event.data.disputeRef !== undefined;
    return true;
  });

export function normalizedEnvelope(provider: Provider, receivedAt: Date) {
  const latest = receivedAt.getTime() + 300000;
  return z
    .array(
      NormalizedEventSchema.refine(
        (event) =>
          event.provider === provider && event.occurredAt.getTime() <= latest,
      ),
    )
    .min(1);
}
