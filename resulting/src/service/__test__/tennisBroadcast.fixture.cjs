// Run the actual producer in a child so its runtime and models stay outside the consumer's Jest mocks.
const { createTennisPricingModel, adjudicateTennisManualResult } = require("@betstan/common");
const { tennisCountdown, tennisBroadcastStep } = require("../../../../gamemaster/src/simulation/tennisBroadcast");
const { tennisManualClose } = require("../../../../gamemaster/src/simulation/tennisManualClose");
const { startTennisMatch } = require("../../../../gamemaster/src/simulation/tennisScoring");
const eventId = process.argv[2], kickoffAt = "2025-01-02T12:00:00.000Z";
const f = { eventId, name: "One - Two", home: "One", away: "Two", start: Date.parse(kickoffAt), model: createTennisPricingModel(eventId) };
let now = f.start, cursor = { state: startTennisMatch(f.model.openingServer).state, outstanding: [], next: "WINDOW" };
const frames = [tennisCountdown(f).data];
let manual;
while (cursor.next !== "FINAL") {
  const { tennisScore: s, pointsPlayed: n } = cursor.state;
  const first = "aha" + "H".repeat(12) + "h";
  const symbol = n < first.length ? first[n] : s.sets.length === 0 ?
    (s.tiebreak || s.homeGames <= s.awayGames ? "H" : "A") : s.sets.length === 1 ? "A" : "H";
  const step = tennisBroadcastStep(f, cursor, frames.length, now, cursor.next === "POINT" ? symbol : undefined);
  frames.push(step.message.data);
  cursor = step.cursor; now = step.nextAt;
  if (frames.length === 2) {
    const snapshot = step.message.data;
    const result = adjudicateTennisManualResult({ sport: "TENNIS", eventId, requestId: "manual", expectedRevision: 1,
      receivedAt: kickoffAt, sets: [{ homeGames: 6, awayGames: 0 }, { homeGames: 6, awayGames: 4 }] },
    { eventId, kickoffAt, revision: 1, mode: "LIVE" }, { score: snapshot.tennisScore, openingGameWinner: null });
    const close = tennisManualClose(snapshot, cursor, result, kickoffAt).data;
    manual = { result, close };
  }
}
process.stdout.write(JSON.stringify({ frames, manual, result: { source: "SIMULATED", sets: cursor.state.tennisScore.sets,
  openingGameWinner: cursor.state.openingGameWinner } }));
