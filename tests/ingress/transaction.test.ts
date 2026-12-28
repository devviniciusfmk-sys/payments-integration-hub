import { MongoServerError } from "mongodb";
import { afterEach, expect, test, vi } from "vitest";
import {
  runIngressTransaction,
  withinIngressDeadline,
} from "../../src/ingress/transaction.ts";

function transaction() {
  return {
    startTransaction: vi.fn(),
    commitTransaction: vi.fn(async () => {}),
    abortTransaction: vi.fn(async () => {}),
    inTransaction: () => true,
  };
}
function labeled(label: string) {
  const error = new MongoServerError({ message: "test" });
  error.addErrorLabel(label);
  return error;
}

afterEach(() => {
  vi.useRealTimers();
});

test("a stalled projection times out and cannot initiate a late commit", async () => {
  vi.useFakeTimers();
  const session = transaction();
  const held = Promise.withResolvers<void>();
  const result = withinIngressDeadline((remaining) =>
    runIngressTransaction(session, remaining, () => held.promise),
  );
  const refused = expect(result).rejects.toMatchObject({
    status: 503,
    message: "retry_later",
  });
  await vi.advanceTimersByTimeAsync(15000);
  await refused;
  held.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(session.abortTransaction).toHaveBeenCalledTimes(1);
  expect(session.commitTransaction).not.toHaveBeenCalled();
});

test("an unconfirmed commit hits the same deadline without a second write", async () => {
  vi.useFakeTimers();
  const session = transaction();
  const held = Promise.withResolvers<void>();
  const write = vi.fn(async () => 1);
  session.commitTransaction.mockImplementation(() => held.promise);
  const result = withinIngressDeadline((remaining) =>
    runIngressTransaction(session, remaining, write),
  );
  const refused = expect(result).rejects.toMatchObject({ status: 503 });
  await vi.advanceTimersByTimeAsync(15000);
  await refused;
  held.reject(labeled("UnknownTransactionCommitResult"));
  await vi.advanceTimersByTimeAsync(0);
  expect(session.commitTransaction).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledTimes(1);
});

test("transient failure restarts the batch, uncertain commit retries only commit", async () => {
  const session = transaction();
  const write = vi
    .fn(async () => 1)
    .mockRejectedValueOnce(labeled("TransientTransactionError"));
  session.commitTransaction.mockRejectedValueOnce(
    labeled("UnknownTransactionCommitResult"),
  );
  await expect(
    withinIngressDeadline((remaining) =>
      runIngressTransaction(session, remaining, write),
    ),
  ).resolves.toBe(1);
  expect(session.startTransaction).toHaveBeenCalledTimes(2);
  expect(session.abortTransaction).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledTimes(2);
  expect(session.commitTransaction).toHaveBeenCalledTimes(2);
});
