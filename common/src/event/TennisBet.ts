import { createHash } from "crypto";
import { marketRevision, TennisMarketBet } from "../market/MarketBet";
import { marketKey, marketObject, marketText, MarketValidationError } from "../market/MarketRules";
import { IEventOddsSelectedEvent } from "./IEventOddsSelectedEvent";
import { IPlaceBetEvent, SlipRow } from "./IPlaceBetEvent";
import { ISettleSlipRowEvent } from "./ISettleSlipRowEvent";
import { LiveSettlementReason } from "./status/LiveSettlementReason";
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
  data: Omit<IPlaceBetEvent["data"], "rows"> & { rows: SportSlipRow[]; submittedAt?: string; placementAttemptId?: string };
};
export type TennisSettlementReason = TennisLiveSettlement["settlementReason"] | LiveSettlementReason.ACCUMULATOR_SETTLED;
export interface ITennisSettleSlipRowEvent extends Omit<ISettleSlipRowEvent, "data"> {
  data: Omit<ISettleSlipRowEvent["data"], "marketType" | "settlementReason" | "winningSide"> & {
    sport: "TENNIS"; eventId: string; oddsId: string; productId: string;
    marketType?: TennisLiveMarketType; settlementReason: TennisSettlementReason;
    productType?: TennisProductType; outcomeKey?: TennisOutcome; quoteId?: string;
  };
}
export type SportSettleSlipRowEvent = (Omit<ISettleSlipRowEvent, "data"> & { data: ISettleSlipRowEvent["data"] & { sport?: "FOOTBALL" } }) | ITennisSettleSlipRowEvent;

export function tennisProductId(eventId: string, type: TennisProductType): string {
  if (!Object.values(TennisProductType).includes(type)) throw new MarketValidationError("Unknown tennis product");
  return createHash("sha256").update(`tennis-product:${marketKey(eventId, "Event id")}:${type}`).digest("hex").slice(0, 32);
}

type StoredResultIdentity = Pick<SlipRow, "id" | "eventId" | "oddsId" | "productId" | "betKind" | "marketId" | "marketVersion" | "selectionId"> & {
  sport?: string; productType?: TennisProductType; marketType?: string; outcomeKey?: TennisOutcome;
  target?: TennisMarketTarget; marketBet?: { schemaVersion: number; quoteId: string };
};

/** Match economic output to an immutable placed row before updating bettor history. */
export function assertTennisRowResult(row: StoredResultIdentity, data: ITennisSettleSlipRowEvent["data"]) {
  if ("winningSide" in data || row.sport !== "TENNIS" || data.sport !== "TENNIS" || row.id !== data.slipRowId || row.eventId !== data.eventId ||
    row.oddsId !== data.oddsId || row.productId !== data.productId || data.betKind !== row.betKind ||
    ![ResultingStatus.ROW_WIN, ResultingStatus.ROW_LOSS, ResultingStatus.ROW_VOID].some(r => r === data.result)) {
    throw new MarketValidationError("Tennis settlement does not match the frozen row");
  }
  const isVoid = data.result === ResultingStatus.ROW_VOID;
  if (data.settlementReason !== "TENNIS_DECIDED" && data.settlementReason !== "TENNIS_MANUAL_UNPROVED" &&
    data.settlementReason !== "TENNIS_NO_OCCURRENCE" && data.settlementReason !== LiveSettlementReason.ACCUMULATOR_SETTLED ||
    isVoid !== (data.settlementReason !== "TENNIS_DECIDED") || (isVoid && data.winningSelection)) {
    throw new MarketValidationError("Inconsistent tennis settlement disposition");
  }
  const checkChoice = (won: boolean) => {
    if (!isVoid && won !== (data.result === ResultingStatus.ROW_WIN)) throw new MarketValidationError("Tennis decision conflicts with the selected outcome");
  };
  if (row.betKind === BetKind.LIVE) {
    const type = data.marketType;
    if (!type || type !== row.marketType || !row.target || row.marketBet || row.productType) throw new MarketValidationError("Missing or mixed live occurrence");
    const id = tennisLiveMarketId(row.eventId, type, row.target);
    const prefix = `${id}:${marketRevision(row.marketVersion)}:`;
    if (row.marketId !== id || data.marketId !== id || data.marketVersion !== row.marketVersion || data.outcomeKey !== row.outcomeKey ||
      data.productType !== undefined || data.quoteId !== undefined || row.selectionId !== prefix + tennisOutcomeKey(type, row.outcomeKey)) {
      throw new MarketValidationError("Tennis settlement belongs to another occurrence");
    }
    if (data.settlementReason !== LiveSettlementReason.ACCUMULATOR_SETTLED) marketRevision(data.settlementSequence);
    if (!isVoid) {
      const winner = marketText(data.winningSelection, "Winning selection", 256);
      if (!winner.startsWith(prefix)) throw new MarketValidationError("Wrong winning occurrence");
      checkChoice(tennisOutcomeKey(type, winner.slice(prefix.length)) === row.outcomeKey);
    }
  } else {
    if (row.betKind !== BetKind.PRE_MATCH || data.marketType !== undefined || data.marketId !== undefined || data.marketVersion !== undefined ||
      data.settlementReason === "TENNIS_NO_OCCURRENCE") throw new MarketValidationError("Live decision on a pre-match row");
    if (row.marketBet !== undefined) {
      if (row.marketBet.schemaVersion !== 2 || row.productType || row.outcomeKey || data.quoteId !== row.marketBet.quoteId || data.outcomeKey !== undefined || data.productType !== undefined) {
        throw new MarketValidationError("Tennis settlement belongs to another quote");
      }
    } else if (row.productType !== undefined) {
      if ((data.settlementReason === "TENNIS_MANUAL_UNPROVED" && row.productType !== TennisProductType.OPENING_GAME_WINNER) ||
        data.productType !== row.productType || data.outcomeKey !== row.outcomeKey || data.quoteId !== undefined ||
        row.productId !== tennisProductId(row.eventId, row.productType) || row.oddsId !== `${row.productId}_${row.outcomeKey}`) {
        throw new MarketValidationError("Tennis settlement belongs to another product");
      }
      if (!isVoid) checkChoice(tennisOutcomeKey(row.productType, data.winningSelection) === row.outcomeKey);
    } else {
      throw new MarketValidationError("Tennis pre-match settlement is missing its frozen product");
    }
  }
}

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
