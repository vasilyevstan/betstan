import { createHash } from "crypto";
import express from "express";
import { SlipStatus } from "@betstan/common";
import { Slip } from "../model/Slip";
import { toPublishedSubmittedEventData } from "../model/slipSupport";

// Same canonical JSON as Moderation's raw accounting fingerprint. Do not normalize
// the incoming placement or substitute the timestamp of a later publication attempt.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const fields = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return `{${fields.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export const PlacementReceipt = express.Router();
PlacementReceipt.post("/internal/placement-receipts/verify", async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  const { slipId, fingerprint } = req.body ?? {};
  if (typeof slipId !== "string" || !/^[0-9a-f]{24}$/.test(slipId) || typeof fingerprint !== "string" ||
    !/^[0-9a-f]{64}$/.test(fingerprint) || Object.keys(req.body).length !== 2) return res.status(400).end();
  try {
    const slip = await Slip.findOne({ _id: slipId, status: SlipStatus.SUBMITTED })
      .select("userId submittedAt submittedEvent").lean();
    const receipt = slip?.submittedEvent;
    if (!receipt || !receipt.placementAttemptId || !receipt.submittedAt || receipt.submittedAt !== slip?.submittedAt ||
      receipt.userId !== slip.userId || receipt.slipId !== slipId) return res.status(409).end();
    const hash = createHash("sha256").update(canonical(toPublishedSubmittedEventData(receipt))).digest("hex");
    return res.status(hash === fingerprint ? 204 : 409).end();
  } catch (error) {
    return next(error);
  }
});
