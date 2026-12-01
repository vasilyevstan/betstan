import type { IEventResultEvent, ILiveEventUpdateEvent, INewEventEvent, IPlaceBetEvent } from "consumer-common";
import {
  ITennisResultEvent, SportPlaceBetEvent,
  SportLiveUpdateEvent, SportNewEvent, SportResultEvent, TennisFinalResult, CashBackSelectionIdentity, BetKind, TennisLiveMarketType, EventSport, TennisProductType, TennisCashBackExposure,
} from "../../build";

function legacyInputs(fixture: INewEventEvent, live: ILiveEventUpdateEvent, result: IEventResultEvent, placement: IPlaceBetEvent) {
  const created: SportNewEvent = fixture;
  const updated: SportLiveUpdateEvent = live;
  const finished: SportResultEvent = result;
  const placed: SportPlaceBetEvent = placement;
  return [created, updated, finished, placed];
}

function readResult(result: SportResultEvent) {
  if (result.data.sport === "TENNIS") return result.data.result.sets;
  return [result.data.homeScore, result.data.awayScore];
}

// @ts-expect-error A simulated result cannot silently void the first game.
const unproved: TennisFinalResult = { source: "SIMULATED", sets: [], openingGameWinner: "VOID_UNPROVED" };
// @ts-expect-error A pair of aggregate football scores is not a tennis result.
const incomplete: ITennisResultEvent = { data: { sport: "TENNIS", eventId: "fixture", homeScore: 2, awayScore: 0 } };
void [legacyInputs, readResult, unproved, incomplete];

const fourthOut = { sport: "TENNIS", betKind: BetKind.LIVE, eventId: "match", slipRowId: "row", productId: "live", oddsId: "pick",
  marketType: TennisLiveMarketType.NEXT_OUT, marketId: "match:o4:TENNIS_NEXT_OUT", marketVersion: 1,
  target: { kind: "OUT", occurrence: 4 }, outcomeKey: "AWAY", selectionId: "match:o4:TENNIS_NEXT_OUT:1:AWAY" } as const;
const twoSportManifest: CashBackSelectionIdentity<EventSport> = fourthOut;
// @ts-expect-error Predecessor readers cannot reserve a tennis occurrence.
const legacyManifest: CashBackSelectionIdentity = fourthOut;
void [twoSportManifest, legacyManifest];
// @ts-expect-error Deuce has a game target and YES/NO outcomes, not an out hitter.
const wrongDeuce: CashBackSelectionIdentity<"TENNIS"> = { ...fourthOut, marketType: TennisLiveMarketType.DEUCE };
// @ts-expect-error A native winner is a player, not a yes/no outcome.
const wrongWinner: TennisCashBackExposure = { kind: "NATIVE", productType: TennisProductType.MATCH_WINNER, outcomeKey: "YES" };
void [wrongDeuce, wrongWinner];
