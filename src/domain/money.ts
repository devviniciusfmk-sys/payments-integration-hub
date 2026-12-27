/**
 * Currency minor-unit exponents verified on 2026-12-26 against:
 * - Adyen currency codes: https://docs.adyen.com/development-resources/currency-codes/
 *   (notably CLP uses 2 decimals on Adyen, differing from ISO 4217).
 * - PayPal currency codes: https://developer.paypal.com/api/codes/currency/
 *   (HUF, JPY and TWD do not support decimals).
 */
const zeroDecimalCurrencies = new Set([
  "BIF",
  "DJF",
  "GNF",
  "HUF",
  "ISK",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "TWD",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);

const threeDecimalCurrencies = new Set([
  "BHD",
  "IQD",
  "JOD",
  "KWD",
  "LYD",
  "OMR",
  "TND",
]);

const adyenOverrides: Record<string, number> = {
  CLP: 2,
};

const iso4217Currencies = new Set([
  "AED",
  "AFN",
  "ALL",
  "AMD",
  "ANG",
  "AOA",
  "ARS",
  "AUD",
  "AWG",
  "AZN",
  "BAM",
  "BBD",
  "BDT",
  "BGN",
  "BHD",
  "BIF",
  "BMD",
  "BND",
  "BOB",
  "BRL",
  "BSD",
  "BTN",
  "BWP",
  "BYN",
  "BZD",
  "CAD",
  "CDF",
  "CHF",
  "CLP",
  "CNY",
  "COP",
  "CRC",
  "CUP",
  "CVE",
  "CZK",
  "DJF",
  "DKK",
  "DOP",
  "DZD",
  "EGP",
  "ERN",
  "ETB",
  "EUR",
  "FJD",
  "FKP",
  "GBP",
  "GEL",
  "GHS",
  "GIP",
  "GMD",
  "GNF",
  "GTQ",
  "GYD",
  "HKD",
  "HNL",
  "HTG",
  "HUF",
  "IDR",
  "ILS",
  "INR",
  "IQD",
  "IRR",
  "ISK",
  "JMD",
  "JOD",
  "JPY",
  "KES",
  "KGS",
  "KHR",
  "KMF",
  "KPW",
  "KRW",
  "KWD",
  "KYD",
  "KZT",
  "LAK",
  "LBP",
  "LKR",
  "LRD",
  "LSL",
  "LYD",
  "MAD",
  "MDL",
  "MGA",
  "MKD",
  "MMK",
  "MNT",
  "MOP",
  "MRU",
  "MUR",
  "MVR",
  "MWK",
  "MXN",
  "MYR",
  "MZN",
  "NAD",
  "NGN",
  "NIO",
  "NOK",
  "NPR",
  "NZD",
  "OMR",
  "PAB",
  "PEN",
  "PGK",
  "PHP",
  "PKR",
  "PLN",
  "PYG",
  "QAR",
  "RON",
  "RSD",
  "RUB",
  "RWF",
  "SAR",
  "SBD",
  "SCR",
  "SDG",
  "SEK",
  "SGD",
  "SHP",
  "SLE",
  "SOS",
  "SRD",
  "SSP",
  "STN",
  "SVC",
  "SYP",
  "SZL",
  "THB",
  "TJS",
  "TMT",
  "TND",
  "TOP",
  "TRY",
  "TTD",
  "TWD",
  "TZS",
  "UAH",
  "UGX",
  "USD",
  "UYU",
  "UZS",
  "VES",
  "VND",
  "VUV",
  "WST",
  "XAF",
  "XCD",
  "XOF",
  "XPF",
  "YER",
  "ZAR",
  "ZMW",
  "ZWL",
]);

const decimalAmountPattern = /^(\d+)(?:\.(\d+))?$/;
export const MAX_AMOUNT_MINOR = 1_000_000_000_000n;
export const MAX_BSON_LONG = 9_223_372_036_854_775_807n;

export function isValidCurrencyCode(code: string): boolean {
  return iso4217Currencies.has(code);
}

export function currencyDecimals(
  code: string,
  provider?: "adyen" | "paypal" | "stripe",
): number {
  if (!isValidCurrencyCode(code)) {
    throw new Error(`Invalid currency code: ${code}`);
  }
  if (provider === "adyen" && Object.hasOwn(adyenOverrides, code)) {
    return adyenOverrides[code] as number;
  }
  if (zeroDecimalCurrencies.has(code)) {
    return 0;
  }
  if (threeDecimalCurrencies.has(code)) {
    return 3;
  }
  return 2;
}

/**
 * Exact decimal string to minor-unit bigint conversion without floating-point math.
 */
export function parseDecimalAmountToMinor(
  raw: string,
  currency: string,
  provider?: "adyen" | "paypal" | "stripe",
): bigint {
  const match = decimalAmountPattern.exec(raw);
  if (!match) {
    throw new Error("Invalid decimal amount format");
  }
  const decimals = currencyDecimals(currency, provider);
  const whole = match[1] as string;
  const frac = match[2] ?? "";
  if (decimals === 0 && frac.length > 0 && !/^0+$/.test(frac)) {
    throw new Error(`Currency ${currency} does not support decimals`);
  }
  if (frac.length > decimals) {
    throw new Error(
      `Amount has too many decimal places for ${currency} (max ${decimals})`,
    );
  }
  const paddedFrac = decimals === 0 ? "" : frac.padEnd(decimals, "0");
  const minor = BigInt(`${whole}${paddedFrac}`);
  if (minor < 0n || minor > MAX_AMOUNT_MINOR) {
    throw new Error("Amount outside allowed minor-unit range (0..10^12)");
  }
  return minor;
}

export function parseIntegerAmountToMinor(raw: unknown): bigint {
  let value: bigint;
  if (typeof raw === "bigint") {
    value = raw;
  } else if (typeof raw === "number" && Number.isSafeInteger(raw)) {
    value = BigInt(raw);
  } else if (typeof raw === "string" && /^\d+$/.test(raw)) {
    value = BigInt(raw);
  } else {
    throw new Error("Invalid integer minor amount");
  }
  if (value < 0n || value > MAX_AMOUNT_MINOR) {
    throw new Error("Amount outside allowed minor-unit range (0..10^12)");
  }
  return value;
}
