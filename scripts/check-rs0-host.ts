import { MongoClient } from "mongodb";

const uri = process.env.MONGODB_URI ?? "mongodb://rs0:27017/hub?replicaSet=rs0";
const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
await client.connect();
try {
  const hello = await client.db().command({ hello: 1 });
  const name = typeof hello.setName === "string" ? hello.setName : "";
  const primary = hello.isWritablePrimary === true;
  if (name !== "rs0" || !primary) {
    console.error(`${name} ${String(primary)}`);
    process.exit(1);
  }
  console.log("rs0 true");
} finally {
  await client.close();
}
