import request from "supertest";
import { createApp } from "../app";
import { METRICS_V1, SERVICES } from "../domain/metrics";

const now = new Date("2026-09-10T12:00:00.000Z");
const dependencies = () => ({
  clock: { now: () => now },
  processClock: { nowMs: jest.fn(() => 0) },
  health: { check: jest.fn().mockResolvedValue(SERVICES.map((service) => ({
    service, status: "green",
  }))) } as any,
  summaryStore: { aggregate: jest.fn().mockResolvedValue([
    { _id: { metric: "SLIP_CREATED", date: "2026-09-10" }, count: 2 },
    { _id: { metric: "SLIP_CREATED_ANONYMOUS", date: "2026-09-10" }, count: 3 },
  ]) },
  slipCreatedHourlyStore: { aggregateSlipCreatedHourly: jest.fn().mockResolvedValue([
    { _id: { metric: "SLIP_CREATED", hour: 0 }, count: 1 },
    { _id: { metric: "SLIP_CREATED_ANONYMOUS", hour: 23 }, count: 3 },
  ]) },
});

it("splits existing authenticated history and anonymous creations without changing the legacy API", async () => {
  const deps = dependencies();
  const app = createApp(deps);
  const response = await request(app).get("/api/telemetry/slips-created/summary").expect(200);
  expect(Object.keys(response.body).sort()).toEqual(["dates", "generatedAt", "series"]);
  expect(response.body.series).toEqual([
    { loginState: "logged_in", values: [...Array(13).fill(0), 2] },
    { loginState: "anonymous", values: [...Array(13).fill(0), 3] },
  ]);
  await request(app).get("/api/telemetry/slips-created/summary").expect(200);
  expect(deps.summaryStore.aggregate).toHaveBeenCalledTimes(1);
  const legacy = await request(app).get("/api/telemetry/summary").expect(200);
  expect(legacy.body.metrics.map((entry: any) => entry.metric)).toEqual(METRICS_V1);
  expect(legacy.body.metrics[2].values[13]).toBe(2);
  await request(app).get("/api/telemetry/metrics/SLIP_CREATED_ANONYMOUS/days/2026-09-10").expect(400);
});

it("returns the two hourly series on the UTC inventory", async () => {
  const deps = dependencies();
  const response = await request(createApp(deps))
    .get("/api/telemetry/slips-created/days/2026-09-10").expect(200);
  expect(response.body.hours).toHaveLength(24);
  expect(response.body.series).toEqual([
    { loginState: "logged_in", values: [1, ...Array(23).fill(0)] },
    { loginState: "anonymous", values: [...Array(23).fill(0), 3] },
  ]);
  expect(deps.slipCreatedHourlyStore.aggregateSlipCreatedHourly).toHaveBeenCalledWith(
    new Date("2026-09-10T00:00:00.000Z"), new Date("2026-09-11T00:00:00.000Z")
  );
});

it.each([
  "/api/telemetry/slips-created/summary?x=1",
  "/api/telemetry/slips-created/days/2026-02-30",
  "/api/telemetry/slips-created/days/2026-09-10?x=1",
])("rejects invalid requests: %s", async (path) => {
  const deps = dependencies();
  await request(createApp(deps)).get(path).expect(400);
  expect(deps.summaryStore.aggregate).not.toHaveBeenCalled();
  expect(deps.slipCreatedHourlyStore.aggregateSlipCreatedHourly).not.toHaveBeenCalled();
});

it("rejects malformed or duplicate hourly buckets instead of inventing counts", async () => {
  const deps = dependencies();
  deps.slipCreatedHourlyStore.aggregateSlipCreatedHourly.mockResolvedValue([
    { _id: { metric: "SLIP_CREATED", hour: 0 }, count: 1 },
    { _id: { metric: "SLIP_CREATED", hour: 0 }, count: 1 },
  ]);
  await request(createApp(deps)).get("/api/telemetry/slips-created/days/2026-09-10").expect(503);
});
