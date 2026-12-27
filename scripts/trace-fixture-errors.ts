import type { Server } from "node:http";

export class FixtureFailure extends Error {
  constructor(
    stage:
      | "target"
      | "DNS"
      | "configuration"
      | "operation"
      | "database"
      | "duplicate"
      | "port",
  ) {
    super(`Trace fixture refused: ${stage}`);
  }
}

export function fixtureDiagnostic(error: unknown) {
  return error instanceof FixtureFailure
    ? error.message
    : "Trace fixture startup failed";
}

export function listenFixture(server: Server, address: string) {
  return new Promise<void>((resolve, reject) => {
    const failed = () => {
      server.off("listening", opened);
      reject(new FixtureFailure("port"));
    };
    const opened = () => {
      server.off("error", failed);
      resolve();
    };
    server.once("error", failed);
    server.once("listening", opened);
    try {
      server.listen(8080, address);
    } catch {
      server.off("error", failed);
      failed();
    }
  });
}
