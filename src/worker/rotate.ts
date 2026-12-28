import type { Db } from "mongodb";
import type { Config } from "../config.ts";
import { decryptSecret, type Endpoint, encryptSecret } from "./secrets.ts";

export async function rotateKeys(
  db: Db,
  keys: Pick<Config, "encryptionKeys" | "encryptionActiveKey">,
) {
  const endpoints = db.collection<Endpoint>("endpoints");
  const outdated = {
    secrets: { $elemMatch: { keyVersion: { $ne: keys.encryptionActiveKey } } },
  };
  let changed = 0;
  for await (const endpoint of endpoints.find(outdated).batchSize(50)) {
    const secrets = endpoint.secrets.map((s) => {
      if (s.keyVersion === keys.encryptionActiveKey) return s;
      const raw = decryptSecret(keys, endpoint.tenantId, endpoint._id, s);
      try {
        return {
          ...encryptSecret(
            keys,
            endpoint.tenantId,
            endpoint._id,
            s.id,
            raw,
            s.createdAt,
          ),
          expiresAt: s.expiresAt,
        };
      } finally {
        raw.fill(0);
      }
    });
    const write = await endpoints.updateOne(
      {
        _id: endpoint._id,
        tenantId: endpoint.tenantId,
        version: endpoint.version,
        secrets: endpoint.secrets,
      },
      { $set: { secrets, updatedAt: new Date() }, $inc: { version: 1 } },
    );
    changed += write.modifiedCount;
  }
  return { changed, remaining: await endpoints.countDocuments(outdated) };
}
