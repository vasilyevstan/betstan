import {
  BettingStatus,
  EventPhase,
  EventStatus,
  EventVisibility,
  LiveMarketStatus,
  TennisLiveMarketType, TennisIncident,
} from "@betstan/common";
import { Schema, model } from "mongoose";
import {
  LiveIncidentType,
  LiveMarketType,
  TeamSide,
} from "../compat/LiveContract";

const tennisIncidentTypes: TennisIncident["type"][] = ["TENNIS_MATCH_STARTED", "TENNIS_SET_STARTED", "TENNIS_GAME_STARTED",
  "TENNIS_TIEBREAK_STARTED", "TENNIS_POINT_WON", "TENNIS_DEUCE_REACHED", "TENNIS_GAME_WON", "TENNIS_SET_WON", "TENNIS_MATCH_WON"];
function footballScoreRequired(this: { tennisScore?: unknown }) { return this.tennisScore == null; }

const liveIncidentSchema = new Schema(
  {
    id: {
      type: String,
      required: false,
    },
    relatedIncidentId: {
      type: String,
      required: false,
    },
    type: {
      type: String,
      required: true,
      enum: [...Object.values(LiveIncidentType), ...tennisIncidentTypes],
    },
    set: Number, game: Number, point: Number, winner: String, server: String, ending: Schema.Types.Mixed,
    side: {
      type: String,
      required: false,
      enum: Object.values(TeamSide),
    },
    occurredAt: {
      type: String,
      required: false,
    },
    minute: {
      type: Number,
      required: false,
    },
    addedTime: {
      type: Number,
      required: false,
    },
  },
  { _id: false }
);

const liveMarketSelectionSchema = new Schema(
  {
    selectionId: {
      type: String,
      required: true,
    },
    side: {
      type: String,
      required: true,
      enum: Object.values(TeamSide),
    },
    odds: {
      type: Number,
      required: true,
    },
    label: {
      type: String,
      required: false,
    },
  },
  { _id: false }
);

const liveMarketSchema = new Schema(
  {
    marketId: {
      type: String,
      required: true,
    },
    marketType: {
      type: String,
      required: true,
      enum: [...Object.values(LiveMarketType), ...Object.values(TennisLiveMarketType)],
    },
    target: Schema.Types.Mixed, targetLabel: String,
    marketVersion: {
      type: Number,
      required: true,
    },
    quoteVersion: {
      type: Number,
      required: true,
    },
    quoteValidUntil: {
      type: String,
      required: false,
    },
    status: {
      type: String,
      required: true,
      enum: Object.values(LiveMarketStatus),
    },
    selections: {
      type: [liveMarketSelectionSchema],
      required: true,
      default: [],
    },
  },
  { _id: false }
);

const liveStateSchema = new Schema(
  {
    tennisScore: Schema.Types.Mixed,
    sequence: {
      type: Number,
      required: true,
    },
    occurredAt: {
      type: String,
      required: true,
    },
    kickoffAt: {
      type: String,
      required: true,
    },
    minute: {
      type: Number,
      required: footballScoreRequired,
    },
    addedTime: {
      type: Number,
      required: false,
    },
    phase: {
      type: String,
      required: true,
      enum: [...Object.values(EventPhase), "TENNIS_PLAY"],
    },
    homeScore: {
      type: Number,
      required: footballScoreRequired,
    },
    awayScore: {
      type: Number,
      required: footballScoreRequired,
    },
    bettingStatus: {
      type: String,
      required: true,
      enum: Object.values(BettingStatus),
    },
    incidentHistory: {
      type: [liveIncidentSchema],
      required: true,
      default: [],
    },
    incidentHistoryComplete: {
      type: Boolean,
      required: false,
    },
    currentMarkets: {
      type: [liveMarketSchema],
      required: true,
      default: [],
    },
  },
  { _id: false }
);

const eventSchema = new Schema({
  sport: { type: String, enum: ["FOOTBALL", "TENNIS"], immutable: true },
  tennisModel: { type: Schema.Types.Mixed, immutable: true },
  tennisFinal: { type: Schema.Types.Mixed },
  liveEnabled: { type: Boolean, default: true },
  eventId: {
    type: String,
    required: true,
  },
  home: {
    type: String,
    required: false,
  },
  away: {
    type: String,
    required: false,
  },
  source: {
    type: String,
    required: false,
    enum: ["SCHEDULER", "EXTERNAL"],
  },
  slotKey: {
    type: String,
    required: false,
  },
  newEventPublishedAt: {
    type: Date,
    required: false,
    default: null,
  },
  newEventPublishAttempts: {
    type: Number,
    required: false,
    default: 0,
  },
  newEventPublishClaimedAt: {
    type: Date,
    required: false,
    default: null,
  },
  newEventPublishClaimToken: {
    type: String,
    required: false,
    default: null,
  },
  name: {
    type: String,
    required: true,
  },
  time: {
    type: Date,
    required: true,
  },
  status: {
    type: String,
    required: true,
    enum: Object.values(EventStatus),
    default: EventStatus.NO_RESULT,
  },
  visibility: {
    type: String,
    required: true,
    enum: Object.values(EventVisibility),
    default: EventVisibility.ONLINE,
  },
  visibilityInitialized: {
    type: Boolean,
    required: false,
  },
  eventMetadataInitialized: {
    type: Boolean,
    required: false,
  },
  pendingVisibility: {
    type: String,
    required: false,
    enum: Object.values(EventVisibility),
  },
  visibilityDecision: {
    // Last explicit backoffice visibility intent, retained after a pending
    // decision is applied. Runtime result/retention transitions may change
    // `visibility`, so that current value alone cannot distinguish an
    // intentional OFFLINE event from a temporary fail-dark state.
    type: String,
    required: false,
    enum: Object.values(EventVisibility),
  },
  liveRaceResultedAt: {
    // Explicit provenance for the result/live-queue race: stamped by
    // `EventResultListener` when a terminal result arrives before its
    // FULL_TIME projection. Delayed non-terminal snapshots must never
    // reverse that result; the marker is consumed only when the matching
    // FULL_TIME projection arrives. Additive/optional and absent/null on
    // pre-existing events.
    type: Date,
    required: false,
    default: null,
  },
  liveRetiredAt: {
    // Retention tombstone: set only when the T-10 PRE_MATCH handoff for a
    // newer event intentionally retires an older retained live full-time
    // event (see `applyLiveEventUpdate`). Distinguishes an intentional
    // retirement (permanent -- never auto-restored) from an ordinary
    // OFFLINE result or a "result arrived before any live projection"
    // race (transient -- restored to ONLINE by the next accepted live
    // update). Additive/optional; absent/null on all pre-existing and
    // ordinary (never-live) events.
    type: Date,
    required: false,
    default: null,
  },
  pricingModel: {
    type: new Schema({
      version: { type: Number, required: true, enum: [1] },
      id: { type: String, required: true },
      homeExpectedGoals: { type: Number, required: true, min: 0.6, max: 2.6 },
      awayExpectedGoals: { type: Number, required: true, min: 0.6, max: 2.6 },
    }, { _id: false }),
    required: false,
    select: false,
  },
  pricingModelCreatedAt: { type: String, required: false, select: false },
  pricingRules: {
    type: [new Schema({
      productId: { type: String, required: true },
      oddsId: { type: String, required: true },
      rule: { type: Schema.Types.Mixed, required: true },
    }, { _id: false })],
    required: false,
    default: undefined,
    select: false,
  },
  marketModelPublicationPending: { type: Boolean, required: false, select: false },
  marketModelPublicationAttemptedAt: { type: Date, required: false, select: false },
  products: [
    new Schema({
      id: {
        type: String,
        required: true,
      },
      type: {
        type: String,
        required: true,
      },
      name: {
        type: String,
        required: true,
      },
      odds: [
        new Schema({
          outcomeKey: { type: String },
          id: {
            type: String,
            required: true,
          },
          name: {
            type: String,
            required: true,
          },
          value: {
            type: Number,
            required: true,
          },
        }),
      ],
    }),
  ],
  live: {
    type: liveStateSchema,
    required: false,
    default: null,
  },
});

eventSchema.index({ eventId: 1 }, { unique: true });
eventSchema.index(
  { slotKey: 1 },
  {
    unique: true,
    partialFilterExpression: { slotKey: { $type: "string" } },
    name: "event_slot_key_unique",
  }
);

const Event = model("Event", eventSchema);

// A scheduled tennis fixture is not an offering until NEW_EVENT was confirmed.
export const confirmedFixtureFilter = { $nor: [{ sport: "TENNIS", source: "SCHEDULER", newEventPublishedAt: null }] };

export { Event };
