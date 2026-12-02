import axios from "axios";
import {
  BetKind, bindScoreRule, BUILDER_PRODUCT_NAME, CUSTOM_MARKET_PRODUCT_NAME, EventPhase, EventStatus,
  EventVisibility, MarketBet, marketKey, marketObject, marketRevision,
  marketSelectionKey, MarketSelectionSnapshot, MarketValidationError, MAX_BUILDER_SELECTIONS,
  parseMarketBet, parseMarketSelectionIdentity, parseScorePricingModel, priceScoreCombination, TennisMarketBet, parseTennisMarketBet,
  bindTennisRule, priceTennisCombination, SportOddsSelectedEvent, TennisSelectionSnapshot,
} from "@betstan/common";
import { MarketQuote } from "../model/Market";
import {
  availableMarketProjections, findMarketEvent, MarketEvent, marketFingerprint, standardSelections, tennisStandardSelections,
} from "./MarketProjectionService";

export class MarketUnavailableError extends Error {}
export class MarketAuthorityUnavailableError extends Error {}
export const marketsEnabled = () => process.env.EXTENSIBLE_MARKETS_ENABLED === "true";
export function requireMarketWriting(): void {
  if (!marketsEnabled()) throw new MarketAuthorityUnavailableError("New custom markets are not enabled");
}

function assertEventAvailable(event: MarketEvent | null): asserts event is MarketEvent {
  if (!event || event.visibility !== EventVisibility.ONLINE || event.status === EventStatus.RESULTED
    || !Number.isFinite(new Date(event.time).getTime()) || new Date(event.time).getTime() <= Date.now()
    || (event.live && event.live.phase !== EventPhase.PRE_MATCH)) {
    throw new MarketUnavailableError("This event is no longer available for pre-match bets");
  }
}

export async function assertSourceAvailable(eventId: string, selections: ReadonlyArray<Pick<MarketSelectionSnapshot, "origin" | "marketId" | "quoteRevision" | "rulesRevision">>): Promise<void> {
  const serviceUrl = process.env.BACKOFFICE_SERVICE_URL;
  if (!serviceUrl) throw new MarketAuthorityUnavailableError("Market authority is not configured");
  const url = new URL(`/api/backoffice/events/${encodeURIComponent(eventId)}/markets/validate`, serviceUrl);
  if (!["http:", "https:"].includes(url.protocol)) throw new MarketAuthorityUnavailableError("Market authority requires HTTP or HTTPS");
  let available: unknown;
  try {
    const response = await axios.post<unknown>(url.toString(), {
      markets: selections.filter(selection => selection.origin === "TEMPLATE").map(selection => ({
        marketId: selection.marketId, revision: selection.quoteRevision, rulesRevision: selection.rulesRevision,
      })),
    }, { timeout: 3000, maxContentLength: 16384, maxRedirects: 0 });
    available = marketObject(response.data, ["available"], "Market authority response").available;
    if (typeof available !== "boolean") throw new Error("Missing authoritative availability");
  } catch (error) {
    console.error("market_authority_unavailable", error instanceof Error ? error.message : "Invalid authority response");
    throw new MarketAuthorityUnavailableError("Market availability could not be verified; try again");
  }
  if (!available) throw new MarketUnavailableError("A market changed, is suspended, or has already settled; refresh its prices");
}

export async function marketCatalog(eventId: string) {
  const event = await findMarketEvent(eventId);
  if (!event) throw new MarketUnavailableError("Event not found");
  const projections = await availableMarketProjections(eventId);
  return {
    enabled: marketsEnabled(),
    event: { eventId, name: event.name, time: event.time, status: event.status, visibility: event.visibility,
      ...(event.sport ? { sport: event.sport } : {}), ...(event.sport === "TENNIS" ? {
        home: event.home, away: event.away, liveEnabled: event.liveEnabled !== false,
        resultRevision: event.live?.sequence ?? 0,
        completedSets: event.live?.tennisScore?.sets ?? [],
      } : event.liveEnabled === false ? { liveEnabled: false } : {}) },
    hasRetainedModel: Boolean(event.sport === "TENNIS" ? event.tennisModel : event.pricingModel),
    standardMarkets: event.products.map(product => ({ marketId: product.id, marketType: product.type })),
    standardSelections: event.sport === "TENNIS" ? (event.tennisModel ? tennisStandardSelections(event) : []) : standardSelections(event),
    markets: projections.flatMap(record => record.publication?.kind === "MARKET_AVAILABLE"
      && (record.publication.schemaVersion === 2) === (event.sport === "TENNIS") ? [{
      configuration: record.publication.configuration, preview: record.publication.preview,
      builderEligible: record.publication.configuration.pricing.method === "SCORE_MODEL",
    }] : []),
  };
}

function requestedSelections(values: unknown) {
  if (!Array.isArray(values) || !values.length || values.length > MAX_BUILDER_SELECTIONS) {
    throw new MarketValidationError("Choose 1-10 selections");
  }
  const requested = values.map(value => {
    const input = marketObject(value, ["origin", "marketId", "outcomeKey", "quoteRevision"], "Requested selection");
    return {
      ...parseMarketSelectionIdentity({ origin: input.origin, marketId: input.marketId, outcomeKey: input.outcomeKey }),
      quoteRevision: marketRevision(input.quoteRevision),
    };
  }).sort((a, b) => marketSelectionKey(a).localeCompare(marketSelectionKey(b)));
  if (new Set(requested.map(marketSelectionKey)).size !== requested.length) {
    throw new MarketValidationError("A selection cannot appear twice");
  }
  return requested;
}

async function priceSelections(event: MarketEvent, requested: ReturnType<typeof requestedSelections>, kind: "SINGLE" | "BUILDER") {
  if ((kind === "SINGLE" && requested.length !== 1) || (kind === "BUILDER" && requested.length < 2)) {
    throw new MarketValidationError("A single needs one selection; a Builder needs 2-10 selections");
  }
  if (event.sport === "TENNIS") {
    const catalogue = requested.some(s => s.origin === "STANDARD") ? tennisStandardSelections(event) : [];
    const projections = requested.some(s => s.origin === "TEMPLATE") ? await availableMarketProjections(event.eventId) : [];
    const resolved = requested.map((identity): { selection: TennisSelectionSnapshot; odds: number } => {
      if (identity.origin === "TEMPLATE") {
        const pub = projections.find(p => p.marketId === identity.marketId)?.publication;
        if (pub?.kind !== "MARKET_AVAILABLE" || pub.schemaVersion !== 2 || pub.revision !== identity.quoteRevision
          || pub.configuration.availability !== "OPEN") throw new MarketUnavailableError("Market prices changed or the market is suspended");
        const { template, pricing, parameters, rulesRevision } = pub.configuration;
        const { definition } = template;
        const outcome = definition.outcomes.find(o => o.key === identity.outcomeKey);
        if (!outcome) throw new MarketValidationError("Unknown tennis outcome");
        const details = { ...identity, rulesRevision, templateId: template.id, templateVersion: template.version,
          marketName: definition.name, label: outcome.label, terms: definition.terms };
        const selection: TennisSelectionSnapshot = definition.settlementMode === "MANUAL"
          ? { ...details, settlementMode: "MANUAL", pricingMethod: "OPERATOR" }
          : { ...details, settlementMode: "FINAL_SCORE", pricingMethod: pricing.method, rule: bindTennisRule(outcome.rule, parameters) };
        const odds = pub.preview.odds[outcome.key];
        if (selection.settlementMode === "FINAL_SCORE" && selection.pricingMethod === "SCORE_MODEL"
          && (pub.model?.id !== event.tennisModel?.id || priceTennisCombination(event.tennisModel, [selection.rule]) !== odds)) {
          throw new MarketUnavailableError("Tennis selection no longer matches its retained model");
        }
        return { selection, odds };
      }
      const current = catalogue.find(s => marketSelectionKey(s) === marketSelectionKey(identity) && s.quoteRevision === identity.quoteRevision);
      if (!current || current.settlementMode !== "FINAL_SCORE" || current.pricingMethod !== "SCORE_MODEL"
          || priceTennisCombination(event.tennisModel, [current.rule]) !== current.odds) {
        throw new MarketUnavailableError("Tennis selection has no matching retained price");
      }
      const { odds, ...selection } = current;
      return { selection, odds };
    });
    const selections = resolved.map(r => r.selection);
    const rules = selections.flatMap(s => s.settlementMode === "FINAL_SCORE" && s.pricingMethod === "SCORE_MODEL" ? [s.rule] : []);
    if (kind === "BUILDER" && rules.length !== selections.length) throw new MarketValidationError("Only modeled selections can enter a tennis Builder");
    return { schemaVersion: 2 as const, sport: "TENNIS" as const, selections, ...(rules.length ? { modelId: event.tennisModel.id } : {}),
      odds: kind === "SINGLE" ? resolved[0].odds : priceTennisCombination(event.tennisModel, rules) };
  }
  const standard = standardSelections(event);
  const custom = await availableMarketProjections(event.eventId);
  const resolved: Array<{ selection: MarketSelectionSnapshot; odds: number }> = requested.map(identity => {
    if (identity.origin === "STANDARD") {
      const current = standard.find(item => marketSelectionKey(item) === marketSelectionKey(identity));
      if (!current || identity.quoteRevision !== current.quoteRevision) {
        throw new MarketUnavailableError("The standard selection has no matching retained price");
      }
      const { odds, ...selection } = current;
      if (selection.settlementMode !== "FINAL_SCORE"
        || priceScoreCombination(event.pricingModel, [selection.rule]) !== odds) {
        throw new MarketUnavailableError("The standard selection no longer matches its retained model");
      }
      return { selection, odds };
    }
    const publication = custom.find(item => item.marketId === identity.marketId)?.publication;
    if (publication?.kind !== "MARKET_AVAILABLE" || publication.schemaVersion !== 1 || publication.revision !== identity.quoteRevision
      || publication.configuration.availability !== "OPEN") {
      throw new MarketUnavailableError("Market prices changed or the market is suspended");
    }
    const configuration = publication.configuration;
    const definition = configuration.template.definition;
    const outcome = definition.outcomes.find(item => item.key === identity.outcomeKey);
    if (!outcome) throw new MarketValidationError("Unknown market outcome");
    const details = {
      ...identity, rulesRevision: configuration.rulesRevision, templateId: configuration.template.id,
      templateVersion: configuration.template.version, marketName: definition.name,
      label: outcome.label, terms: definition.terms,
    };
    const selection: MarketSelectionSnapshot = definition.settlementMode === "MANUAL"
      ? { ...details, settlementMode: "MANUAL", pricingMethod: "OPERATOR" }
      : { ...details, settlementMode: "FINAL_SCORE", pricingMethod: configuration.pricing.method,
        rule: bindScoreRule(outcome.rule, configuration.parameters) };
    if (selection.pricingMethod === "SCORE_MODEL" && publication.model?.id !== event.pricingModel?.id) {
      throw new MarketUnavailableError("Market model identity changed");
    }
    return { selection, odds: publication.preview.odds[identity.outcomeKey] };
  });
  const selections = resolved.map(item => item.selection);
  const rules = selections.flatMap(selection =>
    selection.settlementMode === "FINAL_SCORE" && selection.pricingMethod === "SCORE_MODEL" ? [selection.rule] : []);
  if (kind === "BUILDER" && rules.length !== selections.length) {
    throw new MarketValidationError("Manual and overridden prices cannot enter a same-match Builder");
  }
  return { schemaVersion: 1 as const, selections, odds: kind === "BUILDER" ? priceScoreCombination(event.pricingModel, rules) : resolved[0].odds,
    ...(rules.length ? { modelId: parseScorePricingModel(event.pricingModel).id } : {}) };
}

const parseQuote = (raw: unknown): MarketBet | TennisMarketBet =>
  raw && typeof raw === "object" && "sport" in raw && raw.sport === "TENNIS" ? parseTennisMarketBet(raw) : parseMarketBet(raw);

export async function createMarketQuote(ownerId: string, eventId: string, value: unknown): Promise<MarketBet | TennisMarketBet> {
  requireMarketWriting();
  const input = marketObject(value, ["requestId", "kind", "selections"], "Quote request");
  if (input.kind !== "SINGLE" && input.kind !== "BUILDER") throw new MarketValidationError("Choose a single or a Builder");
  const requestId = marketKey(input.requestId, "Request id");
  const event = await findMarketEvent(eventId);
  assertEventAvailable(event);
  const requested = requestedSelections(input.selections);
  const requestFingerprint = marketFingerprint({ eventId, kind: input.kind, selections: requested });
  const quoteId = marketFingerprint([ownerId, requestId]).slice(0, 32);
  const existing = await MarketQuote.findOne({ quoteId, ownerId }).select("+requestFingerprint").lean();
  if (existing) {
    if (existing.requestFingerprint !== requestFingerprint) throw new MarketUnavailableError("Request id was already used for a different quote");
    return validateMarketQuote(ownerId, existing.quote);
  }
  const terms = await priceSelections(event, requested, input.kind);
  await assertSourceAvailable(eventId, terms.selections);
  assertEventAvailable(event);
  const issuedAt = new Date();
  const expiresAt = new Date(Math.min(issuedAt.getTime() + 30_000, new Date(event.time).getTime()));
  const quote = parseQuote({
    ...terms, kind: input.kind, eventId, quoteId, issuedAt: issuedAt.toISOString(), expiresAt: expiresAt.toISOString(),
  });
  try { await MarketQuote.create({ quoteId, ownerId, requestFingerprint, quote }); }
  catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === 11000)) throw error;
    const winner = await MarketQuote.findOne({ quoteId, ownerId }).select("+requestFingerprint").lean();
    if (!winner || winner.requestFingerprint !== requestFingerprint) {
      throw new MarketUnavailableError("Concurrent quote request used different selections");
    }
    return validateMarketQuote(ownerId, winner.quote);
  }
  return quote;
}

export async function validateMarketQuote(ownerId: string, value: unknown): Promise<MarketBet | TennisMarketBet> {
  requireMarketWriting();
  const quote = parseQuote(value);
  const stored = await MarketQuote.findOne({ quoteId: quote.quoteId, ownerId }).lean();
  if (!stored || marketFingerprint(parseQuote(stored.quote)) !== marketFingerprint(quote)) {
    throw new MarketUnavailableError("Quote does not match the owner's issued price and selections");
  }
  const event = await findMarketEvent(quote.eventId);
  assertEventAvailable(event);
  if ((quote.schemaVersion === 2) !== (event.sport === "TENNIS") ||
      (quote.modelId !== undefined && quote.modelId !== (event.sport === "TENNIS" ? event.tennisModel : event.pricingModel)?.id)) {
    throw new MarketUnavailableError("The retained pricing model changed");
  }
  const requested = requestedSelections(quote.selections.map(selection => ({
    origin: selection.origin, marketId: selection.marketId, outcomeKey: selection.outcomeKey,
    quoteRevision: selection.quoteRevision,
  })));
  const terms = await priceSelections(event, requested, quote.kind);
  if (marketFingerprint(parseQuote({ ...quote, ...terms })) !== marketFingerprint(quote)) {
    throw new MarketUnavailableError("The frozen selections no longer match their source");
  }
  await assertSourceAvailable(quote.eventId, quote.selections);
  assertEventAvailable(event);
  if (Date.now() < Date.parse(quote.issuedAt) || Date.now() >= Date.parse(quote.expiresAt)) {
    throw new MarketUnavailableError("Quote expired; generate a new price before placing the bet");
  }
  return quote;
}

export async function marketQuoteSelection(ownerId: string, quoteId: string): Promise<SportOddsSelectedEvent["data"]> {
  const stored = await MarketQuote.findOne({ quoteId, ownerId }).lean();
  if (!stored) throw new MarketUnavailableError("Quote not found");
  const quote = await validateMarketQuote(ownerId, stored.quote);
  const event = await findMarketEvent(quote.eventId);
  assertEventAvailable(event);
  const selection = {
    userId: ownerId, eventId: quote.eventId, eventName: event.name, eventTime: new Date(event.time).toISOString(),
    oddsId: marketFingerprint(quote.selections.map(marketSelectionKey)).slice(0, 32),
    oddsValue: quote.odds, oddsName: quote.selections.map(selection => selection.label).join(" + "),
    productName: quote.kind === "BUILDER" ? BUILDER_PRODUCT_NAME : CUSTOM_MARKET_PRODUCT_NAME,
    productId: quote.kind === "BUILDER" ? `${quote.eventId}-builder` : quote.selections[0].marketId,
    betKind: BetKind.PRE_MATCH as const, selectedAt: quote.issuedAt, quoteValidUntil: quote.expiresAt,
  };
  if (quote.schemaVersion === 1) return { ...selection, marketBet: quote };
  if (event.sport !== "TENNIS" || !event.home || !event.away) throw new MarketUnavailableError("Missing tennis fixture identity");
  return { ...selection, sport: "TENNIS", home: event.home, away: event.away, marketBet: quote };
}
