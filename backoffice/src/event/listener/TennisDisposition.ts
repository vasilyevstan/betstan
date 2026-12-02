import { IAmqpConnection, ITennisResultDisposition, parseTennisResultDisposition, QueueNames } from "@betstan/common";
import { Event } from "../../model/Event";
import { TennisReceipt } from "../../model/TennisReceipt";

const exchange = QueueNames.TENNIS_RESULT_DISPOSITION;
const sender = "gamemaster_tennis_result_disposition";
const queue = "backoffice_tennis_result_disposition";

export async function projectDisposition(envelope: { sender?: unknown; data?: unknown } | null) {
  if (envelope?.sender !== sender) return false;
  let d: ITennisResultDisposition["data"];
  try { d = parseTennisResultDisposition(envelope.data); } catch { return false; }
  const match = { requestId: d.requestId, receivedAt: d.receivedAt, expectedRevision: d.expectedRevision };
  const filter = { eventId: d.eventId, sport: "TENNIS", tennisReceipts: { $elemMatch: { ...match, disposition: "PENDING" } } };
  if (!await Event.exists(filter)) return true;
  const decision = { disposition: d.disposition, decidedAt: d.decidedAt, ...(d.reason === undefined ? {} : { reason: d.reason }) };
  const history = await TennisReceipt.findOneAndUpdate({ _id: d.requestId, decision: { $exists: false } },
    { $set: { decision } }, { new: true }).lean() ?? await TennisReceipt.findById(d.requestId).lean();
  if (!history?.decision) throw new Error("Missing tennis receipt history");
  await Event.updateOne(filter,
    { $set: { "tennisReceipts.$.disposition": history.decision.disposition, "tennisReceipts.$.decidedAt": history.decision.decidedAt,
      ...(history.decision.reason === undefined ? {} : { "tennisReceipts.$.reason": history.decision.reason }) } });
  return true;
}

export async function listenForTennisDispositions(connection: IAmqpConnection) {
  const channel = await connection.createChannel();
  await channel.assertExchange(exchange, "fanout", { durable: true });
  await channel.assertQueue(queue, { durable: true });
  await channel.bindQueue(queue, exchange, "");
  await channel.prefetch(1);
  await channel.consume(queue, msg => {
    if (!msg) return;
    let envelope;
    try { envelope = JSON.parse(msg.content.toString()); }
    catch { channel.nack(msg, false, false); return; }
    void projectDisposition(envelope).then(ok => ok ? channel.ack(msg) : channel.nack(msg, false, false),
      () => channel.nack(msg, false, true));
  });
}
