import {
  adjudicateTennisManualResult, BettingStatus, fixtureSport, ITennisLiveUpdateEvent, ITennisResultEvent, marketDomainTime, marketRevision,
  MarketValidationError, parseTennisFinalSets, parseTennisNewEvent, parseTennisResultEvent, SportNewEvent,
  tennisLiveMarketId, TennisLiveSettlement, TennisSetScore, LiveMarketStatus,
} from "@betstan/common";
import { TennisFinalLedger, TennisResultAuthority } from "../model/FinalScoreLedger";
import { TennisLiveLedger } from "../model/LiveSettlementLedger";
import { cashBackHash } from "./cashBackIdentity";
import { dueOutcome, IssuedTennisMarket, offeredTarget, verifyPlay } from "./tennisPlayEvidence";

function invalid(message: string): never { throw new MarketValidationError(message); }
const same = (left: unknown, right: unknown) => cashBackHash(left) === cashBackHash(right);

export async function registerTennisFixture(event: SportNewEvent) {
  if (fixtureSport(event.data) !== "TENNIS") return;
  if (event.sender !== "event_new_event" && event.sender !== "backoffice_new_event") invalid("Unknown tennis fixture publisher");
  const { id: eventId, home, away, time: kickoffAt, liveEnabled = true, tennisModel } = parseTennisNewEvent(event.data);
  const fixture = { sport: "TENNIS" as const, eventId, home, away, kickoffAt, liveEnabled };
  const fixtureHash = cashBackHash({ ...fixture, tennisModel });
  const result = await TennisFinalLedger.findOneAndUpdate({ eventId }, {
    $setOnInsert: { ...fixture, fixtureHash, openingServer: tennisModel.openingServer, revision: 0, sets: [] },
  }, { upsert: true, new: true }).lean();
  if (result?.sport !== "TENNIS" || result.fixtureHash !== fixtureHash) invalid("Conflicting tennis fixture");
}

async function updateAuthority(eventId: string, changes: (state: TennisResultAuthority) => Record<string, unknown> | null) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const state = await TennisFinalLedger.findOne({ eventId, sport: "TENNIS" }).lean();
    if (!state) invalid("Missing confirmed tennis fixture");
    const fields = changes(state);
    if (!fields) return state;
    const next = await TennisFinalLedger.findOneAndUpdate({ _id: state._id, revision: state.revision },
      { $set: fields, $inc: { revision: 1 } }, { new: true }).lean();
    if (next) return next;
  }
  return invalid("Tennis evidence changed concurrently; retry this delivery");
}

function compatibleSets(a: TennisSetScore[], b: TennisSetScore[]) {
  const length = Math.min(a.length, b.length);
  if (!same(a.slice(0, length), b.slice(0, length))) invalid("Tennis evidence changes a completed set");
}

function checkFinal(final: ITennisResultEvent["data"], state: TennisResultAuthority) {
  if (final.home !== state.home || final.away !== state.away || Date.parse(final.occurredAt) < Date.parse(state.kickoffAt)) invalid("Tennis result conflicts with the fixture");
  if (state.opening && (state.opening.winner !== final.result.openingGameWinner || state.opening.occurredAt > final.occurredAt)) {
    invalid("Tennis result conflicts with the confirmed opening game");
  }
  compatibleSets(final.result.sets, state.sets);
  if (state.sets.length > final.result.sets.length) invalid("Tennis final omits completed sets");
  if (final.terminal.mode === "RESULT_ONLY") {
    if (state.highestSequence !== undefined || (final.result.source === "SIMULATED" && final.occurredAt !== state.kickoffAt)) {
      invalid("Result-only tennis final cannot replace a live close");
    }
    return;
  }
  if (!state.liveEnabled || (state.highestSequence ?? 0) > final.terminal.closingSequence) invalid("Invalid tennis closing sequence");
  if (state.close && (state.close.sequence !== final.terminal.closingSequence || final.occurredAt !== state.close.occurredAt ||
    !same(final.result.sets, state.close.sets) || state.close.manual !== (final.result.source === "MANUAL"))) invalid("Tennis result conflicts with the live close");
}

export function payableTennisFinal(state: TennisResultAuthority) {
  const final = state.final;
  if (!final) return;
  if (final.terminal.mode === "LIVE") {
    if (!state.close || Object.keys(state.sequenceHashes ?? {}).length !== state.close.sequence + 1) return;
    if (final.result.source === "SIMULATED" && !state.opening) invalid("Simulated live final lacks confirmed first-game evidence");
  }
  if (final.result.source === "MANUAL") {
    const revision = state.close ? state.close.sequence - 1 : 0;
    const expected = adjudicateTennisManualResult({ sport: "TENNIS", eventId: state.eventId, requestId: final.result.requestId,
      expectedRevision: revision, receivedAt: final.occurredAt, sets: final.result.sets },
    { eventId: state.eventId, kickoffAt: state.kickoffAt, revision, mode: final.terminal.mode },
    state.close ? { score: state.close.prefix, openingGameWinner: state.opening?.winner ?? null } : null);
    if (!same(expected, final.result)) invalid("Manual final claims unproved tennis outcomes");
  }
  return final;
}

export async function recordTennisFinal(event: ITennisResultEvent) {
  const { data } = parseTennisResultEvent(event);
  if (Date.parse(data.occurredAt) > Date.now()) invalid("Tennis final is not due");
  return updateAuthority(data.eventId, state => {
    checkFinal(data, state);
    payableTennisFinal({ ...state, final: data });
    if (state.final && !same(state.final, data)) invalid("Conflicting immutable tennis result");
    return state.final ? null : { final: data };
  });
}

export async function recordTennisLive(event: ITennisLiveUpdateEvent) {
  const d = event.data;
  if (event.sender !== "gamemaster_live_event_update" || !Number.isSafeInteger(d.sequence) || d.sequence < 0 || d.sequence > 321 ||
    !["PRE_MATCH", "TENNIS_PLAY", "FULL_TIME"].includes(d.phase) || (d.phase === "PRE_MATCH") !== (d.sequence === 0) ||
    !Array.isArray(d.settlements) || d.settlements.length > 32 || !Array.isArray(d.markets) || d.markets.length > 8 ||
    !Array.isArray(d.incidents) || d.incidents.some((fact, i) => fact.id !== `${d.eventId}:${d.sequence}:${i}` || fact.occurredAt !== d.occurredAt)) {
    invalid("Invalid tennis live authority");
  }
  const at = marketDomainTime(d.occurredAt, "Tennis occurrence time");
  if (Date.parse(at) > Date.now() || (d.phase === "PRE_MATCH" ? at > d.kickoffAt : at < d.kickoffAt)) invalid("Tennis update is not due");
  if (!Array.isArray(d.tennisScore?.sets) || d.tennisScore.sets.length > 3) invalid("Invalid completed tennis sets");
  if (d.phase === "FULL_TIME") {
    parseTennisFinalSets(d.tennisScore.sets);
    if (d.bettingStatus !== BettingStatus.CLOSED || d.markets.length) invalid("Tennis terminal must close all betting");
  }
  const hash = cashBackHash(d);
  return updateAuthority(d.eventId, state => {
    if (!state.liveEnabled || d.home !== state.home || d.away !== state.away || d.kickoffAt !== state.kickoffAt) invalid("Tennis live fixture mismatch");
    const seen = state.sequenceHashes?.[d.sequence];
    if (seen) {
      if (seen !== hash) invalid("Conflicting immutable tennis sequence");
      return null;
    }
    if (d.sequence !== (state.highestSequence ?? -1) + 1) invalid("Missing preceding confirmed tennis sequence; retry");
    const prior = state.play, prefix = prior?.score;
    if (prior && Date.parse(prior.at) > Date.parse(at)) invalid("Tennis evidence reverses source time");
    if (d.sequence > 0 && !prefix) invalid("Missing preceding tennis scoreboard");
    verifyPlay(d, state.openingServer, prefix);
    const rallyOuts = (prior?.rallyOuts ?? 0) + Number(d.incidents.some(p => p.type === "TENNIS_POINT_WON" && p.ending.kind === "RALLY_OUT"));
    const outstanding = new Map((prior?.outstanding ?? []).map(m => [m.marketId, m]));
    const settlements = d.settlements;
    const expected = new Map<string, TennisLiveSettlement>();
    for (const m of outstanding.values()) {
      const outcome = dueOutcome(m, d, prefix!, rallyOuts);
      if (!outcome) continue;
      expected.set(m.marketId, outcome === "TENNIS_NO_OCCURRENCE" || outcome === "TENNIS_MANUAL_UNPROVED" ?
        { ...m, settlementSequence: d.sequence, settlementReason: outcome } :
        { ...m, settlementSequence: d.sequence, settlementReason: "TENNIS_DECIDED", winningSelection: `${m.marketId}:${m.marketVersion}:${outcome}` });
    }
    for (const s of settlements) {
      if (!expected.has(s.marketId) || !same(expected.get(s.marketId), s)) invalid("Tennis occurrence is not supported by the confirmed play");
      expected.delete(s.marketId); outstanding.delete(s.marketId);
    }
    if (expected.size) invalid("Missing decision for an issued tennis market");
    if (new Set(d.markets.map(m => m.marketType)).size !== d.markets.length) invalid("Duplicate tennis market type");
    for (const { marketId, marketVersion, target, marketType, status, quoteVersion, quoteValidUntil } of d.markets) {
      const m: IssuedTennisMarket = { marketId, marketVersion: marketRevision(marketVersion), marketType, target };
      if (marketId !== tennisLiveMarketId(d.eventId, marketType, target) || !offeredTarget(m, d.tennisScore, rallyOuts) ||
        status !== LiveMarketStatus.OPEN || quoteVersion !== d.sequence || Date.parse(marketDomainTime(quoteValidUntil, "Tennis expiry")) <= Date.parse(at) ||
        state.decisionSequences?.[cashBackHash([marketId, marketVersion])] !== undefined || settlements.some(s => s.marketId === marketId) ||
        (outstanding.has(marketId) && !same(outstanding.get(marketId), m))) invalid("Conflicting or already decided tennis offer");
      outstanding.set(marketId, m);
    }
    if (d.phase === "FULL_TIME" && outstanding.size) invalid("Tennis close leaves outstanding markets");
    if (state.close && d.sequence >= state.close.sequence) invalid("Play after tennis close");
    const final = state.final;
    if (final && (final.terminal.mode !== "LIVE" || d.sequence > final.terminal.closingSequence ||
      (d.phase === "FULL_TIME") !== (d.sequence === final.terminal.closingSequence) || at > final.occurredAt)) invalid("Play conflicts with tennis final");
    compatibleSets(d.tennisScore.sets, state.sets);
    if (d.phase === "FULL_TIME" && (state.highestSequence ?? 0) >= d.sequence) invalid("Closing sequence precedes confirmed tennis play");
    const changes: Record<string, unknown> = {
      [`sequenceHashes.${d.sequence}`]: hash, highestSequence: Math.max(state.highestSequence ?? 0, d.sequence),
      play: { score: d.tennisScore, rallyOuts, at, outstanding: [...outstanding.values()] },
    };
    for (const s of settlements) {
      const key = cashBackHash([s.marketId, s.marketVersion]);
      if (state.decisionSequences?.[key] !== undefined) invalid("Tennis occurrence is already decided");
      changes[`decisionSequences.${key}`] = d.sequence;
    }
    const openingGames = d.incidents.filter(f => f.type === "TENNIS_GAME_WON" && f.set === 1 && f.game === 1);
    let opening = state.opening;
    if (openingGames.length) {
      const f = openingGames[0];
      if (state.opening || openingGames.length !== 1 || f.type !== "TENNIS_GAME_WON" ||
        (f.winner !== "HOME" && f.winner !== "AWAY")) invalid("Conflicting confirmed tennis opening game");
      changes.opening = opening = { winner: f.winner, occurredAt: at };
    }
    const sets = d.tennisScore.sets.length > state.sets.length ? d.tennisScore.sets : state.sets;
    if (sets !== state.sets) changes.sets = sets;
    const close = d.phase === "FULL_TIME" ? { sequence: d.sequence, occurredAt: at, sets: d.tennisScore.sets, settlements, manual: !d.incidents.length, prefix: prefix! } : state.close;
    if (close !== state.close) changes.close = close;
    if (final) {
      const next = { ...state, sets, opening, close, sequenceHashes: { ...state.sequenceHashes, [d.sequence]: hash } };
      checkFinal(final, next); payableTennisFinal(next);
    }
    return changes;
  });
}

export async function persistTennisOccurrences(state: TennisResultAuthority, at: string, settlements: TennisLiveSettlement[]) {
  for (const settlement of settlements) {
    const key = { sport: "TENNIS" as const, eventId: state.eventId, marketId: settlement.marketId, marketVersion: settlement.marketVersion };
    const fields = { ...key, occurredAt: at, settlement, settlementSequence: settlement.settlementSequence };
    const fingerprint = cashBackHash(fields);
    const stored = await TennisLiveLedger.findOneAndUpdate({ marketId: key.marketId, marketVersion: key.marketVersion },
      { $setOnInsert: { ...fields, fingerprint } }, { upsert: true, new: true }).select("sport eventId fingerprint").lean();
    if (stored?.sport !== "TENNIS" || stored.eventId !== key.eventId || stored.fingerprint !== fingerprint) invalid("Conflicting tennis occurrence");
  }
}
