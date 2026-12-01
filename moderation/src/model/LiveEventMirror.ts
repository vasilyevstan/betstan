import {
  BettingStatus,
  EventPhase,
  LiveMarketStatus,
  TennisLiveMarketType,
} from "@betstan/common";
import { Schema, model } from "mongoose";
import {
  LiveMarketType,
  LiveSettlementReason,
  TeamSide,
} from "../compat/LiveContract";

const selectionSchema = new Schema(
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

const marketSchema = new Schema(
  {
    target: Schema.Types.Mixed, targetLabel: String,
    marketId: {
      type: String,
      required: true,
    },
    marketType: {
      type: String,
      required: true,
      enum: [...Object.values(LiveMarketType), ...Object.values(TennisLiveMarketType)],
    },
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
      type: [selectionSchema],
      required: true,
      default: [],
    },
  },
  { _id: false }
);

/**
 * Bounded, persisted record of every distinct marketId+marketVersion+quoteVersion
 * quote ever observed for an event, so a live snapshot replacing the current
 * mirror can never erase evidence of a quote that was authoritative when a bet
 * was submitted. `sequence` is the event sequence the quote was first observed
 * at and is used only for recency ordering/pruning, never for quote identity.
 * `phase`/`bettingStatus` capture the event's overall live state at that same
 * sequence, so a later suspension/full-time snapshot can never retroactively
 * hide that the event was genuinely live when this specific quote was issued.
 * `authorityEndedAt` is additive so older mirrors remain readable, and binds
 * delayed moderation to the first later transition that stopped accepting it.
 */
const marketHistorySchema = new Schema(
  {
    marketId: {
      type: String,
      required: true,
    },
    marketType: {
      type: String,
      required: true,
      enum: Object.values(LiveMarketType),
    },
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
      type: [selectionSchema],
      required: true,
      default: [],
    },
    sequence: {
      type: Number,
      required: true,
    },
    occurredAt: {
      type: String,
      required: false,
    },
    authorityEndedAt: {
      type: String,
      required: false,
    },
    authorityEndSequence: {
      type: Number,
      required: false,
    },
    phase: {
      type: String,
      required: true,
      enum: Object.values(EventPhase),
    },
    bettingStatus: {
      type: String,
      required: true,
      enum: Object.values(BettingStatus),
    },
  },
  { _id: false }
);

const settlementSchema = new Schema(
  {
    marketType: String, target: Schema.Types.Mixed,
    marketId: {
      type: String,
      required: true,
    },
    marketVersion: {
      type: Number,
      required: true,
    },
    settlementReason: {
      type: String,
      required: true,
      enum: [...Object.values(LiveSettlementReason), "TENNIS_DECIDED", "TENNIS_NO_OCCURRENCE", "TENNIS_MANUAL_UNPROVED"],
    },
    settlementSequence: {
      type: Number,
      required: true,
    },
    winningSide: {
      type: String,
      required: function (this: { settlementReason?: string }) { return !this.settlementReason?.startsWith("TENNIS_"); },
      enum: Object.values(TeamSide),
    },
    winningSelection: {
      type: String,
      required: false,
    },
  },
  { _id: false }
);

const liveEventMirrorSchema = new Schema({
  sport: { type: String, enum: ["FOOTBALL", "TENNIS"] },
  tennisScore: Schema.Types.Mixed,
  tennisHistoryComplete: Boolean,
  tennisWindows: { type: [new Schema({
    marketId: String, marketVersion: Number, quoteVersion: Number, openedAt: String, endedAt: String,
    openSequence: Number, endSequence: Number, endedBySuspension: Boolean, offer: Schema.Types.Mixed,
    home: String, away: String, kickoffAt: String,
  }, { _id: false })], default: undefined },
  eventId: {
    type: String,
    required: true,
    unique: true,
    index: true,
  },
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
    required: function (this: { sport?: string }) { return this.sport !== "TENNIS"; },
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
    required: function (this: { sport?: string }) { return this.sport !== "TENNIS"; },
  },
  awayScore: {
    type: Number,
    required: function (this: { sport?: string }) { return this.sport !== "TENNIS"; },
  },
  bettingStatus: {
    type: String,
    required: true,
    enum: Object.values(BettingStatus),
  },
  markets: {
    type: [marketSchema],
    required: true,
    default: [],
  },
  marketHistory: {
    type: [marketHistorySchema],
    required: true,
    default: [],
  },
  historyRevision: {
    type: Number,
    required: true,
    default: 0,
  },
  riskAdmissionRevision: { type: Number, default: 0 },
  settlements: {
    type: [settlementSchema],
    required: true,
    default: [],
  },
  eventName: {
    type: String,
    required: false,
  },
  home: {
    type: String,
    required: false,
  },
  away: {
    type: String,
    required: false,
  },
});

const LiveEventMirror = model("LiveEventMirror", liveEventMirrorSchema);

export { LiveEventMirror };
