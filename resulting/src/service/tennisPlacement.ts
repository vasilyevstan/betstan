import {
  BetKind, LiveMarketType, marketDomainTime, marketRevision, marketText, MarketValidationError,
  parseMarketBet, parseTennisMarketBet, parseTennisMarketTarget, readEventSport, SportSlipRow,
  tennisLiveMarketId, TennisLiveMarketType, tennisOutcomeKey, tennisProductId, TennisProductType,
} from "@betstan/common";

/** Rebuild the economic variant at the broker boundary, not from product or player labels. */
export function placementTerms(row: SportSlipRow) {
  readEventSport(row.sport);
  if (row.sport !== "TENNIS") {
    if ("productType" in row || "target" in row || "outcomeKey" in row || "targetLabel" in row ||
        (row.marketType != null && !Object.values(LiveMarketType).includes(row.marketType))) {
      throw new MarketValidationError("Tennis placement must identify its sport");
    }
    return { marketType: row.marketType, ...(row.marketBet === undefined ? {} : { marketBet: parseMarketBet(row.marketBet) }) };
  }
  const players = { sport: row.sport, home: marketText(row.home, "First player", 80), away: marketText(row.away, "Second player", 80) };
  if (players.home.toLowerCase() === players.away.toLowerCase()) throw new MarketValidationError("Tennis players must be distinct");
  marketDomainTime(row.eventTime, "Match start");
  if (row.betKind === BetKind.LIVE) {
    const type = Object.values(TennisLiveMarketType).find(t => t === row.marketType);
    if (!type || row.marketBet !== undefined || "productType" in row) throw new MarketValidationError("Invalid live tennis row");
    const target = parseTennisMarketTarget(type, row.target);
    const id = tennisLiveMarketId(row.eventId, type, target), version = marketRevision(row.marketVersion);
    const outcomeKey = tennisOutcomeKey(type, row.outcomeKey);
    if (row.marketId !== id || row.selectionId !== `${id}:${version}:${outcomeKey}`) {
      throw new MarketValidationError("Tennis placement does not match the quoted occurrence");
    }
    return { ...players, marketType: type, target, targetLabel: marketText(row.targetLabel, "Tennis target", 120), outcomeKey,
      quoteVersion: marketRevision(row.quoteVersion), quoteValidUntil: marketDomainTime(row.quoteValidUntil, "Tennis quote deadline") };
  }
  if (row.betKind !== BetKind.PRE_MATCH || "target" in row || "marketType" in row && row.marketType != null) {
    throw new MarketValidationError("Invalid pre-match tennis exposure");
  }
  if (row.marketBet !== undefined) {
    const marketBet = parseTennisMarketBet(row.marketBet);
    if (marketBet.eventId !== row.eventId || row.oddsValue !== marketBet.odds || "productType" in row || "outcomeKey" in row) {
      throw new MarketValidationError("Tennis market quote conflicts with placement");
    }
    return { ...players, marketBet };
  }
  const type = Object.values(TennisProductType).find(t => t === row.productType);
  if (!type) throw new MarketValidationError("Unknown tennis pre-match product");
  const id = tennisProductId(row.eventId, type);
  const outcomeKey = tennisOutcomeKey(type, row.outcomeKey);
  if (row.productId !== id || row.oddsId !== `${id}_${outcomeKey}`) throw new MarketValidationError("Conflicting tennis product identity");
  return { ...players, productType: type, outcomeKey };
}
