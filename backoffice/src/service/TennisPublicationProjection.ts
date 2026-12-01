import { isDeepStrictEqual as same } from "util";
import {
  generateTennisMarketOdds, marketDomainTime, marketKey, marketObject, marketRevision, marketText, MarketValidationError,
  parseTennisMarketConfiguration, parseTennisPricingModel, parseTennisRule, priceTennisCombination,
  TennisMarketPublication, tennisProductId, TennisProductType,
} from "@betstan/common";
import { Event } from "../model/Event";
import { cashBackAuthorityWritable } from "./CashBackSourceService";

function conflict(message: string): never { throw new MarketValidationError(message); }
const advance = { $inc: { cashBackAuthorityRevision: 1 }, $currentDate: { cashBackAuthorityAt: true as const } };

function validateNative(pub: Extract<TennisMarketPublication, { kind: "MODEL_RETAINED" }>) {
  marketObject(pub, ["schemaVersion", "sport", "kind", "eventId", "occurredAt", "model", "standardSelections"], "Model publication");
  const model = parseTennisPricingModel(pub.model);
  const ids = new Set<string>();
  if (!Array.isArray(pub.standardSelections) || pub.standardSelections.length !== 8) conflict("Incomplete native tennis publication");
  for (const pick of pub.standardSelections) {
    marketObject(pick, ["origin", "marketId", "outcomeKey", "rulesRevision", "quoteRevision", "templateId", "templateVersion",
      "marketName", "label", "terms", "settlementMode", "pricingMethod", "rule", "odds"], "Native tennis selection");
    if (pick.settlementMode !== "FINAL_SCORE" || pick.pricingMethod !== "SCORE_MODEL" || pick.origin !== "STANDARD"
      || pick.rulesRevision !== 1 || pick.quoteRevision !== 1 || pick.templateVersion !== 1 || pick.templateId !== pick.marketId) {
      conflict("Invalid native tennis selection identity");
    }
    const rule = parseTennisRule(pick.rule);
    const type = rule.kind === "MATCH_WINNER" ? TennisProductType.MATCH_WINNER
      : rule.kind === "OPENING_GAME_WINNER" ? TennisProductType.OPENING_GAME_WINNER
      : rule.kind === "CORRECT_SET_SCORE" ? TennisProductType.CORRECT_SET_SCORE : conflict("Non-native tennis rule");
    const productId = tennisProductId(pub.eventId, type);
    const side = rule.kind === "CORRECT_SET_SCORE" ? `SETS_${rule.homeSets}_${rule.awaySets}` : "player" in rule ? rule.player : undefined;
    if (pick.marketId !== productId || pick.outcomeKey !== `${productId}_${side}` || ids.has(pick.outcomeKey)
      || pick.odds !== priceTennisCombination(model, [rule])) conflict("Native tennis price or identity mismatch");
    marketText(pick.label, "Outcome label", 120);
    marketText(pick.marketName, "Market name", 120);
    marketText(pick.terms, "Terms", 2000);
    ids.add(pick.outcomeKey);
  }
}

/** Reordered fixture messages and active holds are retryable. A competing writer
 * that wins the CAS is re-read on delivery; exact repeats never advance the fence. */
export async function projectTennisPublication(pub: TennisMarketPublication) {
  if (pub.sport !== "TENNIS") conflict("Invalid publication sport");
  marketKey(pub.eventId, "Event id");
  marketDomainTime(pub.occurredAt, "Publication time");
  const source = await Event.findOne({ eventId: pub.eventId }).select("+tennisModelPublication +customMarkets +cashBackAuthorityRevision").lean();
  if (!source) throw new Error("Waiting for fixture creation");
  if (source.sport !== "TENNIS") conflict("Conflicting fixture sport");
  const filter = { _id: source._id, sport: "TENNIS", cashBackAuthorityRevision: source.cashBackAuthorityRevision ?? { $exists: false },
    $and: [cashBackAuthorityWritable] };
  if (pub.kind === "MODEL_RETAINED") {
    if (source.tennisModelPublication) {
      if (!same(source.tennisModelPublication, pub)) conflict("Conflicting retained model publication");
      return;
    }
    validateNative(pub);
    if (!same(source.tennisModel, pub.model)) conflict("Conflicting fixture pricing model");
    const write = await Event.updateOne({ ...filter, tennisModel: pub.model, tennisModelPublication: { $exists: false } },
      { ...advance, $set: { tennisModelPublication: pub } });
    if (!write.modifiedCount) throw new Error("Retained model publication fenced");
    return;
  }
  marketKey(pub.marketId, "Market id");
  marketRevision(pub.revision);
  const market = source.customMarkets?.find(m => m.marketId === pub.marketId);
  if (!market) conflict("Unknown tennis market");
  if (market.publishedMarket?.revision === pub.revision) {
    if (!same(market.publishedMarket, pub)) conflict("Conflicting immutable market receipt");
    return;
  }
  if (market.revision > pub.revision) return; // Superseded, never roll back the current receipt.
  const config = market.configuration;
  if (config?.schemaVersion !== 2 || market.revision !== pub.revision || config.revision !== pub.revision
    || config.eventId !== pub.eventId || config.marketId !== pub.marketId || config.configuredAt !== pub.occurredAt) conflict("Market publication identity mismatch");
  const target = { marketId: pub.marketId, revision: pub.revision, configuration: config, status: "PUBLISHING" };
  if (pub.kind === "MARKET_REJECTED") {
    marketText(pub.reason, "Rejection reason", 2000);
    if (market.status === "REJECTED" && market.publicationError === pub.reason) return;
    if (market.status !== "PUBLISHING") conflict("Conflicting market rejection");
    const write = await Event.updateOne({ ...filter, customMarkets: { $elemMatch: target } },
      { ...advance, $set: { "customMarkets.$.status": "REJECTED", "customMarkets.$.publicationError": pub.reason } });
    if (!write.modifiedCount) throw new Error("Market rejection fenced");
    return;
  }
  if (pub.kind !== "MARKET_AVAILABLE" || market.status !== "PUBLISHING") conflict("Unexpected tennis market publication");
  marketObject(pub, ["schemaVersion", "sport", "kind", "eventId", "marketId", "revision", "occurredAt", "configuration", "preview", "model"], "Market publication");
  if (!same(parseTennisMarketConfiguration(pub.configuration), config) || !same(pub.configuration, config)) conflict("Market configuration mismatch");
  const pricing = config.pricing;
  if (pricing.method === "SCORE_MODEL" ? !same(pub.model, source.tennisModel) : pub.model !== undefined) conflict("Market publication model mismatch");
  const expected = pricing.method === "SCORE_MODEL" ? generateTennisMarketOdds(config.template.definition, config.parameters, source.tennisModel)
    : { method: pricing.method, odds: pricing.odds };
  if (!same(expected, pub.preview)) conflict("Market publication price mismatch");
  const write = await Event.updateOne({ ...filter, customMarkets: { $elemMatch: target } }, { ...advance,
    $set: { "customMarkets.$.status": "PUBLISHED", "customMarkets.$.publishedConfiguration": config, "customMarkets.$.publishedMarket": pub },
    $unset: { "customMarkets.$.publicationError": 1 } });
  if (!write.modifiedCount) throw new Error("Market publication fenced");
}
