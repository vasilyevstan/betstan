const test = require("node:test");
const assert = require("node:assert/strict");
const { parseMarketBet, parseTennisMarketBet } = require("../build");

const selection = (marketId, rule) => ({
  origin: "TEMPLATE", marketId, outcomeKey: "HOME", rulesRevision: 1, quoteRevision: 3,
  templateId: "creator", templateVersion: 2, marketName: "Winner", label: "First player", terms: "One match",
  settlementMode: "FINAL_SCORE", pricingMethod: "SCORE_MODEL", rule,
});
const straight = selection("sets", { kind: "CORRECT_SET_SCORE", homeSets: 2, awaySets: 0 });
const match = selection("match", { kind: "MATCH_WINNER", player: "HOME" });
const quote = { sport: "TENNIS", schemaVersion: 2, kind: "BUILDER", eventId: "e", quoteId: "q",
  issuedAt: "2026-01-01T10:00:00.000Z", expiresAt: "2026-01-01T10:00:10.000Z", odds: 3.74, modelId: "tennis1", selections: [straight, match] };

test("frozen tennis Builders bind rules and revisions, keep existing quote limits, and reject football or manual substitutes", () => {
  const frozen = parseTennisMarketBet(JSON.parse(JSON.stringify(quote)));
  assert.deepEqual(frozen.selections, [match, straight]);
  assert.throws(() => parseMarketBet(quote));
  assert.throws(() => parseTennisMarketBet({ ...quote, sport: undefined }));
  for (const change of [{ selections: [match, match] }, { expiresAt: "2026-01-01T10:00:35.000Z" }, { modelId: undefined },
    { selections: [straight, { ...match, rule: { kind: "COMPARE", metric: "TOTAL_GOALS", comparison: "GT", value: 2.5 } }] },
    { selections: [straight, { ...match, settlementMode: "MANUAL", pricingMethod: "OPERATOR", rule: undefined }] }]) {
    assert.throws(() => parseTennisMarketBet({ ...quote, ...change }));
  }
});
