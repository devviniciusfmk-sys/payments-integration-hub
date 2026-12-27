import { createPublicKey, X509Certificate } from "node:crypto";
import type { Db } from "mongodb";
import { z } from "zod";
import { parseStrictIsoTimestamp } from "../gateways/gateway.ts";
import {
  extractPayPalHeaders,
  isAllowedPayPalCertUrl,
  isWithinTolerance,
  PayPalGateway,
} from "../providers/paypal/index.ts";
import { type IngressAdapter, IngressError } from "./adapter.ts";
import type { Connection } from "./store.ts";

const gateway = new PayPalGateway();
const profile = z.strictObject({
  connectionId: z.string().regex(/^con_[A-Za-z0-9]{16,32}$/),
  tenantId: z.string().regex(/^[a-z0-9][a-z0-9-]{2,39}$/),
  webhookId: z.string().regex(/^[A-Za-z0-9_-]{1,255}$/),
  certUrl: z.string().max(512).refine(isAllowedPayPalCertUrl),
  certificatePem: z.string().max(16384).trim(),
});

function readProfile(value: string, now: number) {
  const parsed = profile.parse(JSON.parse(value));
  const pem = parsed.certificatePem;
  if (
    !/^-----BEGIN (CERTIFICATE|PUBLIC KEY)-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END \1-----$/.test(
      pem,
    )
  )
    throw new Error("Expected one public PEM");
  const certificate = pem.startsWith("-----BEGIN CERTIFICATE-----")
    ? new X509Certificate(pem)
    : undefined;
  const key = certificate?.publicKey ?? createPublicKey(pem);
  if (
    key.asymmetricKeyType !== "rsa" ||
    (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
  )
    throw new Error("Expected an RSA public key");
  const expires =
    certificate?.validToDate.getTime() ?? Number.POSITIVE_INFINITY;
  if (
    (certificate &&
      !(certificate.validFromDate.getTime() <= now && now < expires)) ||
    new URL(parsed.certUrl).href !== parsed.certUrl ||
    !/\/CERT-[A-Za-z0-9-]+$/.test(parsed.certUrl)
  )
    throw new Error("Invalid certificate binding");
  return {
    ...parsed,
    expires,
    publicKey: key.export({ type: "spki", format: "pem" }).toString(),
  };
}

type TrustedProfile = ReturnType<typeof readProfile>;

export function configurePayPal(
  connections: readonly Connection[],
  env: NodeJS.ProcessEnv,
) {
  // The existing ingress passes the referenced environment value to verify().
  // Only profiles validated at startup are eligible, even after a database edit.
  const trusted = new Map<string, TrustedProfile & { ref: string }>();
  const webhookIds = new Set<string>();
  for (const connection of connections) {
    if (connection.provider !== "paypal" || connection.status !== "active")
      continue;
    try {
      const ref = connection.signing.secretRef;
      if (!/^PAYPAL_FIXTURE_[A-Z0-9_]+$/.test(ref)) throw new Error();
      const raw = env[ref];
      if (!raw || raw.length > 24576) throw new Error();
      const configured = readProfile(raw, Date.now());
      if (
        configured.connectionId !== connection._id ||
        configured.tenantId !== connection.tenantId ||
        webhookIds.has(configured.webhookId)
      )
        throw new Error();
      webhookIds.add(configured.webhookId);
      trusted.set(raw, { ...configured, ref });
    } catch {
      // Never include environment values, crypto errors or schema details.
      throw new Error(
        "Invalid local PayPal configuration for an active connection",
      );
    }
  }

  function secretFor(connection: Connection) {
    const ref = connection.signing.secretRef;
    if (connection.provider !== "paypal") {
      // Public PayPal material must never become a symmetric signing secret.
      return ref.startsWith("PAYPAL_FIXTURE_") ? undefined : env[ref];
    }
    const raw = env[ref];
    const bound = raw ? trusted.get(raw) : undefined;
    if (
      !bound ||
      connection.status !== "active" ||
      bound.ref !== ref ||
      bound.connectionId !== connection._id ||
      bound.tenantId !== connection.tenantId ||
      Date.now() >= bound.expires
    )
      throw new IngressError(404, "connection_not_found");
    return raw;
  }

  const adapter: IngressAdapter = {
    provider: gateway.provider,
    async verify({ body, headers, secret, receivedAt, toleranceSec }) {
      const bound = trusted.get(secret);
      const signed = extractPayPalHeaders(headers);
      if (
        !bound ||
        !signed ||
        !/^[A-Za-z0-9_-]{1,255}$/.test(signed.transmissionId) ||
        signed.certUrl !== bound.certUrl ||
        receivedAt.getTime() >= bound.expires
      )
        throw new IngressError(401, "invalid_signature");
      try {
        const result = await gateway.verify({
          rawBody: body,
          headers: signed,
          webhookId: bound.webhookId,
          resolveCertificate: (url) =>
            url === bound.certUrl ? bound.publicKey : null,
        });
        if (!result.ok) throw new Error();
        parseStrictIsoTimestamp(signed.transmissionTime, "transmissionTime");
      } catch {
        throw new IngressError(401, "invalid_signature");
      }
      if (!isWithinTolerance(signed.transmissionTime, receivedAt, toleranceSec))
        throw new IngressError(401, "timestamp_out_of_tolerance");
    },
    normalize(input) {
      try {
        return gateway.normalize(input);
      } catch {
        throw new IngressError(422, "invalid_payload");
      }
    },
  };
  return { adapter, secretFor };
}

export async function loadPayPalIngress(db: Db, env: NodeJS.ProcessEnv) {
  const connections = await db
    .collection<Connection>("connections")
    .find(
      { provider: "paypal", status: "active" },
      {
        projection: { _id: 1, tenantId: 1, provider: 1, status: 1, signing: 1 },
      },
    )
    .toArray();
  return configurePayPal(connections, env);
}
