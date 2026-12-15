import { riskRuleNames } from './riskRuleLabels';

export const BET_KIND = Object.freeze({
  PRE_MATCH: 'PRE_MATCH',
  LIVE: 'LIVE',
});

export const LIVE_MARKET_STATUS = Object.freeze({
  OPEN: 'OPEN',
  SUSPENDED: 'SUSPENDED',
  SETTLED: 'SETTLED',
  CLOSED: 'CLOSED',
});

export const BET_STATUS = Object.freeze({
  PENDING: 'PENDING',
  CONFIRMED: 'CONFIRMED',
  DECLINED: 'DECLINED',
  WIN: 'WIN',
  LOSS: 'LOSS',
  VOID: 'VOID',
  CASH_BACK: 'CASH_BACK',
});

export const isTerminalBetStatus = (status) => (
  [BET_STATUS.DECLINED, BET_STATUS.WIN, BET_STATUS.LOSS, BET_STATUS.VOID, BET_STATUS.CASH_BACK].includes(status)
);

export const SLIP_ROW_STATUS = Object.freeze({
  NOT_SETTLED: 'NOT_SETTLED',
  WIN: 'WIN',
  LOSS: 'LOSS',
  VOID: 'VOID',
});

/**
 * Live-slip-only markets that the server may open ahead of actual kickoff,
 * during the T-10 pre-kickoff countdown window. They are ordinary entries in
 * `event.live.currentMarkets`/quote-selection payloads (same market/selection
 * shape and `/api/event/odds` live routing as any other live market); only
 * their `marketType` and eligibility window are special. Keeping these IDs as
 * named constants documents the exact contract the client depends on.
 */
export const COUNTDOWN_LIVE_MARKET_TYPE = Object.freeze({
  KICKOFF_TEAM: 'KICKOFF_TEAM',
  FIRST_MINUTE_GOAL: 'FIRST_MINUTE_GOAL',
});

const COUNTDOWN_LIVE_MARKET_TYPES = new Set(Object.values(COUNTDOWN_LIVE_MARKET_TYPE));

/** Selections for a yes/no countdown market (e.g. first-minute goal) are identified by `selectionId` since `TeamSide` has no yes/no value. */
const YES_NO_SELECTION_LABELS = Object.freeze({
  yes: 'Yes',
  no: 'No',
});

/** Inclusive lead time before scheduled kickoff during which an event surfaces in the live area with a countdown. */
export const COUNTDOWN_WINDOW_MS = 10 * 60 * 1000;

const EVENT_PHASE_LABELS = Object.freeze({
  PRE_MATCH: 'Pre-match',
  TENNIS_PLAY: 'In play',
  FIRST_HALF: 'First half',
  FIRST_HALF_STOPPAGE: 'First-half added time',
  HALF_TIME: 'Half-time',
  SECOND_HALF: 'Second half',
  SECOND_HALF_STOPPAGE: 'Second-half added time',
  FULL_TIME: 'Full-time',
});

export const TENNIS_LIVE_MARKET_LABELS = Object.freeze({
  TENNIS_MATCH_WINNER: 'Match winner',
  TENNIS_CORRECT_SET_SCORE: 'Correct set score',
  TENNIS_CURRENT_SET_WINNER: 'Current set winner',
  TENNIS_CURRENT_GAME_WINNER: 'Current game winner',
  TENNIS_NEXT_GAME_WINNER: 'Next game winner',
  TENNIS_NEXT_POINT_WINNER: 'Next point winner',
  TENNIS_NEXT_OUT: 'Who hits the next rally ball out?',
  TENNIS_DEUCE: 'Deuce: Yes/No',
});

const LIVE_MARKET_LABELS = Object.freeze({
  ...TENNIS_LIVE_MARKET_LABELS,
  NEXT_YELLOW_CARD: 'Next Yellow Card',
  NEXT_RED_CARD: 'Next Red Card',
  NEXT_CORNER: 'Next Corner Kick',
  NEXT_PENALTY: 'Next Penalty',
  NEXT_THROW_IN: 'Next Throw-In',
  NEXT_FREE_KICK: 'Next Free Kick',
  NEXT_GOAL_KICK: 'Next Goal Kick',
  HALF_TIME_RESULT: 'Half Time Result',
  SECOND_HALF_TIME_RESULT: 'Second Half Time Result',
  SECOND_HALF_SCORE: 'Second Half Score',
  KICKOFF_TEAM: 'Kickoff Team',
  FIRST_MINUTE_GOAL: 'Goal in First Minute',
});

const DECLINE_REASON_LABELS = Object.freeze({
  MIXED_BET_KINDS: 'Mixed bet kinds',
  EVENT_STARTED: 'Event already started',
  EVENT_NOT_LIVE: 'Event is not live',
  MARKET_SUSPENDED: 'Market suspended',
  MARKET_CLOSED: 'Market closed',
  STALE_QUOTE: 'Quote changed',
  INVALID_SELECTION: 'Selection no longer exists',
  EVENT_RESULTED: 'Event already resulted',
  RISK_POLICY: 'Risk policy restriction',
  RISK_EVIDENCE_UNAVAILABLE: 'Risk evidence unavailable',
});

const SETTLEMENT_REASON_LABELS = Object.freeze({
  TENNIS_DECIDED: 'Settled by confirmed play',
  TENNIS_NO_OCCURRENCE: 'Target did not occur',
  TENNIS_MANUAL_UNPROVED: 'Void: result did not establish this outcome',
  INCIDENT: 'Settled by incident',
  HALF_TIME: 'Settled at half-time',
  SECOND_HALF_TIME_RESULT: 'Settled by second-half result',
  SECOND_HALF_SCORE: 'Settled from exact second-half score',
  FULL_TIME_NONE: 'No deciding outcome at full-time',
  MANUAL_VOID: 'Manual void',
  ACCUMULATOR_SETTLED: 'Accumulator settled',
});

const INCIDENT_LABELS = Object.freeze({
  GOAL: 'Goal',
  YELLOW_CARD: 'Yellow card',
  RED_CARD: 'Red card',
  FREE_KICK: 'Notable free kick',
  CORNER: 'Corner',
  THROW_IN: 'Throw-in',
  GOAL_KICK: 'Goal kick',
  PENALTY_AWARDED: 'Penalty awarded',
  PENALTY_SCORED: 'Penalty scored',
  PENALTY_MISSED: 'Penalty missed',
  ADDED_TIME_ANNOUNCED: 'Added time',
});

const FINISHED_STRUCTURAL_INCIDENT_LABELS = Object.freeze({
  KICK_OFF: 'Kick-off',
  HALF_TIME: 'Half-time',
  SECOND_HALF_KICK_OFF: 'Second half kick-off',
  FULL_TIME: 'Full-time',
});

const FINISHED_KEY_MOMENT_TYPES = new Set([
  'TENNIS_SET_WON',
  'TENNIS_MATCH_WON',
  'GOAL',
  'PENALTY_SCORED',
  'PENALTY_MISSED',
  'RED_CARD',
]);

const normalizeText = (value) => (typeof value === 'string' ? value.trim() : '');

const compareTime = (left, right) => {
  const leftTime = Date.parse(left?.time ?? '');
  const rightTime = Date.parse(right?.time ?? '');
  const safeLeft = Number.isNaN(leftTime) ? Number.MAX_SAFE_INTEGER : leftTime;
  const safeRight = Number.isNaN(rightTime) ? Number.MAX_SAFE_INTEGER : rightTime;
  return safeLeft - safeRight;
};

export const normalizeBetKind = (betKind) => (
  betKind === BET_KIND.LIVE ? BET_KIND.LIVE : BET_KIND.PRE_MATCH
);

export const getBetKindLabel = (betKind) => (
  normalizeBetKind(betKind) === BET_KIND.LIVE ? 'Live' : 'Pre-match'
);

export const isLivePhase = (phase) => (
  typeof phase === 'string' && phase !== 'PRE_MATCH' && phase !== 'FULL_TIME'
);

export const isLiveEvent = (event) => event?.liveEnabled !== false && isLivePhase(event?.live?.phase);

export const getLiveSequence = (event) => (
  typeof event?.live?.sequence === 'number' ? event.live.sequence : null
);

export const isFinishedLiveEvent = (event) => event?.live?.phase === 'FULL_TIME';

export const isCountdownMarketType = (marketType) => COUNTDOWN_LIVE_MARKET_TYPES.has(marketType);

/** Scheduled kickoff falls back to `event.time` so the countdown window works even before any `live` snapshot exists. */
export const getScheduledKickoffTime = (event) => {
  const rawKickoff = event?.live?.kickoffAt ?? event?.time;
  const parsedKickoff = Date.parse(rawKickoff ?? '');
  return Number.isNaN(parsedKickoff) ? null : parsedKickoff;
};

/**
 * True from T-10 (inclusive) up until the server authoritatively marks the event
 * as live (`isLiveEvent`) or resulted/finished. This purely schedules *where* an
 * event is displayed; it must never be used to gate bet placement, which relies
 * on authoritative market/event fields (see `isLiveMarketSelectable`).
 */
export const isInCountdownWindow = (event, now = Date.now()) => {
  if (event?.liveEnabled === false || isLiveEvent(event) || isFinishedLiveEvent(event) || event?.status === 'RESULTED') {
    return false;
  }

  const kickoffTime = getScheduledKickoffTime(event);
  if (kickoffTime === null) {
    return false;
  }

  return now >= kickoffTime - COUNTDOWN_WINDOW_MS;
};

export const sortEvents = (events) => [...(Array.isArray(events) ? events : [])].sort((left, right) => {
  const leftLive = isLiveEvent(left);
  const rightLive = isLiveEvent(right);

  if (leftLive !== rightLive) {
    return leftLive ? -1 : 1;
  }

  const timeDifference = compareTime(left, right);
  if (timeDifference !== 0) {
    return timeDifference;
  }

  return normalizeText(left?.eventId).localeCompare(normalizeText(right?.eventId));
});

export const shouldReplaceEvent = (currentEvent, nextEvent) => {
  if (!currentEvent) {
    return true;
  }

  const currentSequence = getLiveSequence(currentEvent);
  const nextSequence = getLiveSequence(nextEvent);

  if (nextSequence !== null) {
    if (currentSequence === null) {
      return true;
    }

    return nextSequence > currentSequence;
  }

  if (currentSequence !== null) {
    return false;
  }

  return true;
};

/**
 * True for the exact premature race signature `applyLiveEventUpdate`'s
 * result-before-live recovery repairs server-side: RESULTED status paired
 * with OFFLINE visibility. Used only to keep an equal-sequence
 * authoritative replacement one-directional (see
 * `shouldReplaceEventFromAuthoritativeSource`), never to gate anything
 * else.
 */
const isPrematureRaceState = (event) => (
  event?.status === 'RESULTED' && event?.visibility === 'OFFLINE'
);

/**
 * Authoritative-source counterpart of `shouldReplaceEvent`, used only for
 * merging a fresh REST snapshot (a direct, fully-consistent read of the
 * server's current projection -- see `listPublicEvents`). Server-side
 * recovery (e.g. reversing a premature RESULTED/OFFLINE state once a race
 * is reconciled -- see `applyLiveEventUpdate`) can settle non-sequence
 * metadata (`status`, `visibility`) *after* the SSE broadcast for that same
 * live sequence has already reached the client (the per-pod SSE broadcaster
 * and the durable projection writer are independent listeners with no
 * ordering guarantee between them). `shouldReplaceEvent`'s strict `>` would
 * then permanently ignore every later authoritative REST read at that same
 * sequence, leaving the client stuck on the stale snapshot until the live
 * sequence itself advances. Accepting an *equal* sequence here is safe for
 * a strictly newer sequence, and for an equal one only as a one-directional
 * repair: two concurrent REST requests can resolve out of issue order (a
 * slower, earlier-issued request reflecting an older, pre-recovery read can
 * arrive *after* a faster one -- or after SSE -- already settled a healthy
 * state at the same sequence), so an equal-sequence read is only accepted
 * when it does not regress a healthy cached snapshot back into the
 * premature RESULTED/OFFLINE race signature. The legitimate FULL_TIME
 * terminal state (e.g. a retained finished event, including an
 * acceptance-scoped OFFLINE view of an already-retired one) is always
 * authoritative regardless of direction.
 */
export const shouldReplaceEventFromAuthoritativeSource = (currentEvent, nextEvent) => {
  if (!currentEvent) {
    return true;
  }

  const currentSequence = getLiveSequence(currentEvent);
  const nextSequence = getLiveSequence(nextEvent);

  if (nextSequence !== null) {
    if (currentSequence === null) {
      return true;
    }

    if (nextSequence !== currentSequence) {
      return nextSequence > currentSequence;
    }

    if (isFinishedLiveEvent(nextEvent)) {
      return true;
    }

    return !(isPrematureRaceState(nextEvent) && !isPrematureRaceState(currentEvent));
  }

  if (currentSequence !== null) {
    return false;
  }

  return true;
};

const getIncidentHistory = (event) => (
  Array.isArray(event?.live?.incidentHistory) ? event.live.incidentHistory : []
);

const getPreferredTerminalHistorySource = (currentEvent, nextEvent) => {
  const currentComplete = currentEvent?.live?.incidentHistoryComplete === true;
  const nextComplete = nextEvent?.live?.incidentHistoryComplete === true;

  if (currentComplete !== nextComplete) {
    return nextComplete ? nextEvent : currentEvent;
  }

  return getIncidentHistory(currentEvent).length > getIncidentHistory(nextEvent).length
    ? currentEvent
    : nextEvent;
};

const mergeEqualSequenceTerminalHistory = (currentEvent, nextEvent) => {
  if (
    !currentEvent
    || !nextEvent
    || getLiveSequence(currentEvent) !== getLiveSequence(nextEvent)
    || !isFinishedLiveEvent(currentEvent)
    || !isFinishedLiveEvent(nextEvent)
  ) {
    return nextEvent;
  }

  const historySource = getPreferredTerminalHistorySource(currentEvent, nextEvent);
  if (historySource === nextEvent) {
    return nextEvent;
  }

  return {
    ...nextEvent,
    live: {
      ...nextEvent.live,
      incidentHistory: getIncidentHistory(historySource),
      incidentHistoryComplete: historySource.live?.incidentHistoryComplete === true,
    },
  };
};

/**
 * Tennis publishes no market list while points are played between betting windows. Keep the
 * previous window's markets on screen, suspended, so the card does not empty every interval.
 * Display only: selection already requires an OPEN market and OPEN event betting.
 * Only consecutive (or identical) sequences carry markets, so a missed update never revives an
 * older window; after a gap the card shows the market guide until the next window opens.
 */
const retainPausedTennisMarkets = (currentEvent, nextEvent) => {
  const live = nextEvent?.live;
  const previous = currentEvent?.live?.currentMarkets;
  const currentSequence = getLiveSequence(currentEvent);
  const nextSequence = getLiveSequence(nextEvent);
  if (
    currentSequence === null
    || nextSequence === null
    || (nextSequence !== currentSequence && nextSequence !== currentSequence + 1)
    || nextEvent?.sport !== 'TENNIS'
    || live?.phase !== 'TENNIS_PLAY'
    || live?.bettingStatus !== 'SUSPENDED'
    || (Array.isArray(live.currentMarkets) && live.currentMarkets.length > 0)
    || !Array.isArray(previous)
    || previous.length === 0
  ) {
    return nextEvent;
  }

  return {
    ...nextEvent,
    live: {
      ...live,
      currentMarkets: previous.map((market) => ({ ...market, status: LIVE_MARKET_STATUS.SUSPENDED })),
    },
  };
};

export const applyLiveSnapshotUpdate = (currentEvents, nextEvent) => {
  const existingEvents = Array.isArray(currentEvents) ? currentEvents : [];
  const eventId = normalizeText(nextEvent?.eventId);

  if (!eventId) {
    return {
      changed: false,
      hasGap: false,
      events: sortEvents(existingEvents),
    };
  }

  const currentIndex = existingEvents.findIndex((candidate) => candidate?.eventId === eventId);
  const currentEvent = currentIndex >= 0 ? existingEvents[currentIndex] : null;
  const currentSequence = getLiveSequence(currentEvent);
  const nextSequence = getLiveSequence(nextEvent);

  const hasGap = (
    currentSequence !== null
    && nextSequence !== null
    && nextSequence > currentSequence + 1
  );

  if (!shouldReplaceEvent(currentEvent, nextEvent)) {
    return {
      changed: false,
      hasGap,
      events: sortEvents(existingEvents),
    };
  }

  const nextEvents = [...existingEvents];
  if (currentIndex >= 0) {
    nextEvents[currentIndex] = retainPausedTennisMarkets(currentEvent, nextEvent);
  } else {
    nextEvents.push(nextEvent);
  }

  return {
    changed: true,
    hasGap,
    events: sortEvents(nextEvents),
  };
};

export const mergeAuthoritativeEventList = (currentEvents, nextEvents) => {
  const currentById = new Map((Array.isArray(currentEvents) ? currentEvents : [])
    .filter((event) => normalizeText(event?.eventId))
    .map((event) => [event.eventId, event]));

  const merged = (Array.isArray(nextEvents) ? nextEvents : [])
    .filter((event) => normalizeText(event?.eventId))
    .map((event) => {
      const currentEvent = currentById.get(event.eventId);
      if (!shouldReplaceEventFromAuthoritativeSource(currentEvent, event)) {
        return currentEvent;
      }

      return retainPausedTennisMarkets(currentEvent, mergeEqualSequenceTerminalHistory(currentEvent, event));
    })
    .filter(Boolean);

  return sortEvents(merged);
};

export const getPreMatchSelectionKey = ({ eventId, productId, oddsId }) => {
  if (!normalizeText(eventId) || !normalizeText(productId) || !normalizeText(oddsId)) {
    return null;
  }

  return `${BET_KIND.PRE_MATCH}:${eventId}:${productId}:${oddsId}`;
};

export const getCustomMarketSelectionKey = ({ eventId, marketId, outcomeKey }) => {
  if (!normalizeText(eventId) || !normalizeText(marketId) || !normalizeText(outcomeKey)) {
    return null;
  }

  return `${BET_KIND.PRE_MATCH}:custom:${eventId}:${marketId}:${outcomeKey}`;
};

export const getLiveSelectionKey = ({ eventId, marketId, marketVersion, selectionId }) => {
  if (
    !normalizeText(eventId)
    || !normalizeText(marketId)
    || typeof marketVersion !== 'number'
    || !normalizeText(selectionId)
  ) {
    return null;
  }

  return `${BET_KIND.LIVE}:${eventId}:${marketId}:${marketVersion}:${selectionId}`;
};

export const getSelectionKeyFromSlipRow = (row, fallbackBetKind) => {
  const betKind = normalizeBetKind(row?.betKind ?? fallbackBetKind);

  if (betKind === BET_KIND.LIVE) {
    return getLiveSelectionKey({
      eventId: row?.eventId,
      marketId: row?.marketId,
      marketVersion: row?.marketVersion,
      selectionId: row?.selectionId,
    });
  }

  return getPreMatchSelectionKey({
    eventId: row?.eventId,
    productId: row?.productId,
    oddsId: row?.oddsId,
  });
};

export const selectionKeysForRow = (row, betKind) => {
  if (!row?.marketBet) return [getSelectionKeyFromSlipRow(row, betKind)].filter(Boolean);
  return (row.marketBet.selections ?? []).filter(selection => selection?.origin === 'TEMPLATE')
    .map(selection => getCustomMarketSelectionKey({
      eventId: row.eventId, marketId: selection.marketId, outcomeKey: selection.outcomeKey,
    })).filter(Boolean);
};

export const extractSelectionKeysFromBoards = boards => new Set(Object.values(boards ?? {})
  .flatMap(board => (board?.rows ?? []).flatMap(row => selectionKeysForRow(row, board.betKind))));

export const getPhaseLabel = (phase) => (
  EVENT_PHASE_LABELS[phase] ?? normalizeText(phase).replace(/_/g, ' ').toLowerCase()
);

export const formatMinute = (minute, addedTime) => {
  const safeMinute = Number.isFinite(minute) ? Math.max(0, Math.trunc(minute)) : 0;
  if (Number.isFinite(addedTime) && addedTime > 0) {
    return `${safeMinute}+${Math.trunc(addedTime)}'`;
  }

  return `${safeMinute}'`;
};

/** Formats the remaining milliseconds to kickoff as a clamped `mm:ss` string, never negative. */
export const formatCountdownDuration = (remainingMs) => {
  const safeRemainingMs = Number.isFinite(remainingMs) ? Math.max(0, remainingMs) : 0;
  const totalSeconds = Math.floor(safeRemainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
};

export const getMatchProgressValue = (liveState) => {
  if (!liveState) {
    return 0;
  }

  const minute = Number.isFinite(liveState.minute) ? liveState.minute : 0;
  const addedTime = Number.isFinite(liveState.addedTime) ? liveState.addedTime : 0;
  const totalMinutes = Math.min(100, Math.max(0, minute + addedTime));

  return Math.round((totalMinutes / 100) * 100);
};

const TENNIS_SET_OUTCOME = /(?:^|[:_])SETS_(2_0|2_1|1_2|0_2)$/;

/**
 * Names the winner of a correct-set-score outcome: SETS_1_2 reads "<away> 2–1". Accepts the
 * outcome key or any stored identifier ending in it (selection, odds or outcome id); returns ''
 * for anything else so callers keep their own label.
 */
export const formatTennisSetScore = (value, home, away) => {
  const match = TENNIS_SET_OUTCOME.exec(normalizeText(value));
  if (!match) {
    return '';
  }

  const [homeSets, awaySets] = match[1].split('_').map(Number);
  const winner = homeSets > awaySets
    ? normalizeText(home) || 'First player'
    : normalizeText(away) || 'Second player';
  return `${winner} ${Math.max(homeSets, awaySets)}–${Math.min(homeSets, awaySets)}`;
};

export const getSideLabel = (side, event) => {
  if (side === 'HOME') {
    return normalizeText(event?.home) || 'Home';
  }
  if (side === 'AWAY') {
    return normalizeText(event?.away) || 'Away';
  }
  if (side === 'DRAW') {
    return 'Draw';
  }
  if (side === 'NONE') {
    return 'None';
  }
  // TeamSide.YES/NO back the first-minute-goal countdown market's selections.
  if (side === 'YES') {
    return 'Yes';
  }
  if (side === 'NO') {
    return 'No';
  }
  return '';
};

export const formatIncident = (incident, event) => {
  const type = incident?.type;
  if (event?.sport === 'TENNIS') {
    const winner = getSideLabel(incident?.winner, event);
    switch (type) {
      case 'TENNIS_MATCH_STARTED': return 'First serve';
      case 'TENNIS_SET_STARTED': return `Set ${incident.set} begins`;
      case 'TENNIS_TIEBREAK_STARTED': return `Set ${incident.set}: tiebreak`;
      case 'TENNIS_GAME_STARTED': return `Set ${incident.set}, game ${incident.game} begins`;
      case 'TENNIS_DEUCE_REACHED': return `Deuce in game ${incident.game}, set ${incident.set}`;
      case 'TENNIS_POINT_WON':
        if (incident.ending?.kind === 'RALLY_OUT') return `${getSideLabel(incident.ending.hitter, event)} hits out. Point to ${winner}.`;
        return `${winner} wins the point${incident.ending?.kind === 'DOUBLE_FAULT' ? ' on a double fault' : ''}`;
      case 'TENNIS_GAME_WON': return `${winner} wins game ${incident.game} of set ${incident.set}`;
      case 'TENNIS_SET_WON': return `${winner} wins set ${incident.set}`;
      case 'TENNIS_MATCH_WON': return `${winner} wins the match`;
      default: return null;
    }
  }
  if (!INCIDENT_LABELS[type]) {
    return null;
  }

  if (type === 'ADDED_TIME_ANNOUNCED') {
    const addedTime = Number.isFinite(incident?.addedTime) ? incident.addedTime : null;
    return addedTime === null ? 'Added time announced' : `Added time +${addedTime}`;
  }

  const sideLabel = getSideLabel(incident?.side, event);
  const minute = formatMinute(incident?.minute, incident?.addedTime);
  const label = INCIDENT_LABELS[type];

  return sideLabel ? `${minute} ${sideLabel} ${label.toLowerCase()}` : `${minute} ${label}`;
};

const formatFinishedIncident = (incident, event) => {
  const structuralLabel = FINISHED_STRUCTURAL_INCIDENT_LABELS[incident?.type];
  if (structuralLabel) {
    return structuralLabel;
  }

  if (incident?.type === 'FIRST_MINUTE_ELAPSED') {
    return null;
  }

  return formatIncident(incident, event);
};

export const buildFinishedMatchTimeline = (incidentHistory, event) => {
  const sourceIncidents = Array.isArray(incidentHistory) ? incidentHistory : [];
  const displayedPenaltyOutcomeIds = new Set(sourceIncidents
    .filter((incident) => (
      incident?.type === 'PENALTY_SCORED'
      && normalizeText(incident?.id)
      && formatFinishedIncident(incident, event)
    ))
    .map((incident) => normalizeText(incident.id)));

  const timeline = sourceIncidents
    .filter((incident) => !(
      incident?.type === 'GOAL'
      && displayedPenaltyOutcomeIds.has(normalizeText(incident?.relatedIncidentId))
    ))
    .map((incident, index) => {
      const label = formatFinishedIncident(incident, event);
      if (!label) {
        return null;
      }

      return {
        id: normalizeText(incident?.id) || `${incident?.type ?? 'incident'}-${index}`,
        label,
        type: incident.type,
      };
    })
    .filter(Boolean);

  return {
    keyMoments: timeline.filter((entry) => FINISHED_KEY_MOMENT_TYPES.has(entry.type)),
    timeline,
  };
};

export const formatDeclineReason = (reason, reasonCodes) => {
  if (reason === 'RISK_POLICY' && Array.isArray(reasonCodes)) {
    const names = reasonCodes.filter(code => typeof code === 'string' && code.startsWith('RISK_'))
      .map(code => riskRuleNames[code.slice(5)]).filter(Boolean);
    if (names.length) return [...new Set(names)].join(', ');
  }
  return DECLINE_REASON_LABELS[reason] ?? normalizeText(reason).replace(/_/g, ' ').toLowerCase();
};

export const formatLiveMarketType = (marketType) => (
  LIVE_MARKET_LABELS[marketType] ?? normalizeText(marketType).replace(/_/g, ' ').toLowerCase()
);

// "Next out" on a frozen pick does not say whether the player hits out or wins the point.
export const formatRowMarketName = ({ marketType, productName }) => (
  marketType === 'TENNIS_NEXT_OUT' ? formatLiveMarketType(marketType) : productName || formatLiveMarketType(marketType)
);

export const formatMarketStatus = (status) => (
  status === LIVE_MARKET_STATUS.OPEN ? 'Open' : normalizeText(status).replace(/_/g, ' ').toLowerCase()
);

/**
 * Terminal live-market statuses (`SETTLED`/`CLOSED`) mean the market is done and no longer worth
 * rendering as a card at all -- unlike `SUSPENDED` or a stale/expired quote, which are still
 * meaningful state for an otherwise-live event and stay visible (disabled, with an explanatory
 * label). Comparison is defensively case-insensitive/trimmed since the field ultimately comes over
 * the wire and older/unexpected casing should still be treated as terminal rather than leaking a
 * dead card into the UI.
 */
const TERMINAL_LIVE_MARKET_STATUSES = new Set([
  LIVE_MARKET_STATUS.SETTLED,
  LIVE_MARKET_STATUS.CLOSED,
]);

export const isTerminalMarketStatus = (status) => (
  TERMINAL_LIVE_MARKET_STATUSES.has(normalizeText(status).toUpperCase())
);

export const isMarketStale = (market, now = Date.now()) => {
  const expiresAt = normalizeText(market?.quoteValidUntil);
  if (!expiresAt) {
    return true;
  }

  const expirationTime = Date.parse(expiresAt);
  if (Number.isNaN(expirationTime)) {
    return true;
  }

  return expirationTime <= now;
};

/**
 * Authoritative selectability for both in-play live markets and the two
 * countdown-only live-slip markets. The countdown markets reuse the exact
 * same gating fields (`bettingStatus`, `market.status`, `quoteValidUntil`) as
 * any other live market; only their eligibility window differs (T-10 through
 * kickoff instead of in-play). This means the server's `status`/`quoteValidUntil`
 * transition at kickoff is what closes them out, never the client clock alone.
 */
export const isLiveMarketSelectable = (event, market, now = Date.now()) => {
  const isCountdownEligible = isCountdownMarketType(market?.marketType) && isInCountdownWindow(event, now);

  return (
    (isLiveEvent(event) || isCountdownEligible)
    && event?.live?.bettingStatus === 'OPEN'
    && market?.status === LIVE_MARKET_STATUS.OPEN
    && !isMarketStale(market, now)
  );
};

/**
 * Resolves a selection's display label. `ILiveMarketSelection.side` (a
 * `TeamSide`, including the `YES`/`NO` values backing the first-minute-goal
 * countdown market) is the authoritative, required field and is checked
 * first via the shared `getSideLabel` helper used by every other market. An
 * optional server-supplied `label` takes precedence if present, and a
 * `selectionId`-based yes/no fallback covers the unlikely case where `side`
 * is missing or unrecognized.
 */
export const getMarketSelectionLabel = (market, selection, event) => {
  if (market?.marketType === 'TENNIS_CORRECT_SET_SCORE') {
    const named = formatTennisSetScore(selection?.selectionId, event?.home, event?.away);
    if (named) {
      return named;
    }
  }

  const explicitLabel = normalizeText(selection?.label);
  if (explicitLabel) {
    return explicitLabel;
  }

  const sideLabel = getSideLabel(selection?.side, event);
  if (sideLabel) {
    return sideLabel;
  }

  if (market?.marketType === COUNTDOWN_LIVE_MARKET_TYPE.FIRST_MINUTE_GOAL) {
    const normalizedSelectionId = normalizeText(selection?.selectionId).toLowerCase();
    if (YES_NO_SELECTION_LABELS[normalizedSelectionId]) {
      return YES_NO_SELECTION_LABELS[normalizedSelectionId];
    }
  }

  return '';
};

export const buildLiveMarketButtonLabel = (event, market, selection) => {
  const marketLabel = formatLiveMarketType(market?.marketType);
  const selectionLabel = getMarketSelectionLabel(market, selection, event) || 'Selection';
  return `Select ${marketLabel}: ${selectionLabel} at ${selection?.odds}`;
};

export const formatSettlementReason = (settlementReason) => (
  SETTLEMENT_REASON_LABELS[settlementReason]
  ?? normalizeText(settlementReason).replace(/_/g, ' ').toLowerCase()
);

/** Known live market-type tokens a raw stored identifier's segments might contain. */
const KNOWN_MARKET_TYPE_TOKENS = new Set(Object.keys(LIVE_MARKET_LABELS));
/** Known side/selection tokens (`TeamSide`, plus the yes/no countdown values) a raw stored identifier's segments might contain. */
const KNOWN_SIDE_TOKENS = new Set(['HOME', 'AWAY', 'DRAW', 'NONE', 'YES', 'NO']);

/**
 * Detects a raw internal live-selection identifier (e.g. `eventId:NEXT_CORNER:version:HOME`)
 * that leaked into a stored display field (`oddsName`/`winningSelection`) instead of an
 * already human-readable label. Deliberately conservative: requires a colon-delimited value
 * with at least 3 segments where at least one segment matches a known market type or side/
 * selection token, so ordinary readable labels (which never contain colons) are never misread.
 */
const looksLikeRawLiveSelectionLabel = (value) => {
  const text = normalizeText(value);
  if (!text || !text.includes(':')) {
    return false;
  }

  const segments = text.split(':').map((segment) => segment.trim()).filter(Boolean);
  if (segments.length < 3) {
    return false;
  }

  return segments.some((segment) => (
    KNOWN_MARKET_TYPE_TOKENS.has(segment.toUpperCase()) || KNOWN_SIDE_TOKENS.has(segment.toUpperCase())
  ));
};

/** Best-effort `{ home, away }` reconstruction from an event name of the `"Home - Away"` shape built by the server (see `EventTemplate`/`LiveEventReadModel`). */
const buildPseudoEventFromName = (eventName) => {
  const text = normalizeText(eventName);
  const separatorIndex = text.indexOf(' - ');
  if (separatorIndex === -1) {
    return undefined;
  }

  return {
    home: text.slice(0, separatorIndex).trim(),
    away: text.slice(separatorIndex + 3).trim(),
  };
};

/** Splits a raw stored identifier into its uppercased, non-empty colon-delimited segments, for
 * the defensive fallback parsers below. */
const splitRawIdentifierSegments = (value) => (
  normalizeText(value).split(':').map((segment) => segment.trim().toUpperCase()).filter(Boolean)
);

/** Defensively extracts a known market-type token embedded anywhere in a raw stored identifier,
 * used only when the row itself has no `marketType`. */
const extractMarketTypeFromRawIdentifier = (value) => (
  splitRawIdentifierSegments(value).find((segment) => KNOWN_MARKET_TYPE_TOKENS.has(segment)) ?? ''
);

/** Defensively extracts a known side/selection token embedded in a raw stored identifier. The
 * side is conventionally the trailing segment (e.g. `eventId:NEXT_CORNER:version:HOME`), so the
 * segments are scanned from the end, but the whole value is scanned to stay tolerant of other
 * historical shapes. Used only when the relevant structured side field is missing. */
const extractSideFromRawIdentifier = (value) => {
  const segments = splitRawIdentifierSegments(value);
  for (let index = segments.length - 1; index >= 0; index--) {
    if (KNOWN_SIDE_TOKENS.has(segments[index])) {
      return segments[index];
    }
  }
  return '';
};

const extractSecondHalfScoreLabel = (value) => {
  const segments = splitRawIdentifierSegments(value);
  const outcome = segments[segments.length - 1] ?? '';
  if (outcome === 'OTHER') {
    return 'Other';
  }
  const match = /^SCORE_(\d+)_(\d+)$/.exec(outcome);
  return match ? `${Number(match[1])} - ${Number(match[2])}` : '';
};

/**
 * Defensive display formatter for a stored slip-row selection label (`row.oddsName` or
 * `row.winningSelection`). Historical/legacy data can contain a raw internal live-selection
 * identifier instead of a human-readable label; when `value` looks like one of these
 * (`looksLikeRawLiveSelectionLabel`), this rebuilds a proper label the same way the live market
 * UI does (`formatLiveMarketType` + `getSideLabel`), using `row.eventName`'s home/away split when
 * the row itself has no richer event reference. Already-readable labels, and anything that
 * cannot be confidently reinterpreted, are returned completely unchanged for backward
 * compatibility with historical records.
 *
 * `perspective` controls *which side* the label describes, because a slip row's own selected
 * side (`row.side`) and the side that actually won (`row.winningSide`) are not the same field
 * and must never be conflated:
 *  - `'selected'` (default) is for `row.oddsName` -- the bettor's own pick -- and uses
 *    `row.side` (falling back to a yes/no `row.selectionId` for countdown markets).
 *  - `'winning'` is for `row.winningSelection` -- who actually won -- and uses only
 *    `row.winningSide`, **never** `row.side` (a LOSS row's winner is, by definition, the other
 *    side from what the bettor picked).
 * In either case, when the relevant structured field is missing, this falls back to defensively
 * parsing the raw identifier itself for an embedded market-type/side token before giving up.
 */
export const formatLegacyLiveSelectionLabel = (value, row, perspective = 'selected') => {
  if (row?.sport === 'TENNIS') {
    const prefix = `${row.marketId}:${row.marketVersion}:`;
    const outcome = typeof value === 'string' && value.startsWith(prefix) ? value.slice(prefix.length) : value;
    const players = buildPseudoEventFromName(row.eventName);
    const home = row.home || players?.home;
    const away = row.away || players?.away;
    if (outcome === 'HOME' || outcome === 'AWAY') return outcome === 'HOME' ? home || 'First player' : away || 'Second player';
    if (outcome === 'YES' || outcome === 'NO') return outcome === 'YES' ? 'Yes' : 'No';
    // Stored set-score names predate named labels ("1–2"); the row's own ids carry the outcome.
    const sets = formatTennisSetScore(outcome, home, away) || (perspective === 'selected'
      ? formatTennisSetScore(row.selectionId, home, away) || formatTennisSetScore(row.oddsId, home, away)
      : '');
    return sets || value;
  }
  if (!looksLikeRawLiveSelectionLabel(value)) {
    return value;
  }

  const marketType = normalizeText(row?.marketType) || extractMarketTypeFromRawIdentifier(value);
  const selectionId = normalizeText(row?.selectionId).toLowerCase();
  const pseudoEvent = buildPseudoEventFromName(row?.eventName);
  const marketLabel = marketType ? formatLiveMarketType(marketType) : '';

  if (marketType === 'SECOND_HALF_SCORE') {
    const scoreLabel = extractSecondHalfScoreLabel(value);
    if (scoreLabel) {
      return `${marketLabel}: ${scoreLabel}`;
    }
  }

  let side = perspective === 'winning'
    ? normalizeText(row?.winningSide).toUpperCase()
    : normalizeText(row?.side).toUpperCase();

  if (!side && perspective === 'selected' && (selectionId === 'yes' || selectionId === 'no')) {
    side = selectionId.toUpperCase();
  }

  if (!side) {
    side = extractSideFromRawIdentifier(value);
  }

  const selectionLabel = side ? getSideLabel(side, pseudoEvent) : '';
  if (marketLabel && selectionLabel) {
    return `${marketLabel}: ${selectionLabel}`;
  }

  return selectionLabel || marketLabel || value;
};

export const formatRowOutcome = (row, parentStatus) => {
  if (parentStatus === BET_STATUS.CASH_BACK) {
    return 'Exposure closed by cash back';
  }

  if (row?.status === SLIP_ROW_STATUS.NOT_SETTLED) {
    return 'Pending result';
  }

  if (row?.status === SLIP_ROW_STATUS.VOID && row?.settlementReason) {
    return `Void · ${formatSettlementReason(row.settlementReason)}`;
  }

  if ((row?.status === SLIP_ROW_STATUS.WIN || row?.status === SLIP_ROW_STATUS.LOSS) && normalizeText(row?.winningSelection)) {
    const winningSelectionLabel = formatLegacyLiveSelectionLabel(row.winningSelection, row, 'winning');
    return `${row.status === SLIP_ROW_STATUS.WIN ? 'Won' : 'Lost'} · Winner: ${winningSelectionLabel}`;
  }

  if (row?.status === SLIP_ROW_STATUS.WIN) {
    return 'Won';
  }

  if (row?.status === SLIP_ROW_STATUS.LOSS) {
    return 'Lost';
  }

  if (row?.status === SLIP_ROW_STATUS.VOID) {
    return 'Void';
  }

  return normalizeText(row?.status).replace(/_/g, ' ').toLowerCase();
};

export const getMarketAvailabilityLabel = (event, market, now = Date.now()) => {
  const isCountdownMarket = isCountdownMarketType(market?.marketType);
  const isCountdownActive = isCountdownMarket && isInCountdownWindow(event, now);

  if (!isLiveEvent(event) && !isCountdownActive) {
    return isCountdownMarket ? 'Opens during the kickoff countdown' : 'Live markets open in-play only';
  }

  if (event?.live?.bettingStatus !== 'OPEN') {
    return event?.sport === 'TENNIS' && event.live?.bettingStatus === 'SUSPENDED' ? 'Temporarily suspended' : 'Event betting unavailable';
  }

  if (market?.status === LIVE_MARKET_STATUS.SUSPENDED) {
    return 'Temporarily suspended';
  }

  if (market?.status === LIVE_MARKET_STATUS.CLOSED) {
    return 'Closed';
  }

  if (market?.status === LIVE_MARKET_STATUS.SETTLED) {
    return 'Settled';
  }

  if (isMarketStale(market)) {
    return 'Quote expired';
  }

  // Only the exact OPEN status (the same status `isLiveMarketSelectable` requires) is genuinely
  // open; anything else at this point is neither SUSPENDED, CLOSED, SETTLED, nor stale -- an
  // actually unknown/unexpected status -- and must never be mislabeled as "Open" while
  // `isLiveMarketSelectable` correctly disables it.
  if (market?.status !== LIVE_MARKET_STATUS.OPEN) {
    return 'Temporarily unavailable';
  }

  return 'Open';
};
