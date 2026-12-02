import {
  BettingStatus, ITennisLiveUpdateEvent, LiveMarketStatus, marketDomainTime, marketKey, marketOdds, marketRevision, readEventSport, SportLiveUpdateEvent,
  marketText, parseTennisMarketTarget, TeamSide, TennisIncident, TennisLiveMarket, TennisLiveMarketType, TennisScore,
  tennisLiveMarketId, tennisOutcomeKey,
} from "@betstan/common";

type Fields = Record<string, unknown>;
function record(v: unknown): Fields {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Missing tennis projection fields");
  return v as Fields;
}
function natural(v: unknown, min = 0, max = 300): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) throw new Error("Invalid tennis score or ordinal");
  return v;
}
function player(v: unknown) {
  if (v !== "HOME" && v !== "AWAY") throw new Error("Invalid tennis player");
  return v;
}
function games(s: Fields) { return { homeGames: natural(s.homeGames, 0, 7), awayGames: natural(s.awayGames, 0, 7) }; }
function points(s: Fields) { return { homePoints: natural(s.homePoints, 0, Number.MAX_SAFE_INTEGER), awayPoints: natural(s.awayPoints, 0, Number.MAX_SAFE_INTEGER) }; }
function score(value: unknown): TennisScore {
  const s = record(value);
  if (!Array.isArray(s.sets) || s.sets.length > 3 || typeof s.tiebreak !== "boolean") throw new Error("Invalid tennis scoreboard");
  return { ...games(s), ...points(s), server: player(s.server), tiebreak: s.tiebreak,
    sets: s.sets.map(value => {
      const set = record(value);
      return { ...games(set), ...(set.tiebreak ? { tiebreak: points(record(set.tiebreak)) } : {}) };
    }) };
}
function incident(eventId: string, sequence: number, value: unknown): TennisIncident {
  const i = record(value);
  const id = marketText(i.id, "Tennis incident id", 110);
  const parts = id.split(":");
  if (parts.length !== 3 || parts[0] !== eventId || parts.slice(1).some(n => !/^(0|[1-9]\d*)$/.test(n) || !Number.isSafeInteger(Number(n)))
    || Number(parts[1]) > sequence) throw new Error("Conflicting tennis incident identity");
  const occurredAt = marketDomainTime(i.occurredAt, "Incident time");
  const base = { id, occurredAt };
  const set = () => natural(i.set, 1, 3), game = () => natural(i.game, 1, 13);
  switch (i.type) {
    case "TENNIS_MATCH_STARTED": return { ...base, type: i.type };
    case "TENNIS_MATCH_WON": return { ...base, type: i.type, winner: player(i.winner) };
    case "TENNIS_SET_STARTED": return { ...base, type: i.type, set: set() };
    case "TENNIS_SET_WON": return { ...base, type: i.type, set: set(), winner: player(i.winner) };
    case "TENNIS_GAME_STARTED": case "TENNIS_TIEBREAK_STARTED": case "TENNIS_DEUCE_REACHED": return { ...base, type: i.type, set: set(), game: game() };
    case "TENNIS_GAME_WON": return { ...base, type: i.type, set: set(), game: game(), winner: player(i.winner) };
    case "TENNIS_POINT_WON": {
      const ending = record(i.ending);
      if (ending.kind !== "RALLY_OUT" && ending.kind !== "DOUBLE_FAULT" && ending.kind !== "WINNER") throw new Error("Missing point ending");
      return { ...base, type: i.type, set: set(), game: game(), point: natural(i.point, 1), server: player(i.server), winner: player(i.winner),
        ending: ending.kind === "RALLY_OUT" ? { kind: ending.kind, hitter: player(ending.hitter) } : { kind: ending.kind } };
    }
    default: throw new Error("Unknown tennis incident");
  }
}
function market(eventId: string, value: unknown): TennisLiveMarket {
  const m = record(value);
  const type = Object.values(TennisLiveMarketType).find(t => t === m.marketType);
  const status = Object.values(LiveMarketStatus).find(t => t === m.status);
  if (!type || !status || !Array.isArray(m.selections) || m.selections.length > 4) throw new Error("Invalid tennis market");
  const target = parseTennisMarketTarget(type, m.target);
  const marketId = tennisLiveMarketId(eventId, type, target), marketVersion = marketRevision(m.marketVersion);
  if (m.marketId !== marketId) throw new Error("Tennis market occurrence mismatch");
  const prefix = `${marketId}:${marketVersion}:`;
  const selections = m.selections.map(value => {
    const s = record(value);
    if (typeof s.selectionId !== "string" || !s.selectionId.startsWith(prefix)) throw new Error("Invalid tennis selection identity");
    const outcome = tennisOutcomeKey(type, s.selectionId.slice(prefix.length));
    const side = outcome.startsWith("SETS_") ? TeamSide.NONE : Object.values(TeamSide).find(side => side === outcome);
    if (!side || side !== s.side) throw new Error("Conflicting tennis selection side");
    return { selectionId: s.selectionId, side, odds: marketOdds(s.odds), label: marketText(s.label, "Selection label", 120) };
  });
  if (new Set(selections.map(s => s.selectionId)).size !== selections.length) throw new Error("Duplicate tennis selection");
  return { marketId, marketVersion, marketType: type, quoteVersion: marketRevision(m.quoteVersion), selections, status, target,
    targetLabel: marketText(m.targetLabel, "Tennis target", 120), quoteValidUntil: marketDomainTime(m.quoteValidUntil, "Tennis quote deadline") };
}

export function tennisPublicLive(eventId: string, value: unknown, limit: number) {
  const s = record(value);
  if (s.phase !== "TENNIS_PLAY" && s.phase !== "PRE_MATCH" && s.phase !== "FULL_TIME") throw new Error("Invalid tennis phase");
  const phase: ITennisLiveUpdateEvent["data"]["phase"] = s.phase;
  const bettingStatus = Object.values(BettingStatus).find(v => v === s.bettingStatus);
  if (!bettingStatus || !Array.isArray(s.incidentHistory) || !Array.isArray(s.currentMarkets) || s.currentMarkets.length > 8) throw new Error("Incomplete tennis projection");
  const sequence = natural(s.sequence, 0, Number.MAX_SAFE_INTEGER);
  return { phase, sequence, tennisScore: score(s.tennisScore), bettingStatus,
    incidentHistory: s.incidentHistory.slice(-limit).map(i => incident(eventId, sequence, i)), currentMarkets: s.currentMarkets.map(m => market(eventId, m)) };
}

export function validateLiveSport(event: SportLiveUpdateEvent) {
  const data = event.data;
  readEventSport(data.sport);
  if (data.sport !== "TENNIS") {
    if ("tennisScore" in data || String(data.phase) === "TENNIS_PLAY") throw new Error("Missing tennis sport discriminator");
    return;
  }
  if (event.sender !== "gamemaster_live_event_update") throw new Error("Invalid tennis live publisher");
  marketKey(data.eventId, "Event id");
  marketDomainTime(data.kickoffAt, "Match start");
  marketDomainTime(data.occurredAt, "Update time");
  if (marketText(data.home, "First player", 80).toLowerCase() === marketText(data.away, "Second player", 80).toLowerCase()) {
    throw new Error("Tennis players must be distinct");
  }
  if (!Array.isArray(data.incidents) || data.incidents.some((i, index) => i.id !== `${data.eventId}:${data.sequence}:${index}` || i.occurredAt !== data.occurredAt)) {
    throw new Error("Tennis incidents do not belong to this update");
  }
}
