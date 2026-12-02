import {
  BettingStatus, ITennisLiveUpdateEvent, MarketValidationError, TennisIncident, TennisLiveMarket,
  TennisLiveMarketType as Type, TennisMarketTarget, TennisOutcome, TennisPlayer, TennisScore, TennisSetScore,
} from "@betstan/common";
import { isDeepStrictEqual as equal } from "util";

type Frame = ITennisLiveUpdateEvent["data"];
type Fact<T = TennisIncident> = T extends TennisIncident ? Omit<T, "id" | "occurredAt"> : never;
export type IssuedTennisMarket = Pick<TennisLiveMarket, "marketId" | "marketType" | "target" | "marketVersion">;
const other = (side: TennisPlayer) => side === "HOME" ? "AWAY" : "HOME";
const invalid = (): never => { throw new MarketValidationError("Tennis scoreboard or incidents do not follow confirmed play"); };
const empty = (server: TennisPlayer): TennisScore => ({ sets: [], homeGames: 0, awayGames: 0,
  homePoints: 0, awayPoints: 0, tiebreak: false, server });
const won = (h: number, a: number, threshold: number) => Math.max(h, a) >= threshold && Math.abs(h - a) >= 2;
const endSet = (h: number, a: number) => won(h, a, 6) || Math.max(h, a) === 7;

/** Reconstruct one public score change before accepting any financial evidence. No private tape or prices. */
export function verifyPlay(d: Frame, openingServer: TennisPlayer, prior?: TennisScore) {
  const facts = d.incidents.map(({ id, occurredAt, ...fact }) => fact);
  const p = facts[0], score = prior ?? empty(openingServer);
  const set = score.sets.length + 1, game = score.homeGames + score.awayGames + 1;
  const manual = d.phase === "FULL_TIME" && !facts.length;
  if (d.bettingStatus !== (d.markets.length ? BettingStatus.OPEN : d.phase === "TENNIS_PLAY" ? BettingStatus.SUSPENDED : BettingStatus.CLOSED) ||
      (d.markets.length && (d.phase !== "TENNIS_PLAY" || p?.type === "TENNIS_POINT_WON"))) invalid();
  if (p?.type !== "TENNIS_POINT_WON") {
    const expected: Fact[] = d.sequence === 1 && !manual ? [{ type: "TENNIS_MATCH_STARTED" },
      { type: "TENNIS_SET_STARTED", set: 1 }, { type: "TENNIS_GAME_STARTED", set: 1, game: 1 }] : [];
    if (!equal(facts, expected) || !equal(d.tennisScore, manual ? { ...empty(score.server), sets: d.tennisScore.sets } : score)) invalid();
    return;
  }
  const { winner, ending } = p;
  if (!prior || d.sequence < 2 || p.set !== set || p.game !== game || p.point !== score.homePoints + score.awayPoints + 1 ||
      p.server !== score.server || !["HOME", "AWAY"].includes(winner) ||
      !(ending.kind === "WINNER" || (ending.kind === "DOUBLE_FAULT" && winner !== score.server) ||
        (ending.kind === "RALLY_OUT" && ending.hitter === other(winner)))) invalid();
  const h = score.homePoints + Number(winner === "HOME"), a = score.awayPoints + Number(winner === "AWAY");
  const after = { ...score, homePoints: h, awayPoints: a };
  const expected: Fact[] = [p];
  if (!score.tiebreak && h === 3 && a === 3) expected.push({ type: "TENNIS_DEUCE_REACHED", set, game });
  let finished = false;
  if (won(h, a, score.tiebreak ? 7 : 4)) {
    expected.push({ type: "TENNIS_GAME_WON", set, game, winner });
    after.homePoints = after.awayPoints = 0;
    after.homeGames += Number(winner === "HOME"); after.awayGames += Number(winner === "AWAY");
    after.tiebreak = after.homeGames === 6 && after.awayGames === 6;
    const ended = endSet(after.homeGames, after.awayGames);
    if (ended) {
      expected.push({ type: "TENNIS_SET_WON", set, winner });
      after.sets = [...score.sets, { homeGames: after.homeGames, awayGames: after.awayGames,
        ...(score.tiebreak ? { tiebreak: { homePoints: h, awayPoints: a } } : {}) }];
      after.homeGames = after.awayGames = 0;
      finished = score.sets.some(s => (s.homeGames > s.awayGames ? "HOME" : "AWAY") === winner);
      if (finished) expected.push({ type: "TENNIS_MATCH_WON", winner });
      else expected.push({ type: "TENNIS_SET_STARTED", set: set + 1 });
    }
    if (!finished) {
      const completedGames = score.sets.reduce((n, s) => n + s.homeGames + s.awayGames, game);
      after.server = completedGames % 2 ? other(openingServer) : openingServer;
      expected.push({ type: after.tiebreak ? "TENNIS_TIEBREAK_STARTED" : "TENNIS_GAME_STARTED",
        set: ended ? set + 1 : set, game: ended ? 1 : game + 1 });
    }
  } else if (score.tiebreak && p.point % 2) after.server = other(score.server);
  if (finished !== (d.phase === "FULL_TIME") || !equal(expected, facts) || !equal(after, d.tennisScore)) invalid();
}

function successor(score: TennisScore, winner: TennisPlayer): TennisMarketTarget | null {
  const set = score.sets.length + 1, game = score.homeGames + score.awayGames + 1;
  if (!endSet(score.homeGames + Number(winner === "HOME"), score.awayGames + Number(winner === "AWAY"))) return { kind: "GAME", set, game: game + 1 };
  return score.sets.some(s => (s.homeGames > s.awayGames ? "HOME" : "AWAY") === winner) ? null : { kind: "GAME", set: set + 1, game: 1 };
}

export function offeredTarget(m: IssuedTennisMarket, score: TennisScore, outs: number) {
  const t = m.target, set = score.sets.length + 1, game = score.homeGames + score.awayGames + 1;
  switch (m.marketType) {
    case Type.MATCH_WINNER: case Type.CORRECT_SET_SCORE: return t.kind === "MATCH";
    case Type.CURRENT_SET_WINNER: return t.kind === "SET" && t.set === set;
    case Type.NEXT_POINT_WINNER: return t.kind === "POINT" && t.set === set && t.game === game && t.point === score.homePoints + score.awayPoints + 1;
    case Type.NEXT_OUT: return t.kind === "OUT" && t.occurrence === outs + 1;
    case Type.CURRENT_GAME_WINNER: case Type.DEUCE: return t.kind === "GAME" && t.set === set && t.game === game &&
      (m.marketType !== Type.DEUCE || (!score.tiebreak && Math.min(score.homePoints, score.awayPoints) < 3));
    case Type.NEXT_GAME_WINNER: {
      const next = [successor(score, "HOME"), successor(score, "AWAY")].filter(x => x !== null);
      return next.length > 0 && next.every(x => equal(x, t));
    }
  }
}

// For each possible winner of the numbered game, ask whether any legal path
// from the public score reaches the declared final without ending the set early.
function forcedGame(score: TennisScore, set: TennisSetScore, target: { set: number; game: number }) {
  const current = target.set === score.sets.length + 1;
  const possible = (side: TennisPlayer) => {
    const memo = new Map<number, boolean>();
    const reaches = (h: number, a: number): boolean => {
      if (h === set.homeGames && a === set.awayGames) return h + a >= target.game;
      if (h > set.homeGames || a > set.awayGames || endSet(h, a)) return false;
      const key = h * 8 + a;
      if (!memo.has(key)) {
        const fixed = h + a + 1 === target.game;
        memo.set(key, ((!fixed || side === "HOME") && reaches(h + 1, a)) || ((!fixed || side === "AWAY") && reaches(h, a + 1)));
      }
      return memo.get(key)!;
    };
    return reaches(current ? score.homeGames : 0, current ? score.awayGames : 0);
  };
  const home = possible("HOME"), away = possible("AWAY");
  return home === away ? undefined : home ? "HOME" : "AWAY";
}

function manualWinner(m: IssuedTennisMarket, prefix: TennisScore, sets: TennisSetScore[]): TennisOutcome | undefined {
  const t = m.target;
  if (t.kind !== "GAME" && t.kind !== "POINT") return;
  const set = sets[t.set - 1];
  if (!set) return;
  const winner = forcedGame(prefix, set, t);
  if (t.kind === "GAME" && m.marketType !== Type.DEUCE) return winner;
  if (t.set !== prefix.sets.length + 1 || t.game !== prefix.homeGames + prefix.awayGames + 1) return;
  const h = prefix.homePoints, a = prefix.awayPoints;
  if (prefix.tiebreak && t.kind === "POINT" && set.tiebreak) {
    if (set.tiebreak.homePoints === h || (won(h + 1, a, 7) && h + 1 > a && !equal({ homePoints: h + 1, awayPoints: a }, set.tiebreak))) return "AWAY";
    if (set.tiebreak.awayPoints === a || (won(h, a + 1, 7) && a + 1 > h && !equal({ homePoints: h, awayPoints: a + 1 }, set.tiebreak))) return "HOME";
  } else if (!prefix.tiebreak && winner) {
    const leadingOpponent = winner === "HOME" ? a >= 3 && a > h : h >= 3 && h > a;
    if (leadingOpponent) return m.marketType === Type.DEUCE ? "YES" : winner;
  }
}

export function dueOutcome(m: IssuedTennisMarket, d: Frame, prefix: TennisScore, outs: number) {
  const t = m.target, sets = d.tennisScore.sets;
  let winner: TennisOutcome | undefined;
  if (t.kind === "MATCH" && d.phase === "FULL_TIME") {
    const h = sets.filter(s => s.homeGames > s.awayGames).length;
    winner = m.marketType === Type.MATCH_WINNER ? (h === 2 ? "HOME" : "AWAY") :
      h === 2 ? (sets.length === 2 ? "SETS_2_0" : "SETS_2_1") : (sets.length === 2 ? "SETS_0_2" : "SETS_1_2");
  } else if (t.kind === "SET" && sets[t.set - 1]) winner = sets[t.set - 1].homeGames > sets[t.set - 1].awayGames ? "HOME" : "AWAY";
  else if (d.phase === "FULL_TIME" && !d.incidents.length) winner = manualWinner(m, prefix, sets);
  else for (const f of d.incidents) {
    if (t.kind === "OUT" && t.occurrence === outs && f.type === "TENNIS_POINT_WON" && f.ending.kind === "RALLY_OUT") winner = f.ending.hitter;
    if (t.kind === "POINT" && f.type === "TENNIS_POINT_WON" && t.set === f.set && t.game === f.game && t.point === f.point) winner = f.winner;
    if (t.kind === "GAME" && "game" in f && t.set === f.set && t.game === f.game) {
      if (m.marketType === Type.DEUCE && f.type === "TENNIS_DEUCE_REACHED") winner = "YES";
      if (f.type === "TENNIS_GAME_WON") winner = m.marketType === Type.DEUCE ? "NO" : f.winner;
    }
  }
  return winner ?? (d.phase === "FULL_TIME" ? (d.incidents.length ? "TENNIS_NO_OCCURRENCE" : "TENNIS_MANUAL_UNPROVED") : undefined);
}
