const test = require("node:test");
const assert = require("node:assert/strict");
const {
  gradeTennisBuilder, gradeTennisRule, parseTennisFinalResult, parseTennisRule,
  priceTennisCombination, tennisPriceCells,
} = require("../build");

const fair = { id: "even", version: 1, openingServer: "HOME", homeServePointProbability: 0.5, awayServePointProbability: 0.5 };
const winner = player => ({ kind: "MATCH_WINNER", player });
const score = (homeSets, awaySets) => ({ kind: "CORRECT_SET_SCORE", homeSets, awaySets });
const first = player => ({ kind: "OPENING_GAME_WINNER", player });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-10, `${a} should equal ${b}`);

test("eight reachable joint outcomes conserve mass; fair players independently give four equally likely final scores", () => {
  const cells = tennisPriceCells(fair);
  assert.equal(cells.length, 8);
  for (const [h, a] of [[2, 0], [2, 1], [1, 2], [0, 2]]) {
    const pair = cells.filter(cell => cell.homeSets === h && cell.awaySets === a);
    assert.equal(new Set(pair.map(c => c.openingGameWinner)).size, 2);
    near(pair[0].probability + pair[1].probability, 0.25);
  }
  near(cells.filter(c => c.openingGameWinner === "HOME").reduce((p, cell) => p + cell.probability, 0), 0.5);
  assert.ok(cells.find(c => c.homeSets === 2 && c.awaySets === 0 && c.openingGameWinner === "HOME").probability > 0.125);
});

test("the opening server, not player order, identifies the first game's service advantage", () => {
  const cells = tennisPriceCells({ ...fair, homeServePointProbability: 0.6, awayServePointProbability: 0.68 });
  const reversed = tennisPriceCells({ ...fair, openingServer: "AWAY", homeServePointProbability: 0.68, awayServePointProbability: 0.6 });
  for (const cell of cells) {
    const mirror = reversed.find(c => c.homeSets === cell.awaySets && c.awaySets === cell.homeSets && c.openingGameWinner !== cell.openingGameWinner);
    near(cell.probability, mirror.probability);
  }
  // Straight win in 4, 5 or 6 points; otherwise deuce with a geometric tail.
  const p = 0.6, q = 1 - p;
  const hold = p ** 4 * (1 + 4 * q + 10 * q ** 2) + 20 * (p * q) ** 3 * p ** 2 / (p ** 2 + q ** 2);
  near(cells.filter(c => c.openingGameWinner === "HOME").reduce((sum, c) => sum + c.probability, 0), hold);
});

test("a Builder prices a joint probability, never multiplies two logically implied selections", () => {
  assert.equal(priceTennisCombination(fair, [score(2, 0)]), 3.74);
  assert.equal(priceTennisCombination(fair, [score(2, 0), winner("HOME")]), 3.74);
  assert.equal(priceTennisCombination(fair, [{ kind: "TOTAL_SETS", sets: 3 }]), 1.87);
  assert.throws(() => priceTennisCombination(fair, [score(2, 0), winner("AWAY")]));
  assert.throws(() => priceTennisCombination({ ...fair, awayServePointProbability: 1 }, [winner("HOME")]));
  assert.throws(() => parseTennisRule({ kind: "COMPARE", metric: "HOME_GOALS", value: 1 }));
  assert.throws(() => parseTennisRule({ kind: "TOTAL_SETS", sets: 3, player: "HOME" }));
});

test("grading uses final sets and opening evidence, with loss taking precedence over void and pending", () => {
  const manual = parseTennisFinalResult({
    source: "MANUAL", requestId: "before-serve", openingGameWinner: "VOID_UNPROVED",
    sets: [{ homeGames: 4, awayGames: 6 }, { homeGames: 7, awayGames: 6, tiebreak: { homePoints: 7, awayPoints: 5 } }, { homeGames: 6, awayGames: 3 }],
  });
  assert.equal(gradeTennisRule(first("HOME"), manual), "VOID");
  assert.equal(gradeTennisRule(first("AWAY"), { ...manual, openingGameWinner: "AWAY" }), "WIN");
  assert.equal(gradeTennisRule({ kind: "PLAYER_SETS", player: "AWAY", sets: 1 }, manual), "WIN");
  assert.equal(gradeTennisRule(score(1, 2), manual), "LOSS");
  for (const [picks, expected] of [
    [["VOID", "PENDING"], "PENDING"], [["VOID", "LOSS", "PENDING"], "LOSS"],
    [["VOID", "WIN"], "VOID"], [["WIN", "WIN"], "WIN"],
  ]) assert.equal(gradeTennisBuilder(picks), expected);
});
