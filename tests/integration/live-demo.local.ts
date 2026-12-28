import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

// Run with node --test against a ready scripts/start-local.sh in this checkout.
test("two CLI runs print distinct, reusable queries on the launcher's GraphQL API", async () => {
  const { port, runDir } = JSON.parse(
    await readFile(".hub-demo-session.json", "utf8"),
  );
  const token = (
    await readFile(join(runDir, "fixtures/secrets/local-token"), "utf8")
  ).trim();
  const origin = `http://127.0.0.1:${port}/graphql`;
  async function round() {
    const { stdout } = await promisify(execFile)(
      "npm",
      ["run", "--silent", "demo"],
      { timeout: 30000 },
    );
    assert.ok(stdout.includes("The duplicate returned the original event ID."));
    const marker = `Run in GraphiQL at ${origin}:\n`;
    assert.ok(stdout.includes(marker));
    const delivery = stdout.match(
      /^Delivery DEAD: HTTP 422, webhook-id (msg_[a-f0-9]{24})\nReceiver fixed\. GraphQL retryDelivery accepted the same delivery\.\nDelivery SUCCEEDED: HTTP 204, webhook-id (msg_[a-f0-9]{24})$/m,
    );
    assert.ok(
      delivery,
      "Expected the failed delivery, manual retry and successful delivery in order",
    );
    assert.equal(delivery[1], delivery[2]);
    return { query: stdout.split(marker)[1].trim(), webhookId: delivery[1] };
  }
  async function execute(query: string) {
    const response = await fetch(origin, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ query }),
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.errors, undefined);
    return result.data;
  }

  const { query: firstQuery, webhookId: firstId } = await round();
  const first = await execute(firstQuery);
  const { query: secondQuery, webhookId: secondId } = await round();
  assert.notEqual(firstId, secondId);
  const second = await execute(secondQuery);
  assert.notEqual(first.capture.paymentRef, second.capture.paymentRef);
  assert.notEqual(
    first.refundBeforeCapture.paymentRef,
    second.refundBeforeCapture.paymentRef,
  );
  assert.notEqual(first.replayedEvent.id, second.replayedEvent.id);
  assert.deepEqual(await execute(firstQuery), first);
  for (const data of [first, second]) {
    assert.equal(data.capture.eventCount, 1);
    assert.equal(data.refundBeforeCapture.eventCount, 2);
    assert.equal(data.refundBeforeCapture.netMinor, "750");
  }
});
