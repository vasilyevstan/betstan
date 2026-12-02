import http from "http";
import https from "https";
import { BetKind, SportPlaceBetEvent } from "@betstan/common";

export const needsSlipReceipt = (data: SportPlaceBetEvent["data"]) =>
  data.rows.some(row => row.sport === "TENNIS" && row.betKind === BetKind.LIVE);

export function hasSlipStamp(data: SportPlaceBetEvent["data"] & { submittedAt?: unknown; placementAttemptId?: unknown }) {
  const { submittedAt, placementAttemptId } = data;
  return typeof placementAttemptId === "string" && placementAttemptId.trim().length > 0 && typeof submittedAt === "string"
    && Number.isFinite(Date.parse(submittedAt)) && new Date(submittedAt).toISOString() === submittedAt;
}

/** No row/user data or supplied URL leaves the receiver. A positive response
 * verifies the exact digest, not a publisher name or an AMQP timestamp. */
export function verifySlipReceipt(slipId: string, fingerprint: string): Promise<boolean> {
  const url = new URL("/internal/placement-receipts/verify", process.env.SLIP_SERVICE_URL || "http://gaming-slip-srv:3000");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid Slip authority");
  const body = JSON.stringify({ slipId, fingerprint });
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? https : http).request(url, {
      method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, response => {
      clearTimeout(deadline);
      response.destroy();
      if (response.statusCode === 204) resolve(true);
      else if (response.statusCode === 409) resolve(false);
      else reject(new Error("Slip receipt authority unavailable"));
    });
    const deadline = setTimeout(() => request.destroy(new Error("Slip receipt authority timeout")), 5000);
    request.on("error", err => { clearTimeout(deadline); reject(err); });
    request.end(body);
  });
}
