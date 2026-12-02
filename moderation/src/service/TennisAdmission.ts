import {
  BetKind, MarketValidationError, ModerationDeclineReason as Reason, SportSlipRow,
  TennisProductType, marketRevision, parseMarketBet, parseTennisMarketBet,
  parseTennisMarketTarget, tennisLiveMarketId, tennisOutcomeKey,
} from "@betstan/common";
import type { TennisWindow } from "./TennisMirror";

export const parseRowQuote = (row: SportSlipRow) => row.sport === "TENNIS"
  ? parseTennisMarketBet(row.marketBet) : parseMarketBet(row.marketBet);

function invalid(): never { throw new MarketValidationError("Conflicting placement identities"); }

/** The v1 compatibility helper parses every quote as football. Keep its one
 * modeled row per match invariant while dispatching each parser by sport. */
export function validatePlacementRows(rows: SportSlipRow[]) {
  const seen = new Map<string, boolean>();
  for (const row of rows) {
    const quoted = row.marketBet !== undefined;
    if (seen.has(row.eventId) && (seen.get(row.eventId) || quoted)) invalid();
    seen.set(row.eventId, quoted);
    if (quoted && parseRowQuote(row).eventId !== row.eventId) invalid();
    if (row.sport !== "TENNIS") {
      if ((row.sport !== undefined && row.sport !== "FOOTBALL") || "target" in row || "productType" in row
        || row.marketType?.startsWith("TENNIS_")) invalid();
      continue;
    }
    if (!row.home || !row.away || row.home === row.away) invalid();
    if (quoted) {
      if (row.betKind !== BetKind.PRE_MATCH || "target" in row || "productType" in row) invalid();
    } else if (row.betKind === BetKind.LIVE) {
      if (row.marketId !== tennisLiveMarketId(row.eventId, row.marketType, row.target)
        || row.selectionId !== `${row.marketId}:${marketRevision(row.marketVersion)}:${tennisOutcomeKey(row.marketType, row.outcomeKey)}`) invalid();
      marketRevision(row.quoteVersion);
    } else if (!("productType" in row) || !Object.values(TennisProductType).includes(row.productType)
      || row.oddsId !== `${row.productId}_${tennisOutcomeKey(row.productType, row.outcomeKey)}`) invalid();
  }
}

interface Mirror {
  sport?: string; occurredAt: string; tennisHistoryComplete?: boolean; tennisWindows?: TennisWindow[];
}

export function exactTennisWindow(row: SportSlipRow, mirror: Mirror | undefined) {
  if (row.sport !== "TENNIS" || row.betKind !== BetKind.LIVE || mirror?.sport !== "TENNIS" || !mirror.tennisHistoryComplete) return;
  const windows = mirror.tennisWindows?.filter(w => w.marketId === row.marketId && w.marketVersion === row.marketVersion && w.quoteVersion === row.quoteVersion);
  return windows?.length === 1 ? windows[0] : undefined;
}

/** Call only with a Slip-verified stamp. The exclusive source watermark is
 * needed even when no close has been seen: a suspension might be in flight. */
export function tennisLiveFailure(row: SportSlipRow, mirror: Mirror | undefined, submittedAt: string | undefined, now: Date) {
  if (row.sport !== "TENNIS" || row.betKind !== BetKind.LIVE || mirror?.sport !== "TENNIS"
    || mirror.tennisHistoryComplete !== true) return Reason.RISK_EVIDENCE_UNAVAILABLE;
  const w = exactTennisWindow(row, mirror);
  const submitted = Date.parse(submittedAt ?? "");
  const through = Date.parse(mirror.occurredAt);
  if (!(submitted <= now.getTime()) || !(through <= now.getTime())) return Reason.STALE_QUOTE;
  if (!w) return submitted >= through ? "AWAIT_SOURCE" : Reason.MARKET_CLOSED;
  const market = w.offer;
  if (!market || market.status !== "OPEN" || market.marketId !== row.marketId || market.marketVersion !== row.marketVersion
    || market.quoteVersion !== row.quoteVersion || row.home !== w.home || row.away !== w.away) return Reason.INVALID_SELECTION;
  try {
    if (row.marketId !== tennisLiveMarketId(row.eventId, row.marketType, row.target)
      || market.marketType !== row.marketType
      || tennisLiveMarketId(row.eventId, row.marketType, parseTennisMarketTarget(row.marketType, market.target)) !== row.marketId
      || row.selectionId !== `${row.marketId}:${marketRevision(row.marketVersion)}:${tennisOutcomeKey(row.marketType, row.outcomeKey)}`) return Reason.INVALID_SELECTION;
  } catch { return Reason.INVALID_SELECTION; }
  const choices = market.selections.filter(s => s.selectionId === row.selectionId);
  if (choices.length !== 1 || (row.side && choices[0].side !== row.side)) return Reason.INVALID_SELECTION;
  const expiry = Date.parse(market.quoteValidUntil ?? "");
  if (choices[0].odds !== row.oddsValue || expiry !== Date.parse(row.quoteValidUntil)
    || !(Date.parse(w.kickoffAt) <= submitted && Date.parse(w.openedAt) <= submitted && submitted < expiry)
    || (w.endedAt !== undefined && !(submitted < Date.parse(w.endedAt)))) return Reason.STALE_QUOTE;
  if (submitted >= through) return "AWAIT_SOURCE";
}
