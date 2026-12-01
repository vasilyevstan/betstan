import { marketRevision, TennisMarketBet } from "../market/MarketBet";
import { marketKey, marketObject, MarketValidationError } from "../market/MarketRules";
import { IEventOddsSelectedEvent } from "./IEventOddsSelectedEvent";
import { IPlaceBetEvent, SlipRow } from "./IPlaceBetEvent";
import { BetKind } from "./status/BetKind";
import { ResultingStatus } from "./status/ResultingStatus";
import {
  TennisFinalResult, TennisLiveMarketType, TennisLiveSettlement, TennisMarketTarget,
  TennisPlayer, TennisProductType,
} from "./Tennis";

export type TennisSetOutcome = "SETS_2_0" | "SETS_2_1" | "SETS_1_2" | "SETS_0_2";
export type TennisOutcome = TennisSetOutcome | TennisPlayer | "YES" | "NO";

type TennisPick = { sport: "TENNIS"; home: string; away: string } & (
  | { betKind: BetKind.PRE_MATCH; productType: TennisProductType; outcomeKey: TennisPlayer | TennisSetOutcome }
  | { betKind: BetKind.LIVE; marketId: string; marketType: TennisLiveMarketType; target: TennisMarketTarget;
      targetLabel: string; marketVersion: number; quoteVersion: number; quoteValidUntil: string;
      selectionId: string; outcomeKey: TennisOutcome }
);

type TennisRow<R> = Omit<R, "marketType" | "marketBet" | "betKind"> & (
  | (TennisPick & { marketBet?: never })
  | { sport: "TENNIS"; home: string; away: string; betKind: BetKind.PRE_MATCH; marketBet: TennisMarketBet }
);
export type SportSlipRow = (SlipRow & { sport?: "FOOTBALL" }) | TennisRow<SlipRow>;
export type SportOddsSelectedEvent = Omit<IEventOddsSelectedEvent, "data"> & {
  data: (IEventOddsSelectedEvent["data"] & { sport?: "FOOTBALL" }) | TennisRow<IEventOddsSelectedEvent["data"]>;
};
export type SportPlaceBetEvent = Omit<IPlaceBetEvent, "data"> & {
  data: Omit<IPlaceBetEvent["data"], "rows"> & { rows: SportSlipRow[] };
};

const setOutcomes: readonly TennisSetOutcome[] = ["SETS_2_0", "SETS_2_1", "SETS_1_2", "SETS_0_2"];

function ordinal(value: unknown, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new MarketValidationError("Invalid tennis occurrence number");
  }
  return value;
}

export function parseTennisMarketTarget(type: TennisLiveMarketType, raw: unknown): TennisMarketTarget {
  switch (type) {
    case TennisLiveMarketType.MATCH_WINNER:
    case TennisLiveMarketType.CORRECT_SET_SCORE:
      if (marketObject(raw, ["kind"], "Match target").kind === "MATCH") return { kind: "MATCH" };
      break;
    case TennisLiveMarketType.CURRENT_SET_WINNER: {
      const target = marketObject(raw, ["kind", "set"], "Set target");
      if (target.kind === "SET") return { kind: "SET", set: ordinal(target.set, 3) };
      break;
    }
    case TennisLiveMarketType.NEXT_OUT: {
      const target = marketObject(raw, ["kind", "occurrence"], "Rally-out target");
      if (target.kind === "OUT") return { kind: "OUT", occurrence: ordinal(target.occurrence, Number.MAX_SAFE_INTEGER) };
      break;
    }
    case TennisLiveMarketType.CURRENT_GAME_WINNER:
    case TennisLiveMarketType.NEXT_GAME_WINNER:
    case TennisLiveMarketType.DEUCE: {
      const target = marketObject(raw, ["kind", "set", "game"], "Game target");
      if (target.kind === "GAME") return {
        kind: "GAME", set: ordinal(target.set, 3), game: ordinal(target.game, type === TennisLiveMarketType.DEUCE ? 12 : 13),
      };
      break;
    }
    case TennisLiveMarketType.NEXT_POINT_WINNER: {
      const target = marketObject(raw, ["kind", "set", "game", "point"], "Point target");
      if (target.kind === "POINT") return {
        kind: "POINT", set: ordinal(target.set, 3), game: ordinal(target.game, 13), point: ordinal(target.point, Number.MAX_SAFE_INTEGER),
      };
      break;
    }
  }
  throw new MarketValidationError("Tennis market type and target do not match");
}

export function tennisLiveMarketId(eventId: string, type: TennisLiveMarketType, raw: TennisMarketTarget): string {
  const target = parseTennisMarketTarget(type, raw);
  let token: string;
  switch (target.kind) {
    case "MATCH": token = "m"; break;
    case "SET": token = `s${target.set}`; break;
    case "GAME": token = `s${target.set}g${target.game}`; break;
    case "POINT": token = `s${target.set}g${target.game}p${target.point}`; break;
    case "OUT": token = `o${target.occurrence}`; break;
  }
  return `${marketKey(eventId, "Event id")}:${token}:${type}`;
}

export function tennisOutcomeKey(type: TennisLiveMarketType | TennisProductType, raw: unknown): TennisOutcome {
  if (type === TennisLiveMarketType.CORRECT_SET_SCORE) {
    for (const key of setOutcomes) if (key === raw) return key;
  } else if (type === TennisLiveMarketType.DEUCE) {
    if (raw === "YES" || raw === "NO") return raw;
  } else if ((Object.values(TennisLiveMarketType).includes(type as TennisLiveMarketType)
      || type === TennisProductType.OPENING_GAME_WINNER) && (raw === "HOME" || raw === "AWAY")) {
    return raw;
  }
  throw new MarketValidationError("Outcome does not belong to this tennis market");
}

/** Call only with validated final evidence, never a partial live scoreboard. */
export function tennisFinalOutcome(type: TennisProductType, result: TennisFinalResult): TennisOutcome | "VOID_UNPROVED" {
  const home = result.sets.filter(set => set.homeGames > set.awayGames).length;
  switch (type) {
    case TennisProductType.OPENING_GAME_WINNER: return result.openingGameWinner;
    case TennisProductType.MATCH_WINNER: return home === 2 ? "HOME" : "AWAY";
    case TennisProductType.CORRECT_SET_SCORE: return tennisOutcomeKey(type, `SETS_${home}_${result.sets.length - home}`);
    default: throw new MarketValidationError("Not a native tennis pre-match product");
  }
}

/** Validate the entire occurrence before treating a mismatch of choices as a losing wager. */
export function gradeTennisLivePick(
  pick: Extract<TennisPick, { betKind: BetKind.LIVE }> & { eventId: string },
  eventId: string, settlement: TennisLiveSettlement,
): ResultingStatus.ROW_WIN | ResultingStatus.ROW_LOSS | ResultingStatus.ROW_VOID {
  const marketId = tennisLiveMarketId(eventId, settlement.marketType, settlement.target);
  const version = marketRevision(settlement.marketVersion);
  const prefix = `${marketId}:${version}:`;
  const choice = tennisOutcomeKey(pick.marketType, pick.outcomeKey);
  if (eventId !== pick.eventId || settlement.marketId !== marketId || pick.marketId !== marketId
      || pick.marketType !== settlement.marketType || pick.marketVersion !== version
      || tennisLiveMarketId(pick.eventId, pick.marketType, pick.target) !== marketId
      || pick.selectionId !== prefix + choice) throw new MarketValidationError("Conflicting tennis market identities");
  if (settlement.settlementReason === "TENNIS_MANUAL_UNPROVED" || settlement.settlementReason === "TENNIS_NO_OCCURRENCE") {
    if (settlement.winningSelection !== undefined) throw new MarketValidationError("A void has no winning selection");
    return ResultingStatus.ROW_VOID;
  }
  if (settlement.settlementReason !== "TENNIS_DECIDED" || typeof settlement.winningSelection !== "string"
      || !settlement.winningSelection.startsWith(prefix)) throw new MarketValidationError("Missing tennis decision evidence");
  const winner = tennisOutcomeKey(settlement.marketType, settlement.winningSelection.slice(prefix.length));
  return winner === choice ? ResultingStatus.ROW_WIN : ResultingStatus.ROW_LOSS;
}
