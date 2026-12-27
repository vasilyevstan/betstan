import {
  METRICS_V1,
  MetricName,
  ODDS_SELECTION_METRICS,
  OddsSelectionMetricName,
  RecordedMetricName,
  SLIP_CREATED_METRICS,
  SlipCreatedMetricName,
} from "../domain/metrics";
import { TelemetryRecordModel } from "../model/TelemetryRecord";

interface AggregateBucket {
  _id: {
    metric: RecordedMetricName;
    date: string;
  };
  count: number;
}

export interface MetricValues {
  metric: MetricName;
  values: number[];
}

export interface MetricSummary {
  dates: string[];
  metrics: MetricValues[];
}

export interface SummaryStore {
  aggregate(start: Date, end: Date): Promise<AggregateBucket[]>;
}

interface HourlyBucket {
  _id: number;
  count: number;
}

export interface HourlySummaryStore {
  aggregateHourly(
    metric: MetricName,
    start: Date,
    end: Date
  ): Promise<HourlyBucket[]>;
}

export interface HourlyMetricSummary {
  generatedAt: string;
  metric: MetricName;
  date: string;
  hours: string[];
  values: number[];
}

export interface OddsSelectionSeries {
  loginState: "logged_in" | "anonymous";
  values: number[];
}

export interface OddsSelectionSummary {
  generatedAt: string;
  dates: string[];
  series: OddsSelectionSeries[];
}

export interface HourlyOddsSelectionSummary {
  generatedAt: string;
  date: string;
  hours: string[];
  series: OddsSelectionSeries[];
}

interface OddsSelectionHourlyBucket {
  _id: { metric: OddsSelectionMetricName | SlipCreatedMetricName; hour: number };
  count: number;
}

export interface OddsSelectionHourlyStore {
  aggregateOddsSelectionHourly(
    start: Date,
    end: Date
  ): Promise<OddsSelectionHourlyBucket[]>;
}

export interface SlipCreatedHourlyStore {
  aggregateSlipCreatedHourly(start: Date, end: Date): Promise<OddsSelectionHourlyBucket[]>;
}

export class MongoSummaryStore
implements SummaryStore, HourlySummaryStore, OddsSelectionHourlyStore, SlipCreatedHourlyStore {
  async aggregate(start: Date, end: Date): Promise<AggregateBucket[]> {
    return TelemetryRecordModel.aggregate<AggregateBucket>([
      {
        $match: {
          occurredAt: {
            $gte: start,
            $lt: end,
          },
        },
      },
      {
        $group: {
          _id: {
            metric: "$metric",
            date: {
              $dateToString: {
                date: "$occurredAt",
                format: "%Y-%m-%d",
                timezone: "UTC",
              },
            },
          },
          count: { $sum: 1 },
        },
      },
    ]).option({ timeoutMS: 5000 });
  }

  async aggregateHourly(
    metric: MetricName,
    start: Date,
    end: Date
  ): Promise<HourlyBucket[]> {
    return TelemetryRecordModel.aggregate<HourlyBucket>([
      {
        $match: {
          metric,
          occurredAt: { $gte: start, $lt: end },
        },
      },
      {
        $group: {
          _id: { $hour: { date: "$occurredAt", timezone: "UTC" } },
          count: { $sum: 1 },
        },
      },
    ]).option({ timeoutMS: 5000 });
  }

  async aggregateOddsSelectionHourly(
    start: Date,
    end: Date
  ): Promise<OddsSelectionHourlyBucket[]> {
    return this.aggregateBreakdownHourly(ODDS_SELECTION_METRICS, start, end);
  }

  async aggregateSlipCreatedHourly(start: Date, end: Date): Promise<OddsSelectionHourlyBucket[]> {
    return this.aggregateBreakdownHourly(SLIP_CREATED_METRICS, start, end);
  }

  private async aggregateBreakdownHourly(
    metrics: readonly RecordedMetricName[], start: Date, end: Date
  ): Promise<OddsSelectionHourlyBucket[]> {
    return TelemetryRecordModel.aggregate<OddsSelectionHourlyBucket>([
      {
        $match: {
          metric: { $in: [...metrics] },
          occurredAt: { $gte: start, $lt: end },
        },
      },
      {
        $group: {
          _id: {
            metric: "$metric",
            hour: { $hour: { date: "$occurredAt", timezone: "UTC" } },
          },
          count: { $sum: 1 },
        },
      },
    ]).option({ timeoutMS: 5000 });
  }
}

const dateKey = (date: Date): string => date.toISOString().slice(0, 10);

const dailyWindow = (generatedAt: Date) => {
  const currentDay = Date.UTC(
    generatedAt.getUTCFullYear(),
    generatedAt.getUTCMonth(),
    generatedAt.getUTCDate()
  );
  const start = new Date(currentDay - 13 * 24 * 60 * 60 * 1000);
  const end = new Date(currentDay + 24 * 60 * 60 * 1000);
  const dates = Array.from({ length: 14 }, (_, index) =>
    dateKey(new Date(start.getTime() + index * 24 * 60 * 60 * 1000))
  );
  return { start, end, dates };
};

export const buildMetricSummary = async (
  generatedAt: Date,
  store: SummaryStore,
  inventory: readonly MetricName[] = METRICS_V1
): Promise<MetricSummary> => {
  const { start, end, dates } = dailyWindow(generatedAt);
  const dateIndexes = new Map(dates.map((date, index) => [date, index]));
  const metricIndexes = new Map<string, number>(
    inventory.map((metric, index) => [metric, index])
  );
  const metrics = inventory.map((metric) => ({
    metric,
    values: Array<number>(14).fill(0),
  }));

  const buckets = await store.aggregate(start, end);
  for (const bucket of buckets) {
    const metricIndex = metricIndexes.get(bucket._id.metric);
    const dateIndex = dateIndexes.get(bucket._id.date);
    if (
      metricIndex !== undefined
      && dateIndex !== undefined
      && Number.isInteger(bucket.count)
      && bucket.count >= 0
    ) {
      metrics[metricIndex].values[dateIndex] = bucket.count;
    }
  }

  return { dates, metrics };
};

const emptySelectionSeries = (length: number): OddsSelectionSeries[] => [
  { loginState: "logged_in", values: Array<number>(length).fill(0) },
  { loginState: "anonymous", values: Array<number>(length).fill(0) },
];

const setSelectionCount = (
  series: OddsSelectionSeries[],
  seriesIndex: number,
  index: number,
  count: number
) => {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error("telemetry_odds_selection_buckets_invalid");
  }
  series[seriesIndex].values[index] = count;
  if (!Number.isSafeInteger(series[0].values[index] + series[1].values[index])) {
    throw new Error("telemetry_odds_selection_buckets_invalid");
  }
};

const buildBreakdownSummary = async (
  generatedAt: Date,
  store: SummaryStore,
  metrics: readonly RecordedMetricName[]
): Promise<OddsSelectionSummary> => {
  const selectionMetricIndexes = new Map<string, number>(metrics.map((metric, index) => [metric, index]));
  const { start, end, dates } = dailyWindow(generatedAt);
  const dateIndexes = new Map(dates.map((date, index) => [date, index]));
  const series = emptySelectionSeries(dates.length);
  const buckets = await store.aggregate(start, end);
  if (!Array.isArray(buckets)) {
    throw new Error("telemetry_odds_selection_buckets_invalid");
  }
  const seen = new Set<string>();
  for (const bucket of buckets) {
    if (!bucket?._id) {
      throw new Error("telemetry_odds_selection_buckets_invalid");
    }
    const seriesIndex = selectionMetricIndexes.get(bucket._id.metric);
    if (seriesIndex === undefined) continue;
    const index = dateIndexes.get(bucket._id.date);
    const key = `${seriesIndex}/${bucket._id.date}`;
    if (index === undefined || seen.has(key)) {
      throw new Error("telemetry_odds_selection_buckets_invalid");
    }
    seen.add(key);
    setSelectionCount(series, seriesIndex, index, bucket.count);
  }
  return { generatedAt: generatedAt.toISOString(), dates, series };
};

export const buildOddsSelectionSummary = (generatedAt: Date, store: SummaryStore) =>
  buildBreakdownSummary(generatedAt, store, ODDS_SELECTION_METRICS);

export const buildSlipCreatedSummary = (generatedAt: Date, store: SummaryStore) =>
  buildBreakdownSummary(generatedAt, store, SLIP_CREATED_METRICS);

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export const parseHourlyDay = (
  date: string,
  generatedAt: Date
): Date | undefined => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return undefined;
  }
  const start = new Date(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(start.getTime()) || dateKey(start) !== date) {
    return undefined;
  }
  const today = new Date(`${dateKey(generatedAt)}T00:00:00.000Z`).getTime();
  return start.getTime() >= today - 13 * DAY_MS && start.getTime() <= today
    ? start
    : undefined;
};

export const buildHourlyMetricSummary = async (
  generatedAt: Date,
  metric: MetricName,
  date: string,
  store: HourlySummaryStore
): Promise<HourlyMetricSummary> => {
  const start = new Date(`${date}T00:00:00.000Z`);
  const hours = Array.from({ length: 24 }, (_, hour) =>
    new Date(start.getTime() + hour * HOUR_MS).toISOString()
  );
  const values = Array<number>(24).fill(0);
  const buckets = await store.aggregateHourly(
    metric,
    start,
    new Date(start.getTime() + DAY_MS)
  );
  if (!Array.isArray(buckets) || buckets.length > 24) {
    throw new Error("telemetry_hourly_buckets_invalid");
  }
  const seen = new Set<number>();
  for (const bucket of buckets) {
    if (
      !bucket
      || !Number.isInteger(bucket._id)
      || bucket._id < 0
      || bucket._id > 23
      || seen.has(bucket._id)
      || !Number.isSafeInteger(bucket.count)
      || bucket.count < 0
    ) {
      throw new Error("telemetry_hourly_buckets_invalid");
    }
    seen.add(bucket._id);
    values[bucket._id] = bucket.count;
  }
  // Computation start, not a transactional cutoff: late records can change totals.
  return { generatedAt: generatedAt.toISOString(), metric, date, hours, values };
};

const buildHourlyBreakdown = async (
  generatedAt: Date,
  date: string,
  aggregate: (start: Date, end: Date) => Promise<OddsSelectionHourlyBucket[]>,
  metrics: readonly RecordedMetricName[]
): Promise<HourlyOddsSelectionSummary> => {
  const selectionMetricIndexes = new Map<string, number>(metrics.map((metric, index) => [metric, index]));
  const start = new Date(`${date}T00:00:00.000Z`);
  const hours = Array.from({ length: 24 }, (_, hour) =>
    new Date(start.getTime() + hour * HOUR_MS).toISOString()
  );
  const series = emptySelectionSeries(hours.length);
  const buckets = await aggregate(
    start,
    new Date(start.getTime() + DAY_MS)
  );
  if (!Array.isArray(buckets) || buckets.length > 48) {
    throw new Error("telemetry_odds_selection_buckets_invalid");
  }
  const seen = new Set<string>();
  for (const bucket of buckets) {
    const seriesIndex = selectionMetricIndexes.get(bucket?._id?.metric);
    const hour = bucket?._id?.hour;
    const key = `${seriesIndex}/${hour}`;
    if (
      seriesIndex === undefined
      || !Number.isInteger(hour)
      || hour < 0
      || hour > 23
      || seen.has(key)
    ) {
      throw new Error("telemetry_odds_selection_buckets_invalid");
    }
    seen.add(key);
    setSelectionCount(series, seriesIndex, hour, bucket.count);
  }
  return { generatedAt: generatedAt.toISOString(), date, hours, series };
};

export const buildHourlyOddsSelectionSummary = (
  generatedAt: Date, date: string, store: OddsSelectionHourlyStore
) => buildHourlyBreakdown(generatedAt, date, store.aggregateOddsSelectionHourly.bind(store), ODDS_SELECTION_METRICS);

export const buildHourlySlipCreatedSummary = (
  generatedAt: Date, date: string, store: SlipCreatedHourlyStore
) => buildHourlyBreakdown(generatedAt, date, store.aggregateSlipCreatedHourly.bind(store), SLIP_CREATED_METRICS);
