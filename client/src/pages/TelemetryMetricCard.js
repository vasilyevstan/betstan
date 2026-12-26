import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

export const OVERVIEW = Object.freeze({ mode: 'overview' });
export const acceptedDetail = (record) => record.mode === 'ready' ? record.detail : record.prior;
const containsPoint = (box, x, y) => (
  box && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom
);
const overlaps = (a, b) => (
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
);

// The overlay never receives pointer events. Only the actual bar, overlay bounds,
// and a narrow connecting corridor retain pointer hover; focus is independent.
const inTooltipRegion = (placement, x, y) => {
  if (!placement) return false;
  const { anchor, box } = placement;
  if (containsPoint(anchor, x, y) || containsPoint(box, x, y)) return true;
  const above = box.bottom <= anchor.top;
  const start = above ? box.bottom : anchor.bottom;
  const end = above ? anchor.top : box.top;
  if (y < start || y > end || end === start) return false;
  const anchorX = (anchor.left + anchor.right) / 2;
  const tipX = Math.max(box.left, Math.min(box.right, anchorX));
  const fraction = (y - start) / (end - start);
  const center = above
    ? tipX + (anchorX - tipX) * fraction
    : anchorX + (tipX - anchorX) * fraction;
  return Math.abs(x - center) <= 6;
};

const SelectionCounts = ({ total, series, index }) => (
  <span className="telemetry-selection__counts">
    <span className="telemetry-selection__count">
      <span>Total</span><data className="telemetry-metric__value" value={total}>{total}</data>
    </span>
    {series.map((entry, seriesIndex) => <span className="telemetry-selection__count" key={entry.loginState}>
      <span>{seriesIndex === 0 ? 'Logged in' : 'Anonymous'}</span>
      <data className="telemetry-metric__value" value={entry.values[index]}>{entry.values[index]}</data>
    </span>)}
  </span>
);

const MetricCard = ({ dates, metric, metricIndex, label, record, serverDay, generatedAt, onOpen, onBack, intro, notice }) => {
  const headingId = `telemetry-metric-heading-${metricIndex}`;
  const captionId = `telemetry-metric-caption-${metricIndex}`;
  const patternId = `telemetry-metric-pattern-${metricIndex}`;
  const isDaily = record.mode === 'overview';
  const isStacked = Boolean(metric.series);
  const detail = acceptedDetail(record);
  const currentServerDay = detail?.generatedAt.slice(0, 10) > serverDay
    ? detail.generatedAt.slice(0, 10) : serverDay;
  const values = isDaily ? metric.values : detail?.values;
  const series = isDaily ? metric.series : detail?.series;
  const buckets = isDaily ? dates : detail?.hours;
  const freshness = isDaily ? generatedAt : detail?.generatedAt;
  const maximumValue = Math.max(1, ...(values || []));
  const card = useRef(null);
  const bars = useRef([]);
  const buttons = useRef([]);
  const back = useRef(null);
  const heading = useRef(null);
  const tooltip = useRef(null);
  const viewport = useRef(null);
  const pendingFocus = useRef(null);
  const originDay = useRef(null);
  const [pointerIndex, setPointerIndex] = useState(null);
  const [focusIndex, setFocusIndex] = useState(null);
  const [suppressed, setSuppressed] = useState(false);
  const [placement, setPlacement] = useState(null);
  const activeIndex = suppressed ? null : (pointerIndex ?? focusIndex);

  const dismiss = useCallback(() => {
    setPointerIndex(null);
    setFocusIndex(null);
    setPlacement(null);
  }, []);

  useLayoutEffect(() => {
    dismiss();
  }, [values, buckets, record.mode, dismiss]);

  useLayoutEffect(() => {
    if (!pendingFocus.current) return;
    let destination;
    if (pendingFocus.current === 'back' && !isDaily) {
      destination = back.current;
    } else if (pendingFocus.current === 'origin' && isDaily) {
      const index = dates.indexOf(originDay.current);
      destination = buttons.current[index] || heading.current;
    }
    destination?.focus({ preventScroll: true });
    if (destination) {
      if (viewport.current?.contains(destination) && viewport.current.clientHeight > 0) {
        const frame = viewport.current.getBoundingClientRect();
        const target = destination.getBoundingClientRect();
        const top = frame.top + viewport.current.clientTop + 6;
        const bottom = frame.top + viewport.current.clientTop + viewport.current.clientHeight - 6;
        viewport.current.scrollTop += target.top < top
          ? target.top - top : target.bottom > bottom ? target.bottom - bottom : 0;
      }
      const box = destination.getBoundingClientRect();
      const headerBottom = document.querySelector('.app-navbar')?.getBoundingClientRect().bottom || 0;
      // Reveal only a user-initiated focus destination, including its 3px/2px
      // focus ring. Native automatic scrolling does not account for the sticky navbar.
      const visibleTop = Math.max(0, headerBottom) + 8;
      const visibleBottom = window.innerHeight - 8;
      const offset = box.top < visibleTop
        ? box.top - visibleTop
        : box.bottom > visibleBottom ? box.bottom - visibleBottom : 0;
      if (box.height > 0 && offset !== 0) {
        window.scrollBy({ top: offset, behavior: 'instant' });
      }
    }
    pendingFocus.current = null;
  }, [isDaily, record.mode, dates]);

  useLayoutEffect(() => {
    if (activeIndex === null || !tooltip.current || !bars.current[activeIndex]) {
      setPlacement(null);
      return;
    }
    const cardBox = card.current.getBoundingClientRect();
    const headerBottom = document.querySelector('.app-navbar')?.getBoundingClientRect().bottom || 0;
    const top = Math.max(8, headerBottom + 8, cardBox.top + 8);
    const bottom = Math.min(window.innerHeight - 8, cardBox.bottom - 8);
    let anchor = bars.current[activeIndex].getBoundingClientRect();
    if (pointerIndex === null && (anchor.top < top || anchor.bottom > bottom)) {
      anchor = buttons.current[activeIndex]?.getBoundingClientRect() || anchor;
    }
    const measured = tooltip.current.getBoundingClientRect();
    const left = Math.max(
      Math.max(8, cardBox.left + 8),
      Math.min(
        (anchor.left + anchor.right - measured.width) / 2,
        Math.min(window.innerWidth - 8, cardBox.right - 8) - measured.width
      )
    );
    const protectedBoxes = [...card.current.querySelectorAll('button:focus, .telemetry-metric__viewport:focus, .telemetry-metric__action')]
      .map((element) => element.getBoundingClientRect());
    const candidates = [anchor.top - measured.height - 6, anchor.bottom + 6];
    const maximumTop = bottom - measured.height;
    if (top <= maximumTop) {
      candidates.push(...candidates.map((y) => Math.max(top, Math.min(maximumTop, y))));
    }
    const candidate = candidates.map((y) => ({
      left, right: left + measured.width, top: y, bottom: y + measured.height,
    })).find((box) => (
      box.top >= top && box.bottom <= bottom
      && !protectedBoxes.some((protectedBox) => overlaps(box, protectedBox))
    ));
    setPlacement(candidate ? {
      anchor,
      box: candidate,
      left: candidate.left - cardBox.left - card.current.clientLeft,
      top: candidate.top - cardBox.top - card.current.clientTop,
    } : null);
  }, [activeIndex, pointerIndex, values, buckets, record.mode]);

  useEffect(() => {
    const escape = (event) => {
      if (event.key === 'Escape') setSuppressed(true);
    };
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('keydown', escape);
    };
  }, [dismiss]);

  useEffect(() => {
    if (pointerIndex === null) return undefined;
    const move = (event) => {
      if (!inTooltipRegion(placement, event.clientX, event.clientY)
        && !containsPoint(bars.current[pointerIndex]?.getBoundingClientRect(), event.clientX, event.clientY)) {
        setPointerIndex(null);
      }
    };
    document.addEventListener('mousemove', move);
    return () => document.removeEventListener('mousemove', move);
  }, [pointerIndex, placement]);

  const openDay = (day, event) => {
    originDay.current = day;
    if (event.currentTarget === document.activeElement) pendingFocus.current = 'back';
    dismiss();
    onOpen(metric.metric, day);
  };

  return <article className={`card telemetry-metric${isStacked ? ' telemetry-metric--stacked' : ''}`} aria-labelledby={headingId} ref={card}>
    <div className="card-body">
      <header className="telemetry-metric__header">
        <h3 className="h5 telemetry-metric__heading" id={headingId} tabIndex={-1} ref={heading}>{label}</h3>
        {!isDaily ? <button
          type="button"
          className="btn telemetry-metric__action"
          ref={back}
          onClick={() => {
            pendingFocus.current = 'origin';
            dismiss();
            onBack(metric.metric);
          }}
        >Back to 14 days</button> : <span className="btn telemetry-metric__back-space" aria-hidden="true">Back to 14 days</span>}
        <p className="telemetry-metric__day mb-0">
          {isDaily ? <>
            <time dateTime={dates[0]}>{dates[0]}</time>{' – '}
            <time dateTime={dates[dates.length - 1]}>{dates[dates.length - 1]}</time>{' · UTC'}
          </> : <>
            <time dateTime={record.day}>{record.day}</time>{' · UTC'}
            {record.day === currentServerDay ? ' · In progress' : ''}
          </>}
        </p>
      </header>
      {intro}
      <figure className="telemetry-metric__figure" aria-labelledby={`${headingId} ${captionId}`}>
        <svg
          className="telemetry-metric__graph"
          viewBox="0 0 280 100"
          preserveAspectRatio="none"
          aria-hidden="true"
          focusable="false"
        >
          {isStacked ? <defs>
            <pattern id={patternId} width="6" height="6" patternUnits="userSpaceOnUse">
              <rect width="6" height="6" className="telemetry-selection__pattern-background" />
              <path d="M-1 1L1-1M0 6L6 0M5 7L7 5" className="telemetry-selection__pattern-line" />
            </pattern>
          </defs> : null}
          {(values || []).map((value, valueIndex) => {
            const height = Math.max(2, (value / maximumValue) * 92);
            const slot = 280 / values.length;
            const handlers = {
              onMouseEnter: () => {
                setPointerIndex(valueIndex);
                setSuppressed(false);
              },
              onMouseLeave: (event) => {
                if (!inTooltipRegion(placement, event.clientX, event.clientY)) setPointerIndex(null);
              },
              onMouseDown: (event) => event.preventDefault(),
              onClick: isDaily ? (event) => openDay(dates[valueIndex], event) : undefined,
            };
            if (series) {
              const loggedInHeight = (series[0].values[valueIndex] / maximumValue) * 92;
              const anonymousHeight = (series[1].values[valueIndex] / maximumValue) * 92;
              return <g
                key={valueIndex}
                ref={(element) => { bars.current[valueIndex] = element; }}
                className={isDaily ? 'telemetry-metric__bar--daily' : undefined}
                {...handlers}
              >
                <rect
                  className="telemetry-selection__segment--logged-in"
                  x={slot * (valueIndex + 0.15)} y={98 - loggedInHeight}
                  width={slot * 0.7} height={loggedInHeight}
                />
                <rect
                  className="telemetry-selection__segment--anonymous"
                  style={{ fill: `url(#${patternId})` }}
                  x={slot * (valueIndex + 0.15)} y={98 - loggedInHeight - anonymousHeight}
                  width={slot * 0.7} height={anonymousHeight}
                />
                {value === 0 ? <rect
                  x={slot * (valueIndex + 0.15)} y="96" width={slot * 0.7} height="2" fill="transparent"
                /> : null}
              </g>;
            }
            return <rect
              className={`telemetry-metric__bar${isDaily ? ' telemetry-metric__bar--daily' : ''}`}
              key={valueIndex}
              ref={(element) => { bars.current[valueIndex] = element; }}
              x={slot * (valueIndex + 0.15)} y={98 - height}
              width={slot * 0.7} height={height}
              {...handlers}
            />;
          })}
        </svg>
        <figcaption className="visually-hidden" id={captionId}>
          {isDaily ? 'Fourteen daily date' : 'Twenty-four UTC hour'} and value pairs for {label}.
          {isStacked ? ' Each bucket includes total, logged-in and anonymous counts.' : ''}
        </figcaption>
        <div
          className="telemetry-metric__viewport"
          ref={viewport}
          role={isDaily ? undefined : 'region'}
          tabIndex={isDaily ? -1 : 0}
          aria-label={isDaily ? undefined : `${label}, ${record.day} UTC, hourly values and status`}
        >
          {freshness ? <p className="telemetry-metric__generated mb-0">
            {isDaily ? 'Overview data generated at' : 'Hourly data generated at'}{' '}
            <time dateTime={freshness}>{freshness}</time>
          </p> : null}
          {notice}
          {record.mode === 'loading' ? <p className="telemetry-notice telemetry-notice--progress mb-0" role="status">
            {detail ? 'Refreshing hourly data. Showing the last accepted snapshot.' : 'Loading hourly data...'}
          </p> : null}
          {record.mode === 'error' ? <div className="telemetry-notice telemetry-notice--error" role="alert">
            <p className="mb-0">
              {record.errorKind === 'expired'
                ? 'This UTC day is no longer available in the 14-day window.'
                : 'Hourly data is unavailable. Retry or go back to 14 days.'}
              {detail ? ' Showing the last accepted hourly snapshot.' : ''}
            </p>
            {record.errorKind !== 'expired' ? <button
              className="btn telemetry-metric__action" type="button"
              onClick={(event) => openDay(record.day, event)}
            >Retry</button> : null}
          </div> : null}
          {values ? <ol
            className={`telemetry-metric__values${isDaily ? '' : ' telemetry-metric__values--hourly'}`}
            style={isDaily ? undefined : { '--hourly-value-digits': Math.max(...values.map((value) => String(value).length)) }}
            aria-label={`${label} ${isDaily ? 'daily' : 'hourly UTC'} values`}
          >
            {buckets.map((bucket, valueIndex) => {
              const pair = <>
                <time className="telemetry-metric__date" dateTime={bucket}>
                  {isDaily ? bucket : bucket.slice(11, 16)}
                </time>
                {series ? <SelectionCounts total={values[valueIndex]} series={series} index={valueIndex} />
                  : <data className="telemetry-metric__value" value={values[valueIndex]}>{values[valueIndex]}</data>}
              </>;
              return <li className={`telemetry-metric__pair${isDaily ? ' telemetry-metric__pair--daily' : ''}`} key={bucket}>
                {isDaily ? <button
                  type="button" className="telemetry-metric__date-button"
                  ref={(element) => { buttons.current[valueIndex] = element; }}
                  aria-label={series
                    ? `${label}, ${bucket} UTC, Total ${values[valueIndex]}, Logged in ${series[0].values[valueIndex]}, Anonymous ${series[1].values[valueIndex]}`
                    : `${label}, ${bucket} UTC, ${values[valueIndex]}`}
                  onClick={(event) => openDay(bucket, event)}
                  onFocus={() => { setFocusIndex(valueIndex); setSuppressed(false); }}
                  onBlur={() => setFocusIndex(null)}
                >{pair}</button> : pair}
              </li>;
            })}
          </ol> : null}
        </div>
      </figure>
    </div>
    {activeIndex !== null && values ? <div
      className="telemetry-metric__tooltip" role="tooltip" ref={tooltip}
      style={{
        left: placement?.left ?? 0, top: placement?.top ?? 0,
        visibility: placement ? 'visible' : 'hidden',
      }}
    >
      <time className="telemetry-metric__date" dateTime={buckets[activeIndex]}>
        {isDaily ? `${buckets[activeIndex]} UTC` : `${buckets[activeIndex].slice(11, 16)} UTC`}
      </time>
      {series ? <SelectionCounts total={values[activeIndex]} series={series} index={activeIndex} />
        : <data className="telemetry-metric__value" value={values[activeIndex]}>{values[activeIndex]}</data>}
    </div> : null}
  </article>;
};

export default MetricCard;
