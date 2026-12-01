import {
  BetKind, BettingStatus, ITennisLiveUpdateEvent, LiveMarketStatus, ModerationStatus, SportPlaceBetEvent,
  SportSlipRow, TeamSide, TennisLiveMarketType, TennisMarketBet, TennisProductType, tennisLiveMarketId,
} from "@betstan/common";
import { createPlaceBetEvent } from "../../event/listener/__test__/helpers";
import { Bet } from "../../model/Bet";
import { LiveEventMirror } from "../../model/LiveEventMirror";
import ModerationService from "../../service/ModerationService";
import * as quotes from "../../service/MarketQuoteVerifier";
import * as source from "../SourceVerifier";
import * as stamps from "../../service/SlipReceiptVerifier";
import { fingerprint } from "../Policy";
import { choiceId } from "../Selections";
import { receiveRisk, terminalRisk } from "../Gateway";
import { initializeRisk, mutatePolicy } from "../Store";

const service = new ModerationService({ publishWithConfirm: async () => undefined });
const at = (delta: number) => new Date(Date.now() + delta).toISOString();
const players = { sport: "TENNIS", home: "A", away: "B" } as const;
const eventId = "match-a";
const productId = "product-a";
const productType = TennisProductType.MATCH_WINNER;
function catalogue() {
  return {
    event: { eventId, ...players, visibility: "ONLINE", status: "NO_RESULT", time: at(60000), liveEnabled: true },
    standardMarkets: [{ marketId: productId, marketType: productType }],
    standardSelections: [{ origin: "STANDARD", marketId: productId, outcomeKey: `${productId}_HOME`, odds: 2 }],
  };
}
const base = () => createPlaceBetEvent({ row: { eventId, productId, oddsId: `${productId}_HOME`, oddsValue: 2 } }).data.rows[0];
const native = (): SportSlipRow => ({ ...base(), ...players, marketBet: undefined, betKind: BetKind.PRE_MATCH, productType, outcomeKey: "HOME" });
function placement(row: SportSlipRow, submittedAt = at(-100)): SportPlaceBetEvent {
  const { data } = createPlaceBetEvent();
  return JSON.parse(JSON.stringify({ data: { ...data, submittedAt, placementAttemptId: `attempt-${data.slipId}`, betKind: row.betKind, rows: [row] } }));
}
function live(occurrence: number) {
  const marketType = TennisLiveMarketType.NEXT_OUT;
  const target = { kind: "OUT", occurrence } as const;
  const marketId = tennisLiveMarketId(eventId, marketType, target);
  const identity = { marketType, marketId, target, targetLabel: `Out ${occurrence}`, marketVersion: 1, quoteVersion: 2, quoteValidUntil: at(30000) };
  const selectionId = `${marketId}:1:HOME`;
  const row: SportSlipRow = { ...base(), ...players, ...identity, marketBet: undefined, betKind: BetKind.LIVE, selectionId, outcomeKey: "HOME" };
  const snapshot: ITennisLiveUpdateEvent = { data: {
    ...players, eventId, eventName: "A v B", occurredAt: at(-2000), kickoffAt: at(-60000), sequence: occurrence,
    phase: "TENNIS_PLAY", bettingStatus: BettingStatus.OPEN, settlements: [], incidents: [],
    tennisScore: { sets: [], homeGames: 0, awayGames: 0, homePoints: 1, awayPoints: 2, tiebreak: false, server: "HOME" },
    markets: [{ ...identity, status: LiveMarketStatus.OPEN, selections: [{ selectionId, odds: 2, side: TeamSide.HOME }] }],
  } };
  return { snapshot, row };
}
async function open(snapshot: ITennisLiveUpdateEvent) {
  for (let sequence = 1; sequence < snapshot.data.sequence; sequence++) {
    await service.upsertLiveEventMirror({ data: { ...snapshot.data, sequence, markets: [], bettingStatus: BettingStatus.SUSPENDED } });
  }
  await service.upsertLiveEventMirror(snapshot);
}
async function point(data: ITennisLiveUpdateEvent["data"], sequence: number, occurredAt: string) {
  await service.upsertLiveEventMirror({ data: { ...data, sequence, occurredAt, bettingStatus: BettingStatus.SUSPENDED, markets: [] } });
}
function builder(): SportSlipRow {
  const quote: TennisMarketBet = {
    schemaVersion: 2, sport: "TENNIS", eventId, kind: "BUILDER", modelId: "model", quoteId: "q",
    issuedAt: at(-2000), expiresAt: at(25000), odds: 2,
    selections: [productId, "template-market"].map((marketId, index) => ({
      origin: index ? "TEMPLATE" : "STANDARD", marketId, outcomeKey: index ? "HOME" : `${productId}_HOME`,
      templateId: index ? "template" : productId, templateVersion: 1, rulesRevision: 1, quoteRevision: 1, label: "home",
      terms: "", marketName: "market", settlementMode: "FINAL_SCORE", pricingMethod: "SCORE_MODEL",
      rule: { kind: index ? "OPENING_GAME_WINNER" : "MATCH_WINNER", player: "HOME" },
    })),
  };
  return { ...base(), ...players, betKind: BetKind.PRE_MATCH, marketBet: quote };
}
beforeEach(async () => {
  process.env.RISK_CENTRE_ENABLED = "true";
  process.env.EXTENSIBLE_MARKETS_ENABLED = "true";
  await initializeRisk();
  jest.spyOn(source, "verifyRiskSource").mockImplementation(async (id, rows, now, required) => {
    const cat = catalogue();
    if (rows[0].betKind === BetKind.LIVE) cat.event.time = at(-60000);
    return source.checkCatalogue(cat, id, rows, now!, !!required);
  });
  jest.spyOn(quotes, "verifyMarketQuote").mockResolvedValue(true);
  jest.spyOn(stamps, "verifySlipReceipt").mockResolvedValue(true);
});
afterEach(() => {
  delete process.env.RISK_CENTRE_ENABLED;
  delete process.env.EXTENSIBLE_MARKETS_ENABLED;
  jest.restoreAllMocks();
});
async function submit(input: SportPlaceBetEvent) {
  await service.handlePlaceBet(input);
  return Bet.findOne({ slipId: input.data.slipId }).lean();
}

it("admits the verified fourth out on delayed processing, never under a later target", async () => {
  const fourth = live(4), fifth = live(5);
  await open(fourth.snapshot);
  fifth.snapshot.data.occurredAt = at(-300);
  await service.upsertLiveEventMirror(fifth.snapshot);
  const input = placement(fourth.row, at(-1000));
  expect(await submit(input)).toMatchObject({ status: "APPROVED", rows: [{ sport: "TENNIS", target: fourth.row.target, selectionId: fourth.row.selectionId }] });
  expect(await submit(input)).toMatchObject({ status: "APPROVED" });
  const pending = placement(fourth.row);
  await receiveRisk(pending, new Date());
  expect(await service.upsertLiveEventMirror(fourth.snapshot)).toBe(false);
  expect(await LiveEventMirror.findOne({ eventId }).lean()).toMatchObject({ sport: "TENNIS", sequence: 5, markets: [{ target: fifth.row.target }] });
  expect(await terminalRisk(pending.data.slipId, { status: ModerationStatus.APPROVED, affectedRows: [], moderationTimestamp: at(0),
    timingEvidence: { kickoffs: { [eventId]: at(-60000) } } }, new Date()))
    .toMatchObject({ status: "DECLINED" });
  expect(await submit(placement({ ...fifth.row, selectionId: fourth.row.selectionId }))).toMatchObject({ status: "DECLINED" });
});

it.each(["before-source", "future-submit", "wrong-version", "wrong-window", "wrong-target", "wrong-outcome"] as const)(
  "cannot substitute client time or partial live identity: %s", async kind => {
    const { snapshot, row } = live(4);
    await open(snapshot);
    await point(snapshot.data, 5, at(-50));
    const pick = { ...row, selectedAt: at(-100) };
    if (kind === "wrong-version") pick.quoteVersion++;
    if (kind === "wrong-window") pick.quoteValidUntil = at(60000);
    if (kind === "wrong-target") pick.target = { kind: "OUT", occurrence: 5 };
    if (kind === "wrong-outcome") pick.outcomeKey = "AWAY";
    expect(await submit(placement(pick, at(kind === "before-source" ? -4000 : kind === "future-submit" ? 60000 : -500))))
      .toMatchObject({ status: "DECLINED" });
  });

  it("keeps the two match-winner windows separate across suspended point snapshots", async () => {
    const { snapshot, row } = live(4);
    const type = TennisLiveMarketType.MATCH_WINNER;
    const target = { kind: "MATCH" } as const;
    const marketId = tennisLiveMarketId(eventId, type, target);
    const ids = { marketType: type, target, marketId, targetLabel: "Match winner", selectionId: `${marketId}:1:HOME` };
    const t = (ms: number) => new Date(Date.parse(snapshot.data.occurredAt) + ms).toISOString();
    const first = { ...row, ...ids, quoteVersion: 4, quoteValidUntil: t(450) };
    const second = { ...first, quoteVersion: 7, oddsValue: 3, quoteValidUntil: t(1400) };
    const market = (pick: typeof first) => ({ ...snapshot.data.markets[0], ...ids, quoteVersion: pick.quoteVersion,
      quoteValidUntil: pick.quoteValidUntil, selections: [{ selectionId: ids.selectionId, side: TeamSide.HOME, odds: pick.oddsValue }] });
    await open({ data: { ...snapshot.data, markets: [market(first)] } });
    await point(snapshot.data, 5, t(500));
    await point(snapshot.data, 6, t(700));
    await service.upsertLiveEventMirror({ data: { ...snapshot.data, sequence: 7, occurredAt: t(900), markets: [market(second)] } });
    await point(snapshot.data, 8, t(1300));
    expect(await submit(placement(first, t(449)))).toMatchObject({ status: "APPROVED" });
    expect(await submit(placement(first, t(450)))).toMatchObject({ status: "DECLINED" });
    expect(await submit(placement(first, t(1000)))).toMatchObject({ status: "DECLINED" });
    expect(await submit(placement(second, t(899)))).toMatchObject({ status: "DECLINED" });
    expect(await submit(placement(second, t(900)))).toMatchObject({ status: "APPROVED" });
    expect(await submit(placement(second, t(1300)))).toMatchObject({ status: "DECLINED" });
    expect(await submit(placement({ ...second, oddsValue: first.oddsValue }, t(1200)))).toMatchObject({ status: "DECLINED" });
  });

  it("recovers without another envelope or verification; hashes raw data before kind normalization", async () => {
    const { snapshot, row } = live(4);
    await open(snapshot);
    const input = placement(row, at(-1000));
    delete input.data.betKind;
    expect(await service.handlePlaceBet(input)).toMatchObject({ type: "park" }); // watermark not yet through submit
    expect(stamps.verifySlipReceipt).toHaveBeenCalledWith(input.data.slipId, fingerprint(input.data));
    expect(await Bet.findOne({ slipId: input.data.slipId }).lean()).toMatchObject({ verifiedSlipFingerprint: fingerprint(input.data) });
    await expect(service.handlePlaceBet({ data: { ...input.data, ...{ placementAttemptId: "another" } } })).rejects.toMatchObject({ code: "PLACEMENT_CONFLICT" });
    await point(snapshot.data, 5, at(-100));
    jest.mocked(stamps.verifySlipReceipt).mockRejectedValue(new Error("offline"));
    await new ModerationService({ publishWithConfirm: async () => undefined }).recoverDecisionsAndReceipts();
    expect(await Bet.findOne({ slipId: input.data.slipId }).lean()).toMatchObject({ status: "APPROVED" });
    expect(stamps.verifySlipReceipt).toHaveBeenCalledTimes(1);
  });

  it("parks unavailable verification; a mismatch is never proof even with matching browser time", async () => {
    const { snapshot, row } = live(4);
    await open(snapshot);
    await point(snapshot.data, 5, at(-200));
    jest.mocked(stamps.verifySlipReceipt).mockRejectedValueOnce(new Error("503")).mockResolvedValueOnce(false);
    const input = placement({ ...row, selectedAt: at(-900) }, at(-900));
    expect(await service.handlePlaceBet(input)).toMatchObject({ type: "park" });
    expect(await submit(input)).toMatchObject({ status: "DECLINED", declineReason: "INVALID_SELECTION" });
  });

  it("fails closed across a missing point, even when the offer appears unchanged later", async () => {
    const { snapshot, row } = live(4);
    await open(snapshot);
    await service.upsertLiveEventMirror({ data: { ...snapshot.data, sequence: 6, occurredAt: at(-100) } });
    await point(snapshot.data, 5, at(-400));
    expect(await submit(placement(row, at(-500)))).toMatchObject({ status: "DECLINED", declineReason: "RISK_EVIDENCE_UNAVAILABLE" });
  });

  it.each(["placementAttemptId", "submittedAt"] as const)("never verifies incomplete raw identity without %s", async key => {
    const { row } = live(4);
    const input = placement(row);
    Reflect.deleteProperty(input.data, key);
    expect(await submit(input)).toMatchObject({ status: "DECLINED", declineReason: "INVALID_SELECTION" });
    expect(stamps.verifySlipReceipt).not.toHaveBeenCalled();
  });

  it("retains raw receipt identity on risk-off replay as well", async () => {
    delete process.env.RISK_CENTRE_ENABLED;
    const { row, snapshot } = live(4);
    await open(snapshot);
    const input = placement(row, at(-1000));
    expect(await service.handlePlaceBet(input)).toMatchObject({ type: "park" });
    await point(snapshot.data, 5, at(-300));
    expect(await submit(input)).toMatchObject({ status: "APPROVED" });
    expect(stamps.verifySlipReceipt).toHaveBeenCalledTimes(1);
  });

it("does not turn a first-seen backdated message into a trusted pre-expiry Slip receipt", async () => {
  const { snapshot, row } = live(4);
  const claim = at(-1500);
  const deadline = at(-1000);
  snapshot.data.markets[0].quoteValidUntil = deadline;
  await open(snapshot);
  // Every client/publisher-controlled time agrees and the exact tuple was
  // actually offered. Mongo first received the placement AFTER its deadline.
  const input = {
    ...placement({ ...row, quoteValidUntil: deadline, selectedAt: claim, timestamp: claim }, claim),
    sender: "slip", timestamp: claim,
  };
  const receipt = await receiveRisk(input, new Date());
  expect(Date.parse(receipt.receivedAt)).toBeGreaterThan(Date.parse(deadline));
  expect(await terminalRisk(input.data.slipId, {
    status: ModerationStatus.APPROVED, affectedRows: [], moderationTimestamp: at(0),
    timingEvidence: { kickoffs: { [eventId]: snapshot.data.kickoffAt } },
  }, new Date())).toMatchObject({ status: ModerationStatus.DECLINED, riskReason: "RISK_EVIDENCE_UNAVAILABLE" });
});

it.each([native, builder])("pins native market denies, including a v2 Builder's STANDARD constituent", async makeRow => {
  const allowed = placement(makeRow());
  expect(await submit(allowed)).toMatchObject({ status: "APPROVED" });
  if (allowed.data.rows[0].marketBet) expect(quotes.verifyMarketQuote).toHaveBeenCalledWith(allowed.data.userId, allowed.data.rows[0].marketBet);
  const id = "deny-tennis";
  await mutatePolicy("CREATE", { expectedRevision: 1, requestId: "close-market", rule: {
    id, type: "DENY", enabled: true, scope: { marketTypes: [`PRE_MATCH:${productType}`] }, parameters: {},
  } });
  const blocked = placement(makeRow());
  await receiveRisk(blocked, new Date());
  await mutatePolicy("DELETE", { expectedRevision: 2, requestId: "reopen-market" }, id);
  expect(await submit(blocked)).toMatchObject({ status: "DECLINED", riskReason: "RISK_DENY", riskPolicyRevision: 2 });
});

it("cannot accept football classification for a tennis native or Builder", async () => {
  for (const row of [native(), builder()]) {
    const cat = { ...catalogue(), standardMarkets: [{ marketId: productId, marketType: "1X2" }] };
    expect(() => source.checkCatalogue(cat, eventId, [row], new Date(), true)).toThrow("market type authority");
  }
});

it.each(["template", "choice"])("blocks the exact tennis template constituent via %s policy without blocking the native single", async kind => {
  const scope = kind === "template" ? { templateIds: ["template"] } : {
    betKind: "PRE_MATCH", eventIds: [eventId],
    selectionIds: [choiceId({ eventId, origin: "TEMPLATE", marketId: "template-market", outcomeKey: "HOME" })],
  };
  await mutatePolicy("CREATE", { expectedRevision: 1, requestId: "close-custom", rule: {
    id: "deny-custom", type: "DENY", enabled: true, scope, parameters: {},
  } });
  expect(await submit(placement(builder()))).toMatchObject({ status: "DECLINED", riskReason: "RISK_DENY" });
  const single = builder();
  if (single.sport !== "TENNIS" || !single.marketBet) throw new Error("Missing test quote");
  single.marketBet = { ...single.marketBet, kind: "SINGLE", selections: single.marketBet.selections.filter(s => s.origin === "TEMPLATE") };
  expect(await submit(placement(single))).toMatchObject({ status: "DECLINED", riskReason: "RISK_DENY" });
  expect(await submit(placement(native()))).toMatchObject({ status: "APPROVED" });
});

it("requires owner verification for v2; a refusal or unavailable authority never approves", async () => {
  jest.mocked(quotes.verifyMarketQuote).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("offline"));
  expect(await submit(placement(builder()))).toMatchObject({ status: "DECLINED", declineReason: "STALE_QUOTE" });
  expect(await service.handlePlaceBet(placement(builder()))).toMatchObject({ type: "park" });
});

it("preserves continuous authority, but cannot extend expiry on an unchanged quote identity", async () => {
  const { row, snapshot } = live(4);
  await open(snapshot);
  const input = placement(row, at(-1000));
  const data = { ...snapshot.data, sequence: 5, occurredAt: at(-500) };
  await service.upsertLiveEventMirror({ data });
  expect(await submit(input)).toMatchObject({ status: "APPROVED" });
  const quoteValidUntil = at(60000);
  await service.upsertLiveEventMirror({ data: { ...data, sequence: 6, occurredAt: at(-300),
    markets: data.markets.map(m => ({ ...m, quoteValidUntil })) } });
  expect(await submit(placement({ ...row, quoteValidUntil }))).toMatchObject({ status: "DECLINED" });
});

it("rechecks source kickoff rather than a future row timestamp for pre-match admission", async () => {
  for (const row of [native(), builder()]) {
    const input = placement({ ...row, eventTime: at(90000), timestamp: at(90000) });
    await receiveRisk(input, new Date());
    expect(await terminalRisk(input.data.slipId, {
      status: ModerationStatus.APPROVED, moderationTimestamp: at(0), affectedRows: [], timingEvidence: { kickoffs: { [eventId]: at(-1) } },
    }, new Date())).toMatchObject({ status: "DECLINED", riskReason: "RISK_EVENT_STARTED" });
  }
});

it("cannot use a v2 quote beside a second same-event row or as a football quote", async () => {
  const input = placement(builder());
  input.data.rows.push(native());
  expect(await submit(input)).toMatchObject({ status: "DECLINED", declineReason: "INVALID_SELECTION" });
  const wrong = placement(builder());
  Reflect.deleteProperty(wrong.data.rows[0], "sport");
  expect(await submit(wrong)).toMatchObject({ status: "DECLINED", declineReason: "INVALID_SELECTION" });
  expect(quotes.verifyMarketQuote).not.toHaveBeenCalled();
});

it.each([false, true])("same occurrence can re-enter at a replacement version only with terminal lineage (%s)", async settled => {
  const { snapshot, row } = live(4);
  const { data } = snapshot;
  await open(snapshot);
  const settlements: ITennisLiveUpdateEvent["data"]["settlements"] = settled ? [{
    marketId: row.marketId, marketVersion: 1, marketType: row.marketType, target: row.target,
    settlementReason: "TENNIS_DECIDED", winningSelection: row.selectionId, settlementSequence: 5,
  }] : [];
  await service.upsertLiveEventMirror({ data: { ...data, sequence: 5, markets: [], settlements } });
  const next = { ...row, marketVersion: 2, quoteVersion: 1, selectionId: `${row.marketId}:2:HOME` };
  await service.upsertLiveEventMirror({ data: { ...data, sequence: 6, markets: data.markets.map(m => ({
    ...m, marketVersion: 2, quoteVersion: 1, selections: [{ ...m.selections[0], selectionId: next.selectionId }],
  })) } });
  await point(data, 7, at(-100));
  expect(await submit(placement(next, at(-800)))).toMatchObject({ status: settled ? "APPROVED" : "DECLINED" });
});

it("enforces the live builtin deny against the mirror inside Gateway", async () => {
  const { snapshot, row } = live(4);
  await open(snapshot);
  await point(snapshot.data, 5, at(-100));
  await mutatePolicy("CREATE", { expectedRevision: 1, requestId: "close-next-out", rule: {
    id: "deny-out", type: "DENY", enabled: true, scope: { marketTypes: [`LIVE:${row.marketType}`] }, parameters: {},
  } });
  expect(await submit(placement(row, at(-800)))).toMatchObject({ status: "DECLINED", riskReason: "RISK_DENY" });
});
