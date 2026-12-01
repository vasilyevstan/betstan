// Fresh process per invocation. The only fault injection is at the actual
// listener's final ack, after the decision and its confirmed publication.
import amqp, { ConsumeMessage } from "amqplib";
import mongoose from "mongoose";
import PlaceBetListener from "../../event/listener/PlaceBetListener";
import { loopbackBinding } from "./tennisTransportConfig.fixture";

interface Start { uri: string; db: string; http: string; loseAck: boolean }
async function receive({ uri, db, http, loseAck }: Start) {
  const url = new URL(uri);
  loopbackBinding(url.host);
  if (url.protocol !== "amqp:" || url.search || url.hash || !url.password || url.username !== url.pathname.slice(1)
    || !/^\/tennis-proof-[a-f0-9-]+$/.test(url.pathname)
    || !db.startsWith("mongodb://127.0.0.1:") || new URL(http).hostname !== "127.0.0.1") throw new Error("Non-test endpoint");
  process.env.RISK_CENTRE_ENABLED = "true";
  process.env.SLIP_SERVICE_URL = process.env.EVENT_SERVICE_URL = http;
  await mongoose.connect(db);
  const connection = await amqp.connect(uri);
  let done!: () => void;
  const acked = new Promise<void>(resolve => { done = resolve; });
  class Receiver extends PlaceBetListener {
    ack(msg: ConsumeMessage) {
      if (!loseAck) super.ack(msg);
      process.send!({ slipId: this.parseMessage(msg).data.slipId, redelivered: msg.fields.redelivered }, () => {
        if (loseAck) process.exit(73); // deliberately leave Rabbit delivery unacknowledged
        done();
      });
    }
  }
  const listener = new Receiver(connection);
  try {
    await listener.init();
    listener.listen();
    await acked;
  } finally {
    await listener.close();
    await connection.close();
    await mongoose.disconnect();
  }
}
if (process.send && process.env.TENNIS_TRANSPORT_RECEIVER === "1") {
  process.once("message", (input: Start) => {
    receive(input).then(() => process.disconnect(), () => process.exit(1));
  });
}
