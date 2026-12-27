import type { ClientSession } from "mongodb";

export type PaymentKey = {
  tenantId: string;
  provider: string;
  paymentRef: string;
};
export interface PaymentProjector {
  projectPayment(session: ClientSession, key: PaymentKey): Promise<void>;
}
export const noopProjector: PaymentProjector = { async projectPayment() {} };
