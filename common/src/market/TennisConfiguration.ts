import type { EventMarketConfiguration, MarketPublication, MarketTemplateVersion } from "../event/IMarketEvent";
import { bindMarketParameters, MarketDefinitionFields, marketKey, marketObject, MarketOperand, MarketValidationError, parseDefinitionFields } from "./MarketRules";
import { marketDomainTime, marketRevision, parseDecisionForDefinition } from "./MarketBet";
import { parseMarketPricingInstruction } from "./MarketConfiguration";
import { MARKET_MARGIN, MarketOddsPreview, MAX_MARKET_ODDS, MIN_MARKET_ODDS } from "./MarketPricing";
import { matchesTennisRule, parseTennisPricingModel, parseTennisRule, tennisPriceCells, TennisPriceCell, TennisPricingModel, TennisRule } from "./TennisPricing";
import type { TennisSelectionSnapshot } from "./MarketBet";

type ParametricRule = Exclude<TennisRule, { kind: "PLAYER_SETS" | "TOTAL_SETS" }> |
  { kind: "PLAYER_SETS"; player: "HOME" | "AWAY"; sets: MarketOperand } | { kind: "TOTAL_SETS"; sets: MarketOperand };
export interface TennisMarketDefinition extends MarketDefinitionFields<ParametricRule> { schemaVersion: 2; sport: "TENNIS" }
export interface TennisMarketTemplateVersion extends Omit<MarketTemplateVersion, "definition"> { definition: TennisMarketDefinition }
export interface TennisMarketConfiguration extends Omit<EventMarketConfiguration, "schemaVersion" | "template"> {
  schemaVersion: 2; sport: "TENNIS"; template: TennisMarketTemplateVersion;
}
type TennisPublication<K extends MarketPublication["kind"]> = Omit<Extract<MarketPublication, { kind: K }>,
  "schemaVersion" | "configuration" | "model" | "standardSelections"> & { schemaVersion: 2; sport: "TENNIS" };
export type TennisMarketPublication =
  | (TennisPublication<"MODEL_RETAINED"> & { model: TennisPricingModel; standardSelections: Array<TennisSelectionSnapshot & { odds: number }> })
  | (TennisPublication<"MARKET_AVAILABLE"> & { configuration: TennisMarketConfiguration; model?: TennisPricingModel })
  | TennisPublication<"MARKET_REJECTED">;

function templateRule(raw: unknown, keys: Set<string>): ParametricRule {
  if (raw && typeof raw === "object" && "sets" in raw && raw.sets && typeof raw.sets === "object") {
    const r = marketObject(raw, ["kind", "sets", "player"], "Parametric tennis rule");
    const parameter = marketKey(marketObject(raw.sets, ["parameter"], "Parameter reference").parameter, "Parameter");
    if (!keys.has(parameter)) throw new MarketValidationError("Unknown tennis rule parameter");
    if (r.kind === "TOTAL_SETS" && r.player === undefined) return { kind: r.kind, sets: { parameter } };
    if (r.kind === "PLAYER_SETS" && (r.player === "HOME" || r.player === "AWAY")) return { kind: r.kind, player: r.player, sets: { parameter } };
    throw new MarketValidationError("Only player sets and total sets accept a set-count parameter");
  }
  return parseTennisRule(raw);
}

export function bindTennisRule(raw: unknown, parameters: Record<string, number>): TennisRule {
  const rule = templateRule(raw, new Set(Object.keys(parameters)));
  if ("sets" in rule && typeof rule.sets !== "number") return parseTennisRule({ ...rule, sets: parameters[rule.sets.parameter] });
  return parseTennisRule(rule);
}

const possibleResults: TennisPriceCell[] = [];
for (const [homeSets, awaySets] of [[2, 0], [2, 1], [1, 2], [0, 2]]) {
  for (const openingGameWinner of ["HOME", "AWAY"] as const) {
    possibleResults.push({ homeSets, awaySets, openingGameWinner, probability: 1 / 8 });
  }
}

function classifyResults(definition: TennisMarketDefinition, parameters: Record<string, number>, cells: TennisPriceCell[]) {
  const rules = definition.outcomes.map(o => bindTennisRule(o.rule, parameters));
  const masses = rules.map(() => 0), count = rules.map(() => 0);
  let unlistedProbability = 0;
  for (const c of cells) {
    let winners = 0;
    for (const [index, rule] of rules.entries()) if (matchesTennisRule(rule, c) === true) {
      winners++; count[index]++; masses[index] += c.probability;
    }
    if (definition.outcomeMode === "EXCLUSIVE" && winners > 1) throw new MarketValidationError("Exclusive tennis outcomes overlap");
    if (!winners && definition.coverage === "COMPLETE") throw new MarketValidationError("Complete tennis outcomes leave an uncovered result");
    if (!winners) unlistedProbability += c.probability;
  }
  if (count.some(n => !n || n === cells.length)) throw new MarketValidationError("Tennis outcome is impossible or already certain");
  return { masses, unlistedProbability };
}

export function parseTennisMarketDefinition(raw: unknown): TennisMarketDefinition {
  const d = marketObject(raw, ["schemaVersion", "sport", "name", "settlementMode", "outcomeMode", "coverage", "terms", "parameters", "outcomes"], "Tennis market definition");
  if (d.schemaVersion !== 2 || d.sport !== "TENNIS") throw new MarketValidationError("Expected a pre-match tennis definition");
  const fields = parseDefinitionFields(d, templateRule);
  const defaults = Object.fromEntries(fields.parameters.map(p => [p.key, p.defaultValue]));
  const definition: TennisMarketDefinition = { schemaVersion: 2, sport: "TENNIS", ...fields };
  if (definition.settlementMode === "FINAL_SCORE") classifyResults(definition, defaults, possibleResults);
  return definition;
}

export function parseTennisMarketConfiguration(raw: unknown): TennisMarketConfiguration {
  const d = marketObject(raw, ["schemaVersion", "sport", "marketId", "eventId", "revision", "rulesRevision", "template",
    "parameters", "availability", "pricing", "configuredAt"], "Tennis market configuration");
  if (d.schemaVersion !== 2 || d.sport !== "TENNIS" || (d.availability !== "OPEN" && d.availability !== "SUSPENDED")) {
    throw new MarketValidationError("Invalid tennis configuration or availability");
  }
  const t = marketObject(d.template, ["id", "version", "definition", "publishedAt"], "Tennis template version");
  const definition = parseTennisMarketDefinition(t.definition);
  const revision = marketRevision(d.revision), rulesRevision = marketRevision(d.rulesRevision);
  if (rulesRevision > revision) throw new MarketValidationError("Rules refer to a future configuration revision");
  const parameters = bindMarketParameters(definition, d.parameters);
  if (definition.settlementMode === "FINAL_SCORE") classifyResults(definition, parameters, possibleResults);
  return { schemaVersion: 2, sport: "TENNIS", availability: d.availability, marketId: marketKey(d.marketId, "Market id"),
    eventId: marketKey(d.eventId, "Event id"), revision, rulesRevision, parameters, configuredAt: marketDomainTime(d.configuredAt, "Configuration time"),
    pricing: parseMarketPricingInstruction(definition, d.pricing), template: { id: marketKey(t.id, "Template id"), version: marketRevision(t.version),
      definition, publishedAt: marketDomainTime(t.publishedAt, "Template publication time") } };
}

export function parseTennisManualMarketDecision(value: unknown, definition: unknown) {
  const decision = parseDecisionForDefinition(value, parseTennisMarketDefinition(definition));
  if (decision.rulesRevision > decision.reviewedRevision) throw new MarketValidationError("Decision rules postdate reviewed configuration");
  return decision;
}

export function generateTennisMarketOdds(raw: unknown, values: unknown, modelValue: unknown): MarketOddsPreview {
  const definition = parseTennisMarketDefinition(raw), model = parseTennisPricingModel(modelValue);
  if (definition.settlementMode !== "FINAL_SCORE") throw new MarketValidationError("Manual tennis outcomes have no modeled probability");
  const parameters = bindMarketParameters(definition, values);
  const { masses, unlistedProbability } = classifyResults(definition, parameters, tennisPriceCells(model));
  const odds: Record<string, number> = {}, probabilities: Record<string, number> = {};
  definition.outcomes.forEach(({ key }, i) => {
    probabilities[key] = masses[i];
    odds[key] = Math.min(MAX_MARKET_ODDS, Math.max(MIN_MARKET_ODDS, Math.round(100 / (masses[i] * MARKET_MARGIN)) / 100));
  });
  return { method: "SCORE_MODEL", modelId: model.id, odds, probabilities, unlistedProbability };
}
