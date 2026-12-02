import {
  BettingStatus, ITennisLiveUpdateEvent, LiveMarketStatus, MARKET_MARGIN, MAX_MARKET_ODDS, MIN_MARKET_ODDS,
  TeamSide, TennisLiveMarket, TennisLiveMarketType as Type, TennisLiveSettlement, tennisLiveMarketId, TennisMarketTarget,
  TennisOutcome, TennisPricingModel,
} from "@betstan/common";
import { scoreTennisPoint, startTennisMatch, TennisFact, TennisState, TennisStep, tennisTargets } from "../simulation/tennisScoring";
import { tennisLiveChances } from "../simulation/tennisOdds";
import { readTennisTapePoint, tennisPointClock } from "../simulation/tennisReplay";

type Outstanding = Pick<TennisLiveMarket, "marketId" | "marketType" | "target" | "marketVersion">;
interface Fixture { eventId: string; home: string; away: string; name: string; start: number; model: TennisPricingModel }
export interface TennisBroadcast {
  state: TennisState;
  outstanding: Outstanding[];
  next: "WINDOW" | "POINT" | "FINAL";
}

function targetLabel(target: TennisMarketTarget) {
  switch (target.kind) {
    case "MATCH": return "Match";
    case "SET": return `Set ${target.set}`;
    case "GAME": return `Set ${target.set}, ${target.game === 13 ? "tiebreak" : `game ${target.game}`}`;
    case "POINT": return `Set ${target.set}, ${target.game === 13 ? "tiebreak" : `game ${target.game}`}, point ${target.point}`;
    case "OUT": return `Rally out ${target.occurrence}`;
  }
}

function openMarkets(f: Fixture, state: TennisState, sequence: number, until: number) {
  const targets = tennisTargets(state);
  if (!targets) throw new Error("Cannot open a market after the final tennis point");
  const p = tennisLiveChances(state, f.model);
  const markets: TennisLiveMarket[] = [];
  type Choice = [TennisOutcome, string, number, TeamSide];
  const pair = (p: number): Choice[] => [["HOME", f.home, p, TeamSide.HOME], ["AWAY", f.away, 1 - p, TeamSide.AWAY]];
  const put = (type: Type, target: TennisMarketTarget, choices: Choice[]) => {
    const marketId = tennisLiveMarketId(f.eventId, type, target);
    const selections = choices.filter(([, , chance]) => chance > 0).map(([outcome, label, chance, side]) => ({
      selectionId: `${marketId}:1:${outcome}`, side, label,
      odds: Math.max(MIN_MARKET_ODDS, Math.min(MAX_MARKET_ODDS, Math.round(100 / (MARKET_MARGIN * chance)) / 100)),
    }));
    if (selections.length > 1) markets.push({ marketId, marketType: type, target, targetLabel: targetLabel(target),
      marketVersion: 1, quoteVersion: sequence, quoteValidUntil: new Date(until).toISOString(), status: LiveMarketStatus.OPEN, selections });
  };
  put(Type.MATCH_WINNER, targets.match, pair(p.match));
  put(Type.CORRECT_SET_SCORE, targets.match, [
    ["SETS_2_0", "2–0", p.score[0], TeamSide.NONE], ["SETS_2_1", "2–1", p.score[1], TeamSide.NONE],
    ["SETS_1_2", "1–2", p.score[2], TeamSide.NONE], ["SETS_0_2", "0–2", p.score[3], TeamSide.NONE],
  ]);
  put(Type.CURRENT_SET_WINNER, targets.currentSet, pair(p.currentSet));
  put(Type.CURRENT_GAME_WINNER, targets.currentGame, pair(p.currentGame));
  if (targets.nextGame && p.nextGame !== null) put(Type.NEXT_GAME_WINNER, targets.nextGame, pair(p.nextGame));
  put(Type.NEXT_POINT_WINNER, targets.nextPoint, pair(p.nextPoint));
  put(Type.NEXT_OUT, targets.nextOut, pair(p.nextOut));
  if (targets.deuce && p.deuce !== null) put(Type.DEUCE, targets.deuce,
    [["YES", "Yes", p.deuce, TeamSide.YES], ["NO", "No", 1 - p.deuce, TeamSide.NO]]);
  return markets;
}

function decide(m: Outstanding, step: TennisStep): TennisOutcome | "VOID" | undefined {
  const t = m.target;
  for (const f of step.facts) {
    if (f.type === "TENNIS_POINT_WON" && t.kind === "POINT" && t.set === f.set && t.game === f.game && t.point === f.point) return f.winner;
    if (f.type === "TENNIS_GAME_WON" && t.kind === "GAME" && t.set === f.set && t.game === f.game && m.marketType !== Type.DEUCE) return f.winner;
    if (f.type === "TENNIS_SET_WON" && t.kind === "SET" && t.set === f.set) return f.winner;
    if (f.type === "TENNIS_MATCH_WON" && m.marketType === Type.MATCH_WINNER) return f.winner;
    if (f.type === "TENNIS_MATCH_WON" && m.marketType === Type.CORRECT_SET_SCORE) {
      const { sets } = step.state.tennisScore;
      const home = sets.filter(s => s.homeGames > s.awayGames).length;
      return home === 2 ? sets.length === 2 ? "SETS_2_0" : "SETS_2_1" : sets.length === 2 ? "SETS_0_2" : "SETS_1_2";
    }
  }
  const { out, deuce } = step.decisions;
  if (out && t.kind === "OUT" && t.occurrence === out.target.occurrence) return out.outcome === "NO_OCCURRENCE" ? "VOID" : out.outcome;
  if (deuce && m.marketType === Type.DEUCE && t.kind === "GAME" && t.set === deuce.target.set && t.game === deuce.target.game) return deuce.outcome;
  return step.state.matchWinner ? "VOID" : undefined;
}

export function tennisCountdown(f: Fixture): ITennisLiveUpdateEvent {
  return { data: { sport: "TENNIS", eventId: f.eventId, eventName: f.name, home: f.home, away: f.away,
    kickoffAt: new Date(f.start).toISOString(), occurredAt: new Date(f.start - 600_000).toISOString(), sequence: 0,
    phase: "PRE_MATCH", bettingStatus: BettingStatus.CLOSED, tennisScore: startTennisMatch(f.model.openingServer).state.tennisScore,
    incidents: [], markets: [], settlements: [] } };
}

/** Input the single due point only. Quote construction cannot inspect the next point or the length of the private tape. */
export function tennisBroadcastStep(f: Fixture, previous: TennisBroadcast, sequence: number, now: number, symbol?: string) {
  const { state, next } = previous;
  if (next === "FINAL") throw new Error("Cannot advance a finished tennis match");
  const clock = tennisPointClock(state.pointsPlayed);
  const isWindow = next === "WINDOW";
  if (isWindow && !clock.pointQuote) throw new Error("Tennis quote outside its public window");
  const at = f.start + (isWindow ? clock.pointQuote!.opensAtMs : clock.resolveAtMs);
  if (at > now) throw new Error("Tennis transition is not due");
  const occurredAt = new Date(at).toISOString();
  const settlements: TennisLiveSettlement[] = [], remaining: Outstanding[] = [];
  let facts: TennisFact[] = [], markets: TennisLiveMarket[] = [], after = state;
  if (isWindow) {
    if (symbol !== undefined) throw new Error("A quote cannot consume future play");
    const until = f.start + clock.pointQuote!.expiresAtMs;
    if (now < until) markets = openMarkets(f, state, sequence, until);
    if (state.pointsPlayed === 0) facts = startTennisMatch(f.model.openingServer).facts;
    const held = new Map(previous.outstanding.map(m => [m.marketId, m]));
    for (const { marketId, marketType, target, marketVersion } of markets) held.set(marketId, { marketId, marketType, target, marketVersion });
    remaining.push(...held.values());
  } else {
    if (symbol === undefined) throw new Error("Due tennis point is missing");
    const step = scoreTennisPoint(state, readTennisTapePoint(symbol));
    facts = step.facts; after = step.state;
    for (const m of previous.outstanding) {
      const winner = decide(m, step);
      if (winner === undefined) remaining.push(m);
      else settlements.push(winner === "VOID"
        ? { ...m, settlementSequence: sequence, settlementReason: "TENNIS_NO_OCCURRENCE" }
        : { ...m, settlementSequence: sequence, settlementReason: "TENNIS_DECIDED", winningSelection: `${m.marketId}:${m.marketVersion}:${winner}` });
    }
  }
  const cursor: TennisBroadcast = { state: after, outstanding: remaining,
    next: after.matchWinner ? "FINAL" : !isWindow && tennisPointClock(after.pointsPlayed).pointQuote ? "WINDOW" : "POINT" };
  const nextClock = cursor.next === "FINAL" ? null : tennisPointClock(after.pointsPlayed);
  const nextAt = nextClock ? f.start + (cursor.next === "WINDOW" ? nextClock.pointQuote!.opensAtMs : nextClock.resolveAtMs) : null;
  const message: ITennisLiveUpdateEvent = { data: { sport: "TENNIS", eventId: f.eventId, eventName: f.name, home: f.home, away: f.away,
    occurredAt, kickoffAt: new Date(f.start).toISOString(), sequence, phase: after.matchWinner ? "FULL_TIME" : "TENNIS_PLAY",
    bettingStatus: after.matchWinner ? BettingStatus.CLOSED : markets.length ? BettingStatus.OPEN : BettingStatus.SUSPENDED,
    tennisScore: after.tennisScore, incidents: facts.map((fact, i) => ({ ...fact, id: `${f.eventId}:${sequence}:${i}`, occurredAt })), markets, settlements } };
  return { cursor, nextAt, message };
}
