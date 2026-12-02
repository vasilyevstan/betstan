import { createHash } from "crypto";
import mongoose from "mongoose";
import {
  BetKind,
  BetStatus,
  IModerationAffectedRow,
  IModerationResultEvent,
  SportPlaceBetEvent,
  ISettleSlipEvent,
  assertBetAccountingEvidence, assertTennisRowResult, nominalStakeMinor, SportSettleSlipRowEvent,
  ModerationDeclineReason,
  ModerationStatus,
  ResultingStatus,
  SlipRowStatus,
  LiveMarketType,
  marketDomainTime, marketRevision, marketText, MarketValidationError,
  parseMarketBet,
  parseTennisMarketBet, parseTennisMarketTarget, readEventSport,
  tennisLiveMarketId, TennisLiveMarketType, tennisOutcomeKey, TennisProductType,
} from "@betstan/common";
import { BetPlacementConflict } from "../model/BetPlacementConflict";
import { Bet, BetDocument, BetRecord, BetRowRecord } from "../model/Bet";
import { applyCashBackFinancial, cashBackReceiptHash } from "./cashBackFinancial";
import {
  PendingBetUpdate,
  PendingBetUpdateDocument,
  PendingBetUpdateKind,
  PendingBetUpdateRecord,
  PendingBetUpdateStatus,
} from "../model/PendingBetUpdate";

type PendingBetEvent =
  | IModerationResultEvent
  | ISettleSlipEvent
  | SportSettleSlipRowEvent;
type PlaceBetRow = Omit<BetRowRecord, "status">;
type PlaceBetEventData = SportPlaceBetEvent["data"] & {
  attemptId?: string;
  placementAttemptId?: string;
  submittedAt?: string;
};
type PendingUpdateInsert = Pick<
  PendingBetUpdateRecord,
  | "attemptCount"
  | "dedupeKey"
  | "kind"
  | "nextAttemptAt"
  | "payload"
  | "slipId"
  | "status"
  | "timestamp"
>;

export type PendingBetUpdateApplyOutcome =
  | "applied"
  | "bet_missing"
  | "noop";

export interface PendingBetUpdateApplyResult {
  outcome: PendingBetUpdateApplyOutcome;
  pendingUpdates: PendingBetUpdateDocument[];
}

export type PlaceBetPersistenceOutcome =
  | "inserted"
  | "exact_duplicate"
  | "conflicting_duplicate";

export interface PlaceBetPersistenceResult {
  bet: BetDocument;
  outcome: PlaceBetPersistenceOutcome;
}

interface CanonicalPlacedBetRow extends Pick<PlaceBetRow,
  "sport" | "home" | "away" | "productType" | "outcomeKey" | "target" | "targetLabel" | "marketBet"> {
  id: string;
  eventId: string;
  eventName: string;
  oddsId: string;
  oddsValue: number;
  oddsName: string;
  productName: string;
  productId: string;
  timestamp: string;
  eventTime?: string;
  betKind: BetKind;
  marketId?: string;
  marketType?: BetRowRecord["marketType"];
  marketVersion?: number;
  quoteVersion?: number;
  selectionId?: string;
  side?: BetRowRecord["side"];
  selectedAt?: string;
  quoteValidUntil?: string;
}

interface CanonicalPlacedBetPayload {
  betKind: BetKind;
  placedAt: string;
  rows: CanonicalPlacedBetRow[];
  slipId: string;
  userId: string;
  userName: string;
  wager: number;
}

export interface ApplyPendingBetUpdatesToBetControl {
  beforeApply?: (
    pendingUpdate: PendingBetUpdateDocument
  ) => Promise<boolean> | boolean;
}

export interface ApplyPendingBetUpdatesToBetResult {
  changed: boolean;
  ownershipLost: boolean;
  processedPendingUpdates: PendingBetUpdateDocument[];
}

const TERMINAL_BET_STATUSES = new Set<BetStatus>([
  BetStatus.DECLINED,
  BetStatus.LOSS,
  BetStatus.VOID,
  BetStatus.WIN,
  BetStatus.CASH_BACK,
]);

const TERMINAL_ROW_STATUSES = new Set<SlipRowStatus>([
  SlipRowStatus.LOSS,
  SlipRowStatus.VOID,
  SlipRowStatus.WIN,
]);

const PENDING_UPDATE_PRIORITY: Record<PendingBetUpdateKind, number> = {
  [PendingBetUpdateKind.MODERATION_RESULT]: 0,
  [PendingBetUpdateKind.SETTLE_SLIP_ROW]: 1,
  [PendingBetUpdateKind.SETTLE_SLIP]: 2,
};

// Bet documents use mongoose optimistic concurrency (see model/Bet.ts). A
// `save()` racing against another consumer's concurrent write throws a
// VersionError instead of silently overwriting the other write. This bounds
// how many times we reload-and-reapply before giving up (a legitimate
// hot-slip could see moderation + several settlement events land close
// together, so allow a handful of retries).
const MAX_BET_SAVE_ATTEMPTS = 5;

const normalizeBetKind = (betKind?: BetKind | null): BetKind =>
  betKind ?? BetKind.PRE_MATCH;

const resolveEventTimestamp = (timestamp?: string) =>
  timestamp ?? new Date().toISOString();

const resolvePlaceBetTimestamp = (event: SportPlaceBetEvent) =>
  (event.data as PlaceBetEventData).submittedAt
  ?? event.timestamp
  ?? event.data.rows.find((row) => typeof row.timestamp === "string")?.timestamp
  ?? resolveEventTimestamp(undefined);

const resolvePlacementAttemptId = (data: PlaceBetEventData) => {
  if (
    typeof data.placementAttemptId === "string"
    && data.placementAttemptId.trim()
  ) {
    return data.placementAttemptId;
  }

  if (typeof data.attemptId === "string" && data.attemptId.trim()) {
    return data.attemptId;
  }

  return data.slipId;
};

const normalizeOptionalPlacementValue = <T>(value: T | null | undefined) =>
  value ?? undefined;

const mergeBetKind = (
  current?: BetKind | null,
  incoming?: BetKind | null
): BetKind => {
  if (current === BetKind.LIVE || incoming === BetKind.LIVE) {
    return BetKind.LIVE;
  }

  return current ?? incoming ?? BetKind.PRE_MATCH;
};

const inferBetKind = (data: Pick<SportPlaceBetEvent["data"], "betKind" | "rows">) =>
  data.betKind === BetKind.LIVE ||
  data.rows.some((row) => row.betKind === BetKind.LIVE)
    ? BetKind.LIVE
    : BetKind.PRE_MATCH;

const setDefinedValue = <T extends object, K extends keyof T>(
  target: T,
  key: K,
  value: T[K] | undefined
) => {
  if (typeof value === "undefined" || target[key] === value) {
    return false;
  }

  target[key] = value;
  return true;
};

const setMissingValue = <T extends object, K extends keyof T>(
  target: T,
  key: K,
  value: T[K] | undefined
) => {
  if (
    typeof value === "undefined" ||
    typeof target[key] !== "undefined" ||
    target[key] === value
  ) {
    return false;
  }

  target[key] = value;
  return true;
};

const updateBetKind = (
  target: { betKind?: BetKind },
  incoming?: BetKind | null
) => {
  const nextBetKind = mergeBetKind(target.betKind, incoming);

  if (target.betKind === nextBetKind) {
    return false;
  }

  target.betKind = nextBetKind;
  return true;
};

const buildBetRow = (row: PlaceBetRow, fallbackBetKind: BetKind): BetRowRecord => ({
  ...buildCanonicalPlacedBetRow(row, fallbackBetKind),
  betKind: mergeBetKind(row.betKind, fallbackBetKind),
  status: SlipRowStatus.NOT_SETTLED,
  winningSelection: "",
});

const buildBetRecord = (event: SportPlaceBetEvent): BetRecord => {
  const betKind = inferBetKind(event.data);

  return {
    status: BetStatus.PENDING,
    userId: event.data.userId,
    userName: event.data.userName,
    slipId: event.data.slipId,
    wager: event.data.wager,
    ...(event.data.rows.some(row => row.sport === "TENNIS") ? { accountingPlacementFingerprint: cashBackReceiptHash(event.data) } : {}),
    timestamp: resolvePlaceBetTimestamp(event),
    betKind,
    rows: event.data.rows.map((row) => buildBetRow(row, betKind)),
  };
};

const frozenPlacementTerms = (row: PlaceBetRow) => {
  if (readEventSport(row.sport) === "FOOTBALL") {
    if (row.productType != null || row.target != null || row.outcomeKey != null || row.targetLabel != null
      || (row.marketType != null && !Object.values(LiveMarketType).some(type => type === row.marketType))) {
      throw new MarketValidationError("Tennis selection requires an explicit sport");
    }
    return row.marketBet === undefined ? {} : { marketBet: parseMarketBet(row.marketBet) };
  }
  const players = { sport: "TENNIS" as const, home: marketText(row.home, "First player", 80), away: marketText(row.away, "Second player", 80) };
  if (players.home.toLowerCase() === players.away.toLowerCase()) throw new MarketValidationError("Tennis players must be distinct");
  if (row.betKind === BetKind.LIVE) {
    const type = Object.values(TennisLiveMarketType).find(type => type === row.marketType);
    if (!type || row.marketBet != null || row.productType != null) throw new MarketValidationError("Invalid live tennis pick");
    const target = parseTennisMarketTarget(type, row.target), marketId = tennisLiveMarketId(row.eventId, type, target);
    const outcomeKey = tennisOutcomeKey(type, row.outcomeKey);
    if (row.marketId !== marketId || row.selectionId !== `${marketId}:${marketRevision(row.marketVersion)}:${outcomeKey}`) {
      throw new MarketValidationError("Conflicting tennis occurrence identity");
    }
    marketRevision(row.quoteVersion);
    marketDomainTime(row.quoteValidUntil, "Tennis quote deadline");
    return { ...players, target, targetLabel: marketText(row.targetLabel, "Tennis target", 120), outcomeKey };
  }
  if (row.betKind !== BetKind.PRE_MATCH || row.marketType != null || row.target != null || row.targetLabel != null) {
    throw new MarketValidationError("Invalid pre-match tennis pick");
  }
  if (row.marketBet !== undefined) {
    const marketBet = parseTennisMarketBet(row.marketBet);
    if (row.productType != null || row.outcomeKey != null || marketBet.eventId !== row.eventId || marketBet.odds !== row.oddsValue) {
      throw new MarketValidationError("Tennis quote does not match the ticket");
    }
    return { ...players, marketBet };
  }
  const productType = Object.values(TennisProductType).find(type => type === row.productType);
  if (!productType) throw new MarketValidationError("Unrecognized tennis pre-match product");
  const outcomeKey = tennisOutcomeKey(productType, row.outcomeKey);
  if (row.oddsId !== `${row.productId}_${outcomeKey}`) throw new MarketValidationError("Conflicting tennis outcome identity");
  return { ...players, productType, outcomeKey };
};

const buildCanonicalPlacedBetRow = (
  row: PlaceBetRow,
  fallbackBetKind: BetKind
): CanonicalPlacedBetRow => ({
  id: row.id,
  eventId: row.eventId,
  eventName: row.eventName,
  oddsId: row.oddsId,
  oddsName: row.oddsName,
  oddsValue: row.oddsValue,
  productId: row.productId,
  productName: row.productName,
  timestamp: row.timestamp,
  eventTime: normalizeOptionalPlacementValue(row.eventTime),
  betKind: normalizeBetKind(row.betKind ?? fallbackBetKind),
  marketId: normalizeOptionalPlacementValue(row.marketId),
  marketType: normalizeOptionalPlacementValue(row.marketType),
  marketVersion: normalizeOptionalPlacementValue(row.marketVersion),
  quoteVersion: normalizeOptionalPlacementValue(row.quoteVersion),
  selectionId: normalizeOptionalPlacementValue(row.selectionId),
  side: normalizeOptionalPlacementValue(row.side),
  selectedAt: normalizeOptionalPlacementValue(row.selectedAt),
  quoteValidUntil: normalizeOptionalPlacementValue(row.quoteValidUntil),
  ...frozenPlacementTerms(row),
});

export const buildCanonicalPlacedBetPayload = (
  event: SportPlaceBetEvent
): CanonicalPlacedBetPayload => {
  const betKind = inferBetKind(event.data);

  return {
    betKind,
    placedAt: resolvePlaceBetTimestamp(event),
    rows: event.data.rows.map(row => buildCanonicalPlacedBetRow(row, betKind)),
    slipId: event.data.slipId,
    userId: event.data.userId,
    userName: event.data.userName,
    wager: event.data.wager,
  };
};

export const buildCanonicalPlacedBetPayloadFromBet = (
  bet: Pick<BetRecord, "betKind" | "rows" | "slipId" | "timestamp" | "userId" | "userName" | "wager">
): CanonicalPlacedBetPayload => {
  const betKind = normalizeBetKind(bet.betKind);

  return {
    betKind,
    placedAt: bet.timestamp,
    rows: bet.rows.map((row) => buildCanonicalPlacedBetRow(row, betKind)),
    slipId: bet.slipId,
    userId: bet.userId,
    userName: bet.userName,
    wager: bet.wager,
  };
};

export const hashCanonicalPlacedBetPayload = (payload: CanonicalPlacedBetPayload) =>
  createHash("sha256").update(stableStringify(payload)).digest("hex");

const mergePlaceRow = (
  row: BetRowRecord,
  incoming: PlaceBetRow,
  fallbackBetKind: BetKind
) => {
  let changed = false;

  changed = setDefinedValue(row, "eventId", incoming.eventId) || changed;
  changed = setDefinedValue(row, "eventName", incoming.eventName) || changed;
  changed = setDefinedValue(row, "oddsId", incoming.oddsId) || changed;
  changed = setDefinedValue(row, "oddsValue", incoming.oddsValue) || changed;
  changed = setDefinedValue(row, "oddsName", incoming.oddsName) || changed;
  changed = setDefinedValue(row, "productName", incoming.productName) || changed;
  changed = setDefinedValue(row, "productId", incoming.productId) || changed;
  changed = setDefinedValue(row, "timestamp", incoming.timestamp) || changed;
  changed = setDefinedValue(row, "id", incoming.id) || changed;
  changed = setDefinedValue(row, "eventTime", incoming.eventTime) || changed;
  changed = setMissingValue(row, "marketId", incoming.marketId) || changed;
  changed = setMissingValue(row, "marketType", incoming.marketType) || changed;
  changed =
    setMissingValue(row, "marketVersion", incoming.marketVersion) || changed;
  changed =
    setMissingValue(row, "quoteVersion", incoming.quoteVersion) || changed;
  changed = setMissingValue(row, "selectionId", incoming.selectionId) || changed;
  changed = setMissingValue(row, "side", incoming.side) || changed;
  changed = setMissingValue(row, "selectedAt", incoming.selectedAt) || changed;
  changed =
    setMissingValue(row, "quoteValidUntil", incoming.quoteValidUntil) || changed;
  if (incoming.marketBet !== undefined) {
    changed = setMissingValue(row, "marketBet", frozenPlacementTerms(incoming).marketBet) || changed;
  }

  const nextBetKind = mergeBetKind(row.betKind, incoming.betKind ?? fallbackBetKind);
  if (row.betKind !== nextBetKind) {
    row.betKind = nextBetKind;
    changed = true;
  }

  return changed;
};

const ensureBetDefaults = (bet: BetDocument) => {
  if (bet.status === BetStatus.CASH_BACK) return false;
  let changed = false;

  if (!bet.status) {
    bet.status = BetStatus.PENDING;
    changed = true;
  }

  if (updateBetKind(bet, undefined)) {
    changed = true;
  }

  for (const row of bet.rows) {
    const nextRowKind = mergeBetKind(row.betKind, bet.betKind);
    if (row.betKind !== nextRowKind) {
      row.betKind = nextRowKind;
      changed = true;
    }

    if (typeof row.winningSelection === "undefined") {
      row.winningSelection = "";
      changed = true;
    }
  }

  return changed;
};

const mergePlaceBet = (bet: BetDocument, event: SportPlaceBetEvent) => {
  if (bet.status === BetStatus.CASH_BACK) return false;
  let changed = ensureBetDefaults(bet);
  const incomingBetKind = inferBetKind(event.data);

  changed = setDefinedValue(bet, "userId", event.data.userId) || changed;
  changed = setDefinedValue(bet, "userName", event.data.userName) || changed;
  changed = setDefinedValue(bet, "wager", event.data.wager) || changed;
  changed =
    setMissingValue(bet, "timestamp", resolveEventTimestamp(event.timestamp)) ||
    changed;

  if (updateBetKind(bet, incomingBetKind)) {
    changed = true;
  }

  const betKind = normalizeBetKind(bet.betKind);
  const rowsById = new Map(bet.rows.map((row) => [row.id, row]));

  for (const incomingRow of event.data.rows) {
    const row = rowsById.get(incomingRow.id);

    if (!row) {
      bet.rows.push(buildBetRow(incomingRow, betKind));
      changed = true;
      continue;
    }

    changed = mergePlaceRow(row, incomingRow, betKind) || changed;
  }

  return changed;
};

const mapBetResultToStatus = (result: string) => {
  switch (result) {
    case ResultingStatus.BET_WIN:
      return BetStatus.WIN;
    case ResultingStatus.BET_LOSS:
      return BetStatus.LOSS;
    case ResultingStatus.BET_VOID:
      return BetStatus.VOID;
    case ResultingStatus.BET_APPROVED:
      return BetStatus.CONFIRMED;
    case ResultingStatus.BET_DECLINED:
      return BetStatus.DECLINED;
    case ResultingStatus.BET_PENDING:
      return BetStatus.PENDING;
    default:
      return undefined;
  }
};

const mapRowResultToStatus = (result: string) => {
  switch (result) {
    case ResultingStatus.ROW_WIN:
      return SlipRowStatus.WIN;
    case ResultingStatus.ROW_LOSS:
      return SlipRowStatus.LOSS;
    case ResultingStatus.ROW_VOID:
      return SlipRowStatus.VOID;
    case ResultingStatus.ROW_NO_RESULT:
      return SlipRowStatus.NOT_SETTLED;
    default:
      return undefined;
  }
};

const canAdvanceBetStatus = (current: BetStatus, target: BetStatus) => {
  if (current === target || TERMINAL_BET_STATUSES.has(current)) {
    return false;
  }

  if (current === BetStatus.CONFIRMED && target === BetStatus.PENDING) {
    return false;
  }

  return true;
};

const canAdvanceRowStatus = (current: SlipRowStatus, target: SlipRowStatus) => {
  if (current === target || TERMINAL_ROW_STATUSES.has(current)) {
    return false;
  }

  return target !== SlipRowStatus.NOT_SETTLED;
};

const applyReasonCodes = (target: { reasonCodes?: string[] }, codes?: readonly string[]) => {
  if (!codes || (target.reasonCodes?.length === codes.length
    && codes.every((code, index) => target.reasonCodes?.[index] === code))) return false;
  target.reasonCodes = [...codes];
  return true;
};

const applyModerationAffectedRow = (
  row: BetRowRecord,
  affectedRow: IModerationAffectedRow,
  fallbackBetKind: BetKind,
  defaultDeclineReason?: ModerationDeclineReason,
  reasonCodes?: readonly string[]
) => {
  let changed = applyReasonCodes(row, reasonCodes);

  const nextBetKind = mergeBetKind(row.betKind, fallbackBetKind);
  if (row.betKind !== nextBetKind) {
    row.betKind = nextBetKind;
    changed = true;
  }

  changed =
    setDefinedValue(
      row,
      "declineReason",
      affectedRow.declineReason ?? defaultDeclineReason
    ) || changed;
  changed = setDefinedValue(row, "marketId", affectedRow.marketId) || changed;
  changed =
    setDefinedValue(row, "marketVersion", affectedRow.marketVersion) || changed;
  changed =
    setDefinedValue(row, "quoteVersion", affectedRow.quoteVersion) || changed;
  changed = setDefinedValue(row, "currentOdds", affectedRow.currentOdds) || changed;
  changed =
    setDefinedValue(row, "marketStatus", affectedRow.marketStatus) || changed;
  changed =
    setDefinedValue(row, "selectionId", affectedRow.selectionId) || changed;

  return changed;
};

const resolvePendingTimestamp = (timestamp: string) => {
  const time = new Date(timestamp).getTime();
  return Number.isNaN(time) ? 0 : time;
};

const resolvePendingSequence = (update: PendingBetUpdateDocument) => {
  if (update.kind !== PendingBetUpdateKind.SETTLE_SLIP_ROW) {
    return 0;
  }

  const payload = update.payload as SportSettleSlipRowEvent;
  return payload.data.settlementSequence ?? 0;
};

const comparePendingUpdates = (
  left: PendingBetUpdateDocument,
  right: PendingBetUpdateDocument
) => {
  const priority =
    PENDING_UPDATE_PRIORITY[left.kind] - PENDING_UPDATE_PRIORITY[right.kind];
  if (priority !== 0) {
    return priority;
  }

  const sequence = resolvePendingSequence(left) - resolvePendingSequence(right);
  if (sequence !== 0) {
    return sequence;
  }

  const timestamp =
    resolvePendingTimestamp(left.timestamp) - resolvePendingTimestamp(right.timestamp);
  if (timestamp !== 0) {
    return timestamp;
  }

  return (
    (left.createdAt?.getTime() ?? 0) - (right.createdAt?.getTime() ?? 0)
  );
};

const stableStringify = (value: unknown): string => {
  if (typeof value === "undefined") {
    return "undefined";
  }

  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }

  const entries = Object.entries(value as Record<string, unknown>).sort(
    ([left], [right]) => left.localeCompare(right)
  );

  return `{${entries
    .map(([key, entryValue]) => `${JSON.stringify(key)}:${stableStringify(entryValue)}`)
    .join(",")}}`;
};

const MAX_PENDING_UPDATE_ERROR_LENGTH = 500;

export const sanitizePendingBetUpdateError = (error: unknown) => {
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === "string"
      ? error
      : JSON.stringify(error) ?? String(error ?? "Unknown error");

  return rawMessage
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_PENDING_UPDATE_ERROR_LENGTH);
};

const buildPendingUpdateInsert = (
  kind: PendingBetUpdateKind,
  event: PendingBetEvent
): PendingUpdateInsert => {
  const nextAttemptAt = new Date();
  const dedupeKey = createHash("sha256")
    .update(`${kind}:${stableStringify(event.data)}`)
    .digest("hex");

  return {
    attemptCount: 0,
    slipId: event.data.slipId,
    kind,
    dedupeKey,
    nextAttemptAt,
    timestamp: resolveEventTimestamp(event.timestamp),
    payload: event,
    status: PendingBetUpdateStatus.PENDING,
  };
};

const isDuplicateKeyError = (error: unknown): error is { code: number } =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as { code?: number }).code === 11000;

const recordPlacementConflict = async (
  bet: BetDocument,
  event: SportPlaceBetEvent,
  existingFingerprint: string,
  incomingFingerprint: string
) => {
  const observedAt = resolveEventTimestamp(undefined);
  const placementAttemptId = resolvePlacementAttemptId(
    event.data as PlaceBetEventData
  );
  const conflictKey = createHash("sha256")
    .update(
      `${event.data.slipId}:${placementAttemptId}:${existingFingerprint}:${incomingFingerprint}`
    )
    .digest("hex");

  await BetPlacementConflict.updateOne(
    { conflictKey },
    {
      $inc: {
        occurrenceCount: 1,
      },
      $set: {
        lastSeenAt: observedAt,
        observedStatus: bet.status,
      },
      $setOnInsert: {
        conflictKey,
        slipId: event.data.slipId,
        placementAttemptId,
        firstPlacementFingerprint: existingFingerprint,
        conflictingPlacementFingerprint: incomingFingerprint,
        firstSeenAt: observedAt,
      },
    },
    { upsert: true }
  );
};

const classifyDuplicatePlaceBet = async (
  bet: BetDocument,
  event: SportPlaceBetEvent
): Promise<PlaceBetPersistenceOutcome> => {
  const incomingFingerprint = hashCanonicalPlacedBetPayload(
    buildCanonicalPlacedBetPayload(event)
  );
  const existingFingerprint = hashCanonicalPlacedBetPayload(
    buildCanonicalPlacedBetPayloadFromBet(bet)
  );

  if (existingFingerprint === incomingFingerprint) {
    return "exact_duplicate";
  }

  await recordPlacementConflict(
    bet,
    event,
    existingFingerprint,
    incomingFingerprint
  );

  return "conflicting_duplicate";
};

export const upsertPlaceBet = async (
  event: SportPlaceBetEvent
): Promise<PlaceBetPersistenceResult> => {
  const insertRecord = buildBetRecord(event);
  let inserted = false;

  try {
    const insertResult = await Bet.collection.updateOne(
      {
        slipId: event.data.slipId,
      },
      {
        $setOnInsert: {
          ...insertRecord,
          __v: 0,
        },
      },
      {
        upsert: true,
      }
    );

    inserted = insertResult.upsertedCount > 0;
  } catch (error) {
    if (!isDuplicateKeyError(error)) {
      throw error;
    }
  }

  const bet = await Bet.findOne({ slipId: event.data.slipId });

  if (!bet) {
    throw new Error("Bet placement insert did not return a persisted record");
  }

  if (inserted) {
    return {
      bet,
      outcome: "inserted",
    };
  }

  return {
    bet,
    outcome: await classifyDuplicatePlaceBet(bet, event),
  };
};

export const parkPendingBetUpdate = async (
  kind: PendingBetUpdateKind,
  event: PendingBetEvent
) => {
  const pendingUpdate = buildPendingUpdateInsert(kind, event);

  await PendingBetUpdate.updateOne(
    { dedupeKey: pendingUpdate.dedupeKey },
    { $setOnInsert: pendingUpdate },
    { upsert: true }
  );
};

const isBetVersionConflict = (error: unknown): boolean =>
  error instanceof mongoose.Error.VersionError;

const ensureBetVersionKey = async (
  bet: BetDocument
): Promise<BetDocument | null> => {
  const version = bet.get("__v");
  if (Number.isInteger(version) && version >= 0) {
    return bet;
  }

  if (version !== undefined && version !== null) {
    throw new Error(`Bet ${bet.slipId} has an invalid version key`);
  }

  await Bet.collection.updateOne(
    {
      _id: bet._id,
      $or: [
        { __v: { $exists: false } },
        { __v: null },
      ],
    },
    {
      $set: { __v: 0 },
    }
  );

  return Bet.findById(bet._id);
};

/**
 * Applies `applyChanges` to `initialBet` and saves it, retrying against a
 * freshly reloaded document if another consumer concurrently saved the same
 * bet in between (VersionError from optimistic concurrency). `applyChanges`
 * must be safe to invoke repeatedly against different in-memory snapshots of
 * the same underlying document (all of the `apply*` mutators above are, since
 * they re-derive "changed" from the current persisted status/rows on every
 * call rather than assuming their caller's snapshot is fresh) and should
 * return whether the document actually needs to be persisted.
 *
 * This closes the race where two consumers (e.g. a moderation result and a
 * WIN/LOSS/VOID settlement, or two duplicate/redelivered messages) load the
 * same stale bet, both compute a change against their own snapshot, and the
 * second `save()` silently clobbers the first — including regressing an
 * already-terminal status. On conflict we reload and reapply so the guard
 * logic in the `apply*` functions runs against genuinely current state.
 */
export const saveBetWithOptimisticRetry = async (
  initialBet: BetDocument,
  applyChanges: (bet: BetDocument) => boolean | Promise<boolean>,
  maxAttempts: number = MAX_BET_SAVE_ATTEMPTS
): Promise<{ bet: BetDocument; saved: boolean }> => {
  let bet = initialBet;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const versionedBet = await ensureBetVersionKey(bet);
    if (!versionedBet) {
      return { bet, saved: false };
    }
    bet = versionedBet;

    const shouldSave = await applyChanges(bet);

    if (!shouldSave) {
      return { bet, saved: false };
    }

    try {
      await bet.save();
      return { bet, saved: true };
    } catch (error) {
      if (!isBetVersionConflict(error) || attempt >= maxAttempts) {
        throw error;
      }

      const refreshed = await Bet.findOne({ slipId: bet.slipId });

      if (!refreshed) {
        // The bet disappeared out from under us (should not normally happen
        // since bets are never deleted); nothing left to save.
        return { bet, saved: false };
      }

      bet = refreshed;
    }
  }

  // Unreachable given the loop bounds above, but keeps control flow explicit
  // for TypeScript rather than falling through with an implicit return.
  throw new Error(
    `Exceeded optimistic concurrency retries (${maxAttempts}) saving bet ${initialBet.slipId}`
  );
};

/**
 * Loads the bet for `slipId` and applies a single event to it via
 * `applyEvent`, retrying on optimistic-concurrency conflicts. Returns
 * `undefined` when no bet exists yet for the slip (caller should park the
 * event as a pending update), otherwise the (possibly reloaded) bet document.
 */
export const applyBetEventWithRetry = async <TEvent>(
  slipId: string,
  applyEvent: (bet: BetDocument, event: TEvent) => boolean,
  event: TEvent,
  maxAttempts: number = MAX_BET_SAVE_ATTEMPTS
): Promise<BetDocument | undefined> => {
  const bet = await Bet.findOne({ slipId });

  if (!bet) {
    return undefined;
  }

  const { bet: savedBet } = await saveBetWithOptimisticRetry(
    bet,
    (currentBet) => applyEvent(currentBet, event),
    maxAttempts
  );

  return savedBet;
};

export const applyModerationResult = (
  bet: BetDocument,
  event: IModerationResultEvent
) => {
  if (bet.status === BetStatus.CASH_BACK) return false;
  let changed = ensureBetDefaults(bet);
  changed = updateBetKind(bet, event.data.betKind) || changed;

  if (event.data.result === ModerationStatus.APPROVED) {
    if (!TERMINAL_BET_STATUSES.has(bet.status) && bet.status !== BetStatus.CONFIRMED) {
      bet.status = BetStatus.CONFIRMED;
      changed = true;
    }

    return changed;
  }

  if (event.data.result !== ModerationStatus.DECLINED) {
    return changed;
  }

  if (
    bet.status === BetStatus.CONFIRMED ||
    bet.status === BetStatus.WIN ||
    bet.status === BetStatus.LOSS ||
    bet.status === BetStatus.VOID
  ) {
    return changed;
  }

  if (bet.status !== BetStatus.DECLINED) {
    bet.status = BetStatus.DECLINED;
    changed = true;
  }

  changed =
    setDefinedValue(bet, "declineReason", event.data.declineReason) || changed;
  changed = applyReasonCodes(bet, event.data.reasonCodes) || changed;

  if ((event.data.affectedRows?.length ?? 0) > 0) {
    const betKind = normalizeBetKind(bet.betKind);
    const rowsById = new Map(bet.rows.map((row) => [row.id, row]));

    for (const affectedRow of event.data.affectedRows ?? []) {
      const row = rowsById.get(affectedRow.rowId);

      if (!row) {
        continue;
      }

      changed =
        applyModerationAffectedRow(
          row,
          affectedRow,
          betKind,
          event.data.declineReason,
          event.data.reasonCodes
        ) || changed;
    }

    return changed;
  }

  if (typeof event.data.declineReason === "undefined") {
    return changed;
  }

  const betKind = normalizeBetKind(bet.betKind);
  for (const row of bet.rows) {
    changed =
      applyModerationAffectedRow(
        row,
        {
          rowId: row.id,
          declineReason: event.data.declineReason,
        },
        betKind,
        event.data.declineReason,
        event.data.reasonCodes
      ) || changed;
  }

  return changed;
};

export const applySettleSlip = (
  bet: BetDocument,
  event: ISettleSlipEvent
) => {
  if (bet.status === BetStatus.CASH_BACK) return false;
  const { accounting, cashBack, result } = event.data;
  let position: BetRecord["settledPosition"];
  if (bet.rows.some(row => row.sport === "TENNIS")) {
    const target = mapBetResultToStatus(result);
    if (event.sender !== "resulting_settle_slip" || !target || event.data.slipId !== bet.slipId ||
      (TERMINAL_BET_STATUSES.has(bet.status) && bet.status !== target)) throw new MarketValidationError("Conflicting tennis terminal settlement");
    if (accounting !== undefined) assertBetAccountingEvidence(accounting);
    if (accounting?.status === "COMPLETE") {
      const last = accounting.movements[accounting.movements.length - 1];
      if (!last || last.source !== "SETTLEMENT" || last.slipId !== bet.slipId || last.userId !== bet.userId ||
        last.placementFingerprint !== bet.accountingPlacementFingerprint || last.originalStakeMinor !== nominalStakeMinor(bet.wager) ||
        last.occurredAt !== event.data.occurredAt || last.remainingStakeMinor !== 0 ||
        (target === BetStatus.LOSS && last.returnMinor !== 0) || (target === BetStatus.VOID && last.returnMinor !== last.closedStakeMinor) ||
        (target === BetStatus.WIN && last.returnMinor < last.closedStakeMinor) ||
        last.closedStakeMinor !== (cashBack?.settlementBasisStakeMinor ?? last.originalStakeMinor) ||
        (cashBack && accounting.movements.slice(0, -1).reduce((sum, m) => sum + m.returnMinor, 0) !== cashBack.financial.cumulativeReturnMinor)) {
        throw new MarketValidationError("Tennis return conflicts with the original placement or remaining principal");
      }
      if (bet.settledPosition && (bet.settledPosition.stakeMinor !== last.closedStakeMinor || bet.settledPosition.returnMinor !== last.returnMinor))
        throw new MarketValidationError("Conflicting immutable tennis return");
      if (!bet.settledPosition) position = { stakeMinor: last.closedStakeMinor, returnMinor: last.returnMinor };
    }
  }
  if (event.data.cashBack) {
    const evidence = event.data.cashBack;
    if (
      !Number.isFinite(Date.parse(evidence.occurredAt)) || !evidence.settlementId
      || evidence.settlementBasisStakeMinor !== evidence.financial.remainingStakeMinor
      || ![BetStatus.WIN, BetStatus.LOSS, BetStatus.VOID].includes(evidence.financial.status)
      || evidence.financial.status !== mapBetResultToStatus(event.data.result)
    ) throw new Error("Invalid remaining-principal settlement evidence");
    const changed = applyCashBackFinancial(bet, evidence.financial);
    if (position && bet.status === evidence.financial.status) { bet.settledPosition = position; return true; }
    return changed;
  }
  if (bet.cashBackFinancial?.cumulativeClosedStakeMinor) {
    console.warn("bet_legacy_settlement_missing_remaining_basis");
    return false;
  }
  let changed = ensureBetDefaults(bet);
  changed = updateBetKind(bet, event.data.betKind) || changed;

  const targetStatus = mapBetResultToStatus(event.data.result);
  if (position) { bet.settledPosition = position; changed = true; }
  if (!targetStatus || !canAdvanceBetStatus(bet.status, targetStatus)) {
    return changed;
  }

  bet.status = targetStatus;
  return true;
};

export const applySettleSlipRow = (
  bet: BetDocument,
  event: SportSettleSlipRowEvent
) => {
  if (bet.status === BetStatus.CASH_BACK) return false;
  const data = event.data;
  readEventSport(data.sport);
  const row = bet.rows.find(candidate => candidate.id === data.slipRowId);
  if (data.sport === "TENNIS") {
    if (!row || event.sender !== "resulting_settle_slip_row" || data.slipId !== bet.slipId)
      throw new MarketValidationError("Tennis settlement lacks its Resulting source or placed row");
    assertTennisRowResult(row, data);
    const status = mapRowResultToStatus(data.result);
    if (!status) throw new MarketValidationError("Invalid tennis row result");
    const winning = data.winningSelection ?? "";
    if (TERMINAL_ROW_STATUSES.has(row.status)) {
      if (row.status !== status || (row.winningSelection ?? "") !== winning || row.settlementReason !== data.settlementReason ||
          row.settlementSequence !== data.settlementSequence) throw new MarketValidationError("Conflicting immutable tennis settlement");
      return false;
    }
    if (!canAdvanceRowStatus(row.status, status)) return false;
    row.status = status; row.winningSelection = winning;
    row.settlementReason = data.settlementReason; row.settlementSequence = data.settlementSequence;
    return true;
  }
  if (row?.sport === "TENNIS" || "outcomeKey" in data || "productType" in data || "quoteId" in data || "eventId" in data ||
    (data.marketType != null && !Object.values(LiveMarketType).includes(data.marketType))) {
    throw new MarketValidationError("Missing or conflicting tennis settlement discriminator");
  }
  let changed = ensureBetDefaults(bet);
  changed = updateBetKind(bet, data.betKind) || changed;

  if (!row) {
    return changed;
  }

  const currentBetKind = normalizeBetKind(bet.betKind);
  const nextBetKind = mergeBetKind(row.betKind, data.betKind ?? currentBetKind);
  if (row.betKind !== nextBetKind) {
    row.betKind = nextBetKind;
    changed = true;
  }

  changed = setDefinedValue(row, "marketId", data.marketId) || changed;
  changed = setDefinedValue(row, "marketType", data.marketType) || changed;
  changed =
    setDefinedValue(row, "marketVersion", data.marketVersion) || changed;

  const targetStatus = mapRowResultToStatus(data.result);
  if (
    targetStatus &&
    TERMINAL_ROW_STATUSES.has(row.status) &&
    row.status !== targetStatus
  ) {
    return changed;
  }

  changed =
    setDefinedValue(row, "winningSelection", data.winningSelection) ||
    changed;
  changed = setDefinedValue(row, "winningSide", data.winningSide) || changed;
  changed =
    setDefinedValue(row, "settlementReason", data.settlementReason) ||
    changed;
  changed =
    setDefinedValue(row, "settlementSequence", data.settlementSequence) ||
    changed;

  if (targetStatus && canAdvanceRowStatus(row.status, targetStatus)) {
    row.status = targetStatus;
    changed = true;
  }

  return changed;
};

export const loadOwnedPendingBetUpdates = async (
  pendingUpdateIds: Array<PendingBetUpdateDocument["_id"]>,
  leaseOwner: string
) =>
  PendingBetUpdate.find({
    _id: {
      $in: pendingUpdateIds,
    },
    leaseOwner,
    status: PendingBetUpdateStatus.PROCESSING,
  });

export const applyPendingBetUpdatesToBet = async (
  bet: BetDocument,
  pendingUpdates: PendingBetUpdateDocument[],
  control: ApplyPendingBetUpdatesToBetControl = {}
): Promise<ApplyPendingBetUpdatesToBetResult> => {
  const orderedUpdates = [...pendingUpdates].sort(comparePendingUpdates);
  let changed = false;
  let ownershipLost = false;
  let processedPendingUpdates: PendingBetUpdateDocument[] = [];

  // Reapplies the full ordered batch against whatever bet snapshot we
  // currently hold. `saveBetWithOptimisticRetry` re-invokes this from scratch
  // (against a freshly reloaded document) if a concurrent moderation/
  // settlement consumer saved the same bet first (VersionError), so it must
  // reset the outer accumulators rather than append to a stale run. The
  // lease `beforeApply` check is re-run on every (re)attempt so a lease lost
  // during an earlier attempt is not silently ignored on retry.
  const applyOrderedUpdates = async (currentBet: BetDocument) => {
    changed = ensureBetDefaults(currentBet);
    ownershipLost = false;
    processedPendingUpdates = [];

    for (const pendingUpdate of orderedUpdates) {
      if (control.beforeApply) {
        const shouldContinue = await control.beforeApply(pendingUpdate);

        if (!shouldContinue) {
          ownershipLost = true;
          break;
        }
      }

      switch (pendingUpdate.kind) {
        case PendingBetUpdateKind.MODERATION_RESULT:
          changed =
            applyModerationResult(
              currentBet,
              pendingUpdate.payload as IModerationResultEvent
            ) || changed;
          break;
        case PendingBetUpdateKind.SETTLE_SLIP_ROW:
          changed =
            applySettleSlipRow(
              currentBet,
              pendingUpdate.payload as SportSettleSlipRowEvent
            ) || changed;
          break;
        case PendingBetUpdateKind.SETTLE_SLIP:
          changed =
            applySettleSlip(
              currentBet,
              pendingUpdate.payload as ISettleSlipEvent
            ) || changed;
          break;
      }

      processedPendingUpdates.push(pendingUpdate);
    }

    return changed && processedPendingUpdates.length > 0;
  };

  await saveBetWithOptimisticRetry(bet, applyOrderedUpdates);

  return {
    changed,
    ownershipLost,
    processedPendingUpdates,
  };
};

export const betHistoryInternals = {
  applyModerationAffectedRow,
  buildBetRecord,
  buildBetRow,
  buildPendingUpdateInsert,
  canAdvanceBetStatus,
  canAdvanceRowStatus,
  comparePendingUpdates,
  ensureBetDefaults,
  inferBetKind,
  isDuplicateKeyError,
  mapBetResultToStatus,
  mapRowResultToStatus,
  mergeBetKind,
  mergePlaceBet,
  mergePlaceRow,
  normalizeBetKind,
  normalizeOptionalPlacementValue,
  recordPlacementConflict,
  resolveEventTimestamp,
  resolvePendingSequence,
  resolvePendingTimestamp,
  resolvePlaceBetTimestamp,
  resolvePlacementAttemptId,
  setDefinedValue,
  setMissingValue,
  stableStringify,
  updateBetKind,
};
