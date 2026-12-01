import { enumerateSchedulerSlots, planPairedSlotCutover } from "../schedulerSlots";

it.each([[9, 1440], [7, 23], [2, 9], [1, 5]])(
  "never duplicates or exceeds %i scheduled slots across a %i-minute cutover and two horizons",
  (poolSize, horizonMinutes) => {
    const grid = { poolSize, horizonMinutes };
    const horizon = horizonMinutes * 60_000, spacing = Math.floor(horizon / poolSize);
    const fence = planPairedSlotCutover(grid, [`${spacing}:${poolSize * 2 - 1}`]);
    const start = fence.firstPairedIndex * spacing;
    const slots = (now: number) => [...enumerateSchedulerSlots(grid, new Date(now), fence)];
    const ticks = new Set<number>();
    for (let t = start - horizon; t <= start + 2 * horizon; t += spacing) {
      for (const delta of [-1, 0, 1, horizon - poolSize * spacing]) ticks.add(t + delta);
    }
    for (let cycle = 0; cycle <= 2; cycle++) {
      for (let i = 0; i < poolSize; i++) {
        const t = start + cycle * horizon + (horizon - poolSize * spacing) + i * spacing;
        for (const delta of [-1, 0, 1]) ticks.add(t + delta);
      }
    }
    const existing = new Map<string, ReturnType<typeof slots>[number]>();
    for (const now of [...ticks].sort((a, b) => a - b)) {
      const current = slots(now);
      expect(current.length).toBeLessThanOrEqual(poolSize);
      expect(new Set(current.map(s => s.eventId)).size).toBe(current.length);
      expect(current.every(s => s.kickoffMs > now && s.kickoffMs <= now + horizon)).toBe(true);
      if (now >= start) expect(current).toHaveLength(poolSize);
      for (const slot of current) {
        if (existing.has(slot.slotKey)) expect(slot).toEqual(existing.get(slot.slotKey));
        existing.set(slot.slotKey, slot);
      }
      const materializedInWindow = [...existing.values()].filter(s => s.kickoffMs > now && s.kickoffMs <= now + horizon);
      expect(materializedInWindow.length).toBeLessThanOrEqual(poolSize);
    }
    const days = [...slots(start - 1), ...slots(start + horizon - 1)];
    expect(days.filter(s => s.sport === "TENNIS")).toHaveLength(poolSize);
    expect(days.filter(s => s.sport === "FOOTBALL")).toHaveLength(poolSize);
    const coTimed = days.filter(s => days.some(o => o.kickoffMs === s.kickoffMs && o.sport !== s.sport));
    expect(coTimed).toHaveLength(4 * Math.floor(poolSize / 2));
  },
);

it("keeps historical IDs and requires an immutable aligned boundary beyond materialized slots", () => {
  const grid = { poolSize: 9, horizonMinutes: 1440 };
  const legacy = [...enumerateSchedulerSlots(grid, new Date(0))];
  const fence = planPairedSlotCutover(grid, legacy.map(s => s.slotKey));
  expect(fence.firstPairedIndex).toBe(18);
  expect([...enumerateSchedulerSlots(grid, new Date(0), fence)]).toEqual(legacy);
  expect(() => planPairedSlotCutover(grid, ["123:4"])).toThrow();
  expect(() => [...enumerateSchedulerSlots(grid, new Date(0), { ...fence, firstPairedIndex: 17 })]).toThrow();
});
