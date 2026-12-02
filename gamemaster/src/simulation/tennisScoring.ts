// Local kernel types. Wire-facing names follow the tennis Common candidate;
// this module has no dependency on an unpublished package or the football engine.
export type TennisPlayer = "HOME" | "AWAY";

type MatchTarget = { kind: "MATCH" };
type SetTarget = { kind: "SET"; set: number };
type GameTarget = { kind: "GAME"; set: number; game: number };
type PointTarget = { kind: "POINT"; set: number; game: number; point: number };
type OutTarget = { kind: "OUT"; occurrence: number };

export interface TennisTargets {
  match: MatchTarget;
  currentSet: SetTarget;
  currentGame: GameTarget;
  nextGame: GameTarget | null;
  nextPoint: PointTarget;
  nextOut: OutTarget;
  deuce: GameTarget | null;
}

interface Points { homePoints: number; awayPoints: number }
interface Games { homeGames: number; awayGames: number }
export interface TennisSetScore extends Games { tiebreak?: Points }
export interface TennisScore extends Games, Points {
  sets: TennisSetScore[]; // completed sets only, in play order
  tiebreak: boolean;
  server: TennisPlayer; // next server in play; last actual server at match end
}

export interface TennisState {
  tennisScore: TennisScore;
  gameOpeningServer: TennisPlayer;
  pointsPlayed: number;
  rallyOuts: number;
  openingGameWinner: TennisPlayer | null;
  matchWinner: TennisPlayer | null;
}

// Only scoring plays are inputs. A let or a first-service fault is not a point.
export type TennisPoint =
  | { kind: "WINNER"; winner: TennisPlayer }
  | { kind: "DOUBLE_FAULT" }
  | { kind: "RALLY_OUT"; hitter: TennisPlayer };

export type TennisFact =
  | { type: "TENNIS_MATCH_STARTED" }
  | { type: "TENNIS_SET_STARTED"; set: number }
  | { type: "TENNIS_GAME_STARTED" | "TENNIS_TIEBREAK_STARTED" | "TENNIS_DEUCE_REACHED"; set: number; game: number }
  | { type: "TENNIS_POINT_WON"; set: number; game: number; point: number; winner: TennisPlayer; server: TennisPlayer;
      ending: { kind: "WINNER" | "DOUBLE_FAULT" } | { kind: "RALLY_OUT"; hitter: TennisPlayer } }
  | { type: "TENNIS_GAME_WON"; set: number; game: number; winner: TennisPlayer }
  | { type: "TENNIS_SET_WON"; set: number; winner: TennisPlayer }
  | { type: "TENNIS_MATCH_WON"; winner: TennisPlayer };

// One-shot occurrence evidence not already identified by a *_WON fact.
export interface TennisDecisions {
  out?: { target: OutTarget; outcome: TennisPlayer | "NO_OCCURRENCE" };
  deuce?: { target: GameTarget; outcome: "YES" | "NO" };
}

export interface TennisStep {
  state: TennisState;
  facts: TennisFact[];
  decisions: TennisDecisions;
}

function player(value: TennisPlayer): TennisPlayer {
  if (value !== "HOME" && value !== "AWAY") throw new RangeError("Invalid tennis player");
  return value;
}

function opponent(side: TennisPlayer): TennisPlayer {
  return side === "HOME" ? "AWAY" : "HOME";
}

export function startTennisMatch(openingServer: TennisPlayer): TennisStep {
  return {
    state: {
      tennisScore: {
        sets: [], homeGames: 0, awayGames: 0, homePoints: 0, awayPoints: 0,
        tiebreak: false, server: player(openingServer),
      },
      gameOpeningServer: openingServer, pointsPlayed: 0, rallyOuts: 0,
      openingGameWinner: null, matchWinner: null,
    },
    facts: [
      { type: "TENNIS_MATCH_STARTED" },
      { type: "TENNIS_SET_STARTED", set: 1 },
      { type: "TENNIS_GAME_STARTED", set: 1, game: 1 },
    ],
    decisions: {},
  };
}

function gameRef(score: TennisScore): GameTarget {
  return { kind: "GAME", set: score.sets.length + 1, game: score.homeGames + score.awayGames + 1 };
}

function gameCountAfter(score: TennisScore, winner: TennisPlayer): Games {
  return {
    homeGames: score.homeGames + Number(winner === "HOME"),
    awayGames: score.awayGames + Number(winner === "AWAY"),
  };
}

function endsSet({ homeGames, awayGames }: Games): boolean {
  return Math.max(homeGames, awayGames) === 7
    || (Math.max(homeGames, awayGames) === 6 && Math.abs(homeGames - awayGames) >= 2);
}

function alreadyWonSet(sets: TennisSetScore[], side: TennisPlayer): boolean {
  return sets.some(s => (s.homeGames > s.awayGames ? "HOME" : "AWAY") === side);
}

function successor(score: TennisScore, current: GameTarget, winner: TennisPlayer): GameTarget | null {
  if (!endsSet(gameCountAfter(score, winner))) return { ...current, game: current.game + 1 };
  if (alreadyWonSet(score.sets, winner)) return null;
  return { kind: "GAME", set: current.set + 1, game: 1 };
}

/** Refs are local to the event: game within set, point within game, out across the match. */
export function tennisTargets(state: TennisState): TennisTargets | null {
  if (state.matchWinner !== null) return null;
  const s = state.tennisScore;
  const current = gameRef(s);
  const a = successor(s, current, "HOME"), b = successor(s, current, "AWAY");
  // If a successor exists it must name one game, not "whichever game comes next".
  const ambiguous = a && b && (a.set !== b.set || a.game !== b.game);
  return {
    match: { kind: "MATCH" }, currentSet: { kind: "SET", set: current.set }, currentGame: current,
    nextGame: ambiguous ? null : a ?? b,
    nextPoint: { kind: "POINT", set: current.set, game: current.game, point: s.homePoints + s.awayPoints + 1 },
    nextOut: { kind: "OUT", occurrence: state.rallyOuts + 1 },
    deuce: !s.tiebreak && Math.min(s.homePoints, s.awayPoints) < 3 ? current : null,
  };
}

/** Ordinary raw counters retain occurrence evidence through returns from advantage. */
export function tennisPointLabels(score: TennisScore): [string, string] {
  const { homePoints: h, awayPoints: a } = score;
  if (score.tiebreak) return [String(h), String(a)];
  const label = (n: number, other: number) =>
    n >= 3 && other >= 3 && n > other ? "AD" : ["0", "15", "30", "40"][Math.min(n, 3)];
  return [label(h, a), label(a, h)];
}

/** Apply one scored point, without mutating its prefix. No generation/clock cap in the rules. */
export function scoreTennisPoint(before: TennisState, play: TennisPoint): TennisStep {
  if (before.matchWinner !== null) throw new RangeError("Tennis match already complete");
  const s = before.tennisScore;
  const target = gameRef(s);
  const { set, game } = target;
  const point = s.homePoints + s.awayPoints + 1;
  let winner: TennisPlayer;
  let ending: Extract<TennisFact, { type: "TENNIS_POINT_WON" }>["ending"];
  const decisions: TennisDecisions = {};
  const out: OutTarget = { kind: "OUT", occurrence: before.rallyOuts + 1 };
  switch (play.kind) {
    case "WINNER":
      winner = player(play.winner);
      ending = { kind: "WINNER" };
      break;
    case "DOUBLE_FAULT":
      winner = opponent(s.server);
      ending = { kind: "DOUBLE_FAULT" };
      break;
    case "RALLY_OUT":
      winner = opponent(player(play.hitter));
      ending = { kind: "RALLY_OUT", hitter: play.hitter };
      decisions.out = { target: out, outcome: play.hitter };
      break;
    default:
      throw new RangeError("Unknown tennis point ending");
  }
  const facts: TennisFact[] = [{ type: "TENNIS_POINT_WON", set, game, point, winner, server: s.server, ending }];
  const homePoints = s.homePoints + Number(winner === "HOME");
  const awayPoints = s.awayPoints + Number(winner === "AWAY");
  const state: TennisState = {
    ...before, pointsPlayed: before.pointsPlayed + 1, rallyOuts: before.rallyOuts + Number(play.kind === "RALLY_OUT"),
    tennisScore: { ...s, homePoints, awayPoints },
  };
  const after = state.tennisScore;
  if (!s.tiebreak && homePoints === 3 && awayPoints === 3) {
    facts.push({ type: "TENNIS_DEUCE_REACHED", set, game });
    decisions.deuce = { target, outcome: "YES" };
  }
  const gameWon = Math.max(homePoints, awayPoints) >= (s.tiebreak ? 7 : 4) && Math.abs(homePoints - awayPoints) >= 2;
  if (!gameWon) {
    // In a breaker the opener serves one, then each serves two.
    if (s.tiebreak && point % 2 === 1) after.server = opponent(s.server);
    return { state, facts, decisions };
  }

  facts.push({ type: "TENNIS_GAME_WON", set, game, winner });
  if (!s.tiebreak && Math.min(homePoints, awayPoints) < 3) decisions.deuce = { target, outcome: "NO" };
  if (state.openingGameWinner === null) state.openingGameWinner = winner;
  const games = gameCountAfter(s, winner);
  after.homePoints = after.awayPoints = 0;
  after.homeGames = games.homeGames;
  after.awayGames = games.awayGames;
  after.tiebreak = games.homeGames === 6 && games.awayGames === 6;

  let nextSet = set, nextGame = game + 1;
  if (endsSet(games)) {
    const result = s.tiebreak ? { ...games, tiebreak: { homePoints, awayPoints } } : games;
    after.sets = [...s.sets, result];
    after.homeGames = after.awayGames = 0;
    facts.push({ type: "TENNIS_SET_WON", set, winner });
    if (alreadyWonSet(s.sets, winner)) {
      state.matchWinner = winner;
      facts.push({ type: "TENNIS_MATCH_WON", winner });
      if (!decisions.out) decisions.out = { target: out, outcome: "NO_OCCURRENCE" };
      return { state, facts, decisions };
    }
    nextSet++;
    nextGame = 1;
    facts.push({ type: "TENNIS_SET_STARTED", set: nextSet });
  }
  // Breaker counts as one service game irrespective of who served its last point.
  after.server = state.gameOpeningServer = opponent(before.gameOpeningServer);
  facts.push({ type: after.tiebreak ? "TENNIS_TIEBREAK_STARTED" : "TENNIS_GAME_STARTED", set: nextSet, game: nextGame });
  return { state, facts, decisions };
}
