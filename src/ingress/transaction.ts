import { randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { type ClientSession, MongoError } from "mongodb";
import { IngressError } from "./adapter.ts";

type Remaining = () => number;
type Transaction = Pick<
  ClientSession,
  | "startTransaction"
  | "commitTransaction"
  | "abortTransaction"
  | "inTransaction"
>;

// One monotonic budget covers the entire batch, including duplicate lookups,
// projection conflicts and ambiguous commits. MongoDB 8 ignores timeoutMS
// on withTransaction. A command already sent may still settle after a 503.
export async function withinIngressDeadline<T>(
  work: (remaining: Remaining) => Promise<T>,
  budgetMs = 15_000,
): Promise<T> {
  const end = performance.now() + budgetMs;
  const expired = new IngressError(503, "retry_later");
  const timeout = Promise.withResolvers<never>();
  let elapsed = false;
  const timer = setTimeout(() => {
    elapsed = true;
    timeout.reject(expired);
  }, budgetMs);
  function remaining() {
    const left = Math.ceil(end - performance.now());
    if (elapsed || left <= 0) throw expired;
    return left;
  }
  try {
    // Work owns cleanup until any in-flight driver call settles. Never abort
    // from the timer in parallel with a command on the same session.
    const result = await Promise.race([work(remaining), timeout.promise]);
    remaining();
    return result;
  } finally {
    clearTimeout(timer);
  }
}

export async function runIngressTransaction<T>(
  session: Transaction,
  remaining: Remaining,
  write: () => Promise<T>,
): Promise<T> {
  while (true) {
    session.startTransaction({
      readConcern: { level: "snapshot" },
      writeConcern: { w: "majority" },
      maxCommitTimeMS: remaining(),
    });
    try {
      const result = await write();
      while (true) {
        remaining();
        try {
          await session.commitTransaction();
          return result;
        } catch (error) {
          // Retry only the commit when the outcome is ambiguous.
          if (
            !(error instanceof MongoError) ||
            !error.hasErrorLabel("UnknownTransactionCommitResult") ||
            error.code === 50
          )
            throw error;
          await delay(Math.min(remaining(), randomInt(10, 101)));
        }
      }
    } catch (error) {
      if (session.inTransaction()) await session.abortTransaction();
      remaining();
      if (
        !(error instanceof MongoError) ||
        error.hasErrorLabel("UnknownTransactionCommitResult") ||
        !error.hasErrorLabel("TransientTransactionError")
      )
        throw error;
      await delay(Math.min(remaining(), randomInt(10, 101)));
    }
  }
}
