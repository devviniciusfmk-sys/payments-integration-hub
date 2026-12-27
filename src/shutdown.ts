// The first signal starts a single budget covering startup, drain, export and Mongo close.
export const shutdownBudgetMs = 30_000;

export function measurementShutdown(
  enabled: boolean,
  closeClient: () => Promise<void>,
) {
  let deadline: NodeJS.Timeout | undefined;
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= closeClient());
  return {
    start(ready: boolean) {
      if (!enabled || deadline) return;
      if (!ready) {
        console.error("Telemetry measurement interrupted before readiness");
        process.exitCode = 1;
      }
      deadline = setTimeout(() => {
        console.error(
          "Telemetry measurement incomplete: shutdown deadline exceeded",
        );
        void close().catch(() => {});
        process.exit(1);
      }, shutdownBudgetMs);
    },
    async finish() {
      try {
        await close();
      } finally {
        clearTimeout(deadline);
      }
    },
  };
}
