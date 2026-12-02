import { ConsumeMessage } from "amqplib";
import { isDeepStrictEqual } from "util";
import {
  AListener,
  EventPhase,
  EventStatus,
  fixtureSport, ITennisNewEvent, parseTennisNewEvent, SportNewEvent,
  QueueNames,
} from "@betstan/common";
import { Event } from "../../model/Event";
import { EventArchive } from "../../model/EventArchive";
import { createLiveSeed } from "../../simulation/liveSeed";

const fixtureFields = "sport time home away liveEnabled tennisModel";

function assertSameFixture(
  stored: { sport?: string | null; time: string | Date; home: string; away: string; liveEnabled?: boolean | null; tennisModel?: unknown },
  tennis?: ITennisNewEvent["data"],
) {
  if ((stored.sport ?? "FOOTBALL") !== (tennis ? "TENNIS" : "FOOTBALL")) throw new Error("Conflicting fixture sport");
  if (tennis && (stored.home !== tennis.home || stored.away !== tennis.away ||
    new Date(stored.time).toISOString() !== tennis.time || (stored.liveEnabled !== false) !== (tennis.liveEnabled !== false) ||
    !isDeepStrictEqual(stored.tennisModel, tennis.tennisModel))) throw new Error("Conflicting tennis fixture terms");
}

class NewEventListener extends AListener<SportNewEvent> {
  serviceName: string = "gamemaster_new_event";
  queue: QueueNames.NEW_EVENT = QueueNames.NEW_EVENT;

  async onMessage(event: SportNewEvent, msg: ConsumeMessage) {
    const data = event.data;
    const tennis = fixtureSport(data) === "TENNIS" ? parseTennisNewEvent(data) : undefined;
    if (data.liveEnabled !== undefined && typeof data.liveEnabled !== "boolean") {
      throw new Error("Invalid event live capability");
    }

    const archived = await EventArchive.findOne({ eventId: data.id }).select(fixtureFields).lean();
    if (archived) {
      assertSameFixture(archived, tennis);
      this.ack(msg);
      return;
    }

    try {
      const insert = await Event.updateOne(
        { eventId: data.id },
        {
          $setOnInsert: {
            eventId: data.id,
            name: data.name,
            time: new Date(data.time),
            home: data.home,
            away: data.away,
            ...(tennis ? { sport: tennis.sport, tennisModel: tennis.tennisModel } : {}),
            status: EventStatus.NO_RESULT,
            phase: EventPhase.PRE_MATCH,
            liveEnabled: data.liveEnabled !== false,
            liveSeed: createLiveSeed(),
          },
        },
        { upsert: true }
      );
      if (insert.upsertedCount) {
        this.ack(msg);
        return;
      }
    } catch (err) {
      if (!err || typeof err !== "object" || !("code" in err) || err.code !== 11000) throw err;
    }

    const existing = await Event.findOne({ eventId: data.id }).select(fixtureFields).lean()
      ?? await EventArchive.findOne({ eventId: data.id }).select(fixtureFields).lean();
    if (!existing) throw new Error("Duplicate creation lacks a stored fixture");
    assertSameFixture(existing, tennis);
    this.ack(msg);
  }
}

export default NewEventListener;
