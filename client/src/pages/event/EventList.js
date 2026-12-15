import React, { useEffect, useMemo, useRef, useState } from 'react';
import axios from 'axios';
import { format } from 'date-fns';
import ProductsList from './product/ProductsList';
import TennisScoreboard from './TennisScoreboard';
import useLiveEvents from './useLiveEvents';
import useMarketVisibility from './useMarketVisibility';
import useNow from '../../hook/useNow';
import {
  BET_KIND,
  TENNIS_LIVE_MARKET_LABELS,
  buildFinishedMatchTimeline,
  buildLiveMarketButtonLabel,
  formatCountdownDuration,
  formatIncident,
  formatLiveMarketType,
  formatMarketStatus,
  formatMinute,
  getLiveSelectionKey,
  getMarketAvailabilityLabel,
  getMarketSelectionLabel,
  getMatchProgressValue,
  getPhaseLabel,
  getScheduledKickoffTime,
  isCountdownMarketType,
  isFinishedLiveEvent,
  isInCountdownWindow,
  isLiveEvent,
  isLiveMarketSelectable,
  isTerminalMarketStatus,
  sortEvents,
} from '../../liveBettingUtils';

const formatEventTime = (value) => {
  const eventTime = new Date(value ?? '');
  return Number.isNaN(eventTime.getTime())
    ? 'TBD'
    : format(eventTime, 'MMMM do yyyy, HH:mm');
};

/** Approximates "when" a finished event became final, for picking the most recently finished one to retain. */
const getFinishedRecency = (event) => {
  const parsed = Date.parse(event?.live?.occurredAt ?? event?.live?.kickoffAt ?? event?.time ?? '');
  return Number.isNaN(parsed) ? -Infinity : parsed;
};

/** Same authorization rule `eventItems` is filtered by: OFFLINE events are only visible to an explicitly scoped acceptance view. */
const isEventVisibleToViewer = (event, visibleOfflineEventIds) => (
  event?.visibility !== 'OFFLINE' || visibleOfflineEventIds.has(event?.eventId)
);

const newestFinal = (previous, candidate) => {
  if (!previous) return candidate;
  const a = getFinishedRecency(previous), b = getFinishedRecency(candidate);
  return b > a || (a === b && candidate.eventId >= previous.eventId) ? candidate : previous;
};

// Keep the existing per-sport storage keys readable across client upgrades and rollbacks.
const RETAINED_FINISHED_EVENT_STORAGE_KEY = 'betstan.retainedFinishedEvent.v1';
const sportOf = (event) => event.sport === undefined ? 'FOOTBALL' : event.sport;
const retainedKey = (sport) => sport === 'FOOTBALL' ? RETAINED_FINISHED_EVENT_STORAGE_KEY : `${RETAINED_FINISHED_EVENT_STORAGE_KEY}.tennis`;

const SportBadge = ({ event }) => {
  const sport = sportOf(event);
  if (sport !== 'FOOTBALL' && sport !== 'TENNIS') return null;
  return <span className="event-card__badge event-card__badge--phase">{sport === 'TENNIS' ? 'Tennis' : 'Football'}</span>;
};

const liveTypeVisible = (visibility, type) => visibility && !visibility.hiddenMarketTypes.includes(`LIVE:${type}`);
const TennisMarketGuide = ({ children, visibility }) => {
  const entries = Object.entries(TENNIS_LIVE_MARKET_LABELS).filter(([type]) => liveTypeVisible(visibility, type));
  if (!entries.length) return <p className="mb-0 text-secondary">No live markets available.</p>;
  return <>
    <p className="mb-0 text-secondary">{children}</p>
    <ul className="event-tennis-market-guide mb-0" aria-label="Tennis live market types">
      {entries.map(([type, label]) => <li key={type}>{label}</li>)}
    </ul>
  </>;
};

const readPersistedRetainedFinishedEvent = (sport) => {
  try {
    const raw = window.sessionStorage?.getItem(retainedKey(sport));
    const value = raw ? JSON.parse(raw) : null;
    return value && isFinishedLiveEvent(value) && sportOf(value) === sport ? value : null;
  } catch (error) {
    return null;
  }
};

const persistRetainedFinishedEvent = (sport, event) => {
  try {
    if (event) {
      window.sessionStorage?.setItem(retainedKey(sport), JSON.stringify(event));
    } else {
      window.sessionStorage?.removeItem(retainedKey(sport));
    }
  } catch (error) {
    // sessionStorage may be unavailable (private browsing, storage disabled); retention simply
    // falls back to in-memory-only behavior for the rest of this render tree's lifetime.
  }
};

const formatQuoteValidity = (value) => {
  const validUntil = new Date(value ?? '');
  return Number.isNaN(validUntil.getTime())
    ? null
    : format(validUntil, 'HH:mm:ss');
};

// Dense sections retain the 1/2/3-column responsive grid. Sparse sections deliberately use more
// of the available stage so one card is not stranded in a narrow third-width island and two cards
// still fill a complete row.
const getEventCardClass = (eventCount, expandSingle = false) => {
  if (eventCount === 1) {
    return expandSingle ? 'col-12' : 'col-12 col-xl-8';
  }
  if (eventCount === 2) {
    return 'col-12 col-md-6';
  }
  return 'col-12 col-md-6 col-xl-4';
};

const compareUpperLiveEvents = (left, right) => {
  const leftKickoff = getScheduledKickoffTime(left);
  const rightKickoff = getScheduledKickoffTime(right);

  if (leftKickoff !== rightKickoff) {
    if (leftKickoff === null) {
      return 1;
    }
    if (rightKickoff === null) {
      return -1;
    }
    return leftKickoff - rightKickoff;
  }

  const leftEventId = String(left?.eventId ?? '');
  const rightEventId = String(right?.eventId ?? '');
  if (leftEventId === rightEventId) {
    return 0;
  }
  return leftEventId < rightEventId ? -1 : 1;
};

const EMPTY_EVENT_IDS = new Set();
const PLACEMENT_ERROR = 'Selection could not be added to your slip. Please try again.';

const EventStageHeader = () => <header className="event-stage__header">
  <h1 className="event-stage__title">Events</h1>
  <p className="event-stage__summary">
    Compare current fixtures, market availability, and prices before adding a selection to a slip.
  </p>
</header>;

const FeedStatus = ({ feedState }) => {
  if (feedState === 'open') {
    return null;
  }

  const message = feedState === 'polling'
    ? 'Live feed reconnecting. Polling fallback is active.'
    : feedState === 'reconnecting'
      ? 'Reconnecting to the live feed…'
      : 'Connecting to the live feed…';

  return <div className="card card-body event-stage__status" role="status">{message}</div>;
};

const LiveMarketCard = ({ event, market, onSelectionPlaced, selectedSelectionKeys, uiVariant }) => {
  const isSelectable = isLiveMarketSelectable(event, market);
  const quoteValidLabel = formatQuoteValidity(market?.quoteValidUntil);
  const marketAvailability = getMarketAvailabilityLabel(event, market);
  const isScoreMarket = market?.marketType === 'SECOND_HALF_SCORE' || market?.marketType === 'TENNIS_CORRECT_SET_SCORE';
  const [placementError, setPlacementError] = useState('');
  const placementAttemptSequence = useRef(0);

  const handleSelection = async (selectionId, selectionKey) => {
    const attemptSequence = ++placementAttemptSequence.current;
    setPlacementError('');
    try {
      await axios.post('/api/event/odds', {
        eventId: event.eventId,
        marketId: market.marketId,
        marketVersion: market.marketVersion,
        quoteVersion: market.quoteVersion,
        selectionId,
      });
      if (attemptSequence === placementAttemptSequence.current) {
        setPlacementError('');
      }
      onSelectionPlaced?.(BET_KIND.LIVE, selectionKey);
    } catch {
      if (attemptSequence === placementAttemptSequence.current) {
        setPlacementError(PLACEMENT_ERROR);
      }
    }
  };

  return <div
    className={`card event-market-card${isSelectable ? '' : ' event-market-card--inactive'} event-market-card--${uiVariant}`}
    data-market-type={market.marketType}
  >
    <div className="card-body">
      <div className="event-market-card__header">
        <div className="event-market-card__title">
          <h5 className="event-market-card__name fw-semibold">{formatLiveMarketType(market.marketType)}</h5>
          <div className="event-market-meta">
            {event.sport === 'TENNIS' && market.targetLabel && <span>{market.targetLabel}</span>}
            {event.sport === 'TENNIS' && !isSelectable ? <span>Last quote v{market.quoteVersion}</span> : <>
              <span>Quote v{market.quoteVersion}</span>
              <span>{formatMarketStatus(market.status)}</span>
              {quoteValidLabel ? <span>Valid until {quoteValidLabel}</span> : <span>No expiry</span>}
            </>}
          </div>
        </div>
        <span className={`event-market-status event-market-status--${isSelectable ? 'open' : 'inactive'}`}>{marketAvailability}</span>
      </div>
      <div className={`event-market-buttons${isScoreMarket ? ' event-market-buttons--score' : ''}`}>
        {(market.selections ?? []).map((selection) => {
          const selectionKey = getLiveSelectionKey({
            eventId: event.eventId,
            marketId: market.marketId,
            marketVersion: market.marketVersion,
            selectionId: selection.selectionId,
          });
          const isSelected = selectionKey ? selectedSelectionKeys?.has(selectionKey) : false;
          const selectedClass = isSelected ? ' product-button--selected' : '';

          return <button
            aria-label={buildLiveMarketButtonLabel(event, market, selection)}
            aria-pressed={Boolean(isSelected)}
            className={`btn product-button product-button--${uiVariant} event-market-button${selectedClass}`}
            disabled={!isSelectable}
            key={selection.selectionId}
            type="button"
            onClick={() => handleSelection(selection.selectionId, selectionKey)}
          >
            {isSelected ? <span className="state-mark" aria-hidden="true" /> : null}
            <span>{getMarketSelectionLabel(market, selection, event)}</span>
            <strong>{selection.odds}</strong>
          </button>;
        })}
      </div>
      {placementError ? (
        <p className="selection-feedback" role="alert">{placementError}</p>
      ) : null}
    </div>
  </div>;
};

const LiveEventCard = ({ event, marketVisibility, onSelectionPlaced, selectedSelectionKeys, uiVariant }) => {
  const tennis = event.sport === 'TENNIS';
  const incidents = (event.live?.incidentHistory ?? [])
    .map((incident) => formatIncident(incident, event))
    .filter(Boolean)
    .slice(-5)
    .reverse();
  // Terminal (SETTLED/CLOSED) markets are done and no longer worth a card; SUSPENDED, stale/
  // expired, missing-expiry, and unknown statuses stay visible (disabled, with an explanatory
  // label) exactly as before.
  const currentMarkets = (event.live?.currentMarkets ?? []).filter(market => !isTerminalMarketStatus(market?.status));
  const liveMarkets = currentMarkets
    .filter((market) => liveTypeVisible(marketVisibility, market.marketType))
    .slice(0, tennis ? undefined : 6);
  const progressValue = getMatchProgressValue(event.live);

  return <article className="card event-card event-card--live event-card--active-live h-100" aria-label={event.name}>
    <div className="card-body event-card__live-body event-card__live-body--active">
      <div className="event-card__live-overview">
        <div className="event-card__live-head">
          <div>
            <div className="event-card__badges">
              <span className="event-card__badge event-card__badge--live">LIVE</span>
              <SportBadge event={event} />
              {!tennis && <span className="event-card__badge event-card__badge--phase">{getPhaseLabel(event.live?.phase)}</span>}
            </div>
            <h3 className="h5 card-title mb-1">{event.name}</h3>
            <p className="card-subtitle text-secondary mb-0">{tennis ? 'First serve' : 'Kickoff'} {formatEventTime(event.live?.kickoffAt ?? event.time)}</p>
          </div>
          {tennis ? <TennisScoreboard event={event} /> : <div className="event-scoreboard" aria-label={`Score ${event.home ?? 'Home'} ${event.live?.homeScore ?? 0}, ${event.away ?? 'Away'} ${event.live?.awayScore ?? 0}`}>
            <div className="event-scoreboard__teams">
              <span>{event.home ?? 'Home'}</span>
              <span>{event.away ?? 'Away'}</span>
            </div>
            <div className="event-scoreboard__score">
              <span>{event.live?.homeScore ?? 0}</span>
              <span>:</span>
              <span>{event.live?.awayScore ?? 0}</span>
            </div>
          </div>}
        </div>

        {!tennis && <div className="event-progress" role="progressbar" aria-label="Match progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressValue}>
          <div className="event-progress__labels">
            <span>{formatMinute(event.live?.minute, event.live?.addedTime)}</span>
            <span>{getPhaseLabel(event.live?.phase)}</span>
          </div>
          <div className="event-progress__track">
            <div className="event-progress__fill" style={{ width: `${progressValue}%` }}></div>
            <div className="event-progress__ticks" aria-hidden="true">
              {Array.from({ length: 11 }).map((_, index) => <span key={index}></span>)}
            </div>
          </div>
        </div>}

        <div className="event-card__section">
          <h4 className="event-card__section-title">Latest incidents</h4>
          {incidents.length === 0 ? (
            <div className="event-card__empty text-secondary">Waiting for live incidents…</div>
          ) : (
            <ul className="event-incidents list-unstyled mb-0">
              {incidents.map((incident, index) => <li key={`${incident}-${index}`} className="event-incidents__item">{incident}</li>)}
            </ul>
          )}
        </div>
      </div>

      {marketVisibility && <div className="event-card__section event-card__live-markets">
        <div className="d-flex justify-content-between align-items-center gap-2 mb-2">
          <h4 className="event-card__section-title">Current markets</h4>
          <small className="text-secondary">{tennis && event.live?.bettingStatus === 'SUSPENDED'
            ? 'Prices paused' : `${liveMarkets.length} market${liveMarkets.length === 1 ? '' : 's'}`}</small>
        </div>
        {liveMarkets.length === 0 ? (
          tennis && event.live?.bettingStatus === 'SUSPENDED'
            ? <TennisMarketGuide visibility={marketVisibility}>Betting pauses while points are played. New prices appear here in the next betting window.</TennisMarketGuide>
            : <div className="event-card__empty text-secondary">{currentMarkets.length ? 'No live markets available.' : 'Waiting for the next live quote…'}</div>
        ) : (
          <div className="event-market-grid event-market-grid--compact">
            {liveMarkets.map((market) => <LiveMarketCard
              event={event}
              key={`${market.marketId}-${market.marketVersion}`}
              market={market}
              onSelectionPlaced={onSelectionPlaced}
              selectedSelectionKeys={selectedSelectionKeys}
              uiVariant={uiVariant}
            />)}
          </div>
        )}
      </div>}
    </div>
  </article>;
};

const CountdownEventCard = ({ event, marketVisibility, now, onSelectionPlaced, selectedSelectionKeys, uiVariant }) => {
  const tennis = event.sport === 'TENNIS';
  const start = tennis ? 'First serve' : 'Kickoff';
  const kickoffTime = getScheduledKickoffTime(event);
  const remainingMs = kickoffTime === null ? null : kickoffTime - now;
  const countdownLabel = remainingMs === null
    ? `${start} time unavailable`
    : (remainingMs > 0 ? formatCountdownDuration(remainingMs) : `${start} imminent`);
  const isUrgentCountdown = remainingMs !== null && remainingMs <= 60_000;
  const currentMarkets = (event.live?.currentMarkets ?? [])
    .filter((market) => isCountdownMarketType(market?.marketType) && !isTerminalMarketStatus(market?.status));
  const countdownMarkets = currentMarkets.filter((market) => liveTypeVisible(marketVisibility, market.marketType));
  const preMatchProducts = event.products ?? [];

  return <article className="card event-card event-card--live event-card--countdown h-100" aria-label={event.name}>
    <div className="card-body event-card__live-body event-card__live-body--countdown">
      <div className="event-card__live-overview">
        <div className="event-card__live-head">
          <div>
            <div className="event-card__badges">
              <span className="event-card__badge event-card__badge--countdown">{tennis ? 'FIRST SERVE SOON' : 'KICKOFF SOON'}</span>
              <SportBadge event={event} />
            </div>
            <h3 className="h5 card-title mb-1">{event.name}</h3>
            <p className="card-subtitle text-secondary mb-0">Scheduled {start.toLowerCase()} {formatEventTime(event.live?.kickoffAt ?? event.time)}</p>
          </div>
          <div
            aria-label={`${start} countdown: ${countdownLabel}`}
            className={`event-countdown${isUrgentCountdown ? ' event-countdown--urgent' : ''}`}
            role="timer"
          >
            <span className="event-countdown__eyebrow">{start} in</span>
            <span aria-hidden="true" className="event-countdown__value">{countdownLabel}</span>
          </div>
        </div>
      </div>

      {marketVisibility && preMatchProducts.length > 0 ? (
        <div className="event-card__section event-card__countdown-products">
          <h4 className="event-card__section-title">Pre-match markets</h4>
          {/* Same ProductsList/click path as PreMatchEventCard: pre-match boards accept selections
              up to kickoff (enforced server-side by EventOddsClicked), independent of the new
              live-slip countdown markets below. */}
          <ProductsList
            away={event.away}
            eventId={event.eventId}
            eventName={event.name}
            hiddenMarketTypes={marketVisibility.hiddenMarketTypes}
            hiddenTemplateIds={marketVisibility.hiddenTemplateIds}
            home={event.home}
            onSelectionPlaced={onSelectionPlaced}
            products={preMatchProducts}
            sport={event.sport}
            resulted={event.status === 'RESULTED'}
            selectedSelectionKeys={selectedSelectionKeys}
            uiVariant={uiVariant}
          />
        </div>
      ) : null}

      {marketVisibility && <div className="event-card__section event-card__countdown-markets">
        <h4 className="event-card__section-title">{tennis ? 'Live markets' : 'Pre-kickoff markets'}</h4>
        {tennis ? <TennisMarketGuide visibility={marketVisibility}>Live prices open at first serve.</TennisMarketGuide> : countdownMarkets.length === 0 ? (
          <div className="event-card__empty text-secondary">{currentMarkets.length ? 'No pre-kickoff markets available.' : 'Pre-kickoff markets opening soon…'}</div>
        ) : (
          <div className="event-market-grid event-market-grid--compact">
            {countdownMarkets.map((market) => <LiveMarketCard
              event={event}
              key={`${market.marketId}-${market.marketVersion}`}
              market={market}
              onSelectionPlaced={onSelectionPlaced}
              selectedSelectionKeys={selectedSelectionKeys}
              uiVariant={uiVariant}
            />)}
          </div>
        )}
      </div>}
    </div>
  </article>;
};

const RetainedFinishedEventCard = ({ event }) => {
  const tennis = event.sport === 'TENNIS';
  const { keyMoments, timeline } = buildFinishedMatchTimeline(
    event.live?.incidentHistory,
    event,
  );
  const isComplete = event.live?.incidentHistoryComplete === true;
  const kickoffValue = event.live?.kickoffAt ?? event.time;

  return <article className="card event-card event-card--live event-card--finished h-100" aria-label={event.name}>
    <div className="card-body event-card__live-body event-card__live-body--finished">
      <div className="event-card__live-overview">
        <div className="event-card__live-head">
          <div>
            <div className="event-card__badges">
              <span className="event-card__badge event-card__badge--finished">{tennis ? 'FINAL' : 'FULL-TIME'}</span>
              <SportBadge event={event} />
            </div>
            <h3 className="h5 card-title mb-1">{event.name}</h3>
            <p className="card-subtitle text-secondary mb-0">
              {tennis ? 'First serve' : 'Kickoff'} <time dateTime={kickoffValue}>{formatEventTime(kickoffValue)}</time>
            </p>
          </div>
          {tennis ? <TennisScoreboard event={event} /> : <div className="event-scoreboard" aria-label={`Final score ${event.home ?? 'Home'} ${event.live?.homeScore ?? 0}, ${event.away ?? 'Away'} ${event.live?.awayScore ?? 0}`}>
            <div className="event-scoreboard__teams">
              <span>{event.home ?? 'Home'}</span>
              <span>{event.away ?? 'Away'}</span>
            </div>
            <div className="event-scoreboard__score">
              <span>{event.live?.homeScore ?? 0}</span>
              <span>:</span>
              <span>{event.live?.awayScore ?? 0}</span>
            </div>
          </div>}
        </div>
      </div>

      <div className="event-card__section event-card__finished-timeline">
        <h4 className="event-card__section-title">Key moments</h4>
        {keyMoments.length > 0 ? (
          <ul className="event-incidents list-unstyled mb-0">
            {keyMoments.map((entry) => (
              <li key={entry.id} className="event-incidents__item">{entry.label}</li>
            ))}
          </ul>
        ) : (
          <div className="event-card__empty text-secondary">No key moments recorded.</div>
        )}

        <details className="event-timeline">
          <summary>{isComplete ? 'Full' : 'Available'} timeline ({timeline.length})</summary>
          {!isComplete ? (
            <p className="event-timeline__notice">Earlier incidents may be unavailable for this match.</p>
          ) : null}
          {timeline.length > 0 ? (
            <ol className="event-timeline__list">
              {timeline.map((entry) => <li key={entry.id}>{entry.label}</li>)}
            </ol>
          ) : (
            <p className="event-timeline__notice">No incident history is available.</p>
          )}
        </details>
      </div>
    </div>
  </article>;
};

const PreMatchEventCard = ({ event, marketVisibility, onSelectionPlaced, selectedSelectionKeys, uiVariant }) => <article className="card event-card h-100" aria-label={event.name}>
  <div className="card-body event-card__prematch-body">
    <div className="event-card__prematch-header">
      <div className="event-card__badges mb-2">
        <span className="event-card__badge event-card__badge--prematch">PRE-MATCH</span>
        <SportBadge event={event} />
      </div>
      <h3 className="h5 card-title mb-1">{event.name}</h3>
      <p className="card-subtitle mb-3 text-secondary">
        {event.sport === 'TENNIS' ? 'First serve' : 'Kickoff'} <time dateTime={event.time}>{formatEventTime(event.time)}</time>
      </p>
    </div>
    {marketVisibility && <div className="event-card__product-deck">
      <ProductsList
        away={event.away}
        eventId={event.eventId}
        eventName={event.name}
        hiddenMarketTypes={marketVisibility.hiddenMarketTypes}
        hiddenTemplateIds={marketVisibility.hiddenTemplateIds}
        home={event.home}
        onSelectionPlaced={onSelectionPlaced}
        products={event.products ?? []}
        sport={event.sport}
        resulted={event.status === 'RESULTED'}
        selectedSelectionKeys={selectedSelectionKeys}
        uiVariant={uiVariant}
      />
    </div>}
  </div>
</article>;

const NextLiveEvent = ({ event, uiVariant }) => <aside
  aria-labelledby="next-live-event-title"
  className={`card event-next-live event-next-live--${uiVariant}`}
>
  <div className="card-body event-next-live__body">
    <div>
      <div className="event-card__badges mb-2">
        <span className="event-card__badge event-card__badge--live">NEXT LIVE</span>
        <SportBadge event={event} />
      </div>
      <h2 className="event-next-live__title" id="next-live-event-title">Next live event</h2>
      <h3 className="event-next-live__name">{event.name}</h3>
    </div>
    <div className="event-next-live__schedule">
      <span className="text-secondary">{event.sport === 'TENNIS' ? 'Scheduled first serve' : 'Scheduled kickoff'}</span>
      <time dateTime={event.time}>{formatEventTime(event.time)}</time>
      <small className="text-secondary">
        {event.sport === 'TENNIS' ? 'In-play markets follow at first serve.'
          : 'Pre-kickoff live markets open in the final countdown; in-play markets follow at kickoff.'}
      </small>
    </div>
  </div>
</aside>;

const EventSection = ({ children, title, uiVariant }) => <section className={`event-group event-group--${uiVariant}`} aria-labelledby={`event-group-${title.replace(/\s+/g, '-').toLowerCase()}`}>
  <div className="event-group__heading">
    <h2 id={`event-group-${title.replace(/\s+/g, '-').toLowerCase()}`} className="event-group__title">{title}</h2>
  </div>
  <div className="row g-3 justify-content-center">{children}</div>
</section>;

const useRetainedFinal = (eventItems, hasActiveEvent, visibleOfflineEventIds, isScopedAccessResolved) => {
  const [retainedFinishedEvent, setRetainedFinishedEvent] = useState(() =>
    ['FOOTBALL', 'TENNIS'].map(readPersistedRetainedFinishedEvent).filter(Boolean).reduce(newestFinal, null));
  const visibleRetainedFinishedEvent = retainedFinishedEvent && (
    retainedFinishedEvent.visibility !== 'OFFLINE'
    || (
      isScopedAccessResolved
      && isEventVisibleToViewer(retainedFinishedEvent, visibleOfflineEventIds)
    )
  )
    ? retainedFinishedEvent
    : null;

  useEffect(() => {
    if (retainedFinishedEvent?.visibility === 'OFFLINE' && !isScopedAccessResolved) {
      return;
    }
    for (const sport of ['FOOTBALL', 'TENNIS']) {
      persistRetainedFinishedEvent(sport, retainedFinishedEvent && sportOf(retainedFinishedEvent) === sport ? retainedFinishedEvent : null);
    }
  }, [isScopedAccessResolved, retainedFinishedEvent]);

  useEffect(() => {
    if (retainedFinishedEvent?.visibility === 'OFFLINE' && !isScopedAccessResolved) {
      return;
    }

    // A retained event scoped to an acceptance view must not survive that authorization being
    // revoked (e.g. its id leaving `visibleOfflineEventIds`), even though it isn't otherwise present
    // in `eventItems` (which is already filtered to only authorized events) to trigger replacement.
    if (retainedFinishedEvent && !isEventVisibleToViewer(retainedFinishedEvent, visibleOfflineEventIds)) {
      setRetainedFinishedEvent(null);
      return;
    }

    if (hasActiveEvent) {
      setRetainedFinishedEvent(null);
      return;
    }

    const latestFinishedEvent = eventItems
      .filter(isFinishedLiveEvent)
      .reduce(newestFinal, retainedFinishedEvent);

    if (latestFinishedEvent) {
      setRetainedFinishedEvent(latestFinishedEvent);
    }
  }, [
    eventItems,
    isScopedAccessResolved,
    hasActiveEvent,
    retainedFinishedEvent,
    visibleOfflineEventIds,
  ]);
  return hasActiveEvent ? null : visibleRetainedFinishedEvent;
};

const alternateSports = (events) => {
  const football = events.filter(event => sportOf(event) === 'FOOTBALL');
  const tennis = events.filter(event => sportOf(event) === 'TENNIS');
  const result = [];
  for (let i = 0; i < Math.max(football.length, tennis.length); i++) {
    if (football[i]) result.push(football[i]);
    if (tennis[i]) result.push(tennis[i]);
  }
  return result;
};

const HandleEventList = ({
  onSelectionPlaced, selectedSelectionKeys, uiVariant, visibleOfflineEventIds = EMPTY_EVENT_IDS,
  onScopedAccessFailure, isScopedAccessResolved = true,
}) => {
  const { events, feedState, isLoading } = useLiveEvents(visibleOfflineEventIds, onScopedAccessFailure);
  const marketVisibility = useMarketVisibility();
  const now = useNow(1000);
  const eventItems = useMemo(() => sortEvents(
    (events ?? []).filter((event) => isEventVisibleToViewer(event, visibleOfflineEventIds)),
  ), [events, visibleOfflineEventIds]);
  const liveEvents = eventItems.filter(isLiveEvent).sort(compareUpperLiveEvents);
  const countdownEvents = eventItems.filter((event) => (
    !isLiveEvent(event) && isInCountdownWindow(event, now)
  )).sort(compareUpperLiveEvents);
  const preMatchEvents = eventItems.filter((event) => (
    !isLiveEvent(event)
    && !isFinishedLiveEvent(event)
    && !countdownEvents.some((countdownEvent) => countdownEvent.eventId === event.eventId)
  ));
  const upperLiveEvents = [...liveEvents, ...countdownEvents];
  const final = useRetainedFinal(eventItems, upperLiveEvents.length > 0, visibleOfflineEventIds, isScopedAccessResolved);
  const upperLiveCardClass = getEventCardClass(upperLiveEvents.length, true);
  const preMatchCardClass = getEventCardClass(preMatchEvents.length);
  // A countdown event is already occupying the upper live area with its own imminent kickoff, so the
  // "next live event" banner (which points at some other, later-scheduled event) must not also show
  // alongside it -- otherwise the truly-next event is both counting down above and mislabeled below.
  const nextLiveEvent = upperLiveEvents.length === 0
    ? preMatchEvents.find((event) => (
      event.liveEnabled !== false
      && event.status !== 'RESULTED'
      && event.live?.phase !== 'FULL_TIME'
    ))
    : null;

  if (isLoading && eventItems.length === 0) {
    return <section className={`event-stage event-stage--${uiVariant}`}>
      <EventStageHeader />
      <div className="card event-stage__empty card-body">Loading live events…</div>
    </section>;
  }

  if (eventItems.length === 0 && !final) {
    return <section className={`event-stage event-stage--${uiVariant}`}>
      <EventStageHeader />
      <FeedStatus feedState={feedState} />
      <div className="card event-stage__empty card-body">No events are available in the current live window.</div>
    </section>;
  }

  const content = <>
    <FeedStatus feedState={feedState} />
    {!marketVisibility && <p className="event-card__empty text-secondary" role="status">{marketVisibility === null
      ? 'Market availability could not be loaded. Retrying…' : 'Loading market availability…'}</p>}
    {nextLiveEvent ? <NextLiveEvent event={nextLiveEvent} uiVariant={uiVariant} /> : null}
    {upperLiveEvents.length > 0 ? <EventSection title={liveEvents.length ? 'Live now' : 'Starting soon'} uiVariant={uiVariant}>
      {upperLiveEvents.map((event) => {
        const UpperLiveEventCard = isLiveEvent(event) ? LiveEventCard : CountdownEventCard;
        return <div className={upperLiveCardClass} key={event.eventId}>
          <UpperLiveEventCard
            event={event}
            marketVisibility={marketVisibility}
            now={now}
            onSelectionPlaced={onSelectionPlaced}
            selectedSelectionKeys={selectedSelectionKeys}
            uiVariant={uiVariant}
          />
        </div>;
      })}
    </EventSection> : null}
    {final ? <EventSection title="Recently finished" uiVariant={uiVariant}>
      <div className="col-12"><RetainedFinishedEventCard key={final.eventId} event={final} /></div>
    </EventSection> : null}
    {preMatchEvents.length > 0 ? <EventSection title="Pre-match" uiVariant={uiVariant}>
      {alternateSports(preMatchEvents).map((event) => <div className={preMatchCardClass} key={event.eventId}>
        <PreMatchEventCard
          event={event}
          marketVisibility={marketVisibility}
          onSelectionPlaced={onSelectionPlaced}
          selectedSelectionKeys={selectedSelectionKeys}
          uiVariant={uiVariant}
        />
      </div>)}
    </EventSection> : null}
  </>;

  if (uiVariant === 'v3') {
    return <section className={`event-stage event-stage--${uiVariant}`}>
      <EventStageHeader />
      <div className="event-editorial__content">{content}</div>
    </section>;
  }

  return <section className={`event-stage event-stage--${uiVariant}`}>
    <EventStageHeader />
    {content}
  </section>;
};

export default HandleEventList;
export {
  RETAINED_FINISHED_EVENT_STORAGE_KEY,
};
