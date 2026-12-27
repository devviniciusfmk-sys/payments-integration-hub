import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { parseEnv } from "node:util";

const key = randomBytes(32).toString("base64");
const stripeFixture = randomBytes(32).toString("hex");
const localEnv = ".env";
const existing = existsSync(localEnv)
  ? parseEnv(readFileSync(localEnv, "utf8")).CURSOR_HMAC_SECRET
  : undefined;
const cursorKey =
  existing && Buffer.byteLength(existing) >= 32
    ? existing
    : randomBytes(32).toString("base64");
if (cursorKey !== existing) {
  appendFileSync(localEnv, `\nCURSOR_HMAC_SECRET=${cursorKey}\n`, {
    mode: 0o600,
  });
  chmodSync(localEnv, 0o600);
}
const shellCursorKey = `'${cursorKey.replaceAll("'", "'\\''")}'`;
const token = randomBytes(32).toString("hex");
const hash = createHash("sha256").update(token).digest("hex");
mkdirSync("fixtures/secrets", { recursive: true });
writeFileSync(
  ".env.test.local",
  `ENCRYPTION_KEYS=v1:${key}\nENCRYPTION_ACTIVE_KEY=v1\nSTRIPE_FIXTURE_SECRET=${stripeFixture}\nCURSOR_HMAC_SECRET=${shellCursorKey}\n`,
  { mode: 0o600 },
);
chmodSync(".env.test.local", 0o600);
writeFileSync("fixtures/secrets/local-token", `${token}\n`, { mode: 0o600 });
chmodSync("fixtures/secrets/local-token", 0o600);
writeFileSync(
  "fixtures/auth.local.json",
  `${JSON.stringify({ [hash]: { tenantId: "demo-tenant", role: "operator" } }, null, 2)}\n`,
);
console.log(".env.test.local");
console.log("fixtures/secrets/local-token");
console.log("fixtures/auth.local.json");
