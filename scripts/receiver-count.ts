import { arrivalDelta } from "../src/simulators/receiver-count.ts";

async function main() {
  const [action, ...args] = process.argv.slice(2);
  if (action === "snapshot" && args.length === 0) {
    const response = await fetch(
      "http://127.0.0.1:8080/internal/arrival-count",
      {
        signal: AbortSignal.timeout(2000),
        redirect: "error",
      },
    );
    if (response.status !== 200) throw new Error();
    const snapshot = await response.text();
    if (arrivalDelta(snapshot, snapshot) !== 0) throw new Error();
    console.log(snapshot);
    return;
  }
  if (action !== "delta" || args.length !== 2) throw new Error();
  const count = arrivalDelta(args[0], args[1]);
  if (count === undefined) {
    process.exitCode = 2;
    return;
  }
  console.log(count);
}
main().catch(() => {
  console.error("Receiver evidence unavailable");
  process.exitCode = 1;
});
