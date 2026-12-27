import { lookup } from "node:dns/promises";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { BlockList, isIP } from "node:net";
import { httpReply, type Reply } from "./policy.ts";

const blocked = new BlockList();
for (const [prefix, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(prefix, bits, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
blocked.addSubnet("2002::", 16, "ipv6");
blocked.addSubnet("2001::", 32, "ipv6");
blocked.addSubnet("2001:db8::", 32, "ipv6");

export function isPublicAddress(address: string, family: number) {
  if (family === 4) return !blocked.check(address, "ipv4");
  return (
    family === 6 &&
    globalV6.check(address, "ipv6") &&
    !blocked.check(address, "ipv6")
  );
}

export async function send(
  urlText: string,
  headers: Record<string, string>,
  body: string,
  allowPrivate: boolean,
  timeoutMs: number,
): Promise<Reply> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const url = new URL(urlText);
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    if (
      urlText.length > 2048 ||
      url.username ||
      url.password ||
      (url.protocol !== "https:" &&
        !(allowPrivate && url.protocol === "http:")) ||
      (port !== 443 && port < 1024) ||
      isIP(url.hostname.replace(/^\[|\]$/g, ""))
    )
      throw new Error("Invalid destination");
    const records = await new Promise<Awaited<ReturnType<typeof lookup>>[]>(
      (resolve, reject) => {
        const abort = () => reject(new Error("Lookup timed out"));
        signal.addEventListener("abort", abort, { once: true });
        lookup(url.hostname, { all: true })
          .then(resolve, reject)
          .finally(() => signal.removeEventListener("abort", abort));
      },
    );
    if (
      !records.length ||
      (!allowPrivate &&
        records.some((r) => !isPublicAddress(r.address, r.family)))
    )
      throw new Error("Invalid destination");
    const target = records[0];
    return await new Promise<Reply>((resolve, reject) => {
      const request = (url.protocol === "https:" ? https : http)(
        url,
        {
          method: "POST",
          agent: false,
          family: target.family,
          lookup: (_name, _options, cb) =>
            cb(null, target.address, target.family),
          signal,
          headers: {
            ...headers,
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
          },
        },
        (res) => {
          const reply = httpReply(
            res.statusCode ?? 500,
            res.headers["retry-after"],
          );
          const limit = 1024;
          const prefix = Buffer.alloc(limit);
          let length = 0;
          // Once headers arrive, a body error can only shorten the excerpt.
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            signal.removeEventListener("abort", finish);
            try {
              const text = new TextDecoder("utf-8", { fatal: true }).decode(
                prefix.subarray(0, length),
                { stream: true },
              );
              if (text) reply.responseSnippet = text;
            } catch {
              // A binary response has no text excerpt.
            }
            resolve(reply);
            res.destroy();
          };
          request.off("error", reject);
          request.on("error", finish);
          signal.addEventListener("abort", finish, { once: true });
          res.on("error", finish);
          res.on("close", finish);
          res.on("end", finish);
          res.on("data", (chunk: Buffer) => {
            length += chunk.copy(prefix, length, 0, limit - length);
            if (length === limit) finish();
          });
        },
      );
      request.on("error", reject);
      request.end(body);
    });
  } catch {
    return {
      outcome: signal.aborted ? "timeout" : "network",
      httpStatus: null,
    };
  }
}
