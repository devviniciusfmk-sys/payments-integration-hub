import type { Config } from "../config.ts";
export type Outcome =
  "success" | "http_error" | "gone" | "timeout" | "network" | "redirect";
export type Reply = {
  outcome: Outcome;
  httpStatus: number | null;
  retryAfter?: string;
  responseSnippet?: string;
};
export function httpReply(status: number, retryAfter?: string): Reply {
  if (!Number.isInteger(status) || status < 100 || status > 599)
    return { outcome: "network", httpStatus: null };
  let outcome: Outcome = "http_error";
  if (status >= 200 && status < 300) outcome = "success";
  else if (status >= 300 && status < 400) outcome = "redirect";
  else if (status === 410) outcome = "gone";
  return { outcome, httpStatus: status, retryAfter };
}

export function decision(
  reply: Reply,
  attempt: number,
  cfg: Pick<Config, "maxAttempts" | "backoffBaseMs" | "backoffMaxMs">,
  now = Date.now(),
  random = Math.random,
) {
  const code = reply.httpStatus;
  if (reply.outcome === "success") return { status: "SUCCEEDED", delay: 0 };
  if (reply.outcome === "gone") return { status: "CANCELLED", delay: 0 };
  if (
    attempt >= cfg.maxAttempts ||
    (code !== null && code >= 400 && code < 500 && code !== 408 && code !== 429)
  )
    return { status: "DEAD", delay: 0 };
  const header = reply.retryAfter?.trim() ?? "";
  let delay = Number.NaN;
  if (/^\d+$/.test(header)) delay = Number(header) * 1000;
  else if (/^[A-Za-z]{3},/.test(header)) delay = Date.parse(header) - now;
  if (Number.isNaN(delay))
    delay = Math.floor(
      random() *
        Math.min(cfg.backoffMaxMs, cfg.backoffBaseMs * 2 ** (attempt - 1)),
    );
  return {
    status: "PENDING",
    delay: Math.max(0, Math.min(cfg.backoffMaxMs, delay)),
  };
}
