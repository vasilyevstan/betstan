import { ITennisLiveUpdateEvent, TennisLiveMarket, TennisLiveSettlement } from "@betstan/common";
import { LiveEventMirror } from "../model/LiveEventMirror";
import { isDeepStrictEqual } from "util";
import { mongo } from "mongoose";

type Snapshot = ITennisLiveUpdateEvent["data"];
export interface TennisWindow {
  marketId: string; marketVersion: number; quoteVersion: number; openedAt: string; endedAt?: string;
  openSequence: number; endSequence?: number;
  endedBySuspension?: boolean;
  offer: TennisLiveMarket; home: string; away: string; kickoffAt: string;
}
interface Prior {
  sport?: string; sequence: number; occurredAt: string; phase: string; markets: TennisLiveMarket[];
  settlements: TennisLiveSettlement[]; tennisWindows?: TennisWindow[]; tennisHistoryComplete?: boolean;
}
const key = (item: Pick<TennisWindow, "marketId" | "marketVersion" | "quoteVersion">) =>
  JSON.stringify([item.marketId, item.marketVersion, item.quoteVersion]);
// At most 20 opening ticks x 8 offers. Point snapshots carry no offers.
// Keep headroom for terminal markers, and bound bytes independently of count.
export const MAX_TENNIS_WINDOWS = 192;
export const MAX_TENNIS_MIRROR_BYTES = 12 * 1024 * 1024;

/** Source projection is a single sequence CAS, including the end of every
 * replaced window. A late snapshot can never reopen an older occurrence. */
export async function projectTennis(data: Snapshot): Promise<boolean> {
  const { sport, eventId, sequence, occurredAt, kickoffAt, phase, bettingStatus, markets, home, away, eventName, tennisScore } = data;
  for (let attempt = 0; attempt < 5; attempt++) {
    const prior = await LiveEventMirror.findOne({ eventId }).lean<Prior>();
    if (prior && prior.sport !== sport) throw new Error("Conflicting live sport");
    if (prior && prior.sequence >= sequence) return false;
    if (!Number.isSafeInteger(sequence) || !Number.isFinite(Date.parse(occurredAt)) ||
        (prior && Date.parse(prior.occurredAt) > Date.parse(occurredAt))) throw new Error("Invalid tennis source order");
    let complete = prior ? prior.tennisHistoryComplete === true && sequence === prior.sequence + 1
      : sequence === 0 || sequence === 1;
    const settlements = [...prior?.settlements ?? []];
    for (const settlement of data.settlements) {
      if (!settlements.some(s => isDeepStrictEqual(s, settlement))) settlements.push(settlement);
    }
    // Predecessor documents have compact windows without a frozen offer.
    // Never interpret or extend those as a complete prefix.
    const windows = complete ? prior?.tennisWindows ?? [] : [];
    const byKey = new Map(windows.map(w => [key(w), w]));
    const activeBefore = new Set(windows.filter(w => !w.endedAt).map(key));
    const current = new Map(markets.map(m => [key(m), m]));
    if (new Set(markets.map(m => m.marketId)).size !== markets.length) complete = false;
    for (const w of windows) {
      if (w.endedAt) continue;
      const m = current.get(key(w));
      const previous = prior?.markets.find(p => key(p) === key(w));
      if (!m || m.status !== "OPEN" || phase !== "TENNIS_PLAY" || bettingStatus !== "OPEN"
        || !previous || !isDeepStrictEqual(w.offer, m) || home !== w.home || away !== w.away || kickoffAt !== w.kickoffAt
        || settlements.some(s => s.marketId === w.marketId && s.marketVersion === w.marketVersion)) {
        w.endedAt = occurredAt;
        w.endSequence = sequence;
        w.endedBySuspension = !markets.length && phase === "TENNIS_PLAY" && bettingStatus === "SUSPENDED";
      }
    }
    for (const m of markets) {
      if (byKey.has(key(m))) continue;
      const lineage = windows.filter(w => w.marketId === m.marketId);
      const last = lineage.sort((a, b) => b.marketVersion - a.marketVersion || b.quoteVersion - a.quoteVersion)[0];
      const continuous = last && last.marketVersion === m.marketVersion && m.quoteVersion > last.quoteVersion
        && last.offer.marketType === m.marketType && isDeepStrictEqual(last.offer.target, m.target)
        && last.home === home && last.away === away && last.kickoffAt === kickoffAt
        && (activeBefore.has(key(last)) || (last.endedBySuspension && !windows.some(w => w.marketId !== m.marketId
          && w.offer.marketType === m.marketType && w.openSequence >= last.endSequence!)));
      const replacement = last && m.marketVersion > last.marketVersion && m.quoteVersion === 1
        && settlements.filter(s => s.marketId === m.marketId && s.marketVersion === last.marketVersion).length === 1;
      windows.push({ marketId: m.marketId, marketVersion: m.marketVersion, quoteVersion: m.quoteVersion, openedAt: occurredAt,
        openSequence: sequence, offer: m, home, away, kickoffAt,
        ...((last && !continuous && !replacement) || m.status !== "OPEN" || phase !== "TENNIS_PLAY" || bettingStatus !== "OPEN"
          || settlements.some(s => s.marketId === m.marketId && s.marketVersion === m.marketVersion)
          ? { endedAt: occurredAt, endSequence: sequence } : {}) });
    }
    const projection = { eventId, sport, sequence, occurredAt, kickoffAt, phase, bettingStatus, markets, settlements, tennisWindows: windows,
      home, away, eventName, tennisScore, tennisHistoryComplete: complete };
    // Never leave an older permissive snapshot current if history overflows.
    // A generation without a complete prefix stays unavailable until rebuilt.
    const safe = complete && windows.length <= MAX_TENNIS_WINDOWS
      && mongo.BSON.calculateObjectSize(projection) <= MAX_TENNIS_MIRROR_BYTES;
    try {
      const result = await LiveEventMirror.updateOne({ eventId, sport, sequence: prior?.sequence ?? { $exists: false } }, {
        $set: safe ? projection : { eventId, sport, sequence, occurredAt, kickoffAt, phase, bettingStatus,
          markets: [], settlements: [], tennisWindows: [], tennisHistoryComplete: false }, $setOnInsert: { __v: 0 },
      }, { upsert: !prior, runValidators: true });
      if (result.matchedCount || result.upsertedCount) return true;
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
    }
  }
  throw new Error("Concurrent tennis projection; retry snapshot");
}
