import type { IEventResultEvent, ILiveEventUpdateEvent, INewEventEvent, IPlaceBetEvent } from "consumer-common";
import {
  ITennisResultEvent, SportPlaceBetEvent,
  SportLiveUpdateEvent, SportNewEvent, SportResultEvent, TennisFinalResult,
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
