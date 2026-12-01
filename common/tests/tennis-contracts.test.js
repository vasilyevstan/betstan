const test = require("node:test");
const assert = require("node:assert/strict");
const {
  gradeTennisLivePick, parseTennisFinalResult, parseTennisFinalSets, parseTennisMarketTarget,
  parseTennisResultEvent, parseTennisResultRequest, readEventSport, tennisFinalOutcome, tennisLiveMarketId,
  TennisLiveMarketType: live, TennisProductType: pre, createTennisPricingModel, fixtureSport, parseTennisNewEvent, adjudicateTennisManualResult,
} = require("../build");

const set = (homeGames, awayGames) => ({ homeGames, awayGames });
const tiebreak = (homeGames, awayGames, homePoints, awayPoints) => ({
  homeGames, awayGames, tiebreak: { homePoints, awayPoints },
});

test("only legacy absence defaults to football", () => {
  assert.equal(readEventSport(undefined), "FOOTBALL");
  assert.equal(readEventSport("TENNIS"), "TENNIS");
  for (const sport of ["tennis", "", null, "OTHER", {}]) assert.throws(() => readEventSport(sport));
});

test("the public fixture model survives serialized retries and cannot be reinterpreted as legacy football", () => {
  const data = { sport: "TENNIS", id: "fixture-19", name: "First - Second", home: "First", away: "Second",
    time: "2026-01-01T10:00:00.000Z", liveEnabled: false, tennisModel: createTennisPricingModel("fixture-19") };
  assert.deepEqual(parseTennisNewEvent(JSON.parse(JSON.stringify(data))), data);
  assert.equal(fixtureSport({}), "FOOTBALL");
  assert.throws(() => fixtureSport({ ...data, sport: undefined }));
  assert.throws(() => parseTennisNewEvent({ ...data, tennisModel: undefined }));
  assert.throws(() => parseTennisNewEvent({ ...data, away: " first " }));
  assert.throws(() => parseTennisNewEvent({ ...data, liveEnabled: "false" }));
});

test("accepts a three-set match, retaining the opening game independent of match winner", () => {
  const result = {
    source: "SIMULATED", openingGameWinner: "AWAY",
    sets: [set(4, 6), tiebreak(7, 6, 9, 7), set(6, 3)],
  };
  assert.deepEqual(parseTennisFinalResult(result), result);
  for (const [home, away] of [[6, 3], [3, 6]]) {
    assert.deepEqual(parseTennisFinalSets([set(home, away), set(home, away)]), [set(home, away), set(home, away)]);
  }
});

test("rejects partial, impossible and post-match scores before first-writer ledger insertion", () => {
  for (const sets of [
    [set(6, 3), set(3, 6)], [set(6, 3), set(6, 0), set(1, 6)],
    [set(6, 5), set(6, 2)], [set(7, 4), set(6, 1)],
    [set(7, 6), set(6, 2)], [tiebreak(6, 7, 9, 7), set(1, 6)],
    [tiebreak(7, 6, 8, 5), set(6, 2)], [tiebreak(7, 6, 7, 6), set(6, 3)],
    [tiebreak(7, 5, 7, 0), set(6, 2)], [set(6, -1), set(6, 0)],
    [set("6", 0), set(6, 0)],
  ]) assert.throws(() => parseTennisFinalSets(sets));
});

test("only a manual decision can explicitly void an unproved opening game", () => {
  const sets = [set(6, 2), set(6, 4)];
  const manual = { source: "MANUAL", requestId: "override-1", sets, openingGameWinner: "VOID_UNPROVED" };
  assert.deepEqual(parseTennisFinalResult(manual), manual);
  assert.throws(() => parseTennisFinalResult({ ...manual, requestId: undefined }));
  assert.throws(() => parseTennisFinalResult({ ...manual, openingGameWinner: undefined }));
  assert.throws(() => parseTennisFinalResult({ source: "SIMULATED", sets, openingGameWinner: "VOID_UNPROVED" }));
  assert.throws(() => parseTennisFinalResult({ ...manual, sets: [set(6, 0), set(6, 3)], openingGameWinner: "AWAY" }));
  assert.throws(() => parseTennisFinalResult({ ...manual, sets: [set(6, 0), set(6, 3)] }));
});

test("manual requests cannot masquerade as confirmed results, and terminal ordering evidence is mandatory", () => {
  const now = "2026-01-01T10:00:00.000Z";
  const sets = [set(6, 2), set(6, 3)];
  const request = { sport: "TENNIS", eventId: "match-1", requestId: "manual-1", expectedRevision: 0, receivedAt: now, sets };
  assert.deepEqual(parseTennisResultRequest(request), request);
  assert.throws(() => parseTennisResultRequest({ ...request, expectedRevision: -1 }));
  assert.throws(() => parseTennisResultEvent({ sender: "gamemaster_result_set", data: request }));
  const data = { sport: "TENNIS", eventId: request.eventId, home: "Player A", away: "Player B", occurredAt: now,
    terminal: { mode: "LIVE", closingSequence: 4 },
    result: { source: "MANUAL", requestId: request.requestId, sets, openingGameWinner: "VOID_UNPROVED" } };
  const confirmed = { sender: "gamemaster_result_set", data };
  assert.deepEqual(parseTennisResultEvent(confirmed), confirmed);
  assert.throws(() => parseTennisResultEvent({ ...confirmed, sender: "backoffice_result_set" }));
  assert.throws(() => parseTennisResultEvent({ ...confirmed, data: { ...data, terminal: { mode: "LIVE" } } }));
  assert.throws(() => parseTennisResultEvent({ ...confirmed, data: { ...data, occurredAt: undefined }, timestamp: now }));
});

test("the first-listed player can win the match with fewer games without winning the opening game", () => {
  const result = parseTennisFinalResult({
    source: "SIMULATED", openingGameWinner: "AWAY", sets: [set(0, 6), tiebreak(7, 6, 7, 5), set(7, 5)],
  });

  assert.equal(tennisFinalOutcome(pre.MATCH_WINNER, result), "HOME");
  assert.equal(tennisFinalOutcome(pre.OPENING_GAME_WINNER, result), "AWAY");
  assert.equal(tennisFinalOutcome(pre.CORRECT_SET_SCORE, result), "SETS_2_1");
  for (const [sets, expected] of [
    [[set(6, 4), set(6, 3)], "SETS_2_0"], [[set(2, 6), set(0, 6)], "SETS_0_2"],
    [[set(6, 1), set(4, 6), set(3, 6)], "SETS_1_2"],
  ]) {
    const manual = parseTennisFinalResult({ source: "MANUAL", requestId: "r", sets, openingGameWinner: "VOID_UNPROVED" });
    assert.equal(tennisFinalOutcome(pre.CORRECT_SET_SCORE, manual), expected);
    assert.equal(tennisFinalOutcome(pre.OPENING_GAME_WINNER, manual), "VOID_UNPROVED");
  }
});

test("manual conclusions preserve the confirmed prefix, not any private future", () => {
  const request = { sport: "TENNIS", eventId: "match-1", requestId: "decision", receivedAt: "2026-01-01T10:00:00.000Z",
    expectedRevision: 17, sets: [set(4, 6), tiebreak(7, 6, 9, 7), set(6, 3)] };
  const confirmed = { openingGameWinner: "AWAY", score: {
    sets: [set(4, 6)], homeGames: 6, awayGames: 6, homePoints: 7, awayPoints: 7, tiebreak: true, server: "AWAY",
  } };
  const fixture = { mode: "LIVE", kickoffAt: request.receivedAt, revision: 17, eventId: request.eventId };
  const resultOnly = { ...fixture, mode: "RESULT_ONLY" };
  assert.equal(adjudicateTennisManualResult(request, fixture, confirmed).openingGameWinner, "AWAY");
  assert.equal(adjudicateTennisManualResult(request, resultOnly, null).openingGameWinner, "VOID_UNPROVED");
  assert.equal(adjudicateTennisManualResult({ ...request, sets: [set(0, 6), set(3, 6)] }, resultOnly, null).openingGameWinner, "AWAY");
  assert.throws(() => adjudicateTennisManualResult(request, fixture, null));
  assert.throws(() => adjudicateTennisManualResult(request, resultOnly, confirmed));
  for (const change of [{ kickoffAt: "2026-01-01T10:00:00.001Z" }, { revision: 18 }, { eventId: "other-match" }]) {
    assert.throws(() => adjudicateTennisManualResult(request, { ...resultOnly, ...change }, null));
  }
  for (const sets of [[set(2, 6), ...request.sets.slice(1)],
    [set(4, 6), tiebreak(7, 6, 7, 5), set(6, 3)], [set(4, 6), set(7, 5), set(6, 3)]]) {
    assert.throws(() => adjudicateTennisManualResult({ ...request, sets }, fixture, confirmed));
  }
});

test("a point decision cannot settle a different fixture, game, occurrence, version or market", () => {
  const target = { kind: "POINT", set: 1, game: 3, point: 7 };
  const marketType = live.NEXT_POINT_WINNER;
  const marketId = tennisLiveMarketId("t1", marketType, target);
  const selectionId = `${marketId}:1:HOME`;
  const pick = { sport: "TENNIS", eventId: "t1", betKind: "LIVE", marketId, marketVersion: 1,
    marketType, target, selectionId, outcomeKey: "HOME" };
  const settlement = { marketId, marketVersion: 1, marketType, target, settlementSequence: 4,
    settlementReason: "TENNIS_DECIDED", winningSelection: `${marketId}:1:AWAY` };
  assert.equal(gradeTennisLivePick(pick, "t1", settlement), "ROW_LOSS");
  assert.equal(gradeTennisLivePick(pick, "t1", { ...settlement, winningSelection: selectionId }), "ROW_WIN");
  assert.equal(gradeTennisLivePick(pick, "t1", { ...settlement, winningSelection: undefined, settlementReason: "TENNIS_MANUAL_UNPROVED" }), "ROW_VOID");
  for (const change of [{ marketVersion: 2 }, { marketType: live.NEXT_OUT }, { target: { ...target, point: 8 } },
    { winningSelection: `${marketId}:1:DRAW` }, { settlementReason: "TENNIS_NO_OCCURRENCE" }]) {
    assert.throws(() => gradeTennisLivePick(pick, "t1", { ...settlement, ...change }));
  }
  assert.throws(() => gradeTennisLivePick(pick, "other-event", settlement));
  assert.throws(() => gradeTennisLivePick({ ...pick, target: { ...target, game: 4 } }, "t1", settlement));
  assert.throws(() => gradeTennisLivePick({ ...pick, outcomeKey: "AWAY" }, "t1", settlement));
  assert.throws(() => parseTennisMarketTarget(live.DEUCE, { kind: "GAME", set: 1, game: 13 }));
  assert.throws(() => parseTennisMarketTarget(live.NEXT_GAME_WINNER, { kind: "GAME", set: 4, game: 1 }));
});
