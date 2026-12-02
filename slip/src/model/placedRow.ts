import {
  BetKind, LiveMarketType, marketDomainTime, marketRevision, marketText, MarketValidationError, parseMarketBet,
  parseTennisMarketBet, parseTennisMarketTarget, readEventSport, SportSlipRow, TennisLiveMarketType,
  tennisLiveMarketId, tennisOutcomeKey, TennisProductType,
} from "@betstan/common";
import type { MutableSubmittedEventRow } from "./slipSupport";

/** Rebuild the wire variant from either a draft or its durable submitted copy. */
export function placedRow(row: Omit<MutableSubmittedEventRow, "id">, id: string, betKind?: BetKind | null): SportSlipRow {
  const base = {
    eventId: row.eventId, eventName: row.eventName, oddsId: row.oddsId, oddsValue: row.oddsValue,
    oddsName: row.oddsName, productName: row.productName, productId: row.productId, timestamp: row.timestamp,
    id, eventTime: row.eventTime ?? undefined,
  };
  const quote = { marketVersion: row.marketVersion ?? undefined, quoteVersion: row.quoteVersion ?? undefined,
    selectionId: row.selectionId ?? undefined, side: row.side ?? undefined, selectedAt: row.selectedAt ?? undefined,
    quoteValidUntil: row.quoteValidUntil ?? undefined };
  if (readEventSport(row.sport) === "FOOTBALL") {
    const type = Object.values(LiveMarketType).find(t => t === row.marketType);
    if ((row.marketType != null && !type) || row.outcomeKey != null || row.productType != null || row.target != null) {
      throw new MarketValidationError("Tennis selection on a non-tennis row");
    }
    return { ...base, betKind: betKind ?? undefined, marketId: row.marketId ?? undefined, marketType: type, ...quote,
      ...(row.sport === "FOOTBALL" ? { sport: "FOOTBALL" } : {}),
      marketBet: row.marketBet === undefined ? undefined : parseMarketBet(row.marketBet) };
  }
  const players = { sport: "TENNIS" as const, home: marketText(row.home, "First player", 80), away: marketText(row.away, "Second player", 80) };
  if (players.home.toLowerCase() === players.away.toLowerCase()) throw new MarketValidationError("Tennis players must be distinct");
  if (betKind === BetKind.LIVE) {
    const type = Object.values(TennisLiveMarketType).find(t => t === row.marketType);
    if (!type || row.marketBet !== undefined || row.productType != null) throw new MarketValidationError("Invalid live tennis row");
    const target = parseTennisMarketTarget(type, row.target), marketId = tennisLiveMarketId(row.eventId, type, target);
    const marketVersion = marketRevision(row.marketVersion), outcomeKey = tennisOutcomeKey(type, row.outcomeKey);
    const selectionId = `${marketId}:${marketVersion}:${outcomeKey}`;
    if (row.marketId !== marketId || row.selectionId !== selectionId) throw new MarketValidationError("Tennis occurrence does not match the selection");
    return { ...base, ...quote, ...players, betKind, marketType: type, target, targetLabel: marketText(row.targetLabel, "Tennis target", 120),
      marketId, marketVersion, quoteVersion: marketRevision(row.quoteVersion), selectionId, outcomeKey,
      quoteValidUntil: marketDomainTime(row.quoteValidUntil, "Tennis quote deadline") };
  }
  if (betKind !== BetKind.PRE_MATCH || row.marketType != null || row.target != null) throw new MarketValidationError("Invalid tennis pre-match row");
  if (row.marketBet !== undefined) {
    const marketBet = parseTennisMarketBet(row.marketBet);
    if (marketBet.eventId !== row.eventId || row.oddsValue !== marketBet.odds || row.productType != null || row.outcomeKey != null) {
      throw new MarketValidationError("Tennis quote does not match its row");
    }
    return { ...base, ...quote, ...players, betKind, marketBet };
  }
  const productType = Object.values(TennisProductType).find(t => t === row.productType);
  if (!productType) throw new MarketValidationError("Unknown tennis pre-match product");
  const outcomeKey = tennisOutcomeKey(productType, row.outcomeKey);
  if (outcomeKey === "YES" || outcomeKey === "NO" || row.oddsId !== `${row.productId}_${outcomeKey}`) {
    throw new MarketValidationError("Invalid tennis pre-match selection identity");
  }
  return { ...base, ...quote, ...players, betKind, productType, outcomeKey };
}
