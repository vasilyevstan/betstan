import { createHash } from "crypto";

interface SlotGrid {
  poolSize: number;
  horizonMinutes: number;
}

export interface SchedulerSlotCandidate {
  readonly index: number;
  readonly slotKey: string;
  readonly eventId: string;
  readonly kickoffMs: number;
  readonly sport: "FOOTBALL" | "TENNIS";
}

export interface PairedSlotCutover {
  readonly poolSize: number;
  readonly horizonMinutes: number;
  readonly firstPairedIndex: number;
}

const spacing = ({ poolSize, horizonMinutes }: SlotGrid) => {
  const horizonMs = horizonMinutes * 60000;
  if (!Number.isSafeInteger(poolSize) || poolSize < 1 ||
      !Number.isSafeInteger(horizonMs) || horizonMinutes < poolSize) {
    throw new Error("Invalid scheduler slot grid");
  }
  return Math.floor(horizonMs / poolSize);
};

/**
 * Plan once, with the old writer fenced. Supply the materialized keys on this
 * grid (or just its verified numeric maximum). Pin the returned fence across
 * ticks and restarts; recomputing it from newly paired rows changes their plan.
 */
export function planPairedSlotCutover(
  grid: SlotGrid, materializedSlotKeys: Iterable<string>
): PairedSlotCutover {
  const slotMs = spacing(grid);
  let last = -1;
  for (const key of materializedSlotKeys) {
    const index = Number(key.slice(key.indexOf(":") + 1));
    if (!Number.isSafeInteger(index) || index < 0 || key !== `${slotMs}:${index}`) {
      throw new Error("Expected a materialized nominal slot key on the cutover grid");
    }
    last = Math.max(last, index);
  }
  const firstPairedIndex = (Math.floor(last / grid.poolSize) + 1) * grid.poolSize;
  return { poolSize: grid.poolSize, horizonMinutes: grid.horizonMinutes, firstPairedIndex };
}

function candidate(
  slotMs: number, index: number, kickoffMs: number, sport: SchedulerSlotCandidate["sport"]
): SchedulerSlotCandidate {
  const slotKey = `${slotMs}:${index}`;
  const eventId = createHash("sha256").update(slotKey).digest("hex").slice(0, 24);
  return { index, slotKey, eventId, kickoffMs, sport };
}

/** Actual kickoffs in (now, now + horizon], ordered by kickoff then nominal index. */
export function* enumerateSchedulerSlots(
  grid: SlotGrid, now: Date, cutover?: PairedSlotCutover
): Generator<SchedulerSlotCandidate> {
  const { poolSize, horizonMinutes } = grid;
  const slotMs = spacing(grid);
  const horizonMs = horizonMinutes * 60000;
  const nowMs = now.getTime();
  const endMs = nowMs + horizonMs;
  if (!Number.isSafeInteger(endMs)) throw new Error("Invalid scheduler horizon end");
  if (cutover && (cutover.poolSize !== poolSize || cutover.horizonMinutes !== horizonMinutes ||
      !Number.isSafeInteger(cutover.firstPairedIndex * slotMs) ||
      !Number.isInteger(cutover.firstPairedIndex) || cutover.firstPairedIndex < 0 || cutover.firstPairedIndex % poolSize !== 0)) {
    throw new Error("Paired cutover does not match the scheduler grid");
  }

  const firstLegacy = Math.floor(nowMs / slotMs) + 1;
  const endLegacy = Math.min(firstLegacy + poolSize, cutover?.firstPairedIndex ?? Infinity);
  for (let index = firstLegacy; index < endLegacy; index++) {
    yield candidate(slotMs, index, index * slotMs, "FOOTBALL");
  }
  if (!cutover) return;

  // Keep the nominal ID namespace. When division rounds down, put the spare
  // milliseconds BEFORE each paired cycle, including the first: otherwise a
  // configured horizon can contain starts from more than one full pool.
  const remainderMs = horizonMs - poolSize * slotMs;
  const startMs = cutover.firstPairedIndex * slotMs + remainderMs;
  const firstCycle = Math.max(0, Math.floor((nowMs - startMs) / horizonMs));
  const lastCycle = Math.floor((endMs - startMs) / horizonMs);
  for (let cycle = firstCycle; cycle <= lastCycle; cycle++) {
    const cycleStart = startMs + cycle * horizonMs;
    // Include the nominal member at/before now: its partner may still be future.
    const firstOffset = Math.max(0, Math.floor((nowMs - cycleStart) / slotMs));
    for (let offset = firstOffset; offset < poolSize; offset++) {
      const moveLater = offset % 2 === 0 && offset + 1 < poolSize;
      const kickoffMs = cycleStart + (moveLater ? offset + 1 : offset) * slotMs;
      if (kickoffMs > endMs) return;
      if (kickoffMs <= nowMs) continue;
      const index = cutover.firstPairedIndex + cycle * poolSize + offset;
      // Only sport alternates for the odd singleton, never its position.
      yield candidate(slotMs, index, kickoffMs, index % 2 === 0 ? "FOOTBALL" : "TENNIS");
    }
  }
}
