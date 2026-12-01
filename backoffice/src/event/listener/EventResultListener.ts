import { ConsumeMessage } from "amqplib";
import {
  AListener,
  EventStatus,
  EventVisibility,
  SportResultEvent, parseTennisResultEvent,
  QueueNames,
} from "@betstan/common";

import { Event } from "../../model/Event";
import { cashBackAuthorityWritable } from "../../service/CashBackSourceService";

class EventResultListener extends AListener<SportResultEvent> {
  serviceName: string = "backoffice_result_set";
  queue: QueueNames.EVENT_RESULT = QueueNames.EVENT_RESULT;

  async init() {
    await super.init();
    await this.channel.prefetch(1);
  }

  async onMessage(event: SportResultEvent, msg: ConsumeMessage) {
    try { await this.project(event, msg); } catch { this.channel.nack(msg, false, true); }
  }

  private async project(event: SportResultEvent, msg: ConsumeMessage) {
    const { data } = event;
    if (data.sport === "TENNIS") {
      let final;
      try { final = parseTennisResultEvent(event).data; } catch { this.channel.nack(msg, false, false); return; }
      const filter = { eventId: final.eventId, sport: "TENNIS", home: final.home, away: final.away };
      const write = await Event.updateOne({ ...filter, tennisResult: { $exists: false }, $and: [cashBackAuthorityWritable] }, {
        $set: { tennisResult: final.result, status: EventStatus.RESULTED, visibility: EventVisibility.OFFLINE },
        $inc: { cashBackAuthorityRevision: 1 }, $currentDate: { cashBackAuthorityAt: true },
      });
      if (!write.matchedCount) {
        const existing = await Event.findOne({ eventId: final.eventId }).select("sport home away tennisResult").lean();
        if (!existing || (existing.sport === "TENNIS" && !existing.tennisResult &&
            existing.home === final.home && existing.away === final.away)) {
          await new Promise(resolve => setTimeout(resolve, 100));
          this.channel.nack(msg, false, true); return;
        }
        if (existing.sport !== "TENNIS" || existing.home !== final.home || existing.away !== final.away ||
            JSON.stringify(existing.tennisResult) !== JSON.stringify(final.result)) {
          this.channel.nack(msg, false, false); return;
        }
      }
      this.ack(msg); return;
    }

    if (event.sender === this.serviceName) {
      // ignoring selfinflicted message
      this.ack(msg);
      return;
    }

    const updated = await Event.updateOne(
      { eventId: data.eventId, sport: { $in: [null, "FOOTBALL"] }, $and: [cashBackAuthorityWritable] },
      {
        $set: {
          homeResult: data.homeScore,
          awayResult: data.awayScore,
          status: EventStatus.RESULTED,
          visibility: EventVisibility.OFFLINE,
        },
        $inc: { cashBackAuthorityRevision: 1 },
        $currentDate: { cashBackAuthorityAt: true },
      }
    );
    if (updated.matchedCount === 0 && await Event.exists({ eventId: data.eventId, sport: { $in: [null, "FOOTBALL"] } })) {
      console.warn("backoffice_result_waiting_for_cash_back", { eventId: data.eventId });
      await new Promise(resolve => setTimeout(resolve, 100));
      this.channel.nack(msg, false, true);
      return;
    }
    this.ack(msg);
  }
}

export default EventResultListener;
