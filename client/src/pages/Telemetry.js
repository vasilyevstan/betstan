import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import axios from 'axios';
import SlipsCreated from './SlipsCreated';
import MetricCard, { OVERVIEW, acceptedDetail } from './TelemetryMetricCard';

const METRICS = [
  ['MAIN_PAGE_VISIT', 'Main page visits'],
  ['ADMIN_PAGE_VISIT', 'Backoffice page visits'],
  ['SLIP_CREATED', 'Slips created'],
  ['BET_PLACED', 'Bets placed'],
  ['RESULTING_SETTLED', 'Results settled'],
  ['GAMECENTER_EVENT_EMITTED', 'Gamecenter events emitted'],
  ['USER_CREATED', 'Users created'],
  ['USER_LOGGED_IN', 'User logins'],
  ['MARKET_TEMPLATE_PAGE_VISIT', 'Market Template visits'],
  ['RISK_CENTRE_PAGE_VISIT', 'Risk Centre visits'],
];

const SERVICES = [
  ['auth', 'Authentication'],
  ['backoffice', 'Backoffice'],
  ['bet', 'Betting'],
  ['client', 'Client'],
  ['event', 'Events'],
  ['gamemaster', 'Game master'],
  ['moderation', 'Moderation'],
  ['resulting', 'Resulting'],
  ['slip', 'Slip'],
  ['telemetry', 'Telemetry'],
];

const STATUSES = {
  green: { label: 'Healthy', modifier: 'healthy' },
  yellow: { label: 'Degraded', modifier: 'degraded' },
  red: { label: 'Unavailable', modifier: 'unavailable' },
};

const hasExactKeys = (value, expectedKeys) => (
  value !== null
  && typeof value === 'object'
  && !Array.isArray(value)
  && Object.keys(value).length === expectedKeys.length
  && expectedKeys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
);

const DAY_IN_MILLISECONDS = 24 * 60 * 60 * 1000;
const CANONICAL_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const isCanonicalIsoInstant = (value) => {
  if (typeof value !== 'string') {
    return false;
  }

  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
};

const isValidDateInventory = (dates, generatedAt) => {
  if (!Array.isArray(dates) || dates.length !== 14) {
    return false;
  }

  const dateTimes = dates.map((date) => {
    if (typeof date !== 'string' || !CANONICAL_DATE_PATTERN.test(date)) {
      return null;
    }

    const parsed = new Date(`${date}T00:00:00.000Z`);
    return (
      !Number.isNaN(parsed.getTime())
      && parsed.toISOString().slice(0, 10) === date
    ) ? parsed.getTime() : null;
  });
  if (
    dateTimes.some((dateTime) => dateTime === null)
    || new Set(dates).size !== dates.length
    || dateTimes.some((dateTime, index) => (
      index > 0 && dateTime !== dateTimes[index - 1] + DAY_IN_MILLISECONDS
    ))
  ) {
    return false;
  }

  return dates[dates.length - 1] === new Date(generatedAt).toISOString().slice(0, 10);
};

const isValidSummary = (value, version = 2, healthVersion = 2) => {
  if (!hasExactKeys(value, ['generatedAt', 'dates', 'metrics', 'health'])) {
    return false;
  }

  if (
    !isCanonicalIsoInstant(value.generatedAt)
    || !isValidDateInventory(value.dates, value.generatedAt)
  ) {
    return false;
  }

  if (
    !Array.isArray(value.metrics)
    || value.metrics.length !== (version === 1 ? 8 : METRICS.length)
    || !value.metrics.every((entry, index) => (
      hasExactKeys(entry, ['metric', 'values'])
      && entry.metric === METRICS[index][0]
      && Array.isArray(entry.values)
      && entry.values.length === value.dates.length
      && entry.values.every((metricValue) => (
        Number.isInteger(metricValue) && metricValue >= 0
      ))
    ))
  ) {
    return false;
  }

  return (
    Array.isArray(value.health)
    && value.health.length === SERVICES.length
    && value.health.every((entry, index) => (
      hasExactKeys(entry, healthVersion === 2 && entry.service === 'gamemaster'
        ? ['service', 'status', 'liveBettingEnabled'] : ['service', 'status'])
      && entry.service === SERVICES[index][0]
      && Object.prototype.hasOwnProperty.call(STATUSES, entry.status)
      && (healthVersion !== 2 || entry.service !== 'gamemaster'
        || typeof entry.liveBettingEnabled === 'boolean'
        || (entry.liveBettingEnabled === null && entry.status === 'red'))
    ))
  );
};

const isValidHourlyRequest = (metric, day) => (
  METRICS.some(([name]) => name === metric)
  && typeof day === 'string'
  && CANONICAL_DATE_PATTERN.test(day)
  && isCanonicalIsoInstant(`${day}T00:00:00.000Z`)
);

const isValidHourly = (value, metric, day) => (
  isValidHourlyRequest(metric, day)
  && hasExactKeys(value, ['generatedAt', 'metric', 'date', 'hours', 'values'])
  && isCanonicalIsoInstant(value.generatedAt)
  && value.metric === metric
  && value.date === day
  && Array.isArray(value.hours)
  && value.hours.length === 24
  && value.hours.every((hour, index) => (
    hour === `${day}T${String(index).padStart(2, '0')}:00:00.000Z`
  ))
  && Array.isArray(value.values)
  && value.values.length === 24
  && value.values.every((count) => Number.isSafeInteger(count) && count >= 0)
);

const Telemetry = () => {
  const [snapshot, setSnapshot] = useState(null);
  const [requestState, setRequestState] = useState('loading');
  const [hasInitialError, setHasInitialError] = useState(false);
  const [refreshMessage, setRefreshMessage] = useState('');
  const snapshotRef = useRef(null);
  const [records, setRecords] = useState({});
  const recordsRef = useRef({});
  const operations = useRef({});
  const summaryOperation = useRef(null);
  const refreshBatch = useRef(null);
  const isMounted = useRef(true);
  const refreshButton = useRef(null);
  const slipsCreated = useRef(null);
  const shouldRestoreRefreshFocus = useRef(false);

  const replaceRecord = useCallback((metric, record) => {
    recordsRef.current = { ...recordsRef.current, [metric]: record };
    setRecords(recordsRef.current);
  }, []);

  const invalidateDetail = useCallback((metric) => {
    const previous = operations.current[metric];
    delete operations.current[metric]; // Invalidate BEFORE abort, including synchronous abort handlers.
    previous?.controller.abort();
  }, []);

  const loadDetail = useCallback(async (metric, day, supersede = false) => {
    if (!isValidHourlyRequest(metric, day)) return 'failed';
    if (!supersede && operations.current[metric]?.day === day) return 'neutral';
    invalidateDetail(metric);
    const operation = Object.freeze({ day, controller: new AbortController() });
    operations.current[metric] = operation;
    const previous = recordsRef.current[metric] || OVERVIEW;
    const prior = previous.day === day ? acceptedDetail(previous) : undefined;
    replaceRecord(metric, { mode: 'loading', day, prior });
    const isCurrent = () => (
      isMounted.current && operations.current[metric] === operation
      && recordsRef.current[metric]?.day === day
    );
    try {
      const response = await axios.get(`/api/telemetry/metrics/${metric}/days/${day}`, {
        signal: operation.controller.signal, timeout: 10000,
      });
      if (!isCurrent()) return 'neutral';
      if (!isValidHourly(response.data, metric, day)) throw new Error('Invalid hourly data');
      replaceRecord(metric, { mode: 'ready', day, detail: response.data });
      return 'success';
    } catch (error) {
      if (!isCurrent()) return 'neutral';
      replaceRecord(metric, {
        mode: 'error', day, prior,
        errorKind: error.response?.status === 400 && isValidHourlyRequest(metric, day)
          ? 'expired' : 'transient',
      });
      return 'failed';
    } finally {
      if (isCurrent()) delete operations.current[metric];
    }
  }, [invalidateDetail, replaceRecord]);

  const loadSummary = useCallback(async () => {
    const operation = Object.freeze({ controller: new AbortController() });
    summaryOperation.current = operation;
    const isCurrent = () => isMounted.current && summaryOperation.current === operation;
    try {
      const options = { signal: operation.controller.signal, timeout: 10000 };
      let response;
      let version = 2;
      let healthVersion = 2;
      try {
        response = await axios.get('/api/telemetry/summary?metricsVersion=2&healthVersion=2', options);
      } catch (error) {
        if (error.response?.status !== 400 || error.response?.data?.error !== 'Invalid request') throw error;
        if (!isCurrent()) return 'neutral';
        healthVersion = 1;
        try {
          response = await axios.get('/api/telemetry/summary?metricsVersion=2', options);
        } catch (legacyError) {
          if (legacyError.response?.status !== 400 || legacyError.response?.data?.error !== 'Invalid request') throw legacyError;
          if (!isCurrent()) return 'neutral';
          version = 1;
          response = await axios.get('/api/telemetry/summary', options);
        }
      }
      if (!isCurrent()) return 'neutral';
      if (!isValidSummary(response.data, version, healthVersion)) throw new Error('Invalid telemetry summary');
      const accepted = { ...response.data, metricsVersion: version, healthVersion };
      snapshotRef.current = accepted;
      setSnapshot(accepted);
      Object.entries(recordsRef.current).forEach(([metric, record]) => {
        // An older cached overview may omit a newer UTC day without proving expiry.
        if (record.mode !== 'overview' && record.day < response.data.dates[0]) {
          invalidateDetail(metric);
          replaceRecord(metric, {
            mode: 'error', day: record.day, errorKind: 'expired', prior: acceptedDetail(record),
          });
        }
      });
      return 'success';
    } catch {
      if (!isCurrent()) return 'neutral';
      if (!snapshotRef.current) setHasInitialError(true);
      return 'failed';
    } finally {
      if (isCurrent()) summaryOperation.current = null;
    }
  }, [invalidateDetail, replaceRecord]);

  const refresh = useCallback(async (initial = false) => {
    if (refreshBatch.current) return;
    const selected = Object.entries(recordsRef.current)
      .filter(([, record]) => record.mode !== 'overview')
      .map(([metric, record]) => [metric, record.day]);
    const batch = Object.freeze({ selected });
    refreshBatch.current = batch;
    setRequestState(initial ? 'loading' : 'refreshing');
    setHasInitialError(false);
    setRefreshMessage('');
    // Capture membership before dispatch: later opens never extend this batch.
    const outcomes = await Promise.allSettled([
      loadSummary(),
      ...selected.map(([metric, day]) => loadDetail(metric, day, true)),
      ...(slipsCreated.current ? [slipsCreated.current.refresh()] : []),
    ]);
    if (!isMounted.current || refreshBatch.current !== batch) return;
    const failed = outcomes.some((outcome) => outcome.status === 'rejected' || outcome.value === 'failed')
      || selected.some(([metric, day]) => (
        recordsRef.current[metric]?.day === day && recordsRef.current[metric]?.errorKind === 'expired'
      ));
    const breakdownOutcome = outcomes[selected.length + 1];
    const breakdownFailed = breakdownOutcome?.status === 'rejected'
      || (breakdownOutcome?.status === 'fulfilled' && breakdownOutcome.value === 'failed');
    if (!initial && snapshotRef.current) {
      setRefreshMessage(failed
        ? selected.length || breakdownFailed
          ? 'Refresh failed for some telemetry data. Successful updates are shown; unavailable views retain their last accepted snapshot.'
          : `Refresh failed. Showing data generated at ${snapshotRef.current.generatedAt}.`
        : 'Telemetry refreshed.');
    }
    refreshBatch.current = null;
    setRequestState('idle');
  }, [loadSummary, loadDetail]);

  useEffect(() => {
    isMounted.current = true;
    refresh(true);
    return () => {
      isMounted.current = false;
      refreshBatch.current = null;
      const summary = summaryOperation.current;
      summaryOperation.current = null;
      const active = Object.values(operations.current);
      operations.current = {};
      summary?.controller.abort();
      active.forEach((operation) => operation.controller.abort());
    };
  }, [refresh]);

  useEffect(() => {
    const moved = (event) => {
      if (event.target !== refreshButton.current) shouldRestoreRefreshFocus.current = false;
    };
    document.addEventListener('focusin', moved);
    document.addEventListener('pointerdown', moved);
    document.addEventListener('keydown', moved);
    return () => {
      document.removeEventListener('focusin', moved);
      document.removeEventListener('pointerdown', moved);
      document.removeEventListener('keydown', moved);
    };
  }, []);

  useLayoutEffect(() => {
    if (requestState === 'idle' && shouldRestoreRefreshFocus.current) {
      shouldRestoreRefreshFocus.current = false;
      refreshButton.current?.focus({ preventScroll: true });
    }
  }, [requestState]);

  const isBusy = requestState !== 'idle';
  const statusText = requestState === 'loading'
    ? 'Loading telemetry...'
    : requestState === 'refreshing'
      ? 'Refreshing...'
      : '';

  return <section className="telemetry-page" aria-labelledby="telemetry-page-heading" aria-busy={isBusy}>
    <header className="telemetry-page__header">
      <div>
        <h1 className="h3 mb-1" id="telemetry-page-heading">Telemetry and service health</h1>
        {snapshot ? (
          <p className="telemetry-page__generated mb-0">
            <span>Overview and service health generated at</span>{' '}
            <time dateTime={snapshot.generatedAt}>{snapshot.generatedAt}</time>
          </p>
        ) : null}
      </div>
      <button
        className="btn btn-primary telemetry-refresh"
        type="button"
        disabled={isBusy}
        ref={refreshButton}
        onClick={() => {
          shouldRestoreRefreshFocus.current = document.activeElement === refreshButton.current;
          refresh(false);
        }}
      >
        Refresh
      </button>
    </header>

    {statusText ? (
      <p className="telemetry-notice telemetry-notice--progress mb-0" role="status" aria-live="polite">
        {statusText}
      </p>
    ) : null}
    {hasInitialError ? (
      <p className="telemetry-notice telemetry-notice--error mb-0" role="alert">
        Telemetry is unavailable. Try again.
      </p>
    ) : null}
    {refreshMessage ? (
      <p
        className={`telemetry-notice mb-0${refreshMessage.startsWith('Refresh failed') ? ' telemetry-notice--error' : ' telemetry-notice--success'}`}
        role={refreshMessage.startsWith('Refresh failed') ? 'alert' : 'status'}
        aria-live="polite"
      >
        {refreshMessage}
      </p>
    ) : null}

    {snapshot ? (
      <>
        {snapshot.metricsVersion === 1 ? (
          <p className="telemetry-notice" role="status">
            Version 1 compatibility: this service does not support the new visit metrics.
          </p>
        ) : null}
        <section className="telemetry-section" aria-labelledby="telemetry-health-heading">
          <h2 className="h4 mb-0" id="telemetry-health-heading">Service health</h2>
          {snapshot.healthVersion === 1 ? <p className="telemetry-notice" role="status">
            This service reports connectivity only. Readiness and live betting status are unavailable.
          </p> : null}
          <ul className="telemetry-health">
            {snapshot.health.map((entry, index) => {
              const status = entry.status === 'red' ? STATUSES.red
                : snapshot.healthVersion === 1
                  ? { label: 'Readiness unknown', modifier: 'degraded' }
                  : entry.liveBettingEnabled === false
                    ? { label: 'Live betting off', modifier: 'degraded' }
                    : STATUSES[entry.status];
              return <li className="card telemetry-health__item" key={entry.service}>
                <span className="telemetry-health__service">{SERVICES[index][1]}</span>
                <span className={`telemetry-health__status telemetry-health__status--${status.modifier}`}>
                  <span className="telemetry-health__indicator" aria-hidden="true"></span>
                  <span>{status.label}</span>
                </span>
              </li>;
            })}
          </ul>
        </section>

        <section className="telemetry-section" aria-labelledby="telemetry-activity-heading">
          <h2 className="h4 mb-0" id="telemetry-activity-heading">Activity</h2>
          <p>Backoffice visits overlap with the specific page visits; these are not unique visitor totals.</p>
          <div className="telemetry-metrics">
            {snapshot.metrics.map((metric, metricIndex) => metric.metric === 'SLIP_CREATED' ? (
              <SlipsCreated
                ref={slipsCreated}
                key={metric.metric}
                legacy={{
                  dates: snapshot.dates,
                  metric,
                  metricIndex,
                  label: METRICS[metricIndex][1],
                  record: records[metric.metric] || OVERVIEW,
                  serverDay: snapshot.generatedAt.slice(0, 10),
                  generatedAt: snapshot.generatedAt,
                  onOpen: loadDetail,
                  onBack: (name) => {
                    invalidateDetail(name);
                    replaceRecord(name, OVERVIEW);
                  },
                }}
              />
            ) : (
              <MetricCard
                dates={snapshot.dates}
                metric={metric}
                metricIndex={metricIndex}
                label={METRICS[metricIndex][1]}
                record={records[metric.metric] || OVERVIEW}
                serverDay={snapshot.generatedAt.slice(0, 10)}
                generatedAt={snapshot.generatedAt}
                onOpen={loadDetail}
                onBack={(name) => {
                  invalidateDetail(name);
                  replaceRecord(name, OVERVIEW);
                }}
                key={metric.metric}
              />
            ))}
            {snapshot.metricsVersion === 1 ? METRICS.slice(8).map(([metric, label]) => (
              <section className="card telemetry-metric" key={metric} aria-label={label}>
                <h3 className="h5">{label}</h3>
                <p>Unavailable — requires telemetry metrics version 2.</p>
              </section>
            )) : null}
          </div>
        </section>
      </>
    ) : null}
  </section>;
};

export default Telemetry;
