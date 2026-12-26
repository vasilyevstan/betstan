import { METRICS, METRICS_V1 } from "../../domain/metrics";
import { TelemetryRecordModel } from "../../model/TelemetryRecord";
import { MongoMetricRecorder } from "../Recorder";
import {
  buildHourlyOddsSelectionSummary,
  buildMetricSummary,
  buildOddsSelectionSummary,
  MongoSummaryStore,
} from "../Summary";

const now = new Date("2026-09-10T12:00:00.000Z");
const loggedIn = "ODDS_SELECTED_LOGGED_IN";
const anonymous = "ODDS_SELECTED_ANONYMOUS";

it("groups daily observations by login state without polluting either public inventory", async () => {
  const store = { aggregate: jest.fn().mockResolvedValue([
    { _id: { metric: anonymous, date: "2026-09-10" }, count: 7 },
    { _id: { metric: loggedIn, date: "2026-08-28" }, count: 2 },
    { _id: { metric: "SLIP_CREATED", date: "2026-09-10" }, count: 3 },
  ]) };
  const summary = await buildOddsSelectionSummary(now, store);
  expect(summary.dates).toHaveLength(14);
  expect(store.aggregate).toHaveBeenCalledWith(
    new Date("2026-08-28T00:00:00.000Z"),
    new Date("2026-09-11T00:00:00.000Z")
  );
  expect(summary.series).toEqual([
    { loginState: "logged_in", values: [2, ...Array(13).fill(0)] },
    { loginState: "anonymous", values: [...Array(13).fill(0), 7] },
  ]);
  for (const inventory of [METRICS_V1, METRICS]) {
    const legacy = await buildMetricSummary(now, store, inventory);
    expect(legacy.metrics.map(({ metric }) => metric)).toEqual(inventory);
    expect(legacy.metrics[2].values[13]).toBe(3);
    expect(legacy.metrics.flatMap(({ values }) => values).reduce((a, b) => a + b)).toBe(3);
  }
});

it("zero-fills both series and preserves unordered hourly buckets", async () => {
  const aggregateOddsSelectionHourly = jest.fn().mockResolvedValue([
    { _id: { metric: anonymous, hour: 23 }, count: 7 },
    { _id: { metric: loggedIn, hour: 0 }, count: 2 },
    { _id: { metric: anonymous, hour: 0 }, count: 3 },
  ]);
  const summary = await buildHourlyOddsSelectionSummary(
    now, "2026-09-10", { aggregateOddsSelectionHourly }
  );
  expect(summary.hours).toEqual(Array.from({ length: 24 }, (_, hour) =>
    `2026-09-10T${String(hour).padStart(2, "0")}:00:00.000Z`
  ));
  expect(summary.series).toEqual([
    { loginState: "logged_in", values: [2, ...Array(23).fill(0)] },
    { loginState: "anonymous", values: [3, ...Array(22).fill(0), 7] },
  ]);
});

it.each([
  [{ _id: { metric: anonymous, hour: 24 }, count: 1 }],
  [{ _id: { metric: "SLIP_CREATED", hour: 0 }, count: 1 }],
  [{ _id: { metric: anonymous, hour: 0 }, count: -1 }],
  [{ _id: { metric: anonymous, hour: 0 }, count: 1 },
    { _id: { metric: anonymous, hour: 0 }, count: 2 }],
  [{ _id: { metric: anonymous, hour: 0 }, count: Number.MAX_SAFE_INTEGER },
    { _id: { metric: loggedIn, hour: 0 }, count: 1 }],
].map((buckets) => [buckets]))("rejects inconsistent hourly observations: %j", async (buckets) => {
  await expect(buildHourlyOddsSelectionSummary(now, "2026-09-10", {
    aggregateOddsSelectionHourly: jest.fn().mockResolvedValue(buckets),
  })).rejects.toThrow("telemetry_odds_selection_buckets_invalid");
});

it("rejects duplicate daily buckets rather than silently replacing counts", async () => {
  const bucket = { _id: { metric: anonymous, date: "2026-09-10" }, count: 1 };
  await expect(buildOddsSelectionSummary(now, {
    aggregate: jest.fn().mockResolvedValue([bucket, bucket]),
  })).rejects.toThrow("telemetry_odds_selection_buckets_invalid");
});

it("deduplicates persisted reports and respects actual UTC boundaries", async () => {
  const start = new Date();
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCDate(start.getUTCDate() - 1);
  const recorder = new MongoMetricRecorder();
  await recorder.record({ _id: "same-selection", metric: anonymous, occurredAt: start });
  await recorder.record({ _id: "same-selection", metric: loggedIn, occurredAt: new Date(start.getTime() + 1) });
  await TelemetryRecordModel.insertMany([
    { _id: "signed-in", metric: loggedIn, occurredAt: new Date(start.getTime() + 3600000) },
    { _id: "last-hour", metric: anonymous, occurredAt: new Date(start.getTime() + 86399999) },
    { _id: "next-day", metric: anonymous, occurredAt: new Date(start.getTime() + 86400000) },
    { _id: "legacy-slip", metric: "SLIP_CREATED", occurredAt: start },
  ]);
  const summary = await buildHourlyOddsSelectionSummary(
    new Date(), start.toISOString().slice(0, 10), new MongoSummaryStore()
  );
  expect(summary.series[0].values[0]).toBe(0);
  expect(summary.series[0].values[1]).toBe(1);
  expect(summary.series[1].values[0]).toBe(1);
  expect(summary.series[1].values[23]).toBe(1);
  expect(summary.series.flatMap(({ values }) => values).reduce((a, b) => a + b)).toBe(3);
  expect(await TelemetryRecordModel.findById("same-selection").lean()).toEqual({
    _id: "same-selection", metric: anonymous, occurredAt: start,
  });
});
