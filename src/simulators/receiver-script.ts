import { z } from "zod";

function validRetryAfter(value: string): boolean {
  if (/^[0-9]+$/.test(value)) return true;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toUTCString() === value;
}

const outcomeSchema = z.union([
  z.strictObject({
    status: z.int().min(200).max(599),
    headers: z
      .strictObject({
        "Retry-After": z.string().refine(validRetryAfter),
      })
      .optional(),
  }),
  z.strictObject({ delayMs: z.int().min(0).max(60000) }),
  z.strictObject({ reset: z.literal(true) }),
  z.strictObject({
    redirect: z
      .url({ protocol: /^https?$/ })
      .transform((url) => new URL(url).href),
  }),
]);
const scriptSchema = z.array(outcomeSchema).min(1);

export type Outcome = z.input<typeof outcomeSchema>;

export function validateScript(value: unknown) {
  const script = scriptSchema.safeParse(value);
  if (!script.success) throw new Error("invalid receiver script");
  return script.data;
}

export function receiverScriptFromEnv(raw: string | undefined) {
  if (raw === undefined) return [{ status: 200 }];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("invalid receiver script JSON");
  }
  return validateScript(parsed);
}
