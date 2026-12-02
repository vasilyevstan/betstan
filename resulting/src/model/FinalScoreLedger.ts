import { Schema, model } from "mongoose";
import { ITennisResultEvent, TennisLiveSettlement, TennisPlayer, TennisScore, TennisSetScore } from "@betstan/common";
import type { IssuedTennisMarket } from "../service/tennisPlayEvidence";

const finalScoreLedgerSchema = new Schema({
  sport: { type: String, enum: ["FOOTBALL", "TENNIS"] },
  timeBasis: { type: String, required: false },
  eventId: {
    type: String,
    required: true,
  },
  occurredAt: {
    type: String,
    required: true,
  },
  homeScore: {
    type: Number,
    required: true,
  },
  awayScore: {
    type: Number,
    required: true,
  },
  home: {
    type: String,
    required: true,
  },
  away: {
    type: String,
    required: true,
  },
  correctScoreResult: {
    type: String,
    required: true,
  },
  oneCrossTwoResult: {
    type: String,
    required: true,
  },
});

finalScoreLedgerSchema.index({ eventId: 1 }, { unique: true });
finalScoreLedgerSchema.index({ occurredAt: 1, eventId: 1 });

const FinalScoreLedger = model("FinalScoreLedger", finalScoreLedgerSchema);

interface TennisLedger {
  eventId: string; sport: "TENNIS"; home: string; away: string; kickoffAt: string; liveEnabled: boolean;
  fixtureHash: string; openingServer: TennisPlayer; revision: number; sequenceHashes?: Record<string, string>; decisionSequences?: Record<string, number>; highestSequence?: number;
  play?: { score: TennisScore; rallyOuts: number; at: string; outstanding: IssuedTennisMarket[] };
  sets: TennisSetScore[]; opening?: { winner: TennisPlayer; occurredAt: string };
  close?: { sequence: number; occurredAt: string; sets: TennisSetScore[]; settlements: TennisLiveSettlement[]; manual: boolean; prefix: TennisScore };
  final?: ITennisResultEvent["data"];
}
const tennisSchema = new Schema<TennisLedger>({
  eventId: { type: String, required: true }, sport: { type: String, required: true, enum: ["TENNIS"] },
  home: { type: String, required: true }, away: { type: String, required: true }, kickoffAt: { type: String, required: true },
  liveEnabled: { type: Boolean, required: true }, fixtureHash: { type: String, required: true }, openingServer: { type: String, required: true, enum: ["HOME", "AWAY"] },
  revision: { type: Number, required: true }, sequenceHashes: Schema.Types.Mixed, decisionSequences: Schema.Types.Mixed, highestSequence: Number,
  play: Schema.Types.Mixed, sets: Schema.Types.Mixed, opening: Schema.Types.Mixed, close: Schema.Types.Mixed, final: Schema.Types.Mixed,
});
export const TennisFinalLedger = model("TennisFinalLedger", tennisSchema, FinalScoreLedger.collection.name);
export type TennisResultAuthority = TennisLedger;

export default FinalScoreLedger;
