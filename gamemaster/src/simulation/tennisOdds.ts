import { TennisPlayer, TennisState, tennisTargets } from "./tennisScoring";

export interface TennisServeProfile {
  openingServer: TennisPlayer;
  homeServePointProbability: number;
  awayServePointProbability: number;
}

const other = (server: TennisPlayer) => server === "HOME" ? "AWAY" : "HOME";
const homePoint = (model: TennisServeProfile, server: TennisPlayer) =>
  server === "HOME" ? model.homeServePointProbability : 1 - model.awayServePointProbability;

/** Probability of winning this game, including the unbounded win-by-two tail. */
function gameChance(model: TennisServeProfile, opener: TennisPlayer, breaker: boolean, h = 0, a = 0): number {
  const target = breaker ? 7 : 4;
  const chance = (i: number) => homePoint(model, breaker && Math.floor((i + 1) / 2) % 2 ? other(opener) : opener);
  const cache = new Map<string, number>();
  const win = (x: number, y: number): number => {
    if (x >= target && x - y >= 2) return 1;
    if (y >= target && y - x >= 2) return 0;
    const p = chance(x + y);
    if (Math.min(x, y) >= target - 1) {
      // At every post-deuce tie the two serves form the same unordered pair.
      const u = chance(2 * (target - 1)), v = chance(2 * (target - 1) + 1);
      const tie = u * v / (u * v + (1 - u) * (1 - v));
      return x === y ? tie : x > y ? p + (1 - p) * tie : p * tie;
    }
    const key = `${x}:${y}`;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const value = p * win(x + 1, y) + (1 - p) * win(x, y + 1);
    cache.set(key, value);
    return value;
  };
  return win(h, a);
}

type Ends = [number, number, number, number]; // 2-0, 2-1, 1-2, 0-2
interface Forecast { ends: Ends; set: number }
function blend(h: Forecast, a: Forecast, p: number): Forecast {
  const at = (i: number) => p * h.ends[i] + (1 - p) * a.ends[i];
  return { ends: [at(0), at(1), at(2), at(3)], set: p * h.set + (1 - p) * a.set };
}

function firstDeuceChance(h: number, a: number, p: number): number {
  if (h === 3 && a === 3) return 1;
  if (h > 3 || a > 3) return 0;
  return p * firstDeuceChance(h + 1, a, p) + (1 - p) * firstDeuceChance(h, a + 1, p);
}

export function tennisLiveChances(state: TennisState, model: TennisServeProfile) {
  const targets = tennisTargets(state);
  if (!targets) throw new Error("Cannot offer live tennis prices on a finished match");
  const s = state.tennisScore;
  const fresh = {
    HOME: [gameChance(model, "HOME", false), gameChance(model, "HOME", true)],
    AWAY: [gameChance(model, "AWAY", false), gameChance(model, "AWAY", true)],
  };
  const currentGame = gameChance(model, state.gameOpeningServer, s.tiebreak, s.homePoints, s.awayPoints);
  const memo = new Map<string, Forecast>();
  const afterGame = (hs: number, as: number, hg: number, ag: number, next: TennisPlayer): Forecast => {
    const setOver = Math.max(hg, ag) >= 6 && (Math.abs(hg - ag) >= 2 || Math.max(hg, ag) === 7);
    const wonSet = hg > ag;
    if (setOver) {
      hs += Number(wonSet); as += Number(!wonSet);
      hg = ag = 0;
      if (hs === 2 || as === 2) return {
        ends: [Number(hs === 2 && as === 0), Number(hs === 2 && as === 1), Number(hs === 1 && as === 2), Number(hs === 0 && as === 2)],
        set: Number(wonSet),
      };
    }
    const key = `${hs}:${as}:${hg}:${ag}:${next}`;
    let remaining = memo.get(key);
    if (!remaining) {
      remaining = blend(afterGame(hs, as, hg + 1, ag, other(next)), afterGame(hs, as, hg, ag + 1, other(next)),
        fresh[next][Number(hg === 6 && ag === 6)]);
      memo.set(key, remaining);
    }
    return setOver ? { ends: remaining.ends, set: Number(wonSet) } : remaining;
  };
  const hs = s.sets.filter(set => set.homeGames > set.awayGames).length;
  const as = s.sets.length - hs, next = other(state.gameOpeningServer);
  const forecast = blend(afterGame(hs, as, s.homeGames + 1, s.awayGames, next),
    afterGame(hs, as, s.homeGames, s.awayGames + 1, next), currentGame);
  const nextPoint = homePoint(model, s.server);
  return {
    match: forecast.ends[0] + forecast.ends[1], score: forecast.ends, currentSet: forecast.set, currentGame,
    nextGame: targets.nextGame ? fresh[next][Number(targets.nextGame.game === 13)] : null,
    nextPoint, nextOut: 0.5,
    deuce: targets.deuce ? firstDeuceChance(s.homePoints, s.awayPoints, nextPoint) : null,
  };
}
