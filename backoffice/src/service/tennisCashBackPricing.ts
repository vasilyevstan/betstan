import { createHash } from "crypto";
import { isDeepStrictEqual } from "util";
import {
  BetKind, bindTennisRule, CashBackSelectionIdentity, CashBackSelectionQuote, marketOdds, marketSelectionKey,
  parseTennisMarketBet, parseTennisPricingModel, parseTennisRule, priceTennisCombination,
  CashBackSourceDenialReason, TennisMarketPublication, tennisProductId, TennisProductType, TennisRule,
} from "@betstan/common";
import { EventMarket } from "../model/EventMarket";

type Selection = Extract<CashBackSelectionIdentity<"TENNIS">, { betKind: BetKind.PRE_MATCH }>;
interface Authority {
  eventId: string; time: string; tennisModel?: unknown; cashBackAuthorityRevision?: number;
  tennisModelPublication?: Extract<TennisMarketPublication, { kind: "MODEL_RETAINED" }>;
  customMarkets?: (EventMarket & { publishedMarket?: Extract<TennisMarketPublication, { kind: "MARKET_AVAILABLE" }> })[];
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export class TennisPriceUnavailable extends Error {
  constructor(readonly reason: CashBackSourceDenialReason) { super(reason); }
}
const invalid = (reason: CashBackSourceDenialReason = "UNKNOWN_AUTHORITY"): never => { throw new TennisPriceUnavailable(reason); };
const nativeRule = (eventId: string, marketId: string, oddsId: string, expectedType?: TennisProductType): TennisRule => {
  const type = Object.values(TennisProductType).find(t => marketId === tennisProductId(eventId, t));
  if (!type || (expectedType && type !== expectedType)) return invalid();
  if (type === TennisProductType.CORRECT_SET_SCORE) {
    for (const [homeSets, awaySets] of [[2, 0], [2, 1], [1, 2], [0, 2]]) {
      if (oddsId === `${marketId}_SETS_${homeSets}_${awaySets}`) return { kind: "CORRECT_SET_SCORE", homeSets, awaySets };
    }
  } else {
    for (const player of ["HOME", "AWAY"] as const) {
      if (oddsId === `${marketId}_${player}`) return { kind: type === TennisProductType.MATCH_WINNER ? "MATCH_WINNER" : "OPENING_GAME_WINNER", player };
    }
  }
  return invalid();
};

function retainedModel(source: Authority) {
  const pub = source.tennisModelPublication;
  if (!pub || pub.kind !== "MODEL_RETAINED" || pub.schemaVersion !== 2 || pub.sport !== "TENNIS" ||
    pub.eventId !== source.eventId || !isDeepStrictEqual(parseTennisPricingModel(source.tennisModel), parseTennisPricingModel(pub.model))) return invalid();
  return pub;
}

function retainedNative(source: Authority, marketId: string, oddsId: string, expectedType?: TennisProductType) {
  const pub = retainedModel(source);
  const picks = pub.standardSelections.filter(s => s.origin === "STANDARD" && s.marketId === marketId && s.outcomeKey === oddsId);
  const pick = picks[0];
  if (picks.length !== 1 || pick.settlementMode !== "FINAL_SCORE" || pick.pricingMethod !== "SCORE_MODEL" ||
    pick.rulesRevision !== 1 || pick.quoteRevision !== 1 || pick.templateId !== marketId || pick.templateVersion !== 1 ||
    !isDeepStrictEqual(pick.rule, nativeRule(source.eventId, marketId, oddsId, expectedType)) ||
    priceTennisCombination(pub.model, [pick.rule]) !== pick.odds) return invalid();
  return pick;
}

/** Rebuild one price per original ticket row. Never multiply a Builder's constituent prices. */
export function tennisCashBackPrice(source: Authority, selection: Selection): Extract<CashBackSelectionQuote<"TENNIS">, { betKind: BetKind.PRE_MATCH }> {
  const { eventId, productId, oddsId, exposure, slipRowId } = selection;
  if (eventId !== source.eventId || !slipRowId) return invalid();
  const rules: TennisRule[] = [], artifacts: string[] = [];
  let operatorPrice: number | undefined;
  if (exposure.kind === "NATIVE") {
    if (!Object.values(TennisProductType).includes(exposure.productType) || oddsId !== `${productId}_${exposure.outcomeKey}`) return invalid();
    const pick = retainedNative(source, productId, oddsId, exposure.productType);
    rules.push(pick.rule);
    artifacts.push(hash(JSON.stringify([retainedModel(source).occurredAt, source.tennisModel, pick])));
  } else if (exposure.kind === "QUOTED") {
    const bet = parseTennisMarketBet(exposure.marketBet);
    if (bet.eventId !== eventId || productId !== (bet.kind === "BUILDER" ? `${eventId}-builder` : bet.selections[0].marketId) ||
      oddsId !== hash(JSON.stringify(bet.selections.map(marketSelectionKey))).slice(0, 32)) return invalid();
    if (bet.modelId && bet.modelId !== retainedModel(source).model.id) return invalid();
    for (const pick of bet.selections) {
      if (pick.origin === "STANDARD") {
        const current = retainedNative(source, pick.marketId, pick.outcomeKey);
        if (pick.settlementMode !== "FINAL_SCORE" || pick.rulesRevision !== 1 || pick.quoteRevision !== 1 ||
          pick.templateId !== pick.marketId || pick.templateVersion !== 1 ||
          current.terms !== pick.terms || !isDeepStrictEqual(current.rule, pick.rule)) return invalid();
        rules.push(current.rule);
        artifacts.push(hash(JSON.stringify([retainedModel(source).occurredAt, source.tennisModel, current])));
        continue;
      }
      const markets = source.customMarkets?.filter(m => m.marketId === pick.marketId);
      if (markets?.length !== 1) return invalid();
      const m = markets[0];
      if (m.decision || m.resultPublicationPending) return invalid("RESOLVED");
      if (m.availability === "SUSPENDED") return invalid("SUSPENDED");
      if (m.status === "PUBLISHING" || m.publicationPending) return invalid("AUTHORITY_CHANGE_PENDING");
      if (m.status !== "PUBLISHED" || m.availability !== "OPEN") return invalid();
      // This is a validated publication receipt, not a draft authoring
      // request. Require the exact retained configuration on both copies.
      const config = m.publishedConfiguration;
      const pub = m.publishedMarket;
      if (config?.schemaVersion !== 2 || config.sport !== "TENNIS" ||
        config.template.definition.schemaVersion !== 2 || config.template.definition.sport !== "TENNIS" ||
        !pub || pub.kind !== "MARKET_AVAILABLE" || pub.schemaVersion !== 2 || pub.sport !== "TENNIS" ||
        pub.marketId !== pick.marketId || pub.eventId !== eventId || pub.revision !== config.revision ||
        pub.occurredAt !== config.configuredAt || !Number.isSafeInteger(config.revision) ||
        !isDeepStrictEqual(config, pub.configuration) || !isDeepStrictEqual(config, m.configuration)) return invalid();
      const { template, pricing } = config;
      const outcomes = template.definition.outcomes.filter(o => o.key === pick.outcomeKey);
      if (outcomes.length !== 1 || config.eventId !== eventId || config.marketId !== pick.marketId || config.availability !== "OPEN" ||
        m.revision !== config.revision || config.revision < pick.quoteRevision || config.rulesRevision !== pick.rulesRevision ||
        config.rulesRevision !== m.rulesRevision || template.id !== pick.templateId || template.version !== pick.templateVersion ||
        template.definition.terms !== pick.terms || template.definition.settlementMode !== pick.settlementMode ||
        pricing.method !== pick.pricingMethod) return invalid("QUOTE_CHANGED");
      if (pick.settlementMode === "FINAL_SCORE") {
        const rule = outcomes[0].rule;
        const current = rule && "sets" in rule && typeof rule.sets !== "number"
          ? bindTennisRule(rule, config.parameters) : parseTennisRule(rule);
        if (!isDeepStrictEqual(pick.rule, current)) return invalid();
      }
      artifacts.push(hash(JSON.stringify(pub)));
      const publicOdds = marketOdds(pub.preview.odds[pick.outcomeKey]);
      if (pub.preview.method !== pricing.method) return invalid();
      if (pricing.method === "OPERATOR") {
        if (publicOdds !== pricing.odds[pick.outcomeKey]) return invalid();
        operatorPrice = publicOdds;
      } else if (pick.settlementMode === "FINAL_SCORE") {
        if (pub.preview.method !== "SCORE_MODEL" || pub.preview.modelId !== bet.modelId ||
          !isDeepStrictEqual(parseTennisPricingModel(pub.model), retainedModel(source).model) ||
          priceTennisCombination(pub.model, [pick.rule]) !== publicOdds) return invalid();
        rules.push(pick.rule);
      }
      else return invalid();
    }
  } else return invalid();
  const odds = operatorPrice ?? priceTennisCombination(source.tennisModel, rules);
  if (!Number.isFinite(odds) || odds < 1) return invalid();
  return { betKind: BetKind.PRE_MATCH, sport: "TENNIS", eventId, slipRowId, productId, oddsId, exposure,
    odds: String(odds), quoteValidUntil: new Date(source.time).toISOString(),
    quoteFingerprint: hash(JSON.stringify([selection.sport, eventId, slipRowId, productId, oddsId, exposure,
      source.cashBackAuthorityRevision, artifacts, source.time, odds])) };
}
