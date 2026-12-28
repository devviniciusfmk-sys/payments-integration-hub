import { chaosRefusal } from "../config.ts";
import { createReceiver } from "./receiver.ts";
import { receiverScriptFromEnv } from "./receiver-script.ts";

const secret = process.env.FAKE_RECEIVER_SECRET;
if (!secret) throw new Error("FAKE_RECEIVER_SECRET is required");
const { server } = createReceiver(
  secret,
  receiverScriptFromEnv(process.env.FAKE_RECEIVER_SCRIPT),
  {
    exportReceipts:
      process.env.CHAOS_RECEIPT_EXPORT === "1" && !chaosRefusal(process.env),
  },
);
server.listen(8080, "0.0.0.0");
