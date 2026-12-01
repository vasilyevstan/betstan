import { ConsumeMessage } from "amqplib";
import { isDeepStrictEqual } from "util";
import {
  AListener,
  EventVisibility,
  fixtureSport, parseTennisNewEvent, SportNewEvent,
  QueueNames,
} from "@betstan/common";
import EventTemplate from "../../data/EventTemplate";
import { tennisEventTemplate } from "../../data/TennisEventTemplate";
import { Event } from "../../model/Event";

class NewEventListener extends AListener<SportNewEvent> {
  serviceName: string = "event_new_event";
  queue: QueueNames.NEW_EVENT = QueueNames.NEW_EVENT;

  async onMessage(event: SportNewEvent, msg: ConsumeMessage) {
    const data = event.data;
    const tennis = fixtureSport(data) === "TENNIS" ? parseTennisNewEvent(data) : undefined;
    if (data.liveEnabled !== undefined && typeof data.liveEnabled !== "boolean") {
      throw new Error("Invalid event live capability");
    }
    const requestedVisibility = (
      data as typeof data & { visibility?: EventVisibility }
    ).visibility;
    const hasExplicitVisibility =
      requestedVisibility === EventVisibility.OFFLINE
      || requestedVisibility === EventVisibility.ONLINE;
    const visibility =
      requestedVisibility === EventVisibility.OFFLINE
        ? EventVisibility.OFFLINE
        : EventVisibility.ONLINE;

    if (event.sender === this.serviceName) {
      // ignoring selfinflicted message
      this.channel.ack(msg);
      return;
    }

    // in the future all events and products must come from backoffice
    const newEvent = tennis ? tennisEventTemplate(tennis.id, new Date(tennis.time), tennis, tennis.tennisModel) : new EventTemplate(
      data.id,
      data.home,
      data.away,
      data.time
    );
    const eventMetadata = {
      name: newEvent.name,
      time: newEvent.time,
      home: newEvent.home,
      away: newEvent.away,
      products: newEvent.products,
      liveEnabled: data.liveEnabled !== false,
      ...newEvent.pricingPersistenceFields(),
    };

    try {
      await Event.updateOne(
        { eventId: data.id },
        {
          $setOnInsert: {
            eventId: newEvent.eventId,
            source: "EXTERNAL",
            ...eventMetadata,
            visibility,
            visibilityInitialized: true,
            eventMetadataInitialized: true,
            ...(hasExplicitVisibility ? { visibilityDecision: visibility } : {}),
          },
        },
        { upsert: true }
      );
    } catch (err: any) {
      if (err?.code !== 11000) {
        throw err;
      }
    }

    await Event.updateOne(
      {
        eventId: data.id,
        eventMetadataInitialized: { $ne: true },
        $and: [tennis ? { $or: [
          { sport: { $exists: false }, "live.sequence": { $exists: false } },
          { sport: "TENNIS", home: tennis.home, away: tennis.away, time: new Date(tennis.time),
            liveEnabled: tennis.liveEnabled !== false,
            $or: [{ tennisModel: { $exists: false } }, { tennisModel: tennis.tennisModel }] },
        ] } : { $or: [{ sport: { $exists: false } }, { sport: "FOOTBALL" }] }],
        $or: [
          { eventMetadataInitialized: false },
          { visibilityInitialized: false },
          {
            eventMetadataInitialized: { $exists: false },
            source: "EXTERNAL",
            "live.sequence": { $exists: true },
            "products.0": { $exists: false },
          },
        ],
      },
      // Ordinary Mongoose updates strip immutable paths even on a placeholder.
      // The one-time predicate above binds the transition; store all user text literally.
      tennis ? [{ $set: Object.fromEntries(Object.entries({ ...eventMetadata, eventMetadataInitialized: true })
        .map(([key, value]) => [key, { $literal: value }])) }]
        : { $set: { ...eventMetadata, eventMetadataInitialized: true } }
    );

    const stored = await Event.findOne({ eventId: data.id }, "sport tennisModel liveEnabled home away time").lean();
    if (!stored || (stored.sport ?? "FOOTBALL") !== (tennis ? "TENNIS" : "FOOTBALL") ||
      (tennis && (stored.home !== tennis.home || stored.away !== tennis.away || stored.time.toISOString() !== tennis.time ||
        (stored.liveEnabled !== false) !== (tennis.liveEnabled !== false) || !isDeepStrictEqual(stored.tennisModel, tennis.tennisModel)))) {
      throw new Error("Conflicting fixture creation authority");
    }

    for (const pendingVisibility of [
      EventVisibility.OFFLINE,
      EventVisibility.ONLINE,
    ]) {
      await Event.updateOne(
        {
          eventId: data.id,
          eventMetadataInitialized: true,
          pendingVisibility,
        },
        {
          $set: {
            visibility: pendingVisibility,
            visibilityInitialized: true,
          },
          $unset: { pendingVisibility: 1 },
        }
      );
    }

    await Event.updateOne(
      {
        eventId: data.id,
        eventMetadataInitialized: true,
        visibilityInitialized: { $exists: false },
        pendingVisibility: { $exists: false },
        visibility: EventVisibility.OFFLINE,
      },
      {
        $set: { visibilityInitialized: true },
      }
    );

    await Event.updateOne(
      {
        eventId: data.id,
        eventMetadataInitialized: true,
        visibilityInitialized: { $ne: true },
        pendingVisibility: { $exists: false },
      },
      {
        $set: {
          visibility,
          visibilityInitialized: true,
          ...(hasExplicitVisibility ? { visibilityDecision: visibility } : {}),
        },
      }
    );

    this.channel.ack(msg);
  }
}

export default NewEventListener;
