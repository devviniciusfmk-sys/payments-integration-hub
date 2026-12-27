import { AdyenGateway } from "../providers/adyen/index.ts";
import { type IngressAdapter, IngressError } from "./adapter.ts";

const gateway = new AdyenGateway();

export const adyenIngress: IngressAdapter = {
  provider: gateway.provider,
  acknowledgment: gateway.acknowledgment,

  verify({ body, secret }) {
    const result = gateway.verify(body, secret);
    if (result.ok === true) return;
    if (result.reason === "invalid_key")
      throw new IngressError(503, "retry_later");
    // Even a malformed envelope is unauthenticated. Never audit its body.
    throw new IngressError(401, "invalid_signature");
  },

  normalize(input) {
    try {
      return gateway.normalize(input);
    } catch {
      // Only the authenticated payload reaches the route's 422 audit path.
      throw new IngressError(422, "invalid_payload");
    }
  },
};
