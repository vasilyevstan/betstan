import { TennisMarketDefinition } from "@betstan/common";
import { gridLayout } from "./MarketLayout";

function starter(id: string, name: string, outcomes: TennisMarketDefinition["outcomes"], manual = false) {
  const definition: TennisMarketDefinition = {
    schemaVersion: 2, sport: "TENNIS", name, settlementMode: manual ? "MANUAL" : "FINAL_SCORE",
    terms: manual ? "Operator declares the winning outcome." : "Best of three sets.",
    outcomeMode: "EXCLUSIVE", coverage: "COMPLETE", parameters: [], outcomes,
  };
  return { id: `tennis-${id}`, definition, layout: gridLayout(definition, 2) };
}
const players = ["HOME", "AWAY"] as const;
export const tennisMarketStarters = [
  starter("match-winner", "Match winner", players.map(player => ({
    key: player, label: player, rule: { kind: "MATCH_WINNER", player },
  }))),
  starter("correct-set-score", "Correct set score", [[2, 0], [2, 1], [1, 2], [0, 2]].map(([homeSets, awaySets]) => ({
    key: `score-${homeSets}-${awaySets}`, label: `${homeSets} - ${awaySets}`, rule: { kind: "CORRECT_SET_SCORE", homeSets, awaySets },
  }))),
  ...players.map(player => starter(`${player.toLowerCase()}-sets`, `${player} sets won`, [0, 1, 2].map(sets => ({
    key: `sets-${sets}`, label: String(sets), rule: { kind: "PLAYER_SETS", player, sets },
  })))),
  starter("total-sets", "Total sets", [
    { key: "over", label: "Over 2.5 sets", rule: { kind: "TOTAL_SETS", sets: 3 } },
    { key: "under", label: "Under 2.5 sets", rule: { kind: "TOTAL_SETS", sets: 2 } },
  ]),
  starter("opening-game", "Opening game winner", players.map(player => ({
    key: player, label: player, rule: { kind: "OPENING_GAME_WINNER", player },
  }))),
  starter("manual", "Manual tennis market", players.map(player => ({ key: player, label: player })), true),
];
