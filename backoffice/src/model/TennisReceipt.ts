import { model, Schema } from "mongoose";

// Immutable ID reservation and completed history. Only the active Event
// slot (not a reservation) grants permission to publish a request.
export const TennisReceipt = model("TennisReceipt", new Schema({
  _id: { type: String, required: true },
  request: { type: Schema.Types.Mixed, required: true },
  decision: Schema.Types.Mixed,
}));
