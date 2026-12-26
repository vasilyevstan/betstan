import request from "supertest";
import { createApp } from "../app";
import { METRICS, METRICS_V1, SERVICES } from "../domain/metrics";

const now = new Date("2026-09-10T12:00:00.000Z");
const dependencies = () => ({
  clock: { now: () => now },
  processClock: { nowMs: jest.fn(() => 0) },
  health: { check: jest.fn().mockResolvedValue(SERVICES.map((service) => ({
    service, status: "green",
    ...(service === "gamemaster" ? { liveBettingEnabled: true } : {}),
  }))) } as any,
  summaryStore: { aggregate: jest.fn().mockResolvedValue([
    { _id: { metric: "ODDS_SELECTED_LOGGED_IN", date: "2026-09-10" }, count: 2 },
    { _id: { metric: "ODDS_SELECTED_ANONYMOUS", date: "2026-09-10" }, count: 3 },
  ]) },
  hourlyStore: { aggregateHourly: jest.fn().mockResolvedValue([]) },
  oddsSelectionHourlyStore: { aggregateOddsSelectionHourly: jest.fn().mockResolvedValue([]) },
});

it("serves a separate exact breakdown while preserving both existing summary versions", async () => {
  const app = createApp(dependencies());
  const breakdown = await request(app).get("/api/telemetry/odds-selections/summary").expect(200);
  expect(Object.keys(breakdown.body).sort()).toEqual(["dates", "generatedAt", "series"]);
  expect(breakdown.body.series).toEqual([
    { loginState: "logged_in", values: [...Array(13).fill(0), 2] },
    { loginState: "anonymous", values: [...Array(13).fill(0), 3] },
  ]);
  for (const [path, inventory] of [
    ["/api/telemetry/summary", METRICS_V1],
    ["/api/telemetry/summary?metricsVersion=2&healthVersion=2", METRICS],
  ] as const) {
    const response = await request(app).get(path).expect(200);
    expect(response.body.metrics.map((item: any) => item.metric)).toEqual(inventory);
    expect(response.body.metrics.flatMap((item: any) => item.values).every((value: number) => value === 0)).toBe(true);
  }
  await request(app).get("/api/telemetry/metrics/ODDS_SELECTED_ANONYMOUS/days/2026-09-10").expect(400);
});

it.each([
  "/api/telemetry/odds-selections/summary?loginState=anonymous",
  "/api/telemetry/odds-selections/summary?__proto__=anything",
  "/api/telemetry/odds-selections/days/2026-09-10?extra=1",
  "/api/telemetry/odds-selections/days/2026-08-27",
  "/api/telemetry/odds-selections/days/2026-09-11",
  "/api/telemetry/odds-selections/days/2026-02-30",
])("rejects invalid breakdown requests: %s", async (path) => {
  const deps = dependencies();
  const response = await request(createApp(deps)).get(path).expect(400);
  expect(response.body).toEqual({ error: "Invalid request" });
  expect(deps.summaryStore.aggregate).not.toHaveBeenCalled();
  expect(deps.oddsSelectionHourlyStore.aggregateOddsSelectionHourly).not.toHaveBeenCalled();
});

it("caches the daily breakdown separately and does not probe health for it", async () => {
  const deps = dependencies();
  const app = createApp(deps);
  await Promise.all(Array.from({ length: 3 }, () =>
    request(app).get("/api/telemetry/odds-selections/summary").expect(200)
  ));
  expect(deps.summaryStore.aggregate).toHaveBeenCalledTimes(1);
  expect(deps.health.check).not.toHaveBeenCalled();
  deps.processClock.nowMs.mockReturnValue(5000);
  await request(app).get("/api/telemetry/odds-selections/summary").expect(200);
  expect(deps.summaryStore.aggregate).toHaveBeenCalledTimes(2);
});

it("returns sanitized failures instead of fabricated zero observations", async () => {
  const deps = dependencies();
  deps.summaryStore.aggregate.mockRejectedValueOnce(new Error("private database"));
  deps.oddsSelectionHourlyStore.aggregateOddsSelectionHourly.mockRejectedValueOnce(new Error("private query"));
  const app = createApp(deps);
  for (const path of [
    "/api/telemetry/odds-selections/summary",
    "/api/telemetry/odds-selections/days/2026-09-10",
  ]) {
    const response = await request(app).get(path).expect(503);
    expect(response.body).toEqual({ error: "Telemetry temporarily unavailable" });
  }
});

it("shares the in-flight hourly ceiling with existing metrics and coalesces joiners", async () => {
  const deps = dependencies();
  let release!: (value: any[]) => void;
  const gate = new Promise<any[]>((resolve) => { release = resolve; });
  deps.hourlyStore.aggregateHourly.mockReturnValue(gate);
  deps.oddsSelectionHourlyStore.aggregateOddsSelectionHourly.mockReturnValue(gate);
  const app = createApp(deps);
  const pending = METRICS.slice(0, 7).map((metric) =>
    request(app).get(`/api/telemetry/metrics/${metric}/days/2026-09-10`).then((response) => response)
  );
  pending.push(request(app).get("/api/telemetry/odds-selections/days/2026-09-10").then((response) => response));
  try {
    await new Promise((resolve) => setTimeout(resolve, 30));
    await request(app).get(`/api/telemetry/metrics/${METRICS[7]}/days/2026-09-10`).expect(429);
    pending.push(request(app).get("/api/telemetry/odds-selections/days/2026-09-10").then((response) => response));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(deps.oddsSelectionHourlyStore.aggregateOddsSelectionHourly).toHaveBeenCalledTimes(1);
  } finally {
    release([]);
  }
  const responses = await Promise.all(pending);
  expect(responses.every(({ status }) => status === 200)).toBe(true);
  expect(responses[7].body).toEqual(responses[8].body);
  expect(Object.keys(responses[7].body).sort()).toEqual(["date", "generatedAt", "hours", "series"]);
  expect(responses[7].body.hours).toHaveLength(24);
});
