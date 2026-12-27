import { spawn } from "node:child_process";
import { constants } from "node:os";
import { chaosRefusal } from "../src/config.ts";

const error = chaosRefusal(process.env);
const entry = process.argv[2];
if (
  error ||
  !entry ||
  !["src/db/migrate.ts", "src/main.ts", "src/worker/main.ts"].includes(entry)
) {
  console.error(error ?? "invalid chaos entry");
  process.exit(1);
}
const child = spawn(process.execPath, ["--experimental-strip-types", entry], {
  stdio: "inherit",
  env: process.env,
});
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    child.kill(signal);
  });
}
child.on("error", (cause) => {
  console.error(cause.message);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  process.exitCode = code ?? (signal ? 128 + constants.signals[signal] : 1);
});
