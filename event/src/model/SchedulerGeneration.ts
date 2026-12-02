import { model, Schema } from "mongoose";
import type { PairedSlotCutover } from "../scheduler/schedulerSlots";

export const SchedulerGeneration = model("SchedulerGeneration", new Schema<PairedSlotCutover & { _id: string }>({
  _id: { type: String, required: true },
  poolSize: { type: Number, required: true, immutable: true },
  horizonMinutes: { type: Number, required: true, immutable: true },
  firstPairedIndex: { type: Number, required: true, immutable: true },
}, { versionKey: false }));
