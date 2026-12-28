import { spawnSync } from "node:child_process";

// This suite writes fixtures and drops only its own randomly named database.
const uri = process.env.GRAPHQL_TEST_MONGO_URI ?? "";
if (
  !/^mongodb:\/\/127\.0\.0\.1:\d{1,5}\/\?replicaSet=rs0&directConnection=true$/.test(
    uri,
  )
) {
  console.error(
    "GRAPHQL_TEST_MONGO_URI must target a disposable rs0 on 127.0.0.1 with directConnection=true",
  );
  process.exit(1);
}
const result = spawnSync(
  process.execPath,
  [
    "node_modules/vitest/vitest.mjs",
    "run",
    "tests/graphql-mongo.test.ts",
    "tests/graphql-operations-mongo.test.ts",
  ],
  { stdio: "inherit" },
);
process.exitCode = result.status ?? 1;
