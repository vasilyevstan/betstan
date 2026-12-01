import { IEvent } from "./IEvent";
import { IEventResultEvent } from "./IEventResultEvent";
import { ILiveEventUpdateEvent, ILiveMarketSnapshot, ILiveMarketSettlement } from "./ILiveEventUpdateEvent";
import { INewEventEvent } from "./INewEventEvent";
import { BettingStatus } from "./status/BettingStatus";
import { MarketValidationError, marketKey, marketObject, marketText } from "../market/MarketRules";
import { marketDomainTime, marketRevision } from "../market/MarketBet";
import { parseTennisPricingModel, TennisPricingModel } from "../market/TennisPricing";
import { EventVisibility } from "./status/EventVisibility";

export type EventSport = "FOOTBALL" | "TENNIS";
export type TennisPlayer = "HOME" | "AWAY";

export function readEventSport(value: unknown): EventSport {
  if (value === undefined || value === "FOOTBALL") return "FOOTBALL";
  if (value === "TENNIS") return value;
  throw new MarketValidationError("Unknown event sport");
}

export enum TennisProductType {
  MATCH_WINNER = "TENNIS_MATCH_WINNER",
  CORRECT_SET_SCORE = "TENNIS_CORRECT_SET_SCORE",
  OPENING_GAME_WINNER = "TENNIS_OPENING_GAME_WINNER",
}

export enum TennisLiveMarketType {
  MATCH_WINNER = "TENNIS_MATCH_WINNER",
  CORRECT_SET_SCORE = "TENNIS_CORRECT_SET_SCORE",
  CURRENT_SET_WINNER = "TENNIS_CURRENT_SET_WINNER",
  CURRENT_GAME_WINNER = "TENNIS_CURRENT_GAME_WINNER",
  NEXT_GAME_WINNER = "TENNIS_NEXT_GAME_WINNER",
  NEXT_POINT_WINNER = "TENNIS_NEXT_POINT_WINNER",
  NEXT_OUT = "TENNIS_NEXT_OUT",
  DEUCE = "TENNIS_DEUCE",
}

export interface TennisSetScore {
  homeGames: number;
  awayGames: number;
  tiebreak?: { homePoints: number; awayPoints: number };
}

export interface TennisScore {
  sets: TennisSetScore[];
  homeGames: number;
  awayGames: number;
  homePoints: number;
  awayPoints: number;
  tiebreak: boolean;
  server: TennisPlayer;
}

export type TennisIncident = { id: string; occurredAt: string } & (
  | { type: "TENNIS_MATCH_STARTED" }
  | { type: "TENNIS_SET_STARTED"; set: number }
  | { type: "TENNIS_GAME_STARTED" | "TENNIS_TIEBREAK_STARTED" | "TENNIS_DEUCE_REACHED"; set: number; game: number }
  | { type: "TENNIS_POINT_WON"; set: number; game: number; point: number; winner: TennisPlayer; server: TennisPlayer;
      ending: { kind: "RALLY_OUT"; hitter: TennisPlayer } | { kind: "DOUBLE_FAULT" | "WINNER" } }
  | { type: "TENNIS_GAME_WON"; set: number; game: number; winner: TennisPlayer }
  | { type: "TENNIS_SET_WON"; set: number; winner: TennisPlayer }
  | { type: "TENNIS_MATCH_WON"; winner: TennisPlayer }
);

export type TennisMarketTarget =
  | { kind: "MATCH" }
  | { kind: "SET"; set: number }
  | { kind: "GAME"; set: number; game: number }
  | { kind: "POINT"; set: number; game: number; point: number }
  | { kind: "OUT"; occurrence: number };

export interface TennisLiveMarket extends Omit<ILiveMarketSnapshot, "marketType"> {
  marketType: TennisLiveMarketType;
  target: TennisMarketTarget;
  targetLabel: string;
}

export type TennisLiveSettlement = Omit<ILiveMarketSettlement, "winningSide" | "winningSelection" | "settlementReason"> & {
  marketType: TennisLiveMarketType;
  target: TennisMarketTarget;
} & (
  | { settlementReason: "TENNIS_DECIDED"; winningSelection: string }
  | { settlementReason: "TENNIS_NO_OCCURRENCE" | "TENNIS_MANUAL_UNPROVED"; winningSelection?: never }
);

export interface ITennisLiveUpdateEvent extends IEvent {
  data: {
    sport: "TENNIS";
    eventId: string;
    sequence: number;
    occurredAt: string;
    kickoffAt: string;
    phase: "PRE_MATCH" | "TENNIS_PLAY" | "FULL_TIME";
    bettingStatus: BettingStatus;
    tennisScore: TennisScore;
    /** Ordered facts at this sequence, not a cumulative history. */
    incidents: TennisIncident[];
    markets: TennisLiveMarket[];
    settlements: TennisLiveSettlement[];
    eventName: string;
    home: string;
    away: string;
  };
}

export type TennisFinalResult = {
  sets: TennisSetScore[];
} & (
  | { source: "SIMULATED"; openingGameWinner: TennisPlayer }
  | { source: "MANUAL"; requestId: string; openingGameWinner: TennisPlayer | "VOID_UNPROVED" }
);

export interface ITennisResultEvent extends IEvent {
  data: {
    sport: "TENNIS";
    eventId: string;
    occurredAt: string;
    terminal: { mode: "LIVE"; closingSequence: number } | { mode: "RESULT_ONLY" };
    result: TennisFinalResult;
    home: string;
    away: string;
  };
}

export interface ITennisResultRequest extends IEvent {
  data: {
    sport: "TENNIS";
    requestId: string;
    eventId: string;
    receivedAt: string;
    expectedRevision: number;
    sets: TennisSetScore[];
  };
}

/** A receipt for the public form, not a payable result. */
export interface ITennisResultDisposition extends IEvent {
  data: Omit<ITennisResultRequest["data"], "sets"> & {
    decidedAt: string; disposition: "ACCEPTED" | "STALE" | "REJECTED"; reason?: string;
  };
}
export function parseTennisResultDisposition(raw: unknown): ITennisResultDisposition["data"] {
  const data = marketObject(raw, ["sport", "requestId", "eventId", "receivedAt", "expectedRevision", "decidedAt", "disposition", "reason"], "Tennis result disposition");
  if (data.sport !== "TENNIS" || (data.disposition !== "ACCEPTED" && data.disposition !== "STALE" && data.disposition !== "REJECTED")) {
    throw new MarketValidationError("Unknown tennis result disposition");
  }
  const receivedAt = marketDomainTime(data.receivedAt, "Request receipt time"), decidedAt = marketDomainTime(data.decidedAt, "Adjudication time");
  if (Date.parse(decidedAt) < Date.parse(receivedAt) || (data.disposition === "ACCEPTED" && data.reason !== undefined)) {
    throw new MarketValidationError("Inconsistent tennis result disposition");
  }
  return { sport: data.sport, requestId: marketKey(data.requestId, "Request id"), eventId: marketKey(data.eventId, "Event id"),
    receivedAt, expectedRevision: count(data.expectedRevision, Number.MAX_SAFE_INTEGER), decidedAt, disposition: data.disposition,
    ...(data.reason === undefined ? {} : { reason: marketText(data.reason, "Disposition reason", 240) }) };
}

export function parseTennisResultRequest(raw: unknown): ITennisResultRequest["data"] {
  const data = marketObject(raw, ["sport", "requestId", "eventId", "receivedAt", "expectedRevision", "sets"], "Tennis result request");
  if (data.sport !== "TENNIS") throw new MarketValidationError("Manual result request must identify tennis");
  return {
    sport: data.sport,
    requestId: marketKey(data.requestId, "Request id"),
    eventId: marketKey(data.eventId, "Event id"),
    receivedAt: marketDomainTime(data.receivedAt, "Request receipt time"),
    expectedRevision: count(data.expectedRevision, Number.MAX_SAFE_INTEGER),
    sets: parseTennisFinalSets(data.sets),
  };
}

export function parseTennisResultEvent(raw: unknown): ITennisResultEvent {
  const envelope = marketObject(raw, ["data", "sender", "timestamp"], "Tennis result envelope");
  if (envelope.sender !== "gamemaster_result_set") throw new MarketValidationError("Tennis results require Gamemaster authority");
  const data = marketObject(envelope.data, ["sport", "eventId", "occurredAt", "terminal", "result", "home", "away"], "Tennis result data");
  if (data.sport !== "TENNIS") throw new MarketValidationError("Tennis result must identify its sport");
  const terminal = marketObject(data.terminal, ["mode", "closingSequence"], "Tennis terminal authority");
  if (terminal.mode !== "LIVE" && (terminal.mode !== "RESULT_ONLY" || terminal.closingSequence !== undefined)) {
    throw new MarketValidationError("Unknown tennis terminal authority");
  }
  const home = marketText(data.home, "First player", 80);
  const away = marketText(data.away, "Second player", 80);
  if (home === away) throw new MarketValidationError("Tennis players must be distinct");
  return {
    sender: envelope.sender,
    ...(envelope.timestamp === undefined ? {} : { timestamp: marketDomainTime(envelope.timestamp, "Publication time") }),
    data: {
      sport: "TENNIS", eventId: marketKey(data.eventId, "Event id"), occurredAt: marketDomainTime(data.occurredAt, "Decision time"),
      terminal: terminal.mode === "LIVE"
        ? { mode: "LIVE", closingSequence: marketRevision(terminal.closingSequence) }
        : { mode: "RESULT_ONLY" },
      home, away, result: parseTennisFinalResult(data.result),
    },
  };
}

type FootballEnvelope<E extends IEvent> = Omit<E, "data"> & { data: E["data"] & { sport?: "FOOTBALL" } };
export type SportLiveUpdateEvent = FootballEnvelope<ILiveEventUpdateEvent> | ITennisLiveUpdateEvent;
export type SportResultEvent = FootballEnvelope<IEventResultEvent> | ITennisResultEvent;
export interface ITennisNewEvent extends IEvent {
  data: INewEventEvent["data"] & { sport: "TENNIS"; tennisModel: TennisPricingModel };
}
export type SportNewEvent = FootballEnvelope<INewEventEvent> | ITennisNewEvent;

/** A stripped sport discriminator on a tennis payload must not trigger the football fallback. */
export function fixtureSport(data: { sport?: unknown; tennisModel?: unknown }): EventSport {
  const sport = readEventSport(data.sport);
  if (sport !== "TENNIS" && data.tennisModel !== undefined) throw new MarketValidationError("Tennis model on a non-tennis fixture");
  return sport;
}

export function parseTennisNewEvent(raw: unknown): ITennisNewEvent["data"] {
  const data = marketObject(raw, ["id", "sport", "tennisModel", "home", "away", "time", "name", "visibility", "liveEnabled"], "Tennis fixture");
  if (data.sport !== "TENNIS") throw new MarketValidationError("Tennis fixture must identify its sport");
  const home = marketText(data.home, "First player", 80), away = marketText(data.away, "Second player", 80);
  if (home.toLowerCase() === away.toLowerCase()) throw new MarketValidationError("Tennis players must be distinct");
  if (data.visibility !== undefined && data.visibility !== EventVisibility.ONLINE && data.visibility !== EventVisibility.OFFLINE) {
    throw new MarketValidationError("Invalid fixture visibility");
  }
  if (data.liveEnabled !== undefined && typeof data.liveEnabled !== "boolean") throw new MarketValidationError("Invalid fixture live capability");
  return {
    sport: data.sport, id: marketKey(data.id, "Event id"), name: marketText(data.name, "Match name", 163), home, away,
    time: marketDomainTime(data.time, "Match start"), tennisModel: parseTennisPricingModel(data.tennisModel),
    ...(data.visibility === EventVisibility.ONLINE || data.visibility === EventVisibility.OFFLINE ? { visibility: data.visibility } : {}),
    ...(typeof data.liveEnabled === "boolean" ? { liveEnabled: data.liveEnabled } : {}),
  };
}

function count(value: unknown, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new MarketValidationError("Invalid tennis score count");
  }
  return value;
}

export function parseTennisFinalSets(raw: unknown): TennisSetScore[] {
  if (!Array.isArray(raw) || (raw.length !== 2 && raw.length !== 3)) {
    throw new MarketValidationError("A completed singles match requires two or three sets");
  }
  const parsed = parseTennisCompletedSets(raw);
  const home = parsed.filter(s => s.homeGames > s.awayGames).length;
  if (Math.max(home, parsed.length - home) !== 2) throw new MarketValidationError("Match is not complete");
  return parsed;
}

/** Legal, ordered set evidence on a live scoreboard, not necessarily a final. */
export function parseTennisCompletedSets(raw: unknown): TennisSetScore[] {
  if (!Array.isArray(raw) || raw.length > 3) throw new MarketValidationError("Invalid completed sets");
  let homeSets = 0, awaySets = 0;
  const parsed: TennisSetScore[] = [];
  for (const value of raw) {
    if (homeSets === 2 || awaySets === 2) throw new MarketValidationError("Additional set after match completion");
    const set = marketObject(value, ["homeGames", "awayGames", "tiebreak"], "Tennis set");
    const homeGames = count(set.homeGames, 7), awayGames = count(set.awayGames, 7);
    const high = Math.max(homeGames, awayGames), low = Math.min(homeGames, awayGames);
    if (high === 7 && low === 6) {
      const tb = marketObject(set.tiebreak, ["homePoints", "awayPoints"], "Set tiebreak");
      const homePoints = count(tb.homePoints, Number.MAX_SAFE_INTEGER);
      const awayPoints = count(tb.awayPoints, Number.MAX_SAFE_INTEGER);
      const most = Math.max(homePoints, awayPoints), least = Math.min(homePoints, awayPoints);
      if (most !== Math.max(7, least + 2) || (homeGames > awayGames) !== (homePoints > awayPoints)) {
        throw new MarketValidationError("Tiebreak does not prove the set winner");
      }
      parsed.push({ homeGames, awayGames, tiebreak: { homePoints, awayPoints } });
    } else {
      if (!((high === 6 && low <= 4) || (high === 7 && low === 5)) || set.tiebreak !== undefined) {
        throw new MarketValidationError("Illegal completed tennis set");
      }
      parsed.push({ homeGames, awayGames });
    }
    if (homeGames > awayGames) homeSets++;
    else awaySets++;
  }
  return parsed;
}

export function parseTennisFinalResult(raw: unknown): TennisFinalResult {
  const value = marketObject(raw, ["source", "sets", "openingGameWinner", "requestId"], "Tennis result");
  const sets = parseTennisFinalSets(value.sets);
  const winner = value.openingGameWinner;
  if (winner !== "HOME" && winner !== "AWAY" && winner !== "VOID_UNPROVED") {
    throw new MarketValidationError("Missing or invalid opening game evidence");
  }
  if ((sets[0].homeGames === 0 && winner !== "AWAY") || (sets[0].awayGames === 0 && winner !== "HOME")) {
    throw new MarketValidationError("Opening game winner contradicts first set");
  }
  if (value.source === "SIMULATED" && winner !== "VOID_UNPROVED" && value.requestId === undefined) {
    return { source: value.source, sets, openingGameWinner: winner };
  }
  if (value.source === "MANUAL") {
    return { source: value.source, sets, requestId: marketKey(value.requestId, "Request id"), openingGameWinner: winner };
  }
  throw new MarketValidationError("Invalid tennis result authority");
}

/** The durable confirmed prefix is the only live input to a public result decision. */
export function adjudicateTennisManualResult(
  request: ITennisResultRequest["data"],
  fixture: { eventId: string; kickoffAt: string; mode: "LIVE" | "RESULT_ONLY"; revision: number },
  confirmed: { score: TennisScore; openingGameWinner: TennisPlayer | null } | null,
): TennisFinalResult {
  const { sets, requestId, eventId, expectedRevision, receivedAt } = parseTennisResultRequest(request);
  if (eventId !== fixture.eventId || expectedRevision !== fixture.revision) {
    throw new MarketValidationError("Tennis result request belongs to a different match or revision");
  }
  if (receivedAt < marketDomainTime(fixture.kickoffAt, "Trusted match start")) {
    throw new MarketValidationError("Tennis result request precedes the match start");
  }
  if (fixture.mode === "LIVE" ? !confirmed : fixture.mode !== "RESULT_ONLY" || confirmed !== null) {
    throw new MarketValidationError("Missing or conflicting confirmed tennis lifecycle");
  }
  if (confirmed) {
    const prefix = confirmed.score;
    for (const [i, played] of prefix.sets.entries()) {
      const final = sets[i];
      if (!final || final.homeGames !== played.homeGames || final.awayGames !== played.awayGames
          || final.tiebreak?.homePoints !== played.tiebreak?.homePoints || final.tiebreak?.awayPoints !== played.tiebreak?.awayPoints) {
        throw new MarketValidationError("Manual result contradicts a confirmed set");
      }
    }
    const final = sets[prefix.sets.length];
    if (!final) throw new MarketValidationError("This tennis match has already finished");
    if (prefix.homeGames > final.homeGames || prefix.awayGames > final.awayGames
        || (prefix.tiebreak && (!final.tiebreak || prefix.homePoints > final.tiebreak.homePoints || prefix.awayPoints > final.tiebreak.awayPoints))) {
      throw new MarketValidationError("Manual result contradicts the current game or tiebreak");
    }
  }
  // A 6-0 first set proves its opening game even when no points were broadcast.
  const forced = sets[0].homeGames === 0 ? "AWAY" : sets[0].awayGames === 0 ? "HOME" : "VOID_UNPROVED";
  return parseTennisFinalResult({ source: "MANUAL", requestId, sets, openingGameWinner: confirmed?.openingGameWinner ?? forced });
}
