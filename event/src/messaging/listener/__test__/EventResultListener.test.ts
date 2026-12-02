import mongoose from "mongoose";
import { ConsumeMessage } from "amqplib";
import {
  BettingStatus,
  EventPhase,
  EventStatus,
  EventVisibility,
  IEventResultEvent,
  ILiveEventUpdateEvent,
  IEventVibibilityEvent,
  INewEventEvent,
  ITennisLiveUpdateEvent,
  ITennisResultEvent,
  messengerWrapper,
} from "@betstan/common";
import EventResultListener from "../EventResultListener";
import NewEventListener from "../NewEventListener";
import EventVisibilityListener from "../EventVisibilityListener";
import { applyLiveEventUpdate } from "../../../live/LiveEventReadModel";
import { Event } from "../../../model/Event";

afterEach(() => {
  jest.restoreAllMocks();
});

const buildMessage = (): ConsumeMessage => ({
  content: Buffer.alloc(5),
  fields: {
    consumerTag: "",
    deliveryTag: 0,
    redelivered: false,
    exchange: "",
    routingKey: "",
  },
  properties: {
    contentType: undefined,
    contentEncoding: undefined,
    headers: {},
    deliveryMode: undefined,
    priority: undefined,
    correlationId: undefined,
    replyTo: undefined,
    expiration: undefined,
    messageId: undefined,
    timestamp: undefined,
    type: undefined,
    userId: undefined,
    appId: undefined,
    clusterId: undefined,
  },
});

const createEvent = async (eventId: string) => {
  return Event.create({
    eventId,
    name: "A - B",
    time: new Date(),
    status: EventStatus.NO_RESULT,
    visibility: EventVisibility.ONLINE,
    products: [],
  });
};

const buildResultEvent = (eventId: string): IEventResultEvent => ({
  timestamp: new Date().toISOString(),
  data: { eventId, homeScore: 2, awayScore: 0, home: "A", away: "B" },
});

const buildFullTimeLiveUpdate = (
  eventId: string,
  sequence = 13
): ILiveEventUpdateEvent =>
  ({
    timestamp: new Date().toISOString(),
    data: {
      eventId,
      sequence,
      occurredAt: "2030-01-01T13:45:00.000Z",
      kickoffAt: "2030-01-01T12:00:00.000Z",
      minute: 90,
      phase: EventPhase.FULL_TIME,
      homeScore: 2,
      awayScore: 0,
      bettingStatus: BettingStatus.CLOSED,
      incidents: [],
      incidentsComplete: true,
      markets: [],
      settlements: [],
      home: "A",
      away: "B",
    },
  } as unknown as ILiveEventUpdateEvent);

it("keeps an unstarted live-capable fixture dark after a result-only simulation and refuses a later live close", async () => {
  const eventId = "tennis-dark", occurredAt = "2026-01-01T10:00:00.000Z";
  await Event.create({ eventId, sport: "TENNIS", name: "One - Two", home: "One", away: "Two", time: occurredAt, products: [] });
  const final: ITennisResultEvent = { sender: "gamemaster_result_set", data: {
    sport: "TENNIS", eventId, occurredAt, home: "One", away: "Two", terminal: { mode: "RESULT_ONLY" },
    result: { source: "SIMULATED", openingGameWinner: "AWAY", sets: [{ homeGames: 6, awayGames: 4 }, { homeGames: 6, awayGames: 3 }] },
  } };
  const listener = new EventResultListener(messengerWrapper.connection);
  await listener.onMessage(final, buildMessage());
  await listener.onMessage(final, buildMessage());
  const late: ITennisLiveUpdateEvent = { sender: "gamemaster_live_event_update", data: {
    sport: "TENNIS", eventId, eventName: "One - Two", home: "One", away: "Two", occurredAt, kickoffAt: occurredAt,
    sequence: 18, phase: "FULL_TIME", bettingStatus: BettingStatus.CLOSED, incidents: [], markets: [], settlements: [],
    tennisScore: { sets: final.data.result.sets, homeGames: 0, awayGames: 0, homePoints: 0, awayPoints: 0, tiebreak: false, server: "HOME" },
  } };
  await expect(applyLiveEventUpdate(late)).rejects.toThrow("terminal");
  const conflicting: ITennisResultEvent = { ...final, data: { ...final.data, terminal: { mode: "LIVE", closingSequence: 18 } } };
  await expect(listener.onMessage(conflicting, buildMessage()))
    .rejects.toThrow("terminal");
  const event = await Event.findOne({ eventId }).lean();
  expect(event).toMatchObject({ status: EventStatus.RESULTED, visibility: EventVisibility.OFFLINE, tennisFinal: final.data });
  expect(event?.live?.sequence).toBeUndefined();
});

it("restores a tennis final that arrives before its close only at the matching sequence and set scores", async () => {
  const eventId = "tennis-reordered", kickoffAt = "2026-01-01T12:00:00.000Z", occurredAt = "2026-01-01T12:05:00.000Z";
  await Event.create({ eventId, sport: "TENNIS", name: "One - Two", home: "One", away: "Two", time: kickoffAt, products: [] });
  const sets = [{ homeGames: 6, awayGames: 1 }, { homeGames: 6, awayGames: 2 }];
  const result: ITennisResultEvent = { sender: "gamemaster_result_set", data: { eventId, sport: "TENNIS", home: "One", away: "Two",
    occurredAt, result: { source: "SIMULATED", openingGameWinner: "HOME", sets }, terminal: { mode: "LIVE", closingSequence: 84 } } };
  const listener = new EventResultListener(messengerWrapper.connection);
  await listener.onMessage(result, buildMessage());
  const close: ITennisLiveUpdateEvent = { sender: "gamemaster_live_event_update", data: {
    sport: "TENNIS", eventId, eventName: "One - Two", home: "One", away: "Two", occurredAt, kickoffAt,
    sequence: 84, phase: "FULL_TIME", bettingStatus: BettingStatus.CLOSED, incidents: [], markets: [], settlements: [],
    tennisScore: { sets, homeGames: 0, awayGames: 0, homePoints: 0, awayPoints: 0, server: "AWAY", tiebreak: false },
  } };
  await expect(applyLiveEventUpdate({ ...close, data: { ...close.data, sequence: 83 } })).rejects.toThrow("terminal");
  await expect(applyLiveEventUpdate({ ...close, data: { ...close.data, tennisScore: { ...close.data.tennisScore, sets: sets.slice().reverse() } } }))
    .rejects.toThrow("terminal");
  expect((await Event.findOne({ eventId }))?.visibility).toBe(EventVisibility.OFFLINE);
  await applyLiveEventUpdate(close);
  expect(await Event.findOne({ eventId }).lean()).toMatchObject({ visibility: EventVisibility.ONLINE, live: { sequence: 84 }, tennisFinal: result.data });
});

it("projects a post-start public manual result on a live-capable fixture only if no countdown has been confirmed", async () => {
  const kickoffAt = "2026-01-01T10:00:00.000Z", occurredAt = "2026-01-01T10:01:00.000Z";
  const listener = new EventResultListener(messengerWrapper.connection);
  for (const counted of [false, true]) {
    const eventId = `manual-dark-${counted}`;
    await Event.create({ eventId, sport: "TENNIS", name: "One - Two", home: "One", away: "Two", time: kickoffAt, liveEnabled: true, products: [] });
    if (counted) await applyLiveEventUpdate({ sender: "gamemaster_live_event_update", data: {
      sport: "TENNIS", eventId, eventName: "One - Two", home: "One", away: "Two", kickoffAt, occurredAt: kickoffAt, sequence: 0,
      phase: "PRE_MATCH", bettingStatus: BettingStatus.CLOSED, incidents: [], markets: [], settlements: [],
      tennisScore: { sets: [], homeGames: 0, awayGames: 0, homePoints: 0, awayPoints: 0, tiebreak: false, server: "HOME" },
    } });
    const final: ITennisResultEvent = { sender: "gamemaster_result_set", data: {
      eventId, sport: "TENNIS", home: "One", away: "Two", occurredAt, terminal: { mode: "RESULT_ONLY" },
      result: { source: "MANUAL", requestId: "review", openingGameWinner: "VOID_UNPROVED", sets: [{ homeGames: 6, awayGames: 2 }, { homeGames: 6, awayGames: 3 }] },
    } };
    if (counted) await expect(listener.onMessage(final, buildMessage())).rejects.toThrow("terminal");
    else {
      await listener.onMessage(final, buildMessage());
      expect(await Event.findOne({ eventId }).lean()).toMatchObject({ status: EventStatus.RESULTED, visibility: EventVisibility.OFFLINE, tennisFinal: final.data });
    }
  }
});

it("marks event as resulted and offline when EventResult arrives", async () => {
  const eventId = new mongoose.Types.ObjectId().toHexString();
  await createEvent(eventId);

  const listener = new EventResultListener(messengerWrapper.connection);
  await listener.init();

  await listener.onMessage(buildResultEvent(eventId), buildMessage());

  const updatedEvent = await Event.findOne({ eventId });
  expect(updatedEvent!.status).toEqual(EventStatus.RESULTED);
  expect(updatedEvent!.visibility).toEqual(EventVisibility.OFFLINE);
  // No explicit admin/backoffice visibility decision governs this ordinary
  // event, so the race-provenance marker is stamped, making it eligible
  // for `applyLiveEventUpdate`'s auto-restoration if it later goes live.
  expect(updatedEvent!.liveRaceResultedAt).toBeTruthy();
});

it("stamps the race-provenance marker for an ordinary event onboarded through the real NewEventListener path, even though visibilityInitialized is already true", async () => {
  // Regression: `NewEventListener` sets `visibilityInitialized: true` for
  // every event it onboards, regardless of the chosen visibility -- an
  // ordinary externally-onboarded ONLINE event is not "admin-gated" just
  // because it went through that path, and must still be eligible for
  // race-provenance marking if its result genuinely races ahead of its
  // very first live projection.
  const eventId = new mongoose.Types.ObjectId().toHexString();
  const newEventListener = new NewEventListener(messengerWrapper.connection);
  await newEventListener.init();

  const newEvent: INewEventEvent = {
    sender: "other_service",
    timestamp: new Date().toISOString(),
    data: {
      id: eventId,
      name: "Team A - Team B",
      time: new Date().toISOString(),
      home: "Team A",
      away: "Team B",
    },
  };
  await newEventListener.onMessage(newEvent, buildMessage());

  const onboarded = await Event.findOne({ eventId });
  expect(onboarded!.visibility).toEqual(EventVisibility.ONLINE);
  expect(onboarded!.get("visibilityInitialized")).toBe(true);

  const resultListener = new EventResultListener(messengerWrapper.connection);
  await resultListener.init();
  await resultListener.onMessage(buildResultEvent(eventId), buildMessage());

  const updatedEvent = await Event.findOne({ eventId });
  expect(updatedEvent!.status).toEqual(EventStatus.RESULTED);
  expect(updatedEvent!.visibility).toEqual(EventVisibility.OFFLINE);
  expect(updatedEvent!.liveRaceResultedAt).toBeTruthy();
});

it("does not stamp the race-provenance marker for an event explicitly onboarded OFFLINE through the real NewEventListener path", async () => {
  // The admin/acceptance-gating case: `NewEventListener` explicitly onboards
  // this event OFFLINE (e.g. a synthetic production-acceptance fixture).
  // `visibilityInitialized` is true here exactly as it would be for the
  // ordinary ONLINE case above, so the actual OFFLINE *visibility value*
  // itself -- not `visibilityInitialized` -- is what must gate the marker.
  const eventId = new mongoose.Types.ObjectId().toHexString();
  const newEventListener = new NewEventListener(messengerWrapper.connection);
  await newEventListener.init();

  const newEvent = {
    sender: "backoffice_new_event",
    timestamp: new Date().toISOString(),
    data: {
      id: eventId,
      name: "Hidden A - Hidden B",
      time: new Date().toISOString(),
      home: "Hidden A",
      away: "Hidden B",
      visibility: EventVisibility.OFFLINE,
    },
  };
  await newEventListener.onMessage(newEvent, buildMessage());

  const onboarded = await Event.findOne({ eventId });
  expect(onboarded!.visibility).toEqual(EventVisibility.OFFLINE);
  expect(onboarded!.get("visibilityInitialized")).toBe(true);
  expect(onboarded!.get("visibilityDecision")).toEqual(EventVisibility.OFFLINE);

  const resultListener = new EventResultListener(messengerWrapper.connection);
  await resultListener.init();
  await resultListener.onMessage(buildResultEvent(eventId), buildMessage());

  const updatedEvent = await Event.findOne({ eventId });
  expect(updatedEvent!.status).toEqual(EventStatus.RESULTED);
  expect(updatedEvent!.visibility).toEqual(EventVisibility.OFFLINE);
  // Admin/acceptance-gated OFFLINE, not a race artifact -- must never be
  // auto-restored later, so no marker is stamped.
  expect(updatedEvent!.liveRaceResultedAt ?? null).toBeNull();
});

it("stamps the race-provenance marker for the normal fail-dark ONLINE onboarding ordering, even though a pending visibility decision is queued and visibilityInitialized is still false", async () => {
  // The normal "fail-dark" onboarding ordering: an admin's real (visible)
  // intent has already arrived for a brand-new event via
  // `EventVisibilityListener` alone (no metadata yet), leaving
  // `pendingVisibility: ONLINE` queued and `visibilityInitialized` still
  // false/current visibility still the transient OFFLINE safety
  // placeholder, because finalization requires metadata that has not
  // arrived yet. A pending decision of ONLINE is not a deliberate intent
  // to hide this event -- it must not block the race-before-live
  // recovery this event will still need once `NewEventListener`'s
  // metadata (and eventually a live update) arrive.
  const eventId = new mongoose.Types.ObjectId().toHexString();
  const visibilityListener = new EventVisibilityListener(
    messengerWrapper.connection
  );
  await visibilityListener.init();

  const visibilityEvent: IEventVibibilityEvent = {
    timestamp: new Date().toISOString(),
    data: { eventId, visibility: EventVisibility.ONLINE },
  };
  await visibilityListener.onMessage(visibilityEvent, buildMessage());

  const pending = await Event.findOne({ eventId });
  expect(pending!.visibility).toEqual(EventVisibility.OFFLINE);
  expect(pending!.get("visibilityInitialized")).toBe(false);
  expect(pending!.get("pendingVisibility")).toEqual(EventVisibility.ONLINE);
  expect(pending!.get("visibilityDecision")).toEqual(EventVisibility.ONLINE);

  const resultListener = new EventResultListener(messengerWrapper.connection);
  await resultListener.init();
  await resultListener.onMessage(buildResultEvent(eventId), buildMessage());

  const updatedEvent = await Event.findOne({ eventId });
  expect(updatedEvent!.status).toEqual(EventStatus.RESULTED);
  expect(updatedEvent!.visibility).toEqual(EventVisibility.OFFLINE);
  expect(updatedEvent!.liveRaceResultedAt).toBeTruthy();
});

it("does not stamp the race-provenance marker when a pending OFFLINE visibility decision is queued through the real EventVisibilityListener path", async () => {
  // The genuinely admin/acceptance-gating case: the admin's real intent,
  // as queued via `EventVisibilityListener`, is to keep this event
  // hidden. This must never be marked as a race, even though
  // `visibilityInitialized` is still false exactly like the ONLINE case
  // above -- the pending *value* itself, not its mere presence, is what
  // distinguishes deliberate hiding from fail-dark ONLINE onboarding.
  const eventId = new mongoose.Types.ObjectId().toHexString();
  const visibilityListener = new EventVisibilityListener(
    messengerWrapper.connection
  );
  await visibilityListener.init();

  const visibilityEvent: IEventVibibilityEvent = {
    timestamp: new Date().toISOString(),
    data: { eventId, visibility: EventVisibility.OFFLINE },
  };
  await visibilityListener.onMessage(visibilityEvent, buildMessage());

  const pending = await Event.findOne({ eventId });
  expect(pending!.visibility).toEqual(EventVisibility.OFFLINE);
  expect(pending!.get("visibilityInitialized")).toBe(false);
  expect(pending!.get("pendingVisibility")).toEqual(EventVisibility.OFFLINE);
  expect(pending!.get("visibilityDecision")).toEqual(EventVisibility.OFFLINE);

  const resultListener = new EventResultListener(messengerWrapper.connection);
  await resultListener.init();
  await resultListener.onMessage(buildResultEvent(eventId), buildMessage());

  const updatedEvent = await Event.findOne({ eventId });
  expect(updatedEvent!.status).toEqual(EventStatus.RESULTED);
  expect(updatedEvent!.visibility).toEqual(EventVisibility.OFFLINE);
  expect(updatedEvent!.liveRaceResultedAt ?? null).toBeNull();
});

it("retains a live-simulated event ONLINE with its full-time snapshot when EventResult arrives", async () => {
  const eventId = new mongoose.Types.ObjectId().toHexString();
  await Event.create({
    eventId,
    name: "A - B",
    time: new Date(),
    status: EventStatus.NO_RESULT,
    visibility: EventVisibility.ONLINE,
    products: [],
    live: {
      sequence: 12,
      occurredAt: new Date().toISOString(),
      kickoffAt: new Date().toISOString(),
      minute: 90,
      phase: EventPhase.FULL_TIME,
      homeScore: 2,
      awayScore: 0,
      bettingStatus: BettingStatus.CLOSED,
      incidentHistory: [],
      currentMarkets: [],
    },
  });

  const listener = new EventResultListener(messengerWrapper.connection);
  await listener.init();

  await listener.onMessage(buildResultEvent(eventId), buildMessage());

  const updatedEvent = await Event.findOne({ eventId });
  expect(updatedEvent!.status).toEqual(EventStatus.RESULTED);
  expect(updatedEvent!.visibility).toEqual(EventVisibility.ONLINE);
  expect(updatedEvent!.live?.phase).toEqual(EventPhase.FULL_TIME);
});

it("keeps full-time placeholder events fail-dark until metadata and visibility authority resolve", async () => {
  const unresolvedEventIds = [
    new mongoose.Types.ObjectId().toHexString(),
    new mongoose.Types.ObjectId().toHexString(),
  ];
  const fullTimeState = {
    sequence: 12,
    occurredAt: new Date().toISOString(),
    kickoffAt: new Date().toISOString(),
    minute: 90,
    phase: EventPhase.FULL_TIME,
    homeScore: 2,
    awayScore: 0,
    bettingStatus: BettingStatus.CLOSED,
    incidentHistory: [],
    currentMarkets: [],
  };

  await Event.create([
    {
      eventId: unresolvedEventIds[0],
      name: unresolvedEventIds[0],
      time: new Date(),
      source: "EXTERNAL",
      status: EventStatus.NO_RESULT,
      visibility: EventVisibility.OFFLINE,
      visibilityInitialized: false,
      eventMetadataInitialized: false,
      products: [],
      live: fullTimeState,
    },
    {
      eventId: unresolvedEventIds[1],
      name: unresolvedEventIds[1],
      time: new Date(),
      source: "EXTERNAL",
      status: EventStatus.NO_RESULT,
      visibility: EventVisibility.OFFLINE,
      pendingVisibility: EventVisibility.ONLINE,
      visibilityDecision: EventVisibility.ONLINE,
      products: [],
      live: fullTimeState,
    },
  ]);

  const listener = new EventResultListener(messengerWrapper.connection);
  await listener.init();
  for (const eventId of unresolvedEventIds) {
    await listener.onMessage(buildResultEvent(eventId), buildMessage());
  }

  const updatedEvents = await Event.find({
    eventId: { $in: unresolvedEventIds },
  }).lean();
  expect(updatedEvents).toHaveLength(2);
  for (const updatedEvent of updatedEvents) {
    expect(updatedEvent.status).toEqual(EventStatus.RESULTED);
    expect(updatedEvent.visibility).toEqual(EventVisibility.OFFLINE);
    expect(updatedEvent.live?.phase).toEqual(EventPhase.FULL_TIME);
    expect(updatedEvent.liveRaceResultedAt ?? null).toBeNull();
  }
});

it("keeps explicit offline and retired full-time events offline when EventResult arrives", async () => {
  const explicitOfflineId = new mongoose.Types.ObjectId().toHexString();
  await Event.create({
    eventId: explicitOfflineId,
    name: "Hidden Result",
    time: new Date(),
    status: EventStatus.NO_RESULT,
    visibility: EventVisibility.OFFLINE,
    visibilityInitialized: true,
    visibilityDecision: EventVisibility.OFFLINE,
    liveRaceResultedAt: new Date("2030-01-01T11:55:00.000Z"),
    products: [],
    live: {
      sequence: 12,
      occurredAt: new Date().toISOString(),
      kickoffAt: new Date().toISOString(),
      minute: 90,
      phase: EventPhase.FULL_TIME,
      homeScore: 2,
      awayScore: 0,
      bettingStatus: BettingStatus.CLOSED,
      incidentHistory: [],
      currentMarkets: [],
    },
  });

  const retiredId = new mongoose.Types.ObjectId().toHexString();
  await Event.create({
    eventId: retiredId,
    name: "Retired Result",
    time: new Date(),
    status: EventStatus.NO_RESULT,
    visibility: EventVisibility.OFFLINE,
    liveRaceResultedAt: new Date("2030-01-01T11:55:00.000Z"),
    liveRetiredAt: new Date("2030-01-01T14:00:00.000Z"),
    products: [],
    live: {
      sequence: 12,
      occurredAt: new Date().toISOString(),
      kickoffAt: new Date().toISOString(),
      minute: 90,
      phase: EventPhase.FULL_TIME,
      homeScore: 1,
      awayScore: 1,
      bettingStatus: BettingStatus.CLOSED,
      incidentHistory: [],
      currentMarkets: [],
    },
  });

  const listener = new EventResultListener(messengerWrapper.connection);
  await listener.init();
  await listener.onMessage(buildResultEvent(explicitOfflineId), buildMessage());
  await listener.onMessage(buildResultEvent(retiredId), buildMessage());

  const explicitOfflineEvent = await Event.findOne({ eventId: explicitOfflineId });
  const retiredEvent = await Event.findOne({ eventId: retiredId });

  expect(explicitOfflineEvent!.status).toEqual(EventStatus.RESULTED);
  expect(explicitOfflineEvent!.visibility).toEqual(EventVisibility.OFFLINE);
  expect(explicitOfflineEvent!.liveRaceResultedAt ?? null).toBeNull();
  expect(retiredEvent!.status).toEqual(EventStatus.RESULTED);
  expect(retiredEvent!.visibility).toEqual(EventVisibility.OFFLINE);
  expect(retiredEvent!.liveRaceResultedAt ?? null).toBeNull();
});

it("keeps a concurrently full-time ordinary event online when FULL_TIME commits after the result read but before the visibility write", async () => {
  const eventId = new mongoose.Types.ObjectId().toHexString();
  await Event.create({
    eventId,
    name: "Concurrent Full Time",
    time: new Date("2030-01-01T12:00:00.000Z"),
    status: EventStatus.NO_RESULT,
    visibility: EventVisibility.ONLINE,
    products: [],
    live: {
      sequence: 12,
      occurredAt: "2030-01-01T12:45:00.000Z",
      kickoffAt: "2030-01-01T12:00:00.000Z",
      minute: 45,
      phase: EventPhase.HALF_TIME,
      homeScore: 1,
      awayScore: 0,
      bettingStatus: BettingStatus.SUSPENDED,
      incidentHistory: [],
      currentMarkets: [],
    },
  });

  const originalUpdateOne = Event.updateOne.bind(Event);
  let injectedFullTime = false;
  (
    jest.spyOn(Event, "updateOne") as unknown as jest.Mock
  ).mockImplementation((...args: any[]) =>
    (async () => {
      const [, update] = args;
      if (!injectedFullTime && Array.isArray(update)) {
        injectedFullTime = true;
        await applyLiveEventUpdate(buildFullTimeLiveUpdate(eventId));
      }

      return originalUpdateOne(...args).exec();
    })()
  );

  const listener = new EventResultListener(messengerWrapper.connection);
  await listener.init();
  await listener.onMessage(buildResultEvent(eventId), buildMessage());

  const updatedEvent = await Event.findOne({ eventId });
  expect(updatedEvent!.status).toEqual(EventStatus.RESULTED);
  expect(updatedEvent!.visibility).toEqual(EventVisibility.ONLINE);
  expect(updatedEvent!.live?.phase).toEqual(EventPhase.FULL_TIME);
  expect(updatedEvent!.liveRaceResultedAt ?? null).toBeNull();
});

it("hides a resulted event whose latest live projection is still non-terminal", async () => {
  const eventId = new mongoose.Types.ObjectId().toHexString();
  await Event.create({
    eventId,
    name: "A - B",
    time: new Date(),
    status: EventStatus.NO_RESULT,
    visibility: EventVisibility.ONLINE,
    products: [],
    live: {
      sequence: 12,
      occurredAt: new Date().toISOString(),
      kickoffAt: new Date().toISOString(),
      minute: 45,
      phase: EventPhase.HALF_TIME,
      homeScore: 1,
      awayScore: 0,
      bettingStatus: BettingStatus.SUSPENDED,
      incidentHistory: [],
      currentMarkets: [],
    },
  });

  const listener = new EventResultListener(messengerWrapper.connection);
  await listener.init();
  await listener.onMessage(buildResultEvent(eventId), buildMessage());

  const updatedEvent = await Event.findOne({ eventId });
  expect(updatedEvent!.status).toEqual(EventStatus.RESULTED);
  expect(updatedEvent!.visibility).toEqual(EventVisibility.OFFLINE);
  expect(updatedEvent!.liveRaceResultedAt).toBeTruthy();
});

it("acks without error when event is not found", async () => {
  const listener = new EventResultListener(messengerWrapper.connection);
  await listener.init();

  const event: IEventResultEvent = {
    timestamp: new Date().toISOString(),
    data: {
      eventId: new mongoose.Types.ObjectId().toHexString(),
      homeScore: 1,
      awayScore: 1,
      home: "A",
      away: "B",
    },
  };

  await listener.onMessage(event, buildMessage());

  const events = await Event.find({});
  expect(events.length).toEqual(0);
});
