import { createReceiver } from "./receiver.ts";

import { receiverScriptFromEnv } from "./receiver-script.ts";

const secret = process.env.FAKE_RECEIVER_SECRET;
if (!secret) throw new Error("FAKE_RECEIVER_SECRET is required");
const { server } = createReceiver(
  secret,
  receiverScriptFromEnv(process.env.FAKE_RECEIVER_SCRIPT),
);
server.listen(8080, "0.0.0.0");
