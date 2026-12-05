import { createTennisPricingModel, ITennisResultRequest, messengerWrapper, QueueNames } from "@betstan/common";
import { Event } from "../../model/Event";
import { EventArchive } from "../../model/EventArchive";
import { listenForTennisRequests, receiveTennisRequest, TennisInbox } from "../../service/TennisRequests";
import Live from "../../event/publisher/LiveEventUpdatePublisher";
import Result from "../../event/publisher/ResultSetPublisher";
import { GamemasterWorker } from "../GamemasterWorker";

const eventId = "court";
const start = new Date(Date.now() - 3_600_000);
const clock = { now: () => start, setTimeout: jest.fn(), clearTimeout: jest.fn() };
const worker = () => new GamemasterWorker({ clock, liveKickoffsEnabled: () => true });
const envelope = (requestId: string, expectedRevision = 0): ITennisResultRequest => ({
  sender: "backoffice_tennis_result_request", data: { sport: "TENNIS", eventId, expectedRevision, requestId,
    receivedAt: start.toISOString(), sets: [{ homeGames: 6, awayGames: 0 }, { homeGames: 6, awayGames: 4 }] } });
const fixture = (time = start) => Event.create({ eventId, home: "One", away: "Two", time, sport: "TENNIS",
  tennisModel: createTennisPricingModel(eventId), liveSeed: "ab".repeat(32) });
const publish = jest.fn();
beforeAll(() => {
  jest.spyOn(Live.prototype, "publishWithConfirm").mockResolvedValue();
  jest.spyOn(Result.prototype, "publishWithConfirm").mockResolvedValue();
  Object.defineProperty(messengerWrapper, "connection", { configurable: true, value: {
    createConfirmChannel: async () => ({ assertExchange: jest.fn(), bindQueue: jest.fn(), assertQueue: jest.fn(), close: jest.fn(), publish }),
  } });
});
beforeEach(() => {
  publish.mockImplementation((_e, _k, _b, _o, confirm) => confirm(null));
});

it("binds the request listener to the exact durable route and acks only after durable receipt", async () => {
  const channel = { assertExchange: jest.fn(), assertQueue: jest.fn(), bindQueue: jest.fn(), prefetch: jest.fn(),
    consume: jest.fn(), ack: jest.fn(), nack: jest.fn() };
  await listenForTennisRequests({ ...messengerWrapper.connection, createChannel: jest.fn().mockResolvedValue(channel) });
  expect(channel.bindQueue).toHaveBeenCalledWith("gamemaster_tennis_result_request", QueueNames.TENNIS_RESULT_REQUEST, "");
  expect(channel.prefetch).toHaveBeenCalledWith(1);
  const receive = channel.consume.mock.calls[0][1];
  const msg = { content: Buffer.from(JSON.stringify(envelope("delivery"))) };
  const ack = new Promise(resolve => channel.ack.mockImplementationOnce(resolve));
  receive(msg); await ack;
  expect(await TennisInbox.findById("delivery").lean()).toMatchObject({ pending: true });
  const nack = new Promise(resolve => channel.nack.mockImplementationOnce(resolve));
  receive({ content: Buffer.from("{}") }); await nack;
  expect(channel.nack).toHaveBeenCalledWith(expect.anything(), false, false);
});

it("uses the confirmed window; a lost close confirm replays exact IDs before one final and durable disposition", async () => {
  await fixture();
  await worker().checkEventsOnce();
  const live = jest.mocked(Live.prototype.publishWithConfirm);
  const opening = live.mock.calls.at(-1)![0].data;
  expect(opening.sequence).toBe(1);
  const request = envelope("manual", 1);
  expect(await receiveTennisRequest(request)).toBe(true);
  live.mockRejectedValueOnce(new Error("lost close confirm"));
  publish.mockImplementationOnce((_e, _k, _b, _o, confirm) => confirm(new Error("lost disposition confirm")));
  await worker().checkEventsOnce();
  // Restart from both the Gamecenter intent and the separate receipt outbox.
  await TennisInbox.updateMany({ pending: true }, { $set: { retryAt: new Date(0) } });
  await worker().checkEventsOnce();
  await TennisInbox.updateMany({ pending: true }, { $set: { retryAt: new Date(0) } });
  await worker().checkEventsOnce();
  const closes = live.mock.calls.slice(2).map(([m]) => m.data);
  expect(closes).toHaveLength(2);
  expect(closes[0]).toEqual(closes[1]);
  expect(closes[1]).toMatchObject({ phase: "FULL_TIME", markets: [], sequence: 2 });
  expect(closes[1].settlements.map(s => s.marketId).sort()).toEqual(opening.markets.map(m => m.marketId).sort());
  expect(closes[1].settlements).toEqual(expect.arrayContaining([
    expect.objectContaining({ settlementReason: "TENNIS_MANUAL_UNPROVED", marketType: "TENNIS_NEXT_OUT" }),
    expect.objectContaining({ settlementReason: "TENNIS_DECIDED", winningSelection: expect.stringMatching(/:HOME$/) }),
  ]));
  expect(Result.prototype.publishWithConfirm).toHaveBeenCalledTimes(1);
  expect(await EventArchive.findOne({ eventId })).toMatchObject({ tennisResult: { source: "MANUAL", requestId: "manual" } });
  expect(publish.mock.calls.map(call => call[0])).toEqual(Array(2).fill("gamemaster:tennis:result:disposition"));
  expect(JSON.parse(publish.mock.calls[0][2]).data).toEqual(JSON.parse(publish.mock.calls[1][2]).data);
  expect(await TennisInbox.findById("manual")).toMatchObject({ pending: false, decision: { disposition: "ACCEPTED" } });
  expect(await receiveTennisRequest(request)).toBe(true);
  expect(await receiveTennisRequest(envelope("manual", 99))).toBe(false);
  await worker().checkEventsOnce();
  expect(Result.prototype.publishWithConfirm).toHaveBeenCalledTimes(1);
});

it("does not publish or clear an outbox decision that predates the immutable receipt", async () => {
  const command = envelope("invalid-outbox");
  await receiveTennisRequest(command);
  const { sets, ...identity } = command.data;
  await TennisInbox.updateOne({ _id: identity.requestId }, { $set: { decision: {
    ...identity, disposition: "ACCEPTED", decidedAt: new Date(Date.parse(identity.receivedAt) - 1).toISOString(),
  } } });
  await worker().checkEventsOnce();
  expect(publish).not.toHaveBeenCalled();
  expect((await TennisInbox.findById(identity.requestId).lean())?.pending).toBe(true);
});

it("does not grant authority before start, under hold, or under a foreign lease", async () => {
  await fixture(new Date(Date.now() + 3_600_000));
  await receiveTennisRequest(envelope("early"));
  await Event.updateOne({ eventId }, { $set: { cashBackHold: { requestFingerprint: "hold" } } });
  await worker().checkEventsOnce();
  expect((await TennisInbox.findById("early"))?.decision).toBeUndefined();
  await Event.updateOne({ eventId }, { $unset: { cashBackHold: 1 }, $set: { processingLease: {
    token: "foreign", acquiredAt: start, expiresAt: new Date(Date.now() + 60_000),
  } } });
  const retry = () => TennisInbox.updateMany({}, { $set: { retryAt: new Date(0) } });
  await retry(); await worker().checkEventsOnce();
  expect((await TennisInbox.findById("early"))?.decision).toBeUndefined();
  await Event.updateOne({ eventId }, { $unset: { processingLease: 1 } });
  await retry(); await worker().checkEventsOnce();
  expect(await TennisInbox.findById("early")).toMatchObject({ decision: { disposition: "REJECTED" } });
  expect(Result.prototype.publishWithConfirm).not.toHaveBeenCalled();
});

it("returns STALE against the confirmed public sequence without closing the fixture", async () => {
  await fixture();
  await worker().checkEventsOnce();
  const stale = envelope("outdated", 0);
  await receiveTennisRequest(stale);
  await worker().checkEventsOnce();
  expect(await TennisInbox.findById("outdated")).toMatchObject({ pending: false, decision: { disposition: "STALE", expectedRevision: 0 } });
  expect((await Event.findOne({ eventId }))?.tennisResult).toBeUndefined();
  expect(Result.prototype.publishWithConfirm).not.toHaveBeenCalled();
});

it("an ahead-of-Mongo process clock cannot authorize a future start", async () => {
  const future = new Date(Date.now() + 3_600_000);
  await fixture(future);
  const request = envelope("fast-clock");
  request.data.receivedAt = future.toISOString();
  await receiveTennisRequest(request);
  const ahead = new GamemasterWorker({ clock: { ...clock, now: () => future }, liveKickoffsEnabled: () => false });
  await ahead.checkEventsOnce();
  expect((await TennisInbox.findById("fast-clock").lean())?.decision).toBeUndefined();
  expect(Result.prototype.publishWithConfirm).not.toHaveBeenCalled();
});

it("closes only remaining market occurrences after a confirmed point; never settles the point twice", async () => {
  await fixture();
  await worker().checkEventsOnce();
  const pointTime = new Date(+start + 15_000);
  const next = new GamemasterWorker({ clock: { ...clock, now: () => pointTime } });
  await next.checkEventsOnce();
  const live = jest.mocked(Live.prototype.publishWithConfirm);
  const snapshots = live.mock.calls.map(([m]) => m.data);
  const point = snapshots.at(-1)!;
  expect(point.sequence).toBe(2);
  expect(point.settlements.length).toBeGreaterThan(0);
  const command = envelope("after-point", point.sequence);
  command.data.receivedAt = pointTime.toISOString();
  await receiveTennisRequest(command);
  await next.checkEventsOnce();
  const close = live.mock.calls.at(-1)![0].data;
  const decided = point.settlements.map(s => s.marketId);
  expect(close.settlements.map(s => s.marketId).sort()).toEqual(
    snapshots[1].markets.map(m => m.marketId).filter(id => !decided.includes(id)).sort());
  expect(close).toMatchObject({ sequence: 3, phase: "FULL_TIME", markets: [] });
});

it("result-only acceptance never consults an unbroadcast opening winner", async () => {
  await fixture();
  await Event.updateOne({ eventId }, { $set: { liveEnabled: false, tennisCursor: {
    next: "FINAL", state: { openingGameWinner: "AWAY", matchWinner: "AWAY" }, outstanding: [],
  } } });
  const manual = envelope("dark");
  manual.data.sets[0].awayGames = 4;
  await receiveTennisRequest(manual);
  await worker().checkEventsOnce();
  expect(await EventArchive.findOne({ eventId })).toMatchObject({ tennisResult: {
    requestId: "dark", source: "MANUAL", openingGameWinner: "VOID_UNPROVED",
  } });
  expect(Result.prototype.publishWithConfirm).toHaveBeenCalledWith({ data: expect.objectContaining({ terminal: { mode: "RESULT_ONLY" } }) });
  expect(Live.prototype.publishWithConfirm).not.toHaveBeenCalled();
});

it("competing valid requests at revision zero yield only one manual final", async () => {
  await fixture();
  await receiveTennisRequest(envelope("one"));
  await receiveTennisRequest(envelope("two"));
  await Promise.all([worker().checkEventsOnce(), worker().checkEventsOnce()]);
  await TennisInbox.updateMany({ pending: true }, { $set: { retryAt: new Date(0) } });
  await worker().checkEventsOnce();
  const decisions = await TennisInbox.find().lean();
  expect(decisions).toHaveLength(2);
  expect(decisions.filter(d => d.decision?.disposition === "ACCEPTED")).toHaveLength(1);
  expect(decisions.filter(d => d.decision?.disposition === "REJECTED")).toHaveLength(1);
  expect(decisions.every(d => !d.pending)).toBe(true);
  expect(Result.prototype.publishWithConfirm).toHaveBeenCalledTimes(1);
  expect(Live.prototype.publishWithConfirm).not.toHaveBeenCalled();
});
