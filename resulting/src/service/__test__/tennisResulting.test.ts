import { createHash } from "crypto";
import { execFileSync } from "child_process";
import { resolve } from "path";
import {
  BetKind, createTennisPricingModel, ITennisLiveUpdateEvent, ITennisResultEvent, messengerWrapper,
  ResultingStatus, SportPlaceBetEvent, SportSlipRow, TennisLiveMarketType, TennisProductType,
  tennisLiveMarketId, TennisPlayer, TennisSetOutcome,
} from "@betstan/common";
import { Bet, BetArchive } from "../../model/Bet";
import FinalScoreLedger, { TennisFinalLedger } from "../../model/FinalScoreLedger";
import { TennisLiveLedger } from "../../model/LiveSettlementLedger";
import SettleSlipPublisher from "../../event/publisher/SettleSlipPublisher";
import SettleSlipRowPublisher from "../../event/publisher/SettleSlipRowPublisher";
import { createFinalScoreEvent, createLiveSettlement, createLiveUpdateEvent, createModerationEvent, setupPublisherSpies } from "../../test/resultingTestUtils";
import { applyModerationResult, processFinalScore, processLiveUpdate, upsertPlaceBet } from "../resulting";
import { persistTennisOccurrences, registerTennisFixture } from "../tennisAuthority";

setupPublisherSpies();
let pubs: { settleSlipPublisher: SettleSlipPublisher; settleSlipRowPublisher: SettleSlipRowPublisher };
beforeEach(() => { pubs = {
  settleSlipPublisher: new SettleSlipPublisher(messengerWrapper.connection),
  settleSlipRowPublisher: new SettleSlipRowPublisher(messengerWrapper.connection),
}; });
const kickoffAt = "2025-01-02T12:00:00.000Z", placedAt = "2025-01-02T11:55:00.000Z";
const home = "One", away = "Two";
const sets = [{ homeGames: 4, awayGames: 6 }, { homeGames: 7, awayGames: 6, tiebreak: { homePoints: 7, awayPoints: 5 } }, { homeGames: 6, awayGames: 3 }];
const fixture = (id: string, liveEnabled = false) => registerTennisFixture({ sender: "event_new_event",
  data: { id, sport: "TENNIS", name: "One - Two", home, away, time: kickoffAt, liveEnabled, tennisModel: createTennisPricingModel(id) } });
const envelope = (slipId: string, ...rows: SportSlipRow[]): SportPlaceBetEvent => ({
  timestamp: placedAt, data: { slipId, userId: "bettor", userName: "Bettor", wager: 10, betKind: rows[0].betKind, rows },
});
const row = (eventId: string, productType: TennisProductType, outcomeKey: TennisPlayer | TennisSetOutcome): SportSlipRow => {
  const productId = createHash("sha256").update(`tennis-product:${eventId}:${productType}`).digest("hex").slice(0, 32);
  return { sport: "TENNIS", eventId, eventTime: kickoffAt, eventName: "One - Two", home, away, productId, productType, outcomeKey,
    oddsId: `${productId}_${outcomeKey}`, id: `${eventId}_${productType}`, betKind: BetKind.PRE_MATCH, timestamp: placedAt,
    productName: "Not grading by this label", oddsName: "Frozen display label", oddsValue: 2 };
};
const final = (eventId: string, result: ITennisResultEvent["data"]["result"] = { source: "SIMULATED", openingGameWinner: "AWAY", sets }): ITennisResultEvent =>
  ({ sender: "gamemaster_result_set", data: { eventId, sport: "TENNIS", home, away, occurredAt: kickoffAt, terminal: { mode: "RESULT_ONLY" }, result } });
async function submit(e: SportPlaceBetEvent) {
  await upsertPlaceBet(e, pubs);
  await applyModerationResult(createModerationEvent(e.data.slipId), pubs);
}
async function expectMoney(slipId: string, status: ResultingStatus, returnMinor: number) {
  const archive = await BetArchive.findOne({ slipId }).lean();
  expect(archive?.status).toBe(status);
  expect(archive?.accounting).toMatchObject({ status: "COMPLETE", movements: [{ originalStakeMinor: 1000, remainingStakeMinor: 0, returnMinor }] });
  expect(await Bet.exists({ slipId })).toBeNull();
}

it("accepts concurrent repeats but never reuses a final identity across sports", async () => {
  const football = createFinalScoreEvent({ eventId: "football" });
  await Promise.all([processFinalScore(football, pubs), processFinalScore(football, pubs)]);
  await expect(fixture("football")).rejects.toThrow("Conflicting tennis fixture");
  await Promise.all([fixture("tennis"), fixture("tennis")]);
  await expect(fixture("tennis", true)).rejects.toThrow("Conflicting tennis fixture");
  await expect(processFinalScore(createFinalScoreEvent({ eventId: "tennis" }), pubs)).rejects.toThrow("Conflicting final score sport");
  expect(await FinalScoreLedger.findOne({ eventId: "football" }).lean()).toMatchObject({ homeScore: 1, awayScore: 0 });
  expect(await TennisFinalLedger.findOne({ eventId: "tennis" }).lean()).toMatchObject({ sport: "TENNIS", liveEnabled: false, revision: 0 });
  expect(SettleSlipPublisher.prototype.publishWithConfirm).not.toHaveBeenCalled();
});

it("binds concurrent occurrence replays to one immutable sport, event and result", async () => {
  const eventId = "shared-occurrence";
  await fixture(eventId, true);
  const state = await TennisFinalLedger.findOne({ eventId }).lean().orFail();
  const frame = broadcast(eventId).frames.find(f => f.settlements.length)!;
  const [decision] = frame.settlements;
  const save = () => persistTennisOccurrences(state, frame.occurredAt, [decision]);
  await Promise.all([save(), save()]);
  const football = createLiveUpdateEvent({ eventId, settlements: [createLiveSettlement({
    marketId: decision.marketId, marketVersion: decision.marketVersion,
  })] });
  await expect(processLiveUpdate(football, pubs)).rejects.toThrow("Conflicting live settlement sport");
  await expect(persistTennisOccurrences(state, placedAt, [decision])).rejects.toThrow("Conflicting tennis occurrence");
  expect(await TennisLiveLedger.findOne({ marketId: decision.marketId }).lean()).toMatchObject({
    sport: "TENNIS", eventId, occurredAt: frame.occurredAt, settlement: decision,
  });
});

it("replays the match, exact score and opening game oracle after late approval without a second payout", async () => {
  await fixture("oracle");
  await processFinalScore(final("oracle"), pubs);
  for (const [type, choice, status, amount] of [
    [TennisProductType.MATCH_WINNER, "HOME", ResultingStatus.BET_WIN, 2000],
    [TennisProductType.CORRECT_SET_SCORE, "SETS_2_1", ResultingStatus.BET_WIN, 2000],
    [TennisProductType.OPENING_GAME_WINNER, "AWAY", ResultingStatus.BET_WIN, 2000],
    [TennisProductType.CORRECT_SET_SCORE, "SETS_1_2", ResultingStatus.BET_LOSS, 0],
  ] as const) {
    const e = envelope(`${type}_${choice}`, row("oracle", type, choice));
    await submit(e);
    await upsertPlaceBet(e, pubs);
    await expectMoney(e.data.slipId, status, amount);
    await expect(upsertPlaceBet({ ...e, data: { ...e.data, wager: 11 } }, pubs)).rejects.toThrow("immutable tennis placement");
  }
  await processFinalScore(final("oracle"), pubs);
  expect(SettleSlipPublisher.prototype.publishWithConfirm).toHaveBeenCalledTimes(4);
  expect(SettleSlipRowPublisher.prototype.publishWithConfirm).toHaveBeenCalledTimes(4);
  await expect(processFinalScore(final("oracle", { source: "SIMULATED", sets, openingGameWinner: "HOME" }), pubs)).rejects.toThrow("immutable");
});

it("recovers an early approval and rejects altered replays even when the exact cash return is unavailable", async () => {
  await fixture("precise-identity");
  const e = envelope("fractional", row("precise-identity", TennisProductType.MATCH_WINNER, "HOME"));
  const placed = { ...e, data: { ...e.data, wager: 10.123 } };
  await applyModerationResult(createModerationEvent(placed.data.slipId), pubs);
  await upsertPlaceBet(placed, pubs);
  await upsertPlaceBet(placed, pubs);
  await processFinalScore(final("precise-identity"), pubs);
  await upsertPlaceBet(placed, pubs);
  await expect(upsertPlaceBet({ ...placed, data: { ...placed.data, wager: 10.124 } }, pubs)).rejects.toThrow("immutable tennis placement");
  expect(await Bet.exists({ slipId: placed.data.slipId })).toBeNull();
  expect(await BetArchive.findOne({ slipId: placed.data.slipId }).lean()).toMatchObject({
    wager: 10.123, status: ResultingStatus.BET_WIN, accounting: { status: "UNAVAILABLE", reason: "LEGACY_PRECISION_UNSUPPORTED" },
  });
  expect(SettleSlipPublisher.prototype.publishWithConfirm).toHaveBeenCalledTimes(1);
});

it("returns the stake for a wholly void tennis bet and ignores only the void multiplier in a winning accumulator", async () => {
  await fixture("uncertain"); await fixture("won");
  const unresolved = row("uncertain", TennisProductType.OPENING_GAME_WINNER, "HOME");
  await submit(envelope("void", unresolved));
  await submit(envelope("mixed", unresolved, row("won", TennisProductType.MATCH_WINNER, "HOME")));
  const decision = final("uncertain", { source: "MANUAL", requestId: "request", openingGameWinner: "VOID_UNPROVED", sets });
  await processFinalScore(decision, pubs);
  await expectMoney("void", ResultingStatus.BET_VOID, 1000);
  expect(await Bet.findOne({ slipId: "mixed" })).toMatchObject({ status: ResultingStatus.BET_APPROVED });
  await processFinalScore(final("won"), pubs);
  await expectMoney("mixed", ResultingStatus.BET_WIN, 2000);
  expect((await BetArchive.findOne({ slipId: "mixed" }))?.rows[0]).toMatchObject({ result: ResultingStatus.ROW_VOID, settlementReason: "TENNIS_MANUAL_UNPROVED" });
});

type Frame = ITennisLiveUpdateEvent["data"];
type Final = ITennisResultEvent["data"]["result"];
function broadcast(eventId: string): { frames: Frame[]; result: Final; manual: { close: Frame; result: Final } } {
  return JSON.parse(execFileSync(process.execPath, ["-r", require.resolve("ts-node/register/transpile-only"),
    resolve(__dirname, "tennisBroadcast.fixture.cjs"), eventId], { encoding: "utf8", maxBuffer: 2_000_000,
    env: { ...process.env, NODE_PATH: resolve(__dirname, "../../../node_modules") } }));
}
const live = (data: Frame) => processLiveUpdate({ sender: "gamemaster_live_event_update", data }, pubs);
const terminal = (close: Frame, result: Final): ITennisResultEvent => ({ sender: "gamemaster_result_set", data: {
  sport: "TENNIS", eventId: close.eventId, home, away, occurredAt: close.occurredAt, terminal: { mode: "LIVE", closingSequence: close.sequence }, result } });

it("replays Gamecenter through a tiebreak and three sets, credits only the issued fourth out once, and recovers a lost row confirm", async () => {
  const eventId = "rallies", marketType = TennisLiveMarketType.NEXT_OUT, target = { kind: "OUT" as const, occurrence: 4 };
  await fixture(eventId, true);
  const { frames, result } = broadcast(eventId), marketId = tennisLiveMarketId(eventId, marketType, target);
  const offer = frames.flatMap(f => f.markets).find(m => m.marketId === marketId)!;
  if (!offer.quoteValidUntil) throw new Error("Missing Gamecenter quote deadline");
  const frame = frames.find(f => f.settlements.some(s => s.marketId === marketId))!;
  const winning = `${marketId}:1:HOME`, close = frames[frames.length - 1];
  const confirmedOdds = offer.selections.find(s => s.selectionId === winning)!.odds;
  const choice: SportSlipRow = { eventId, sport: "TENNIS", eventName: "One - Two", home, away, eventTime: kickoffAt, timestamp: kickoffAt,
    id: "four", productId: marketId, oddsId: winning, productName: "Next Out", oddsName: home, oddsValue: confirmedOdds,
    betKind: BetKind.LIVE, marketId, marketType, target, targetLabel: offer.targetLabel, marketVersion: offer.marketVersion, quoteVersion: offer.quoteVersion,
    quoteValidUntil: offer.quoteValidUntil, selectionId: winning, outcomeKey: "HOME" };
  await submit(envelope("hitter", choice));
  await expect(live(frame)).rejects.toThrow("Missing preceding");
  await processFinalScore(terminal(close, result), pubs);
  await submit(envelope("three-sets", row(eventId, TennisProductType.CORRECT_SET_SCORE, "SETS_2_1")));
  for (const f of frames.slice(0, frame.sequence)) await live(f);
  await expect(live({ ...frame, settlements: frame.settlements.filter(s => s.marketId !== marketId) })).rejects.toThrow("Missing decision");
  await expect(live({ ...frame, settlements: frame.settlements.map(s => s.marketId !== marketId ? s : {
    ...s, settlementReason: "TENNIS_DECIDED", winningSelection: `${marketId}:1:AWAY` }) })).rejects.toThrow("not supported");
  await expect(live({ ...frame, tennisScore: { ...frame.tennisScore, homeGames: 6 } })).rejects.toThrow("scoreboard");
  expect(await TennisLiveLedger.countDocuments({ marketId })).toBe(0);
  jest.mocked(SettleSlipRowPublisher.prototype.publishWithConfirm).mockRejectedValueOnce(new Error("lost confirm"));
  await expect(live(frame)).rejects.toThrow("lost confirm");
  await live(frame);
  await expectMoney("hitter", ResultingStatus.BET_WIN, Math.round(1000 * confirmedOdds));
  expect(await TennisLiveLedger.countDocuments({ marketId })).toBe(1);
  const archive = await BetArchive.findOne({ slipId: "hitter" }).lean();
  expect(archive?.rows[0]).toMatchObject({ sport: "TENNIS", target, winningSelection: winning, settlementSequence: frame.sequence });
  expect(await BetArchive.exists({ slipId: "three-sets" })).toBeNull();
  for (const f of frames.slice(frame.sequence + 1)) await live(f);
  expect(result.sets[0]).toMatchObject({ homeGames: 7, awayGames: 6, tiebreak: { homePoints: 7, awayPoints: 0 } });
  await expectMoney("three-sets", ResultingStatus.BET_WIN, 2000);
});

it("grades a public manual close from the confirmed prefix, never from an invented incident or an unproved winner", async () => {
  const id = "manual-prefix", { frames, manual } = broadcast(id);
  await fixture(id, true);
  await live(frames[0]); await live(frames[1]);
  const out = manual.close.settlements.find(s => s.marketType === TennisLiveMarketType.NEXT_OUT)!;
  const game = manual.close.settlements.find(s => s.marketType === TennisLiveMarketType.CURRENT_GAME_WINNER)!;
  expect(manual.close.incidents).toEqual([]);
  expect(game.winningSelection).toBe(`${game.marketId}:1:HOME`);
  expect(out.settlementReason).toBe("TENNIS_MANUAL_UNPROVED");
  await expect(live({ ...manual.close, settlements: manual.close.settlements.map(s => s === out ? {
    ...s, settlementReason: "TENNIS_DECIDED", winningSelection: `${s.marketId}:1:AWAY` } : s) })).rejects.toThrow("not supported");
  await live(manual.close);
  expect(await TennisLiveLedger.countDocuments({ eventId: id })).toBe(0);
  await processFinalScore(terminal(manual.close, manual.result), pubs);
  expect(await TennisLiveLedger.countDocuments({ eventId: id })).toBe(manual.close.settlements.length);
});

it("accepts a post-start result-only manual final only without confirmed play", async () => {
  for (const id of ["dark-manual", "already-counted"]) {
    await fixture(id, true);
    const decision = final(id, { source: "MANUAL", requestId: "request", openingGameWinner: "VOID_UNPROVED", sets });
    decision.data.occurredAt = "2025-01-02T12:01:00.000Z";
    if (id === "already-counted") {
      await live(broadcast(id).frames[0]);
      await expect(processFinalScore(decision, pubs)).rejects.toThrow("cannot replace");
    } else {
      await submit(envelope("no-countdown", row(id, TennisProductType.MATCH_WINNER, "HOME")));
      await processFinalScore(decision, pubs); await expectMoney("no-countdown", ResultingStatus.BET_WIN, 2000);
    }
  }
});
