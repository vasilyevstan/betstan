import { MarketValidationError, parseTennisManualMarketDecision, parseTennisMarketDefinition, TennisSelectionSnapshot } from "@betstan/common";
import { ManualMarketLedger } from "../model/ManualMarketLedger";

export async function tennisManualGrade(eventId: string, pick: TennisSelectionSnapshot) {
  const record = await ManualMarketLedger.findOne({
    eventId, marketId: pick.marketId, rulesRevision: pick.rulesRevision,
    "template.definition.sport": "TENNIS",
  }).lean();
  if (!record) return;
  const def = parseTennisMarketDefinition(record.template.definition);
  const decision = parseTennisManualMarketDecision(record.decision, def);
  if (record.template.id !== pick.templateId || record.template.version !== pick.templateVersion ||
    def.name !== pick.marketName || def.terms !== pick.terms ||
    def.outcomes.find(o => o.key === pick.outcomeKey)?.label !== pick.label ||
    decision.eventId !== eventId || decision.marketId !== pick.marketId ||
    decision.rulesRevision !== pick.rulesRevision || decision.reviewedRevision < pick.quoteRevision) {
    throw new MarketValidationError("Manual result does not match the frozen tennis selection");
  }
  const result = decision.result === "VOID" ? "VOID" : decision.winningOutcomeKeys.includes(pick.outcomeKey) ? "WIN" : "LOSS";
  return { occurredAt: decision.decidedAt, result } as const;
}
