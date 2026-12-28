import { createMongoClient } from "../src/db/client.ts";
import { reprojectAllPayments } from "../src/db/payments.ts";

const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB ?? "hub";

if (!uri) {
  console.error("MONGODB_URI is missing");
  process.exit(1);
}

const client = createMongoClient(uri);
await client.connect();
try {
  const result = await reprojectAllPayments(client.db(dbName), client);
  console.log(`reprojected=${result.reprojected}`);
} finally {
  await client.close();
}
