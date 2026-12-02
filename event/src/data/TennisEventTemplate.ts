import { createHash } from "crypto";
import {
  createTennisPricingModel, parseTennisPricingModel, priceTennisCombination, tennisProductId, TennisProductType, TennisRule,
} from "@betstan/common";

const roster = ["Alex Rowan", "Bea Quinn", "Cam Ellis", "Dara Wren", "Eli Hayes", "Fran Reed",
  "Gio Finch", "Ira Vale", "Jules Nash", "Kai Lane", "Lou Avery", "Remy Lake"];

export function tennisEventTemplate(eventId: string, time: Date, players?: { home: string; away: string }, retainedModel?: unknown) {
  const hash = createHash("sha256").update(`tennis-players:${eventId}`).digest();
  const first = hash[0] % roster.length;
  const { home, away } = players ?? { home: roster[first], away: roster[(first + 1 + hash[1] % (roster.length - 1)) % roster.length] };
  if (!home.trim() || !away.trim() || home.trim().toLowerCase() === away.trim().toLowerCase()) {
    throw new Error("Tennis requires two distinct players");
  }
  const tennisModel = retainedModel === undefined ? createTennisPricingModel(eventId) : parseTennisPricingModel(retainedModel);
  const pricingRules: { productId: string; oddsId: string; rule: TennisRule }[] = [];
  type Pick = [string, string, TennisRule];
  const product = (type: TennisProductType, name: string, picks: Pick[]) => {
    const id = tennisProductId(eventId, type);
    return { id, type, name, odds: picks.map(([outcomeKey, label, rule]) => {
      const oddsId = `${id}_${outcomeKey}`;
      pricingRules.push({ productId: id, oddsId, rule });
      return { id: oddsId, outcomeKey, name: label, value: priceTennisCombination(tennisModel, [rule]) };
    }) };
  };
  const playersFor = (kind: "MATCH_WINNER" | "OPENING_GAME_WINNER"): Pick[] => [
    ["HOME", home, { kind, player: "HOME" }], ["AWAY", away, { kind, player: "AWAY" }],
  ];
  const scores: Pick[] = [[2, 0], [2, 1], [1, 2], [0, 2]].map(([homeSets, awaySets]) => [
    `SETS_${homeSets}_${awaySets}`, `${homeSets}–${awaySets}`, { kind: "CORRECT_SET_SCORE", homeSets, awaySets },
  ]);
  const products = [
    product(TennisProductType.MATCH_WINNER, "Who will win?", playersFor("MATCH_WINNER")),
    product(TennisProductType.CORRECT_SET_SCORE, "Correct score (sets)", scores),
    product(TennisProductType.OPENING_GAME_WINNER, "Opening game winner", playersFor("OPENING_GAME_WINNER")),
  ];
  const pricingModelCreatedAt = new Date().toISOString();
  return { eventId, home, away, name: `${home} - ${away}`, time, products, pricingPersistenceFields: () => ({
    sport: "TENNIS" as const, tennisModel, pricingRules, pricingModelCreatedAt, marketModelPublicationPending: true,
  }) };
}
