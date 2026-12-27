export const METRICS_V1 = [
  "MAIN_PAGE_VISIT",
  "ADMIN_PAGE_VISIT",
  "SLIP_CREATED",
  "BET_PLACED",
  "RESULTING_SETTLED",
  "GAMECENTER_EVENT_EMITTED",
  "USER_CREATED",
  "USER_LOGGED_IN",
] as const;

export const METRICS = [
  ...METRICS_V1,
  "MARKET_TEMPLATE_PAGE_VISIT",
  "RISK_CENTRE_PAGE_VISIT",
] as const;

export type MetricName = (typeof METRICS)[number];

export const ODDS_SELECTION_METRICS = [
  "ODDS_SELECTED_LOGGED_IN",
  "ODDS_SELECTED_ANONYMOUS",
] as const;

export type OddsSelectionMetricName = (typeof ODDS_SELECTION_METRICS)[number];
export const SLIP_CREATED_METRICS = ["SLIP_CREATED", "SLIP_CREATED_ANONYMOUS"] as const;
export type SlipCreatedMetricName = (typeof SLIP_CREATED_METRICS)[number];
export type RecordedMetricName = MetricName | OddsSelectionMetricName | SlipCreatedMetricName;

export const RECORDED_METRICS = [...METRICS, ...ODDS_SELECTION_METRICS, "SLIP_CREATED_ANONYMOUS"] as const;

export const SERVICES = [
  "auth",
  "backoffice",
  "bet",
  "client",
  "event",
  "gamemaster",
  "moderation",
  "resulting",
  "slip",
  "telemetry",
] as const;

export type ServiceName = (typeof SERVICES)[number];
