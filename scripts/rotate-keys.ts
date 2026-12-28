import { loadConfig } from "../src/config.ts";
import { createMongoClient } from "../src/db/client.ts";
import { rotateKeys } from "../src/worker/rotate.ts";

const cfg = loadConfig();
const client = createMongoClient(cfg.mongodbUri);
try {
  const { changed, remaining } = await rotateKeys(
    client.db(cfg.mongodbDb),
    cfg,
  );
  console.log(JSON.stringify({ changed, remaining }));
  if (remaining) process.exitCode = 1;
} catch {
  console.error("Key rotation incomplete");
  process.exitCode = 1;
} finally {
  await client.close();
}
