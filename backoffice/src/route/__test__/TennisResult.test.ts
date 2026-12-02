import http from "supertest";
import { APublisher, EventStatus, messengerWrapper } from "@betstan/common";
import { ConsumeMessage } from "amqplib";
import { app } from "../../app";
import { Event } from "../../model/Event";
import { TennisReceipt } from "../../model/TennisReceipt";
import { listenForTennisDispositions, projectDisposition } from "../../event/listener/TennisDisposition";
import EventResultListener from "../../event/listener/EventResultListener";
import { BackofficePublicationService } from "../../service/BackofficePublicationService";

const command = { sport: "TENNIS", eventId: "court", requestId: "first", expectedRevision: 3,
  sets: [{ homeGames: 7, awayGames: 6, tiebreak: { homePoints: 7, awayPoints: 3 } }, { homeGames: 6, awayGames: 4 }] };
const post = (body: object) => http(app).post("/api/backoffice/result").send(body);
const fixture = () => Event.create({ eventId: "court", sport: "TENNIS", name: "One - Two",
  home: "One", away: "Two", time: new Date().toISOString() });

it("leaves the active receipt and its history pending on invalid shared dispositions", async () => {
  await fixture();
  const receipt = (await post(command).expect(202)).body.resultRequest;
  const { sport, requestId, eventId, expectedRevision, receivedAt } = receipt;
  const valid = { sport, requestId, eventId, expectedRevision, receivedAt, decidedAt: receivedAt, disposition: "ACCEPTED" };
  for (const invalid of [
    { ...valid, decidedAt: new Date(Date.parse(receivedAt) - 1).toISOString() },
    { ...valid, reason: "Accepted cannot carry a decline reason" },
    { ...valid, disposition: "REJECTED", reason: "x".repeat(241) },
  ]) {
    expect(await projectDisposition({ sender: "gamemaster_tennis_result_disposition", data: invalid })).toBe(false);
    expect((await http(app).get("/api/backoffice/result/court/first").expect(200)).body.resultRequest).toEqual(receipt);
    expect((await TennisReceipt.findById(requestId).lean())?.decision).toBeUndefined();
  }
  // Equality is valid; malformed deliveries must not consume the request.
  expect(await projectDisposition({ sender: "gamemaster_tennis_result_disposition", data: valid })).toBe(true);
  expect((await post(command).expect(200)).body.resultRequest.disposition).toBe("ACCEPTED");
});

it("keeps a stable public receipt through lost confirm, restart, exact replay and a nonpayable decision", async () => {
  await fixture();
  const publish = jest.mocked(APublisher.prototype.publishWithConfirm);
  publish.mockRejectedValueOnce(new Error("lost confirm"));
  const first = await post(command).expect(202);
  expect(first.headers["x-backoffice-access"]).toBe("public");
  const receipt = first.body.resultRequest;
  expect(receipt).toMatchObject({ ...command, disposition: "PENDING" });
  expect(await new BackofficePublicationService(messengerWrapper.connection).replayPending()).toBe(1);
  expect(publish.mock.calls[0]).toEqual(publish.mock.calls[1]);
  expect((await post(command).expect(202)).body.resultRequest).toEqual(receipt);
  await post({ ...command, expectedRevision: 4 }).expect(409);
  const data = { sport: "TENNIS", eventId: command.eventId, requestId: command.requestId, receivedAt: receipt.receivedAt,
    expectedRevision: 3, decidedAt: new Date().toISOString(), disposition: "ACCEPTED" };
  expect(await projectDisposition({ sender: "gamemaster_result_set", data })).toBe(false);
  const channel = { assertExchange: jest.fn(), assertQueue: jest.fn(), bindQueue: jest.fn(), prefetch: jest.fn(),
    consume: jest.fn(), ack: jest.fn(), nack: jest.fn() };
  await listenForTennisDispositions({ ...messengerWrapper.connection, createChannel: jest.fn().mockResolvedValue(channel) });
  expect(channel.bindQueue).toHaveBeenCalledWith("backoffice_tennis_result_disposition", "gamemaster:tennis:result:disposition", "");
  expect(channel.prefetch).toHaveBeenCalledWith(1);
  const ack = new Promise(resolve => channel.ack.mockImplementationOnce(resolve));
  channel.consume.mock.calls[0][1]({ content: Buffer.from(JSON.stringify({ sender: "gamemaster_tennis_result_disposition", data })) });
  await ack;
  await projectDisposition({ sender: "gamemaster_tennis_result_disposition", data: { ...data, disposition: "STALE" } });
  expect((await http(app).get("/api/backoffice/result/court/first").expect(200)).body.resultRequest).toMatchObject(data);
  expect(await Event.findOne({ eventId: "court" })).toMatchObject({ status: EventStatus.NO_RESULT });
  const listener = new EventResultListener(messengerWrapper.connection);
  await listener.onMessage({ sender: "gamemaster_result_set", data: { sport: "TENNIS", eventId: "court",
    occurredAt: data.decidedAt, terminal: { mode: "LIVE", closingSequence: 4 },
    home: "One", away: "Two", result: { sets: command.sets, source: "MANUAL", requestId: "first", openingGameWinner: "VOID_UNPROVED" } } },
  {} as ConsumeMessage);
  expect(await Event.findOne({ eventId: "court" })).toMatchObject({ status: EventStatus.RESULTED, tennisResult: { requestId: "first" } });
  expect((await post(command).expect(200)).body.resultRequest.disposition).toBe("ACCEPTED");
});

it("admits only one of competing commands and allows correction after a bound decline", async () => {
  await post(command).expect(404);
  await fixture();
  await post({ ...command, receivedAt: new Date().toISOString() }).expect(400);
  const results = await Promise.all([post(command), post({ ...command, requestId: "second" })]);
  expect(results.map(r => r.status).sort()).toEqual([202, 409]);
  const receipt = results.find(r => r.status === 202)!.body.resultRequest;
  await projectDisposition({ sender: "gamemaster_tennis_result_disposition", data: {
    sport: receipt.sport, eventId: receipt.eventId, receivedAt: receipt.receivedAt, expectedRevision: receipt.expectedRevision,
    requestId: receipt.requestId, disposition: "STALE", reason: "Changed revision", decidedAt: new Date().toISOString(),
  } });
  await post({ ...command, expectedRevision: 4, requestId: "correction" }).expect(202);
  expect((await post({ ...command, requestId: receipt.requestId }).expect(200)).body.resultRequest.disposition).toBe("STALE");
});
