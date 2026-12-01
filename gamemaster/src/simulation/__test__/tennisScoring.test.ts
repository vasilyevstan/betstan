import { scoreTennisPoint, startTennisMatch, tennisPointLabels, tennisTargets, TennisPlayer, TennisPoint } from "../tennisScoring";
import { createTennisReplay, readTennisTapePoint, TENNIS_SLOT_MS, tennisPointClock } from "../tennisReplay";
import { tennisLiveChances } from "../tennisOdds";

it("prices only reachable scores from public play and prices advantage without bounding a game", () => {
  const model = { openingServer: "HOME" as const, homeServePointProbability: 0.5, awayServePointProbability: 0.5 };
  const c = court();
  const opening = tennisLiveChances(c.state, model);
  for (const chance of opening.score) expect(chance).toBeCloseTo(0.25, 10);
  expect(opening.deuce).toBeCloseTo(20 / 64, 10);
  for (let i = 0; i < 6; i++) c.game("AWAY");
  for (let i = 0; i < 3; i++) { c.win("HOME"); c.win("AWAY"); }
  c.win("HOME");
  const late = tennisLiveChances(c.state, model);
  expect(late.score[0]).toBe(0);
  expect(late.match).toBe(late.score[1]);
  expect(late.deuce).toBeNull();
  expect(late.currentGame).toBeCloseTo(0.75, 12);
  expect(late.score.reduce((sum, p) => sum + p, 0)).toBeCloseTo(1, 12);
});

function court() {
  let state = startTennisMatch("HOME").state;
  const point = (play: TennisPoint) => {
    const next = scoreTennisPoint(state, play);
    state = next.state;
    return next;
  };
  const win = (winner: TennisPlayer) => point({ kind: "WINNER", winner });
  const game = (winner: TennisPlayer) => { for (let i = 0; i < 4; i++) win(winner); };
  return { point, win, game, get state() { return state; } };
}

it("replays private outcomes from a compact tape on public fixed deadlines, including opportunities in later sets", () => {
  const model = { openingServer: "HOME" as const, homeServePointProbability: 0.61, awayServePointProbability: 0.63 };
  const seed = "7f".repeat(32);
  const { tape } = createTennisReplay(seed, model);
  expect(createTennisReplay(seed, model).tape).toBe(tape);
  expect(createTennisReplay("3c".repeat(32), model).tape).not.toBe(tape);
  expect(() => createTennisReplay("public-fixture-id", model)).toThrow();
  const c = court();
  let prev = -1;
  const offeredSets = new Set<number>();
  for (const [i, symbol] of [...tape].entries()) {
    const { resolveAtMs, pointQuote } = tennisPointClock(i);
    expect(resolveAtMs).toBeGreaterThan(prev);
    if (pointQuote) {
      expect(pointQuote.expiresAtMs - pointQuote.opensAtMs).toBe(13_000);
      expect(resolveAtMs - pointQuote.expiresAtMs).toBe(2_000);
      offeredSets.add(c.state.tennisScore.sets.length + 1);
    }
    expect(c.state.matchWinner).toBeNull();
    c.point(readTennisTapePoint(symbol));
    prev = resolveAtMs;
  }
  expect(c.state.matchWinner).not.toBeNull();
  expect(offeredSets.has(2)).toBe(true);
  expect(prev).toBeLessThan(TENNIS_SLOT_MS);
  expect(tennisPointClock(299).resolveAtMs).toBeLessThan(TENNIS_SLOT_MS);
  expect(() => tennisPointClock(300)).toThrow();
});

it("separates the point winner, rally-out hitter and server; first deuce settles only once", () => {
  const c = court();
  expect(c.point({ kind: "RALLY_OUT", hitter: "HOME" })).toMatchObject({
    facts: [{ type: "TENNIS_POINT_WON", winner: "AWAY", point: 1 }],
    decisions: { out: { target: { kind: "OUT", occurrence: 1 }, outcome: "HOME" } },
  });
  expect(c.point({ kind: "DOUBLE_FAULT" }).decisions.out).toBeUndefined();
  c.win("AWAY");
  c.win("HOME"); c.win("HOME");
  expect(c.win("HOME").decisions.deuce?.outcome).toBe("YES");
  expect(tennisTargets(c.state)?.deuce).toBeNull();
  c.win("AWAY");
  expect(tennisPointLabels(c.state.tennisScore)).toEqual(["40", "AD"]);
  expect(c.win("HOME").decisions.deuce).toBeUndefined();
  c.win("AWAY"); c.win("AWAY");
  expect(c.state.openingGameWinner).toBe("AWAY");
  expect(c.state.tennisScore.server).toBe("AWAY");
});

it("replays a 4-6, 7-6 (7-5), 6-3 comeback without reversing opening-game or tiebreak service", () => {
  const c = court();
  for (let i = 0; i < 4; i++) { c.game("AWAY"); c.game("HOME"); }
  c.game("AWAY"); c.game("AWAY");
  for (let i = 0; i < 6; i++) { c.game("HOME"); c.game("AWAY"); }
  expect(tennisTargets(c.state)?.deuce).toBeNull();
  const servers: TennisPlayer[] = [];
  for (let i = 0; i < 12; i++) {
    servers.push(c.state.tennisScore.server);
    c.win(i % 2 === 0 || i === 11 ? "HOME" : "AWAY");
  }
  expect(servers.slice(0, 7)).toEqual(["HOME", "AWAY", "AWAY", "HOME", "HOME", "AWAY", "AWAY"]);
  expect(c.state.tennisScore.server).toBe("AWAY");
  for (let i = 0; i < 3; i++) { c.game("HOME"); c.game("AWAY"); }
  c.game("HOME"); c.game("HOME");
  c.win("HOME"); c.win("HOME"); c.win("HOME");
  const last = c.win("HOME");
  expect(last.facts.map(f => f.type)).toEqual(["TENNIS_POINT_WON", "TENNIS_GAME_WON", "TENNIS_SET_WON", "TENNIS_MATCH_WON"]);
  expect(last.decisions.out?.outcome).toBe("NO_OCCURRENCE");
  expect(c.state).toMatchObject({ openingGameWinner: "AWAY", matchWinner: "HOME", tennisScore: { sets: [
    { homeGames: 4, awayGames: 6 }, { homeGames: 7, awayGames: 6, tiebreak: { homePoints: 7, awayPoints: 5 } }, { homeGames: 6, awayGames: 3 },
  ] } });
  expect(tennisTargets(c.state)).toBeNull();
  expect(() => c.win("HOME")).toThrow("already complete");
});
