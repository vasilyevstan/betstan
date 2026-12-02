import { ConsumeMessage } from "amqplib";
import {
  AListener,
  EventPhase,
  EventStatus,
  EventVisibility,
  parseTennisResultEvent, readEventSport, SportResultEvent,
  QueueNames,
} from "@betstan/common";

import { Event } from "../../model/Event";
import {
  buildHasOfflineIntentExpression,
  buildHasUnresolvedVisibilityAuthorityExpression,
} from "../../model/visibilityAuthorityExpressions";

const buildResultedAt = (timestamp: string | undefined): Date => {
  const resultedAt = timestamp ? new Date(timestamp) : new Date();
  return Number.isNaN(resultedAt.getTime()) ? new Date() : resultedAt;
};

const buildResultUpdatePipeline = (resultedAt: Date) => [
  {
    $set: {
      status: EventStatus.RESULTED,
      visibility: {
        $let: {
          vars: {
            isFullTime: { $eq: ["$live.phase", EventPhase.FULL_TIME] },
            isRetired: {
              $ne: [{ $ifNull: ["$liveRetiredAt", null] }, null],
            },
            hasOfflineIntent: buildHasOfflineIntentExpression(),
            hasUnresolvedVisibilityAuthority:
              buildHasUnresolvedVisibilityAuthorityExpression(),
          },
          in: {
            $cond: [
              {
                $and: [
                  "$$isFullTime",
                  { $eq: ["$$isRetired", false] },
                  { $eq: ["$$hasOfflineIntent", false] },
                  {
                    $eq: [
                      "$$hasUnresolvedVisibilityAuthority",
                      false,
                    ],
                  },
                ],
              },
              EventVisibility.ONLINE,
              EventVisibility.OFFLINE,
            ],
          },
        },
      },
      liveRaceResultedAt: {
        $let: {
          vars: {
            isFullTime: { $eq: ["$live.phase", EventPhase.FULL_TIME] },
            isRetired: {
              $ne: [{ $ifNull: ["$liveRetiredAt", null] }, null],
            },
            hasOfflineIntent: buildHasOfflineIntentExpression(),
          },
          in: {
            $cond: [
              {
                $or: [
                  "$$isFullTime",
                  "$$isRetired",
                  "$$hasOfflineIntent",
                ],
              },
              null,
              resultedAt,
            ],
          },
        },
      },
    },
  },
];

class EventResultListener extends AListener<SportResultEvent> {
  serviceName: string = "event_result";
  queue: QueueNames.EVENT_RESULT = QueueNames.EVENT_RESULT;

  async onMessage(event: SportResultEvent, msg: ConsumeMessage) {
    const { data } = event;
    const sport = readEventSport(data.sport);
    const tennis = sport === "TENNIS" ? parseTennisResultEvent(event).data : undefined;
    if (!tennis && ("result" in data || "terminal" in data)) throw new Error("Missing tennis result discriminator");

    const storedEvent = await Event.findOne({ eventId: data.eventId })
      .select({ sport: 1, liveEnabled: 1, home: 1, away: 1, time: 1 })
      .lean();

    if (!storedEvent) {
      if (tennis) throw new Error("Tennis result arrived before its fixture");
      console.log("event not found", event);
      this.channel.ack(msg);
      return;
    }
    if ((storedEvent.sport ?? "FOOTBALL") !== sport) throw new Error("Result conflicts with fixture sport");
    if (tennis) {
      const { terminal, occurredAt, result } = tennis;
      if (storedEvent.home !== tennis.home || storedEvent.away !== tennis.away ||
          Date.parse(occurredAt) < storedEvent.time.getTime() ||
          (terminal.mode === "LIVE" && storedEvent.liveEnabled === false) ||
          (terminal.mode === "RESULT_ONLY" && result.source === "SIMULATED" && occurredAt !== storedEvent.time.toISOString())) {
        throw new Error("Tennis result conflicts with fixture authority");
      }
      const compatibleLive = terminal.mode === "RESULT_ONLY"
        ? { "live.sequence": { $exists: false } }
        : { $or: [
          { "live.sequence": { $exists: false } },
          { "live.sequence": { $lt: terminal.closingSequence }, "live.phase": { $ne: EventPhase.FULL_TIME } },
          { "live.sequence": terminal.closingSequence, "live.phase": EventPhase.FULL_TIME,
            "live.occurredAt": occurredAt, "live.tennisScore.sets": { $eq: result.sets } },
        ] };
      const applied = await Event.updateOne({
        _id: storedEvent._id, sport: "TENNIS", $and: [compatibleLive,
          { $or: [{ tennisFinal: { $exists: false } }, { tennisFinal: tennis }] }],
      }, [...buildResultUpdatePipeline(new Date(occurredAt)), { $set: { tennisFinal: { $literal: tennis } } }]);
      if (!applied.matchedCount) throw new Error("Conflicting tennis terminal evidence");
      this.channel.ack(msg);
      return;
    }

    await Event.updateOne(
      { eventId: data.eventId },
      buildResultUpdatePipeline(buildResultedAt(event.timestamp))
    );
    this.channel.ack(msg);
  }
}

export default EventResultListener;
