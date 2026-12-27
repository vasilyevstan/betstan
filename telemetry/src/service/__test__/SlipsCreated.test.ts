import { validateExchangeEvent } from "../../event/validator";
import { MongoMetricRecorder } from "../Recorder";
import { buildMetricSummary, buildSlipCreatedSummary, MongoSummaryStore } from "../Summary";

it("validates and deduplicates identity-free anonymous reports without changing the legacy counter", async () => {
  const now = new Date();
  const occurredAt = now.toISOString();
  const data = {
    metric: "SLIP_CREATED_ANONYMOUS",
    eventId: "9a6b8a5f-d9ea-4f4c-8c0a-7d39b9a55c12",
    occurredAt,
  };
  const envelope = { data, timestamp: occurredAt, sender: "slip" };
  const record = validateExchangeEvent("telemetry:event:v1", envelope);
  expect(record).toBeDefined();
  expect(validateExchangeEvent("telemetry:event:v1", { ...envelope, sender: "event" })).toBeUndefined();
  expect(validateExchangeEvent("telemetry:event:v1", {
    ...envelope, data: { ...data, userId: "private" },
  })).toBeUndefined();
  const recorder = new MongoMetricRecorder();
  await recorder.record(record!);
  await recorder.record(record!);
  await recorder.record({
    _id: "existing-authenticated-slip", metric: "SLIP_CREATED", occurredAt: now,
  });
  const store = new MongoSummaryStore();
  const breakdown = await buildSlipCreatedSummary(now, store);
  expect(breakdown.series.map(({ values }) => values[13])).toEqual([1, 1]);
  const legacy = await buildMetricSummary(now, store);
  expect(legacy.metrics.find(({ metric }) => metric === "SLIP_CREATED")?.values[13]).toBe(1);
});
