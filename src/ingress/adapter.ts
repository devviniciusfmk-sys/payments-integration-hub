import type { IncomingHttpHeaders } from "node:http";
import type {
  GatewayNotification,
  PaymentGateway,
} from "../gateways/gateway.ts";

export type SignedNotification = GatewayNotification & {
  headers: IncomingHttpHeaders;
  toleranceSec: number;
  secret: string;
};

export interface IngressAdapter extends PaymentGateway {
  verify(input: SignedNotification): void | Promise<void>;
  acknowledgment?: string;
}

export class IngressError extends Error {
  readonly status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}
