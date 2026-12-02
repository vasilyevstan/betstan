import { IAmqpConnection, ITennisResultDisposition, ITennisResultRequest, parseTennisResultDisposition,
  parseTennisResultRequest, QueueNames } from "@betstan/common";
import { model, Schema } from "mongoose";
import { isDeepStrictEqual } from "util";

export type RequestData = ITennisResultRequest["data"];
export type Decision = ITennisResultDisposition["data"];
export const TennisInbox = model("TennisRequest", new Schema({
  _id: { type: String, required: true },
  request: { type: Schema.Types.Mixed, required: true },
  decision: Schema.Types.Mixed,
  pending: { type: Boolean, required: true },
  retryAt: { type: Date, required: true },
}).index({ pending: 1, retryAt: 1 }));

export async function receiveTennisRequest(envelope: ITennisResultRequest) {
  if (envelope?.sender !== "backoffice_tennis_result_request") return false;
  let request;
  try { request = parseTennisResultRequest(envelope.data); } catch { return false; }
  const receipt = await TennisInbox.findOneAndUpdate({ _id: request.requestId }, {
    $setOnInsert: { request, pending: true, retryAt: new Date(0), __v: 0 },
  }, { upsert: true, new: true }).lean();
  return isDeepStrictEqual(receipt?.request, request);
}

export async function listenForTennisRequests(connection: IAmqpConnection) {
  const channel = await connection.createChannel();
  const exchange = QueueNames.TENNIS_RESULT_REQUEST, queue = "gamemaster_tennis_result_request";
  await channel.assertExchange(exchange, "fanout");
  await channel.assertQueue(queue, { durable: true });
  await channel.bindQueue(queue, exchange, "");
  await channel.prefetch(1);
  await channel.consume(queue, msg => {
    if (!msg) return;
    let envelope;
    try { envelope = JSON.parse(msg.content.toString()); } catch { channel.nack(msg, false, false); return; }
    void receiveTennisRequest(envelope).then(ok => ok ? channel.ack(msg) : channel.nack(msg, false, false),
      () => channel.nack(msg, false, true));
  });
}

export async function publishTennisDecision(connection: IAmqpConnection, data: Decision) {
  const envelope: ITennisResultDisposition = { sender: "gamemaster_tennis_result_disposition",
    timestamp: new Date().toISOString(), data: parseTennisResultDisposition(data) };
  const channel = await connection.createConfirmChannel();
  const exchange = QueueNames.TENNIS_RESULT_DISPOSITION;
  try {
    await channel.assertExchange(exchange, "fanout");
    await channel.assertQueue("backoffice_tennis_result_disposition", { durable: true });
    await channel.bindQueue("backoffice_tennis_result_disposition", exchange, "");
    const body = Buffer.from(JSON.stringify(envelope));
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Disposition confirm timed out")), 5000);
      channel.publish(exchange, "", body, { persistent: true }, err => {
        clearTimeout(timeout); err ? reject(err) : resolve();
      });
    });
  } finally { await channel.close(); }
}
