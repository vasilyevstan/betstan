import {
  BetKind, createTennisPricingModel, ITennisResultEvent, messengerWrapper, ResultingStatus, SportPlaceBetEvent,
  TennisMarketBet, TennisSelectionSnapshot,
} from "@betstan/common";
import { Bet, BetArchive } from "../../model/Bet";
import { ManualResultEvent } from "../../model/ManualMarketLedger";
import SettleSlipPublisher from "../../event/publisher/SettleSlipPublisher";
import SettleSlipRowPublisher from "../../event/publisher/SettleSlipRowPublisher";
import { createModerationEvent, setupPublisherSpies } from "../../test/resultingTestUtils";
import { registerTennisFixture } from "../tennisAuthority";
import { applyModerationResult, processFinalScore, processManualMarketResult, upsertPlaceBet } from "../resulting";

setupPublisherSpies();
const eventId = "court", home = "One", away = "Two", time = "2026-01-02T03:00:00.000Z";
const issuedAt = "2026-01-02T02:55:00.000Z", decidedAt = "2026-01-02T04:03:00.000Z";
const base = { origin: "TEMPLATE", marketId: "sets", outcomeKey: "over", rulesRevision: 1, quoteRevision: 2,
  templateId: "library", templateVersion: 3, marketName: "Total sets", terms: "Frozen terms", label: "Over 2.5" } as const;
const pub = () => ({ settleSlipPublisher: new SettleSlipPublisher(messengerWrapper.connection),
  settleSlipRowPublisher: new SettleSlipRowPublisher(messengerWrapper.connection) });
beforeEach(() => registerTennisFixture({ sender: "event_new_event", data: { id: eventId, sport: "TENNIS", name: "One - Two",
  home, away, time, liveEnabled: false, tennisModel: createTennisPricingModel(eventId) } }).then(() => undefined));

async function submit(picks: TennisSelectionSnapshot[]) {
  const marketBet: TennisMarketBet = { schemaVersion: 2, sport: "TENNIS", eventId, quoteId: "quote", issuedAt,
    expiresAt: "2026-01-02T02:55:30.000Z", odds: 3, kind: picks.length > 1 ? "BUILDER" : "SINGLE", selections: picks,
    ...(picks.some(p => p.pricingMethod === "SCORE_MODEL") ? { modelId: createTennisPricingModel(eventId).id } : {}) };
  const e: SportPlaceBetEvent = { timestamp: issuedAt, data: { userId: "bettor", userName: "Bettor", wager: 10,
    betKind: BetKind.PRE_MATCH, slipId: "slip", rows: [{ sport: "TENNIS", eventId, home, away, eventTime: time, eventName: "One - Two",
      betKind: BetKind.PRE_MATCH, productName: "Custom", productId: "sets", oddsName: "Frozen selection", oddsId: "pick",
      oddsValue: marketBet.odds, id: "row", timestamp: issuedAt, marketBet }] } };
  await upsertPlaceBet(e, pub());
  await applyModerationResult(createModerationEvent("slip"), pub());
}
const match = (setWinners: string): ITennisResultEvent => ({ sender: "gamemaster_result_set", data: {
  eventId, home, away, sport: "TENNIS", terminal: { mode: "RESULT_ONLY" }, occurredAt: time,
  result: { source: "SIMULATED", openingGameWinner: "HOME", sets: [...setWinners].map(side => ({
    homeGames: side === "H" ? 6 : 1, awayGames: side === "H" ? 1 : 6,
  })) },
} });
const totalPick: TennisSelectionSnapshot = { ...base, settlementMode: "FINAL_SCORE", pricingMethod: "SCORE_MODEL", rule: { kind: "TOTAL_SETS", sets: 3 } };
it.each(["HH", "HAH", "AHA", "AA"])("grades frozen Over 2.5 on %s and not its display name", async winners => {
  await processFinalScore(match(winners), pub());
  await submit([totalPick]);
  expect((await BetArchive.findOne({ slipId: "slip" }))?.status).toBe(winners.length === 3 ? ResultingStatus.BET_WIN : ResultingStatus.BET_LOSS);
});
it("grades a mixed-origin Builder once, as one joint exposure", async () => {
  await submit([totalPick, { ...base, marketId: "native", outcomeKey: "native_HOME", origin: "STANDARD", settlementMode: "FINAL_SCORE",
    pricingMethod: "SCORE_MODEL", rule: { kind: "MATCH_WINNER", player: "HOME" } }]);
  await processFinalScore(match("AHA"), pub());
  await processFinalScore(match("AHA"), pub());
  expect((await BetArchive.findOne({ slipId: "slip" }))?.status).toBe(ResultingStatus.BET_LOSS);
  expect(SettleSlipPublisher.prototype.publishWithConfirm).toHaveBeenCalledTimes(1);
});
it.each(["SETTLED", "VOID"] as const)("uses only the immutable operator decision (%s), including early delivery", async result => {
  const e: ManualResultEvent = { data: { template: { id: base.templateId, version: 3, publishedAt: issuedAt, definition: {
    schemaVersion: 2, sport: "TENNIS", name: base.marketName, terms: base.terms, parameters: [], settlementMode: "MANUAL",
    outcomeMode: "EXCLUSIVE", coverage: "COMPLETE", outcomes: [{ key: "over", label: base.label }, { key: "under", label: "Other" }],
  } }, decision: { schemaVersion: 1, eventId, marketId: base.marketId, decisionId: "review", result, winningOutcomeKeys: result === "VOID" ? [] : ["over"],
    reviewedRevision: 2, rulesRevision: 1, decidedAt } } };
  if (result === "VOID") await processManualMarketResult(e, pub());
  await submit([{ ...base, settlementMode: "MANUAL", pricingMethod: "OPERATOR" }]);
  expect((await Bet.findOne({ slipId: "slip" }))?.rows[0].result).toBe(ResultingStatus.ROW_NO_RESULT);
  await processFinalScore(match("HH"), pub());
  if (result === "SETTLED") expect((await Bet.findOne({ slipId: "slip" }))?.rows[0].result).toBe(ResultingStatus.ROW_NO_RESULT);
  await processManualMarketResult(e, pub());
  await processManualMarketResult(e, pub());
  const archive = await BetArchive.findOne({ slipId: "slip" }).lean();
  expect(archive?.status).toBe(result === "VOID" ? ResultingStatus.BET_VOID : ResultingStatus.BET_WIN);
  expect(archive?.accounting).toMatchObject({ movements: [{ occurredAt: decidedAt, returnMinor: result === "VOID" ? 1000 : 3000 }] });
  expect(SettleSlipPublisher.prototype.publishWithConfirm).toHaveBeenCalledTimes(1);
});
