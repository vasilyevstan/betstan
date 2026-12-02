import { ConsumeMessage } from "amqplib";
import {
  AListener,
  EventStatus,
  fixtureSport, parseTennisNewEvent, SportNewEvent,
  QueueNames,
} from "@betstan/common";
import { Event } from "../../model/Event";
import { isBeforePreSeptemberCleanupCutoff } from "../preSeptemberCleanupBoundary";

class NewEventListener extends AListener<SportNewEvent> {
  serviceName: string = "backoffice_new_event";
  queue: QueueNames.NEW_EVENT = QueueNames.NEW_EVENT;

  async onMessage(event: SportNewEvent, msg: ConsumeMessage) {
    const { data } = event;

    if (event.sender === this.serviceName) {
      // ignoring selfinflicted message
      this.channel.ack(msg);
      return;
    }

    if (isBeforePreSeptemberCleanupCutoff(data.time)) {
      this.channel.ack(msg);
      return;
    }

    const tennis = fixtureSport(data) === "TENNIS" ? parseTennisNewEvent(data) : undefined;
    try {
      await Event.updateOne(
        { eventId: data.id },
        {
          $setOnInsert: {
            eventId: data.id,
            name: data.name,
            time: data.time,
            home: data.home,
            away: data.away,
            ...(tennis ? { sport: tennis.sport, tennisModel: tennis.tennisModel, liveEnabled: tennis.liveEnabled !== false } : {}),
            status: EventStatus.NO_RESULT,
          },
        },
        { upsert: true }
      );
    } catch (err: any) {
      if (err?.code !== 11000) {
        throw err;
      }
    }

    this.channel.ack(msg);
  }
}

export default NewEventListener;
