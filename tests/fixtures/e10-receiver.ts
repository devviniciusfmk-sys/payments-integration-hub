import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { pathToFileURL } from "node:url";
import { Webhook } from "standardwebhooks";
import { ensureFixtureTarget } from "../../scripts/seed-abe.ts";
import {
  fixtureDiagnostic,
  listenFixture,
} from "../../scripts/trace-fixture-errors.ts";
import { checkTarget } from "../../scripts/trace-loopback.ts";
import { validCarrier } from "../../src/telemetry.ts";

export function shortHash(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

// Only signed fixture event names select a scenario. Retries retain their delivery ID.
export function receiver(secret: string, internal: boolean, control: boolean) {
  const verify = new Webhook(secret);
  const seenCarriers = new Set<string>();
  const state = new Map<string, { id: string; count: number }>();
  return (headers: Record<string, string>, body: Buffer) => {
    const id = headers["webhook-id"];
    if (!/^msg_[a-f0-9]{24}$/.test(id ?? ""))
      throw new Error("Invalid delivery");
    verify.verify(body, headers, { jsonParse: false });
    const event = JSON.parse(body.toString()).externalId;
    const steps =
      control && event === "evt_control503"
        ? [503, 200]
        : !control && event === "evt_fixture00"
          ? [200]
          : !control && event === "evt_fixture01"
            ? [429, 200]
            : undefined;
    if (!steps) throw new Error("Unexpected scenario");
    const carrier = headers.traceparent;
    if (
      internal
        ? !validCarrier(carrier) || seenCarriers.has(carrier)
        : carrier !== undefined
    )
      throw new Error("Unexpected receiver context");
    const entry = state.get(event) ?? { id, count: 0 };
    if (
      entry.id !== id ||
      entry.count >= steps.length ||
      [...state].some(([key, v]) => key !== event && v.id === id)
    )
      throw new Error("Unexpected attempt");
    const status = steps[entry.count++];
    state.set(event, entry);
    if (internal) seenCarriers.add(carrier);
    return {
      attempt: entry.count,
      status,
      signatureValid: true,
      deliveryHash: shortHash(id),
      contextHash: internal ? shortHash(carrier) : null,
    };
  };
}

async function serve() {
  const mode = process.argv[2];
  const scenario = process.argv[3];
  if (
    !["internal", "loopback"].includes(mode) ||
    !["pair", "control503"].includes(scenario)
  )
    throw new Error("Invalid fixture mode");
  let address = "127.0.0.1";
  if (mode === "internal") {
    ensureFixtureTarget(process.env);
    const records = await lookup("fake-receiver", { family: 4, all: true });
    if (
      records.length !== 1 ||
      !Object.values(networkInterfaces())
        .flat()
        .some((n) => n && !n.internal && n.address === records[0].address)
    )
      throw new Error("Unexpected internal receiver address");
    address = records[0].address;
  } else checkTarget(process.env);
  const accept = receiver(
    process.env.FAKE_RECEIVER_SECRET ?? "",
    mode === "internal",
    scenario === "control503",
  );
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/webhook") {
      res.writeHead(404).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 262144) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      const headers: Record<string, string> = {};
      for (const key of [
        "webhook-id",
        "webhook-signature",
        "webhook-timestamp",
        "traceparent",
      ]) {
        const value = req.headers[key];
        if (typeof value === "string") headers[key] = value;
      }
      const receipt = accept(headers, Buffer.concat(chunks));
      console.info(JSON.stringify(receipt));
      res.writeHead(receipt.status).end();
    } catch {
      console.error("Fixture attempt rejected");
      res.writeHead(400).end();
    }
  });
  await listenFixture(server, address);
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    await serve();
  } catch (error) {
    console.error(fixtureDiagnostic(error));
    process.exitCode = 1;
  }
}
