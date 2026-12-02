// Multi-service proof: run explicitly with all three service installs. Only
// transport is substituted; both source handlers and all CAS writes use Mongo.
import { createHash } from "crypto";
import mongoose from "mongoose";
import {
  BetKind, BettingStatus, CashBackSourceRequest, CashBackSourceReply, EventPhase, EventSport,
  LiveMarketStatus, marketSelectionKey, messengerWrapper, ModerationStatus, parseTennisMarketBet,
  SportSlipRow, TennisLiveMarketType, TennisProductType, tennisLiveMarketId, createTennisPricingModel, priceTennisCombination,
} from "@betstan/common";
import { CashBackCoordinator } from "../service/CashBackCoordinator";
import { CashBackOperation } from "../model/CashBackOperation";
import { Bet, BetArchive } from "../model/Bet";
import { applyModerationResult, processFinalScore, upsertPlaceBet } from "../service/resulting";
import { registerTennisFixture } from "../service/tennisAuthority";
import SettleSlipPublisher from "../event/publisher/SettleSlipPublisher";
import SettleSlipRowPublisher from "../event/publisher/SettleSlipRowPublisher";
import { createModerationEvent, createPlaceBetEvent, createPreMatchRow } from "./resultingTestUtils";

type Request = CashBackSourceRequest<EventSport>;
type Handler = (r: Request) => Promise<CashBackSourceReply<EventSport>>;
const backoffice: Handler = require("../../../backoffice/src/service/CashBackSourceService").handleCashBackSourceRequest;
const gamemaster: Handler = require("../../../gamemaster/src/service/CashBackSourceService").handleCashBackSourceRequest;
const bo = require("../../../backoffice/src/model/Event").Event;
const gm = require("../../../gamemaster/src/model/Event").Event;
const starters = require("../../../backoffice/src/service/TennisMarketStarters").tennisMarketStarters;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
beforeAll(async () => {
  const { host, port } = mongoose.connection;
  if (host !== "127.0.0.1" || !port) throw new Error("Requires isolated MongoMemoryServer");
  await Promise.all([bo.db.openUri(`mongodb://${host}:${port}/bo`), gm.db.openUri(`mongodb://${host}:${port}/gm`)]);
});
beforeEach(async () => { await Promise.all([bo.deleteMany({}), gm.deleteMany({})]); });
afterAll(async () => { await Promise.all([bo.db.close(), gm.db.close()]); });

type Ticket = "mixed" | "native" | "builder" | "model" | "operator" | "live";
async function fixture(ticket: Ticket) {
  const eventId = "tennis-it", live = ticket === "live", time = new Date(Date.now() + (live ? -60000 : 60000)).toISOString();
  const now = new Date().toISOString(), until = new Date(Date.parse(now) + 30000).toISOString();
  const model = createTennisPricingModel(eventId);
  const base = { eventId, sport: "TENNIS" as const, home: "A", away: "B", time, name: "A vs B", tennisModel: model };
  const betKind = live ? BetKind.LIVE : BetKind.PRE_MATCH;
  const row = { eventId, eventTime: time, id: "original", eventName: base.name, timestamp: now,
    oddsName: "Original pick", productName: "Tennis", sport: "TENNIS" as const, home: "A", away: "B" };
  const productType = TennisProductType.MATCH_WINNER, productId = hash(`tennis-product:${eventId}:${productType}`).slice(0, 32);
  const oddsId = `${productId}_HOME`, rule = { kind: "MATCH_WINNER" as const, player: "HOME" as const };
  const standard = { origin: "STANDARD" as const, marketId: productId, outcomeKey: oddsId, rulesRevision: 1, quoteRevision: 1,
    templateId: productId, templateVersion: 1, marketName: "winner", label: "A", terms: "Best of three sets", rule,
    settlementMode: "FINAL_SCORE" as const, pricingMethod: "SCORE_MODEL" as const };
  const target = { kind: "POINT" as const, set: 1, game: 1, point: 1 }, marketType = TennisLiveMarketType.NEXT_POINT_WINNER;
  const marketId = tennisLiveMarketId(eventId, marketType, target), selectionId = `${marketId}:1:HOME`;
  const market = { marketType, marketId, target, targetLabel: "First point", marketVersion: 1, quoteVersion: 3,
    quoteValidUntil: until, status: LiveMarketStatus.OPEN, selections: [{ selectionId, odds: 3 }] };
  const snapshot = { sport: "TENNIS", eventId, phase: "TENNIS_PLAY", kickoffAt: time, sequence: 3,
    bettingStatus: BettingStatus.OPEN, markets: [market], settlements: [] };
  await gm.create({ ...base, phase: live ? snapshot.phase : EventPhase.PRE_MATCH, ...(live ? {
    liveSequence: 3, liveConfirmedReplayCursor: 3, cashBackAuthoritySnapshot: snapshot, tennisTape: "private-future",
  } : {}) });
  let placed: SportSlipRow;
  if (ticket === "native" || ticket === "mixed" || live) {
    await bo.create(base);
    placed = live ? { ...row, betKind: BetKind.LIVE, marketType, marketId, target, targetLabel: market.targetLabel,
      quoteValidUntil: until, marketVersion: 1, quoteVersion: 3, selectionId, outcomeKey: "HOME", productId: marketId,
      oddsId: `${marketId}:${selectionId}`, oddsValue: 2 } : { ...row, betKind: BetKind.PRE_MATCH, productType, outcomeKey: "HOME",
        productId, oddsId, oddsValue: priceTennisCombination(model, [rule]) };
  } else {
    const manual = ticket === "operator";
    const definition = starters.find((s: { id: string }) => s.id === (manual ? "tennis-manual" : "tennis-total-sets")).definition;
    const template = { definition, id: "template", version: 1, publishedAt: now };
    const pricing = manual ? { method: "OPERATOR", odds: { HOME: 4, AWAY: 2 } } : { method: "SCORE_MODEL" };
    const configuration = { sport: "TENNIS", schemaVersion: 2, marketId: "custom", eventId, revision: 2, rulesRevision: 1,
      template, parameters: {}, availability: "OPEN", pricing, configuredAt: now };
    await bo.create({ ...base, customMarkets: [{ ...configuration, configuration, creationFingerprint: "fixture",
      status: "PUBLISHED", publishedConfiguration: configuration }] });
    const custom = { origin: "TEMPLATE", marketId: "custom", outcomeKey: manual ? "HOME" : "over", rulesRevision: 1, quoteRevision: 1,
      templateId: template.id, templateVersion: 1, marketName: definition.name, label: "original", terms: definition.terms,
      settlementMode: definition.settlementMode, pricingMethod: pricing.method, ...(manual ? {} : { rule: { kind: "TOTAL_SETS", sets: 3 } }) };
    const preview = manual ? { method: "OPERATOR", odds: pricing.odds } : { method: "SCORE_MODEL", modelId: model.id, odds: {
      over: priceTennisCombination(model, [{ kind: "TOTAL_SETS", sets: 3 }]),
      under: priceTennisCombination(model, [{ kind: "TOTAL_SETS", sets: 2 }]),
    } };
    await bo.collection.updateOne({ eventId }, { $set: { "customMarkets.0.publishedMarket": {
      kind: "MARKET_AVAILABLE", schemaVersion: 2, sport: "TENNIS", eventId, marketId: "custom", revision: 2,
      occurredAt: now, configuration, preview, ...(manual ? {} : { model }),
    } } });
    const rules = ticket === "builder" ? [rule, { kind: "TOTAL_SETS" as const, sets: 3 as const }] : [{ kind: "TOTAL_SETS" as const, sets: 3 as const }];
    const marketBet = parseTennisMarketBet({ schemaVersion: 2, sport: "TENNIS", eventId, quoteId: "placed-quote", kind: ticket === "builder" ? "BUILDER" : "SINGLE",
      selections: ticket === "builder" ? [custom, standard] : [custom], issuedAt: now, expiresAt: until, ...(manual ? {} : { modelId: model.id }),
      odds: manual ? 2 : priceTennisCombination(model, rules) });
    placed = { ...row, betKind: BetKind.PRE_MATCH, marketBet, oddsValue: marketBet.odds,
      productId: ticket === "builder" ? `${eventId}-builder` : "custom", oddsId: hash(JSON.stringify(marketBet.selections.map(marketSelectionKey))).slice(0, 32) };
  }
  // Receipt-writing/listener recovery is a separate slice. Seed its BSON
  // contract, not a mock source reply: both SNAPSHOT and RESERVE reread it.
  await bo.collection.updateOne({ eventId }, { $set: { tennisModelPublication: {
    kind: "MODEL_RETAINED", schemaVersion: 2, sport: "TENNIS", eventId, occurredAt: now, model,
    standardSelections: [{ ...standard, odds: priceTennisCombination(model, [rule]) }],
  } } });
  const event = createPlaceBetEvent({ slipId: "slip", userId: "owner", wager: 100, betKind });
  const publishers = { settleSlipPublisher: new SettleSlipPublisher(messengerWrapper.connection),
    settleSlipRowPublisher: new SettleSlipRowPublisher(messengerWrapper.connection) };
  const rows: SportSlipRow[] = [placed];
  if (ticket === "mixed") {
    const football = { eventId: "legacy", name: "F vs G", home: "F", away: "G", time, phase: EventPhase.PRE_MATCH };
    await Promise.all([bo.create(football), gm.create(football)]);
    rows.push(createPreMatchRow({ eventId: football.eventId, oddsValue: 2 }));
  }
  await upsertPlaceBet({ data: { ...event.data, rows } }, publishers);
  await applyModerationResult(createModerationEvent("slip", ModerationStatus.APPROVED), publishers);
  const requests: Request[] = [];
  const make = () => new CashBackCoordinator(messengerWrapper.connection, {
    source: { initConfirmChannel: async () => {}, publishWithConfirm: async ({ data }) => { requests.push(data); } },
    outcome: { initConfirmChannel: async () => {}, publishWithConfirm: async () => {} },
  });
  let coordinator = make();
  await coordinator.init();
  const relay = (r: Request) => (r.participant.owner === "BACKOFFICE" ? backoffice : gamemaster)(r);
  const pump = async (probe?: (reply: CashBackSourceReply<EventSport>, receiver: CashBackCoordinator) => Promise<void>) => {
    for (let i = 0; requests.length; i++) {
      if (i > 30) throw new Error("Non-convergent protocol");
      const reply = await relay(requests.shift()!);
      if (probe) await probe(reply, coordinator);
      await coordinator.receiveSourceReply(reply);
    }
  };
  const operation = (id: string) => ({ operationId: id, clientOperationId: id, fingerprint: id, userId: "owner", slipId: "slip", betKind });
  const quote = async (id: string, full = false, probe?: Parameters<typeof pump>[0]) => {
    await coordinator.receiveRequest({ action: "QUOTE", operation: operation(id), requestedAt: new Date().toISOString(),
      portion: full ? { mode: "FULL" } : { mode: "PARTIAL", stakeMinor: 4000 } });
    await pump(probe);
    return (await CashBackOperation.findOne({ operationId: id }))!;
  };
  const confirm = async (id: string, quoteId: string) => coordinator.receiveRequest({
    action: "CONFIRM", operation: operation(id), quoteId, requestedAt: new Date().toISOString(),
  });
  return { quote, confirm, pump, relay, requests, restart: async () => { coordinator = make(); await coordinator.runOnce(); },
    eventId, time, publishers, model };
}

it.each<Ticket>(["mixed", "native", "model", "operator", "builder", "live"])("closes partial then remaining %s principal with real source holds", async ticket => {
  const f = await fixture(ticket);
  const op = await f.quote("partial");
  expect(op.stage).toBe("QUOTED");
  const q = op.quote!;
  expect(Date.parse(q.expiresAt) - Date.parse(q.issuedAt)).toBeLessThanOrEqual(7000);
  expect(op.evidence?.currentQuotes).toHaveLength(ticket === "mixed" ? 2 : 1);
  expect(JSON.stringify(op.evidence)).not.toContain("private-future");
  expect(q.returnMinor).toBe(ticket === "operator" ? 2000 : ticket === "live" ? 2666 : 4000);
  await f.confirm("partial", q.quoteId);
  // Lose a real persisted grant response; reconstruct coordinator with no in-memory state.
  expect((await f.relay(f.requests.shift()!)).outcome).toBe("GRANTED");
  await f.restart();
  await f.pump();
  await f.confirm("partial", q.quoteId);
  const receipt = (await CashBackOperation.findOne({ operationId: "partial" }))?.outcome;
  expect(receipt).toMatchObject({ outcome: "ACCEPTED", receipt: { financial: { cumulativeClosedStakeMinor: 4000, remainingStakeMinor: 6000 } } });
  const full = await f.quote("full", true);
  expect(full.quote?.closedStakeMinor).toBe(6000);
  await f.confirm("full", full.quote!.quoteId);
  await f.pump();
  expect((await CashBackOperation.findOne({ operationId: "full" }))?.outcome).toMatchObject({
    outcome: "ACCEPTED", receipt: { quote: { quoteId: full.quote!.quoteId, closedStakeMinor: 6000 },
      financial: { remainingStakeMinor: 0, cumulativeClosedStakeMinor: 10000 } },
  });

  expect(await bo.countDocuments({ cashBackHold: { $exists: true } })).toBe(0);
  expect(await gm.countDocuments({ cashBackHold: { $exists: true } })).toBe(0);
  expect((await f.quote("after-close")).outcome).toMatchObject({ outcome: "UNAVAILABLE", reason: "BET_NOT_CONFIRMED" });
});

it("rejects a wrong-occurrence reply before it can occupy the immutable snapshot slot", async () => {
  const f = await fixture("live");
  let probed = false;
  const offer = await f.quote("bound", false, async (reply, receiver) => {
    if (reply.outcome !== "SNAPSHOT" || reply.snapshot.evidence.quoteEvidence.kind !== "LIVE") return;
    const changed: typeof reply = JSON.parse(JSON.stringify(reply));
    if (changed.snapshot.evidence.quoteEvidence.kind !== "LIVE") throw new Error("Missing live price");
    Object.assign(changed.snapshot.evidence.quoteEvidence.quotes[0], { target: { kind: "POINT", set: 1, game: 1, point: 2 } });
    await expect(receiver.receiveSourceReply(changed)).rejects.toThrow("Invalid tennis cash-back snapshot binding");
    expect(await CashBackOperation.exists({ operationId: "bound", "snapshotReplies.request.requestId": reply.request.requestId })).toBeNull();
    probed = true;
  });
  expect(probed).toBe(true);
  expect(offer.stage).toBe("QUOTED");
});

it("rejects a second offer on the original principal after a tennis partial", async () => {
  const f = await fixture("operator");
  const prior = await f.quote("prior", true);
  const partial = await f.quote("partial");
  await f.confirm("partial", partial.quote!.quoteId);
  await f.pump();
  await f.confirm("prior", prior.quote!.quoteId);
  await f.pump();
  expect((await CashBackOperation.findOne({ operationId: "prior" }))?.outcome).toMatchObject({
    outcome: "REJECTED", receipt: { reason: "STALE_REVISION", financial: { remainingStakeMinor: 6000 } },
  });
});

it("fences a manual decision written after custom repricing but before the reserve CAS", async () => {
  const f = await fixture("operator");
  const offer = await f.quote("race");
  await f.confirm("race", offer.quote!.quoteId);
  const write = bo.findOneAndUpdate.bind(bo);
  const barrier = jest.spyOn(bo, "findOneAndUpdate").mockImplementationOnce((...args) => ({
    select: async (projection: string) => {
      await bo.collection.updateOne({ eventId: f.eventId }, { $set: { "customMarkets.0.decision": { decisionId: "winner" } } });
      return write(...args).select(projection);
    },
  }));
  try { await f.pump(); } finally { barrier.mockRestore(); }
  expect((await CashBackOperation.findOne({ operationId: "race" }))?.outcome).toMatchObject({
    outcome: "REJECTED", receipt: { reason: "QUOTE_CHANGED", financial: { remainingStakeMinor: 10000 } },
  });
  expect(await bo.countDocuments({ cashBackHold: { $exists: true } })).toBe(0);
});

it("settles only the remainder of a partially closed tennis Builder on a real tennis final", async () => {
  const f = await fixture("builder");
  const partial = await f.quote("partial");
  await f.confirm("partial", partial.quote!.quoteId);
  await f.pump();
  await registerTennisFixture({ sender: "event_new_event", data: { id: f.eventId, name: "A vs B", time: f.time,
    sport: "TENNIS", tennisModel: f.model, home: "A", away: "B", liveEnabled: false } });
  const clock = jest.spyOn(Date, "now").mockReturnValue(Date.parse(f.time));
  try {
    await processFinalScore({ sender: "gamemaster_result_set", data: { eventId: f.eventId, sport: "TENNIS", home: "A", away: "B",
      occurredAt: f.time, terminal: { mode: "RESULT_ONLY" }, result: { source: "SIMULATED", openingGameWinner: "HOME",
        sets: [{ homeGames: 6, awayGames: 2 }, { homeGames: 2, awayGames: 6 }, { homeGames: 6, awayGames: 1 }] } } }, f.publishers);
  } finally { clock.mockRestore(); }
  const archive = await BetArchive.findOne({ slipId: "slip" });
  expect(archive?.cashBackFinancial).toMatchObject({ remainingStakeMinor: 6000, cumulativeClosedStakeMinor: 4000 });
  expect(archive?.accountingLastMovement).toMatchObject({ closedStakeMinor: 6000 });
});

it.each(["target", "settled", "closed", "disabled", "pending result", "manual decision", "same price revision", "live revision",
  "missing receipt", "suspended constituent", "different rule"])("does not consume principal after %s", async change => {
  const f = await fixture(["target", "settled", "closed", "live revision"].includes(change) ? "live" :
    ["disabled", "pending result", "missing receipt"].includes(change) ? "native" :
      ["suspended constituent", "different rule"].includes(change) ? "builder" : "operator");
  const op = await f.quote("prior");
  if (change === "target") await gm.updateOne({}, { $set: { "cashBackAuthoritySnapshot.markets.0.target.point": 2 } });
  if (change === "settled") await gm.updateOne({}, { $set: { "cashBackAuthoritySnapshot.markets.0.status": LiveMarketStatus.SETTLED } });
  if (change === "closed") await gm.updateOne({}, { $set: { "cashBackAuthoritySnapshot.markets.0.status": LiveMarketStatus.CLOSED } });
  if (change === "live revision") await gm.updateOne({}, { $inc: { "cashBackAuthoritySnapshot.markets.0.quoteVersion": 1 } });
  if (change === "disabled") await bo.updateOne({}, { $set: { cashBackEnabled: false } });
  if (change === "pending result") await bo.updateOne({}, { $set: { tennisReceipts: [{ disposition: "PENDING" }] } });
  if (change === "missing receipt") await bo.collection.updateOne({}, { $unset: { tennisModelPublication: 1 } });
  if (change === "manual decision") await bo.updateOne({}, { $set: { "customMarkets.0.decision": { decisionId: "immutable" } } });
  if (change === "suspended constituent") await bo.updateOne({}, { $set: { "customMarkets.0.availability": "SUSPENDED" } });
  if (change === "same price revision" || change === "different rule") {
    const field = change === "different rule" ? "rulesRevision" : "revision";
    await bo.collection.updateOne({}, { $inc: {
      [`customMarkets.0.${field}`]: 1, [`customMarkets.0.configuration.${field}`]: 1,
      [`customMarkets.0.publishedConfiguration.${field}`]: 1, [`customMarkets.0.publishedMarket.configuration.${field}`]: 1,
      ...(field === "revision" ? { "customMarkets.0.publishedMarket.revision": 1 } : {}),
    } });
  }
  await f.confirm("prior", op.quote!.quoteId);
  await f.pump();
  const reason = change === "manual decision" || change === "settled" ? "SELECTION_RESOLVED" :
    change === "disabled" || change === "suspended constituent" ? "MARKET_UNAVAILABLE" :
      change === "pending result" ? "RESERVATION_DENIED" : change === "missing receipt" ? "AUTHORITY_UNAVAILABLE" : "QUOTE_CHANGED";
  expect((await CashBackOperation.findOne({ operationId: "prior" }))?.outcome).toMatchObject({ outcome: "REJECTED", receipt: { reason } });
  expect((await Bet.findOne({ slipId: "slip" }))?.cashBackFinancial?.remainingStakeMinor).toBe(10000);
});
