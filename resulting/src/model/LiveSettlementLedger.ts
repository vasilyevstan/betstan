import { Schema, model } from "mongoose";
import { TennisLiveSettlement } from "@betstan/common";
import {
  LiveMarketType,
  LiveSettlementReason,
  TeamSide,
} from "../compat/LiveContract";

const liveSettlementLedgerSchema = new Schema({
  sport: { type: String, enum: ["FOOTBALL", "TENNIS"] },
  eventId: {
    type: String,
    required: true,
  },
  occurredAt: {
    type: String,
    required: true,
  },
  marketId: {
    type: String,
    required: true,
  },
  marketType: {
    type: String,
    required: false,
    enum: Object.values(LiveMarketType),
  },
  marketVersion: {
    type: Number,
    required: true,
  },
  settlementReason: {
    type: String,
    required: true,
    enum: Object.values(LiveSettlementReason),
  },
  settlementSequence: {
    type: Number,
    required: true,
  },
  winningSide: {
    type: String,
    required: true,
    enum: Object.values(TeamSide),
  },
  winningSelection: {
    type: String,
    required: false,
    default: "",
  },
});

liveSettlementLedgerSchema.index(
  { marketId: 1, marketVersion: 1 },
  { unique: true }
);
liveSettlementLedgerSchema.index({ occurredAt: 1, settlementSequence: 1 });

const LiveSettlementLedger = model(
  "LiveSettlementLedger",
  liveSettlementLedgerSchema
);
interface TennisOccurrence {
  sport: "TENNIS"; eventId: string; marketId: string; marketVersion: number; occurredAt: string;
  settlementSequence: number; settlement: TennisLiveSettlement; fingerprint: string;
}
const tennisSchema = new Schema<TennisOccurrence>({
  sport: { type: String, required: true, enum: ["TENNIS"] }, eventId: { type: String, required: true },
  marketId: { type: String, required: true }, marketVersion: { type: Number, required: true },
  occurredAt: { type: String, required: true }, settlementSequence: { type: Number, required: true },
  settlement: { type: Schema.Types.Mixed, required: true }, fingerprint: { type: String, required: true },
});
export const TennisLiveLedger = model("TennisLiveLedger", tennisSchema, LiveSettlementLedger.collection.name);

export default LiveSettlementLedger;
