import { createHmac } from "node:crypto";

export function eventId(runId: string, index: number): string {
  if (
    !/^[a-f0-9]{24}$/.test(runId) ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= 1000
  )
    throw new Error("invalid chaos event identity");
  return `evt_${runId}${String(index).padStart(4, "0")}`;
}

export async function emitEvents(options: {
  runId: string;
  secret: string;
  request: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
  maxRetries?: number;
  from?: number;
  to?: number;
}) {
  const { from = 0, to = 1000 } = options;
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from < 0 ||
    to > 1000 ||
    from >= to
  )
    throw new Error("invalid emitter range");
  const maxRetries = options.maxRetries ?? 8;
  if (
    !Number.isInteger(maxRetries) ||
    maxRetries < 0 ||
    maxRetries > 20 ||
    Buffer.byteLength(options.secret) < 32
  )
    throw new Error("invalid emitter configuration");
  const clock = options.now ?? Date.now;
  for (let index = from; index < to; index++) {
    const id = eventId(options.runId, index);
    const body = JSON.stringify({
      id,
      type: "charge.captured",
      created: Math.floor(clock() / 1000),
      data: {
        object: {
          id: `ch_${options.runId}${String(index).padStart(4, "0")}`,
          payment_intent: `pi_${options.runId}${String(Math.floor(index / 4)).padStart(4, "0")}`,
          amount_captured: 400,
          currency: "usd",
        },
      },
    });
    for (let attempt = 0; ; attempt++) {
      const stamp = Math.floor(clock() / 1000);
      const digest = createHmac("sha256", options.secret)
        .update(`${stamp}.${body}`)
        .digest("hex");
      let response: Response;
      try {
        response = await options.request(
          "http://api:3000/webhooks/con_hubfixture00000001",
          {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(30000),
            headers: {
              "content-type": "application/json",
              "stripe-signature": `t=${stamp},v1=${digest}`,
            },
            body,
          },
        );
      } catch (error) {
        if (attempt >= maxRetries)
          throw new Error(`network retry limit at index ${index}`, {
            cause: error,
          });
        await options.sleep(Math.min(1000 * 2 ** attempt, 10000));
        continue;
      }
      if (response.ok) break;
      if (response.status === 503 && attempt < maxRetries) {
        await options.sleep(Math.min(1000 * 2 ** attempt, 10000));
        continue;
      }
      if (response.status !== 429 || attempt >= maxRetries)
        throw new Error(
          `emission failed at index ${index}: HTTP ${response.status}`,
        );
      const retry = response.headers.get("retry-after");
      if (!retry) throw new Error("429 missing Retry-After");
      const seconds = /^\d+$/.test(retry)
        ? Number(retry)
        : (Date.parse(retry) - clock()) / 1000;
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > 30)
        throw new Error("invalid Retry-After");
      await options.sleep(Math.max(100, Math.ceil(seconds * 1000)));
    }
  }
}
