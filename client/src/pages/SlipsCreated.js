import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import axios from 'axios';
import MetricCard, { OVERVIEW, acceptedDetail } from './TelemetryMetricCard';

const hasExactKeys = (value, keys) => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length
  && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
);
const isInstant = (value) => (
  typeof value === 'string' && Number.isFinite(new Date(value).getTime())
  && new Date(value).toISOString() === value
);
const isDay = (value) => (
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && isInstant(`${value}T00:00:00.000Z`)
);

const readSnapshot = (value, day) => {
  if (!hasExactKeys(value, day
    ? ['generatedAt', 'date', 'hours', 'series'] : ['generatedAt', 'dates', 'series'])
    || !isInstant(value.generatedAt)) return null;
  const buckets = day ? value.hours : value.dates;
  if (day) {
    if (!isDay(day) || value.date !== day || !Array.isArray(buckets)
      || buckets.length !== 24 || !buckets.every((hour, index) => (
        hour === `${day}T${String(index).padStart(2, '0')}:00:00.000Z`
      ))) return null;
  } else if (!Array.isArray(buckets) || buckets.length !== 14
    || !buckets.every((date, index) => isDay(date)
      && (index === 0 || Date.parse(`${date}T00:00:00.000Z`)
        - Date.parse(`${buckets[index - 1]}T00:00:00.000Z`) === 86400000))
    || buckets[13] !== value.generatedAt.slice(0, 10)) return null;
  if (!Array.isArray(value.series) || value.series.length !== 2
    || !value.series.every((entry, index) => (
      hasExactKeys(entry, ['loginState', 'values'])
      && entry.loginState === (index === 0 ? 'logged_in' : 'anonymous')
      && Array.isArray(entry.values) && entry.values.length === buckets.length
      && entry.values.every((count) => Number.isSafeInteger(count) && count >= 0)
    ))) return null;
  const values = buckets.map((_, index) => (
    value.series[0].values[index] + value.series[1].values[index]
  ));
  return values.every(Number.isSafeInteger) ? { ...value, values } : null;
};

const SlipsCreated = forwardRef(({ legacy }, ref) => {
  const hasLegacy = Boolean(legacy);
  const [snapshot, setSnapshot] = useState(null);
  const [summaryState, setSummaryState] = useState('loading');
  const [record, setRecord] = useState(OVERVIEW);
  const snapshotRef = useRef(null);
  const legacyAccepted = useRef(false);
  const recordRef = useRef(OVERVIEW);
  const summaryOperation = useRef(null);
  const detailOperation = useRef(null);
  const refreshBatch = useRef(null);
  const mounted = useRef(true);

  const replaceRecord = useCallback((next) => {
    recordRef.current = next;
    setRecord(next);
  }, []);

  const invalidateDetail = useCallback(() => {
    const operation = detailOperation.current;
    detailOperation.current = null;
    operation?.controller.abort();
  }, []);

  const loadDetail = useCallback(async (day, supersede = false) => {
    if (!isDay(day)) return 'failed';
    if (!supersede && detailOperation.current?.day === day) return 'neutral';
    invalidateDetail();
    const operation = { day, controller: new AbortController() };
    detailOperation.current = operation;
    const previous = recordRef.current;
    const prior = previous.day === day ? acceptedDetail(previous) : undefined;
    replaceRecord({ mode: 'loading', day, prior });
    const isCurrent = () => mounted.current && detailOperation.current === operation
      && recordRef.current.day === day;
    try {
      const response = await axios.get(`/api/telemetry/slips-created/days/${day}`, {
        signal: operation.controller.signal, timeout: 10000,
      });
      if (!isCurrent()) return 'neutral';
      const detail = readSnapshot(response.data, day);
      if (!detail) throw new Error('Invalid slip creation data');
      replaceRecord({ mode: 'ready', day, detail });
      return 'success';
    } catch (error) {
      if (!isCurrent()) return 'neutral';
      replaceRecord({
        mode: 'error', day, prior,
        errorKind: error.response?.status === 400 ? 'expired' : 'transient',
      });
      return 'failed';
    } finally {
      if (isCurrent()) detailOperation.current = null;
    }
  }, [invalidateDetail, replaceRecord]);

  const loadSummary = useCallback(async () => {
    const operation = { controller: new AbortController() };
    summaryOperation.current = operation;
    const isCurrent = () => mounted.current && summaryOperation.current === operation;
    try {
      const response = await axios.get('/api/telemetry/slips-created/summary', {
        signal: operation.controller.signal, timeout: 10000,
      });
      if (!isCurrent()) return 'neutral';
      const accepted = readSnapshot(response.data);
      if (!accepted) throw new Error('Invalid slip creation data');
      snapshotRef.current = accepted;
      legacyAccepted.current = false;
      setSnapshot(accepted);
      const current = recordRef.current;
      if (current.mode !== 'overview' && current.day < accepted.dates[0]) {
        invalidateDetail();
        replaceRecord({
          mode: 'error', day: current.day, errorKind: 'expired', prior: acceptedDetail(current),
        });
      }
      return 'success';
    } catch (error) {
      if (!isCurrent()) return 'neutral';
      if (error.response?.status === 404 && !snapshotRef.current && hasLegacy) {
        legacyAccepted.current = true;
        return 'legacy';
      }
      return 'failed';
    } finally {
      if (isCurrent()) summaryOperation.current = null;
    }
  }, [hasLegacy, invalidateDetail, replaceRecord]);

  const refresh = useCallback((initial = false) => {
    if (refreshBatch.current) return refreshBatch.current.promise;
    const day = recordRef.current.mode === 'overview' ? null : recordRef.current.day;
    const batch = { day, promise: null };
    refreshBatch.current = batch;
    setSummaryState(initial ? 'loading' : 'refreshing');
    batch.promise = Promise.allSettled([
      loadSummary(), ...(day ? [loadDetail(day, true)] : []),
    ]).then((outcomes) => {
      if (!mounted.current || refreshBatch.current !== batch) return 'neutral';
      const failed = outcomes.some((outcome) => (
        outcome.status === 'rejected' || outcome.value === 'failed'
      )) || (day && recordRef.current.day === day && recordRef.current.errorKind === 'expired');
      setSummaryState(outcomes[0].status === 'rejected' || outcomes[0].value === 'failed'
        ? 'error' : outcomes[0].value === 'legacy' ? 'legacy' : 'ready');
      refreshBatch.current = null;
      return failed ? 'failed' : 'success';
    });
    return batch.promise;
  }, [loadSummary, loadDetail]);

  useImperativeHandle(ref, () => ({ refresh: () => refresh() }), [refresh]);
  useEffect(() => {
    mounted.current = true;
    refresh(true);
    return () => {
      mounted.current = false;
      refreshBatch.current = null;
      const operation = summaryOperation.current;
      summaryOperation.current = null;
      operation?.controller.abort();
      invalidateDetail();
    };
  }, [refresh, invalidateDetail]);

  if (!snapshot && legacyAccepted.current && legacy) return <MetricCard
    {...legacy}
    intro={<>
      <p className="telemetry-selection__coverage">
        Logged-in observations only; anonymous breakdown is unavailable on this server.
      </p>
      {summaryState === 'error' ? <div className="telemetry-notice telemetry-notice--error" role="alert">
        <p>Slip creation breakdown is unavailable. Showing legacy logged-in data.</p>
        <button type="button" className="btn telemetry-metric__action" onClick={() => refresh()}>Retry</button>
      </div> : null}
    </>}
  />;

  if (!snapshot) return <article className="card telemetry-metric" aria-labelledby="telemetry-slips-created-heading">
    <div className="card-body">
      <h3 className="h5 telemetry-metric__heading" id="telemetry-slips-created-heading">Slips created</h3>
      {summaryState === 'error' ? <div className="telemetry-notice telemetry-notice--error" role="alert">
        <p>Slip creation data is unavailable. Other telemetry is unchanged.</p>
        <button type="button" className="btn telemetry-metric__action" onClick={() => refresh()}>Retry</button>
      </div> : <p role="status">Loading slips created...</p>}
    </div>
  </article>;

  return <MetricCard
    dates={snapshot.dates} generatedAt={snapshot.generatedAt}
    metric={{ metric: 'SLIPS_CREATED', values: snapshot.values, series: snapshot.series }}
    metricIndex="slips-created" label="Slips created"
    record={record} serverDay={snapshot.generatedAt.slice(0, 10)}
    onOpen={(_, day) => loadDetail(day)}
    onBack={() => { invalidateDetail(); replaceRecord(OVERVIEW); }}
    intro={<>
      <ul className="telemetry-selection__legend" aria-label="Slip creation groups">
        <li><span className="telemetry-selection__swatch telemetry-selection__swatch--logged-in" aria-hidden="true" />Logged in</li>
        <li><span className="telemetry-selection__swatch telemetry-selection__swatch--anonymous" aria-hidden="true" />Anonymous</li>
      </ul>
      <p className="telemetry-selection__coverage">Recorded draft creations only; anonymous history is not backfilled.</p>
    </>}
    notice={<>
      {summaryState === 'refreshing' ? <p className="telemetry-notice telemetry-notice--progress" role="status">
        Refreshing slips created overview. Showing the last accepted snapshot.
      </p> : null}
      {summaryState === 'error' ? <div className="telemetry-notice telemetry-notice--error" role="alert">
        <p>Slips created overview is unavailable. Showing the last accepted snapshot.</p>
        <button type="button" className="btn telemetry-metric__action" onClick={() => refresh()}>Retry</button>
      </div> : null}
    </>}
  />;
});

export default SlipsCreated;
