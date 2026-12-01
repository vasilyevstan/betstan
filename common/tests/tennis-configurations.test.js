const test = require("node:test");
const assert = require("node:assert/strict");
const c = require("../build");

const model = c.createTennisPricingModel("match");
const when = "2026-01-02T03:04:05.000Z";
const definition = { schemaVersion: 2, sport: "TENNIS", name: "Total sets", settlementMode: "FINAL_SCORE",
  outcomeMode: "EXCLUSIVE", coverage: "COMPLETE", terms: "Best of three sets",
  parameters: [{ key: "count", label: "Sets", minimum: 2, maximum: 3, defaultValue: 3 }],
  outcomes: [{ key: "under", label: "Under 2.5", rule: { kind: "TOTAL_SETS", sets: 2 } },
    { key: "over", label: "Over 2.5", rule: { kind: "TOTAL_SETS", sets: { parameter: "count" } } }] };

test("validates tennis template coverage and prices Over 2.5 from the same model as its frozen Builder rule", () => {
  const config = c.parseTennisMarketConfiguration({ sport: "TENNIS", schemaVersion: 2, eventId: "match", marketId: "total-sets",
    revision: 2, rulesRevision: 1, template: { id: "totals", version: 1, publishedAt: when, definition },
    configuredAt: when, parameters: { count: 3 }, pricing: { method: "SCORE_MODEL" }, availability: "OPEN" });
  const preview = c.generateTennisMarketOdds(config.template.definition, config.parameters, model);
  assert.equal(preview.odds.over, c.priceTennisCombination(model, [{ kind: "TOTAL_SETS", sets: 3 }]));
  assert.throws(() => c.parseTennisMarketConfiguration({ ...config, parameters: { count: 2 },
    pricing: { method: "OPERATOR", odds: { under: 2, over: 2 } } }), /overlap|uncovered/);
  assert.ok(Math.abs(1 - preview.probabilities.over - preview.probabilities.under) < 1e-10);
  assert.throws(() => c.generateTennisMarketOdds(definition, { count: 2 }, model), /overlap|uncovered/);
  assert.throws(() => c.generateTennisMarketOdds(definition, { count: 2.5 }, model));
  assert.throws(() => c.parseEventMarketConfiguration(config));
  assert.throws(() => c.parseTennisMarketDefinition({ ...definition, outcomes: [{ key: "a", label: "a", rule: { kind: "COMPARE", metric: "TOTAL_GOALS", comparison: "GT", value: 2.5 } }] }));
});

test("manual tennis templates retain explicit odds and do not claim a score-model price", () => {
  const manual = c.parseTennisMarketDefinition({ ...definition, settlementMode: "MANUAL", parameters: [], outcomes: definition.outcomes.map(({ key, label }) => ({ key, label })) });
  assert.deepEqual(c.parseMarketPricingInstruction(manual, { method: "OPERATOR", odds: { under: 1.8, over: 2.25 } }).odds, { under: 1.8, over: 2.25 });
  assert.throws(() => c.parseMarketPricingInstruction(manual, { method: "SCORE_MODEL" }));
  assert.throws(() => c.generateTennisMarketOdds(manual, {}, model));
  const decision = { schemaVersion: 1, decisionId: "choice", eventId: "match", marketId: "total-sets", rulesRevision: 1,
    reviewedRevision: 2, decidedAt: when, result: "SETTLED", winningOutcomeKeys: ["over"] };
  assert.deepEqual(c.parseTennisManualMarketDecision(decision, manual), decision);
  assert.throws(() => c.parseTennisManualMarketDecision({ ...decision, rulesRevision: 3 }, manual), /postdate/);
  assert.throws(() => c.parseTennisManualMarketDecision({ ...decision, winningOutcomeKeys: ["over", "under"] }, manual));
  assert.throws(() => c.parseTennisManualMarketDecision(decision, definition));
});

test("a disposition cannot stand in for a payable match result", () => {
  const data = { sport: "TENNIS", eventId: "match", requestId: "requested", receivedAt: when, expectedRevision: 0, decidedAt: when, disposition: "STALE", reason: "The match advanced" };
  assert.deepEqual(c.parseTennisResultDisposition(data), data);
  assert.throws(() => c.parseTennisResultEvent({ sender: "gamemaster_tennis_result_disposition", data }));
  assert.throws(() => c.parseTennisResultDisposition({ ...data, decidedAt: "2025-01-01T00:00:00.000Z" }));
  assert.throws(() => c.parseTennisResultDisposition({ ...data, receivedAt: "+010000-01-01T00:00:00.000Z" }));
});

test("a live result binds the frozen choice as well as the occurrence, and cannot relabel a loss as a win", () => {
  const marketType = c.TennisLiveMarketType.NEXT_OUT, target = { kind: "OUT", occurrence: 4 };
  const marketId = c.tennisLiveMarketId("match", marketType, target);
  const row = { sport: "TENNIS", betKind: c.BetKind.LIVE, id: "row", eventId: "match", productId: marketId,
    oddsId: "accepted", marketType, marketId, target, marketVersion: 1, outcomeKey: "HOME", selectionId: `${marketId}:1:HOME` };
  const data = { sport: "TENNIS", betKind: c.BetKind.LIVE, slipRowId: "row", eventId: "match", productId: marketId,
    oddsId: "accepted", marketId, marketType, marketVersion: 1, outcomeKey: "HOME", result: c.ResultingStatus.ROW_LOSS,
    winningSelection: `${marketId}:1:AWAY`, settlementSequence: 11, settlementReason: "TENNIS_DECIDED" };
  c.assertTennisRowResult(row, data);
  assert.throws(() => c.assertTennisRowResult(row, { ...data, winningSide: "DRAW" }));
  assert.throws(() => c.assertTennisRowResult(row, { ...data, result: c.ResultingStatus.ROW_WIN }));
  assert.throws(() => c.assertTennisRowResult(row, { ...data, marketId: c.tennisLiveMarketId("match", marketType, { ...target, occurrence: 5 }) }));
});

test("a manual tennis final cannot void a native match winner as unproved", () => {
  const type = c.TennisProductType.MATCH_WINNER, productId = c.tennisProductId("match", type);
  const row = { sport: "TENNIS", id: "row", eventId: "match", betKind: c.BetKind.PRE_MATCH,
    productType: type, outcomeKey: "HOME", productId, oddsId: `${productId}_HOME` };
  const data = { ...row, slipRowId: "row", result: c.ResultingStatus.ROW_VOID, settlementReason: "TENNIS_MANUAL_UNPROVED" };
  assert.throws(() => c.assertTennisRowResult(row, data));
  c.assertTennisRowResult(row, { ...data, settlementReason: c.LiveSettlementReason.ACCUMULATOR_SETTLED });
});
