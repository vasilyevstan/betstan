import { createNamedRng } from "./rng";
import { isPrivateLiveSeed } from "./liveSeed";
import { scoreTennisPoint, startTennisMatch, TennisPoint } from "./tennisScoring";
import type { TennisServeProfile } from "./tennisOdds";

export const TENNIS_SLOT_MS = 600_000;
const INTERVAL_MS = 30_000;
const POINTS_PER_INTERVAL = 15;
const POINT_BUDGET = TENNIS_SLOT_MS / INTERVAL_MS * POINTS_PER_INTERVAL;
const ENGINE_VERSION = 1;

/** One opportunity to bet the named next point per interval. Subsequent points have no open quote. */
export function tennisPointClock(index: number) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= POINT_BUDGET) throw new RangeError("Invalid tennis replay index");
  const intervalStart = Math.floor(index / POINTS_PER_INTERVAL) * INTERVAL_MS;
  const offset = index % POINTS_PER_INTERVAL;
  return {
    resolveAtMs: intervalStart + 15_000 + offset * 1_000,
    pointQuote: offset === 0 ? { opensAtMs: intervalStart, expiresAtMs: intervalStart + 13_000 } : null,
  };
}

// Persist just the private point tape, not a document full of future scores, markets and transitions.
type TapePoint = "H" | "A" | "h" | "a" | "D";
export function readTennisTapePoint(value: string): TennisPoint {
  switch (value) {
    case "H": return { kind: "WINNER", winner: "HOME" };
    case "A": return { kind: "WINNER", winner: "AWAY" };
    case "h": return { kind: "RALLY_OUT", hitter: "HOME" };
    case "a": return { kind: "RALLY_OUT", hitter: "AWAY" };
    case "D": return { kind: "DOUBLE_FAULT" };
    default: throw new Error("Unrecognized tennis point in private replay");
  }
}

export function createTennisReplay(seed: string, model: TennisServeProfile) {
  if (!isPrivateLiveSeed(seed)) throw new Error("A private seed is required for tennis");
  if ((model.openingServer !== "HOME" && model.openingServer !== "AWAY")
      || [model.homeServePointProbability, model.awayServePointProbability].some(p => !Number.isFinite(p) || p < 0.4 || p > 0.75)) {
    throw new Error("Invalid tennis serve model");
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const points = createNamedRng(seed, `tennis-v${ENGINE_VERSION}:points:${attempt}`);
    const causes = createNamedRng(seed, `tennis-v${ENGINE_VERSION}:causes:${attempt}`);
    let { state } = startTennisMatch(model.openingServer);
    let tape = "";
    while (state.matchWinner === null && tape.length < POINT_BUDGET) {
      const { server } = state.tennisScore;
      const homeChance = server === "HOME" ? model.homeServePointProbability : 1 - model.awayServePointProbability;
      const homeWins = points.uniform() < homeChance;
      const cause = causes.uniform();
      // Each player hits out with probability .15 on any scored point, even when serve changes.
      // Conditional on a future out occurring before match end, each is equally likely to hit it.
      const outThreshold = 0.15 / (homeWins ? homeChance : 1 - homeChance);
      const ending: TapePoint = cause < outThreshold ? (homeWins ? "a" : "h")
        : cause < outThreshold + 0.07 && (server === "HOME") !== homeWins ? "D" : (homeWins ? "H" : "A");
      tape += ending;
      state = scoreTennisPoint(state, readTennisTapePoint(ending)).state;
    }
    if (state.matchWinner !== null) return { engineVersion: ENGINE_VERSION, tape, attempts: attempt + 1 };
  }
  throw new Error("No legal tennis replay fits the live slot; do not open betting");
}
