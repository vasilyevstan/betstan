import { mongo } from "mongoose";
import { TennisLiveMarketType, TennisMarketTarget, tennisLiveMarketId } from "@betstan/common";
import { MAX_TENNIS_MIRROR_BYTES, MAX_TENNIS_WINDOWS } from "../TennisMirror";

it("fits 20 eight-offer ticks interleaved with 300 empty point snapshots", () => {
  const eventId = "e".repeat(64), home = "H".repeat(128), away = "A".repeat(128);
  const at = (seq: number) => new Date(Date.UTC(2026, 0, 1) + seq * 1000).toISOString();
  const windows = [], settlements = [];
  let markets = [];
  for (let tick = 0; tick < 20; tick++) {
    const seq = tick * 16 + 1;
    markets = [];
    for (const type of Object.values(TennisLiveMarketType)) {
      const target: TennisMarketTarget = type === TennisLiveMarketType.NEXT_OUT ? { kind: "OUT", occurrence: seq }
        : type === TennisLiveMarketType.NEXT_POINT_WINNER ? { kind: "POINT", set: 3, game: 12, point: seq }
        : type.includes("GAME_") || type === TennisLiveMarketType.DEUCE ? { kind: "GAME", set: 3, game: 12 }
        : type === TennisLiveMarketType.CURRENT_SET_WINNER ? { kind: "SET", set: 3 } : { kind: "MATCH" };
      const marketId = tennisLiveMarketId(eventId, type, target);
      // Conservative sizing: four long selection identities and labels on every market.
      const offer = { marketId, marketType: type, target, targetLabel: home, marketVersion: 1, quoteVersion: seq,
        quoteValidUntil: at(seq + 1), status: "OPEN", selections: ["SETS_2_0","SETS_2_1","SETS_0_2","SETS_1_2"].map(
          key => ({ selectionId: `${marketId}:1:${key}`, side: "HOME", odds: 3.25, label: home })) };
      markets.push(offer);
      windows.push({ marketId, marketVersion: 1, quoteVersion: seq, offer, home, away, kickoffAt: at(0),
        openSequence: seq, endSequence: seq + 1, openedAt: at(seq), endedAt: at(seq + 1), endedBySuspension: true });
      settlements.push({ marketId, marketVersion: 1, marketType: type, target, settlementSequence: seq + 1,
        settlementReason: "TENNIS_DECIDED", winningSelection: offer.selections[0].selectionId });
    }
  }
  const bytes = mongo.BSON.calculateObjectSize({ _id: new mongo.ObjectId(), __v: 0, sport: "TENNIS", eventId, eventName: home + away,
    sequence: 320, occurredAt: at(320), kickoffAt: at(0), phase: "TENNIS_PLAY", bettingStatus: "OPEN", home, away, markets,
    tennisScore: { sets: Array(3).fill({ homeGames: 7, awayGames: 6, tiebreak: { homePoints: 12, awayPoints: 10 } }),
      homeGames: 0, awayGames: 0, homePoints: 0, awayPoints: 0, server: "HOME", tiebreak: false },
    settlements, historyRevision: 0, marketHistory: [], riskAdmissionRevision: 320, tennisHistoryComplete: true, tennisWindows: windows });
  console.info("tennis_profile_bson", { bytes, windows: windows.length });
  expect(windows).toHaveLength(160);
  expect(windows.length).toBeLessThan(MAX_TENNIS_WINDOWS);
  expect(bytes).toBeLessThan(MAX_TENNIS_MIRROR_BYTES);
});
