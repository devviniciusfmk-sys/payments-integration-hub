import { pathToFileURL } from "node:url";
import { z } from "zod";
import { chaosRefusal } from "../../src/config.ts";

class ReceiptHttpError extends Error {}

const receipt = z.object({
  id: z.string().regex(/^msg_[a-f0-9]{24}$/),
  receivedAt: z.iso.datetime(),
  signatureValid: z.literal(true),
  status: z.number().int().min(0).max(599),
});

export async function readReceipts(
  env: NodeJS.ProcessEnv,
  request: typeof fetch,
) {
  if (chaosRefusal(env) || env.CHAOS_RECEIPT_EXPORT !== "1")
    throw new Error("receipt collection refused");
  const response = await request("http://127.0.0.1:8080/internal/receipts", {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok)
    throw new ReceiptHttpError(
      `receipt collection failed: HTTP ${response.status}`,
    );
  return z
    .array(receipt)
    .max(10000)
    .parse(await response.json());
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    console.log(JSON.stringify(await readReceipts(process.env, fetch)));
  } catch (error) {
    console.error(
      error instanceof ReceiptHttpError
        ? error.message
        : "Receipt collection failed or was refused",
    );
    process.exitCode = 1;
  }
}
