import { type PaymentState, paymentStates } from "../domain/catalog.ts";

// Frozen catalogue from the normalized-event contract (architecture note 06).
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

export interface FakePayment {
  paymentRef: string;
  amountMinor: number;
  currency: string;
  status: PaymentState;
  provider: "stripe" | "adyen" | "paypal";
  tenantId: string;
  connectionId: string;
  occurredAt: string;
}
export interface PaymentWindow {
  connectionId: string;
  from: string;
  to: string;
}

/** A synthetic snapshot, isolated by connection and time window. */
export function createFakeGateway(payments: readonly FakePayment[]) {
  const refs = new Set<string>();
  const snapshot = payments.map((payment) => {
    if (
      !payment.paymentRef ||
      [...payment.paymentRef].length > 255 ||
      [...payment.paymentRef].some((char) => {
        const code = char.codePointAt(0) ?? 0;
        return code < 32 || code === 127;
      }) ||
      refs.has(payment.paymentRef)
    )
      throw new Error("invalid or duplicate paymentRef");
    if (
      !Number.isSafeInteger(payment.amountMinor) ||
      payment.amountMinor < 0 ||
      payment.amountMinor > 1_000_000_000_000
    )
      throw new Error("invalid amountMinor");
    if (!currencies.has(payment.currency)) throw new Error("invalid currency");
    if (!paymentStates.includes(payment.status))
      throw new Error("invalid status");
    if (!["stripe", "adyen", "paypal"].includes(payment.provider))
      throw new Error("invalid provider");
    if (!payment.connectionId || !payment.tenantId)
      throw new Error("missing tenant or connection");
    if (Number.isNaN(Date.parse(payment.occurredAt)))
      throw new Error("invalid occurredAt");
    refs.add(payment.paymentRef);
    return { ...payment };
  });
  return {
    list: (window: PaymentWindow): FakePayment[] => {
      const from = Date.parse(window.from),
        to = Date.parse(window.to);
      if (
        !window.connectionId ||
        !Number.isFinite(from) ||
        !Number.isFinite(to) ||
        from > to
      )
        throw new Error("invalid window");
      return snapshot
        .filter(
          (p) =>
            p.connectionId === window.connectionId &&
            Date.parse(p.occurredAt) >= from &&
            Date.parse(p.occurredAt) < to,
        )
        .sort((a, b) =>
          Buffer.compare(Buffer.from(a.paymentRef), Buffer.from(b.paymentRef)),
        )
        .map((p) => ({ ...p }));
    },
  };
}
