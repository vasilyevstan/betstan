import { BettingStatus, ITennisLiveUpdateEvent, TennisFinalResult, TennisLiveMarketType as Type,
  TennisLiveSettlement, TennisOutcome, TennisPlayer, TennisScore, TennisSetScore } from "@betstan/common";
import type { TennisBroadcast } from "./tennisBroadcast";

// Walk only legal game-score paths between public endpoints, never the private point tape.
function forcedGame(set: TennisSetScore, home: number, away: number, game: number): TennisPlayer | undefined {
  let frontier = [[home, away]];
  const winners = new Set<TennisPlayer>();
  const reachable = (h: number, a: number) => h <= set.homeGames && a <= set.awayGames &&
    ((h === set.homeGames && a === set.awayGames) || (Math.max(h, a) < 7 && (Math.max(h, a) < 6 || Math.abs(h - a) < 2)));
  // Backward reachability excludes a legal intermediate that can only end at a different final score.
  const memo = new Map<number, boolean>();
  function finishes(h: number, a: number): boolean {
    if (!reachable(h, a)) return false;
    if (h === set.homeGames && a === set.awayGames) return true;
    const key = h * 8 + a;
    if (!memo.has(key)) memo.set(key, finishes(h + 1, a) || finishes(h, a + 1));
    return memo.get(key)!;
  }
  while (frontier.length && frontier[0][0] + frontier[0][1] < game) {
    const next = new Map<number, number[]>();
    for (const [h, a] of frontier) for (const side of ["HOME", "AWAY"] as const) {
      const x = h + Number(side === "HOME"), y = a + Number(side === "AWAY");
      if (!finishes(x, y)) continue;
      if (x + y === game) winners.add(side);
      next.set(x * 8 + y, [x, y]);
    }
    frontier = [...next.values()];
  }
  return winners.size === 1 ? [...winners][0] : undefined;
}

function outcome(m: TennisBroadcast["outstanding"][number], score: TennisScore, result: TennisFinalResult): TennisOutcome | undefined {
  const t = m.target, sets = result.sets, home = sets.filter(s => s.homeGames > s.awayGames).length;
  if (m.marketType === Type.MATCH_WINNER) return home === 2 ? "HOME" : "AWAY";
  if (m.marketType === Type.CORRECT_SET_SCORE) return home === 2 ?
    (sets.length === 2 ? "SETS_2_0" : "SETS_2_1") : (sets.length === 2 ? "SETS_0_2" : "SETS_1_2");
  if (!("set" in t)) return;
  const set = sets[t.set - 1];
  if (!set) return;
  if (t.kind === "SET") return set.homeGames > set.awayGames ? "HOME" : "AWAY";
  const current = t.set === score.sets.length + 1;
  const gameWinner = forcedGame(set, current ? score.homeGames : 0, current ? score.awayGames : 0, t.game);
  if (t.kind === "GAME" && m.marketType !== Type.DEUCE) return gameWinner;
  const playing = current && t.game === score.homeGames + score.awayGames + 1;
  if (!playing) return;
  const h = score.homePoints, a = score.awayPoints;
  if (score.tiebreak && set.tiebreak && t.kind === "POINT") {
    if (h === set.tiebreak.homePoints) return "AWAY";
    if (a === set.tiebreak.awayPoints) return "HOME";
    // At set point a player cannot win this point if it would end
    // the tiebreak short of the declared final.
    if (h + 1 >= 7 && h + 1 - a >= 2) return "AWAY";
    if (a + 1 >= 7 && a + 1 - h >= 2) return "HOME";
  }
  if (!score.tiebreak && gameWinner) {
    const winnerPoints = gameWinner === "HOME" ? h : a, other = gameWinner === "HOME" ? a : h;
    if (other >= 3 && other > winnerPoints) {
      if (m.marketType === Type.DEUCE) return "YES";
      if (t.kind === "POINT") return gameWinner;
    }
  }
}

export function tennisManualClose(snapshot: ITennisLiveUpdateEvent["data"], cursor: TennisBroadcast,
  result: TennisFinalResult, occurredAt: string): ITennisLiveUpdateEvent {
  const sequence = snapshot.sequence + 1;
  const settlements: TennisLiveSettlement[] = cursor.outstanding.map(m => {
    const winner = outcome(m, snapshot.tennisScore, result);
    return winner ? { ...m, settlementSequence: sequence, settlementReason: "TENNIS_DECIDED",
      winningSelection: `${m.marketId}:${m.marketVersion}:${winner}` } :
      { ...m, settlementSequence: sequence, settlementReason: "TENNIS_MANUAL_UNPROVED" };
  });
  return { data: { ...snapshot, sequence, occurredAt, phase: "FULL_TIME", bettingStatus: BettingStatus.CLOSED,
    markets: [], incidents: [], settlements, tennisScore: { ...snapshot.tennisScore, sets: result.sets,
      homeGames: 0, awayGames: 0, homePoints: 0, awayPoints: 0, tiebreak: false } } };
}
