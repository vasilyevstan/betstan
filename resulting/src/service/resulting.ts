import {
  BetKind,
  BetStatus,
  IEventResultEvent,
  ILiveEventUpdateEvent,
  IModerationResultEvent,
  SportPlaceBetEvent,
  SportResultEvent, SportLiveUpdateEvent, TennisProductType, TennisLiveSettlement,
  parseTennisMarketBet, gradeTennisRule, gradeTennisBuilder, gradeTennisLivePick, tennisFinalOutcome, tennisOutcomeKey, readEventSport,
  assertTennisRowResult, ISettleSlipRowEvent, ITennisSettleSlipRowEvent, SportSettleSlipRowEvent,
  ModerationStatus,
  ResultingStatus,
  assertMarketScore,
  evaluateMarketBetResult,
  parseTennisManualMarketDecision, parseTennisMarketDefinition,
  marketDomainTime,
  marketKey,
  marketObject,
  marketRevision,
  MarketValidationError,
  parseManualMarketDecision,
  parseMarketBet,
  parseMarketDefinition,
} from "@betstan/common";
import { randomUUID } from "crypto";
import {
  LiveMarketType,
  LiveSettlementReason,
  TeamSide,
} from "../compat/LiveContract";
import SettleSlipPublisher, {
  ResultingSettleSlipEvent,
} from "../event/publisher/SettleSlipPublisher";
import SettleSlipRowPublisher from "../event/publisher/SettleSlipRowPublisher";
import { Bet, BetArchive } from "../model/Bet";
import FinalScoreLedger, { TennisFinalLedger, TennisResultAuthority } from "../model/FinalScoreLedger";
import LiveSettlementLedger, { TennisLiveLedger } from "../model/LiveSettlementLedger";
import { ManualMarketLedger, ManualResultEvent } from "../model/ManualMarketLedger";
import { tennisManualGrade } from "./tennisManualGrade";
import {
  clearPendingModerationResult,
  parkPendingModerationResult,
  PendingModerationReplayOutcome,
  recoverPendingModerationForSlip,
} from "./pendingModeration";
import { cashBackHash, CashBackBet, cashBackPlacementState, mutateCashBackBet } from "./cashBackState";
import { accountingEvidenceForBet, accountingPlacementState, unavailableAccounting } from "./betAccounting";
import { retainAccountingHistory } from "./accountingHistory";
import { placementTerms } from "./tennisPlacement";
import { payableTennisFinal, persistTennisOccurrences, recordTennisLive, recordTennisFinal } from "./tennisAuthority";

const PRE_MATCH_PRODUCTS = new Set(["1X2", "Correct Score"]);
const SETTLED_BET_STATUS_VALUES = [
  ResultingStatus.BET_WIN,
  ResultingStatus.BET_LOSS,
  ResultingStatus.BET_VOID,
] as const;
const ACTIVE_SETTLEMENT_STATUS_VALUES = [
  ResultingStatus.BET_APPROVED,
  ...SETTLED_BET_STATUS_VALUES,
] as const;
const TERMINAL_BET_STATUS_VALUES = [
  ...SETTLED_BET_STATUS_VALUES,
  ResultingStatus.BET_DECLINED,
  ResultingStatus.BET_CASH_BACK,
] as const;
const SETTLED_BET_STATUSES = new Set<ResultingStatus>(SETTLED_BET_STATUS_VALUES);
const TERMINAL_BET_STATUSES = new Set<ResultingStatus>(
  TERMINAL_BET_STATUS_VALUES
);
const PUBLICATION_STATE_PENDING = "PENDING";
const PUBLICATION_STATE_PUBLISHING = "PUBLISHING";
const PUBLICATION_STATE_PUBLISHED = "PUBLISHED";
// If a terminal publish claim is never confirmed (process crash between the
// broker confirming the publish and us persisting PUBLISHED), the sweep is
// allowed to reclaim it after this long so the slip can never get stuck
// forever. Downstream consumers must treat repeat settle-slip events for an
// already-terminal slip as no-ops (see bet/ moderation + settlement guards)
// so a reclaim that turns out to duplicate a successful publish stays safe.
const TERMINAL_CLAIM_STALE_MS = 30_000;

const slipLocks = new Map<string, Promise<void>>();

export interface SettlementPublishers {
  settleSlipPublisher: SettleSlipPublisher;
  settleSlipRowPublisher: SettleSlipRowPublisher;
}

interface StoredLiveSettlement {
  eventId: string;
  occurredAt: string;
  marketId: string;
  marketType?: LiveMarketType;
  marketVersion: number;
  settlementReason: LiveSettlementReason;
  settlementSequence: number;
  winningSide: TeamSide;
  winningSelection?: string;
}

interface StoredFinalScore {
  eventId: string;
  occurredAt: string;
  timeBasis?: string;
  homeScore: number;
  awayScore: number;
  home: string;
  away: string;
  correctScoreResult: string;
  oneCrossTwoResult: string;
}

interface RowDecision {
  occurredAt?: string;
  economicTimeAvailable?: boolean;
  result:
    | ResultingStatus.ROW_WIN
    | ResultingStatus.ROW_LOSS
    | ResultingStatus.ROW_VOID;
  removeRow?: boolean;
  winningSelection?: string;
  winningSide?: TeamSide;
  settlementReason?: LiveSettlementReason | TennisLiveSettlement["settlementReason"];
  settlementSequence?: number;
}

function normalizeBetKind(kind?: BetKind): BetKind {
  return kind === BetKind.LIVE ? BetKind.LIVE : BetKind.PRE_MATCH;
}

function resolveRowBetKind(bet: any, row: any): BetKind {
  return normalizeBetKind((row.betKind ?? bet.betKind) as BetKind | undefined);
}

function isLiveRow(bet: any, row: any): boolean {
  return resolveRowBetKind(bet, row) === BetKind.LIVE;
}

function isPreMatchRow(bet: any, row: any): boolean {
  return row.sport !== "TENNIS" && row.marketBet === undefined && !isLiveRow(bet, row) && PRE_MATCH_PRODUCTS.has(row.productName);
}

function inferMarketType(marketId: string): LiveMarketType | undefined {
  return Object.values(LiveMarketType).find((type) =>
    marketId.endsWith(`:${type}`)
  );
}

function buildStoredFinalScore(event: IEventResultEvent): StoredFinalScore {
  const oneCrossTwoResult =
    Number(event.data.homeScore) > Number(event.data.awayScore)
      ? event.data.home
      : Number(event.data.homeScore) < Number(event.data.awayScore)
        ? event.data.away
        : "draw";

  return {
    eventId: event.data.eventId,
    // Legacy ordering/settlement compatibility only. This first-receipt fallback
    // is explicitly NOT economic time and cannot authorize accounting credits.
    occurredAt: event.data.occurredAt
      ? marketDomainTime(event.data.occurredAt, "Final score occurrence") : new Date().toISOString(),
    timeBasis: event.data.occurredAt ? "SOURCE" : "LEGACY_FIRST_RECEIPT",
    homeScore: event.data.homeScore,
    awayScore: event.data.awayScore,
    home: event.data.home,
    away: event.data.away,
    correctScoreResult: `${event.data.homeScore} - ${event.data.awayScore}`,
    oneCrossTwoResult,
  };
}

function buildStoredLiveSettlement(
  update: ILiveEventUpdateEvent["data"],
  settlement: ILiveEventUpdateEvent["data"]["settlements"][number]
): StoredLiveSettlement {
  const currentMarket = update.markets.find(
    (market) => market.marketId === settlement.marketId
  );

  return {
    eventId: update.eventId,
    occurredAt: update.occurredAt,
    marketId: settlement.marketId,
    marketType:
      currentMarket?.marketType ?? inferMarketType(settlement.marketId),
    marketVersion: settlement.marketVersion,
    settlementReason: settlement.settlementReason,
    settlementSequence: settlement.settlementSequence,
    winningSide: settlement.winningSide,
    winningSelection: settlement.winningSelection ?? "",
  };
}

function dedupeRows(
  rows: SportPlaceBetEvent["data"]["rows"],
  defaultBetKind: BetKind
): any[] {
  const seen = new Set<string>();
  const normalizedRows: any[] = [];

  for (const row of rows) {
    if (seen.has(row.id)) {
      if (row.sport === "TENNIS" || normalizedRows.some(stored => stored.id === row.id && stored.sport === "TENNIS")) {
        throw new MarketValidationError("Duplicate tennis slip row identity");
      }
      continue;
    }

    seen.add(row.id);

    normalizedRows.push({
      eventId: row.eventId,
      eventName: row.eventName,
      oddsId: row.oddsId,
      oddsValue: row.oddsValue,
      oddsName: row.oddsName,
      productName: row.productName,
      productId: row.productId,
      timestamp: row.timestamp,
      eventTime: row.eventTime,
      id: row.id,
      betKind: normalizeBetKind(row.betKind ?? defaultBetKind),
      marketId: row.marketId,
      marketVersion: row.marketVersion,
      quoteVersion: row.quoteVersion,
      selectionId: row.selectionId,
      side: row.side,
      selectedAt: row.selectedAt ?? row.timestamp,
      quoteValidUntil: row.quoteValidUntil,
      ...placementTerms(row),
      winningSelection: "",
      resultingTimestamp: "",
      settlementPublicationState: "",
      pendingRemoval: false,
      result: ResultingStatus.ROW_NO_RESULT,
    });
  }

  return normalizedRows;
}

function inferBetKind(rows: any[], explicit?: BetKind): BetKind {
  if (explicit === BetKind.LIVE) {
    return BetKind.LIVE;
  }

  return rows.some((row) => row.betKind === BetKind.LIVE)
    ? BetKind.LIVE
    : BetKind.PRE_MATCH;
}

function isSettledBetStatus(status: string): boolean {
  return SETTLED_BET_STATUSES.has(status as ResultingStatus);
}

function hasPendingRowPublications(bet: any): boolean {
  return bet.rows.some(
    (row: any) =>
      row.result !== ResultingStatus.ROW_NO_RESULT
      && row.settlementPublicationState !== PUBLICATION_STATE_PUBLISHED
  );
}

async function withSlipLock<T>(
  slipId: string,
  action: () => Promise<T>
): Promise<T> {
  const previous = slipLocks.get(slipId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);

  slipLocks.set(slipId, chained);
  await previous;

  try {
    return await action();
  } finally {
    release();
    if (slipLocks.get(slipId) === chained) {
      slipLocks.delete(slipId);
    }
  }
}

function evaluatePreMatchDecision(
  row: any,
  result: StoredFinalScore
): RowDecision | null {
  switch (row.productName) {
    case "1X2":
      return {
        occurredAt: result.occurredAt,
        economicTimeAvailable: result.timeBasis === "SOURCE",
        result:
          row.oddsName === result.oneCrossTwoResult
            ? ResultingStatus.ROW_WIN
            : ResultingStatus.ROW_LOSS,
        winningSelection: result.oneCrossTwoResult,
      };
    case "Correct Score":
      return {
        occurredAt: result.occurredAt,
        economicTimeAvailable: result.timeBasis === "SOURCE",
        result:
          row.oddsName === result.correctScoreResult
            ? ResultingStatus.ROW_WIN
            : ResultingStatus.ROW_LOSS,
        winningSelection: result.correctScoreResult,
      };
    default:
      return null;
  }
}

function evaluateLiveDecision(
  row: any,
  settlement: StoredLiveSettlement
): RowDecision {
  if (settlement.settlementReason === LiveSettlementReason.MANUAL_VOID) {
    return {
      occurredAt: settlement.occurredAt,
      economicTimeAvailable: true,
      result: ResultingStatus.ROW_VOID,
      removeRow: true,
      winningSelection: settlement.winningSelection ?? "",
      winningSide: settlement.winningSide,
      settlementReason: settlement.settlementReason,
      settlementSequence: settlement.settlementSequence,
    };
  }

  const normalizedOddsName = String(row.oddsName ?? "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "_");
  const hasSelectionIdentity = Boolean(
    row.selectionId && settlement.winningSelection
  );
  const matchesSelection = hasSelectionIdentity
    ? row.selectionId === settlement.winningSelection
    : false;
  const matchesSide = hasSelectionIdentity
    ? false
    : row.side
      ? row.side === settlement.winningSide
      : normalizedOddsName === settlement.winningSide;

  return {
    occurredAt: settlement.occurredAt,
    economicTimeAvailable: true,
    result:
      matchesSelection || matchesSide
        ? ResultingStatus.ROW_WIN
        : ResultingStatus.ROW_LOSS,
    winningSelection: settlement.winningSelection ?? "",
    winningSide: settlement.winningSide,
    settlementReason: settlement.settlementReason,
    settlementSequence: settlement.settlementSequence,
  };
}

async function applyWinningDecision(
  bet: any,
  row: any,
  decision: RowDecision
): Promise<boolean> {
  const resultingTimestamp = decision.occurredAt ?? new Date().toISOString();
  const setFields: Record<string, unknown> = {
    "rows.$[target].result": ResultingStatus.ROW_WIN,
    "rows.$[target].winningSelection": decision.winningSelection ?? "",
    "rows.$[target].resultingTimestamp": resultingTimestamp,
    "rows.$[target].settlementPublicationState": PUBLICATION_STATE_PENDING,
    "rows.$[target].pendingRemoval": false,
  };

  if (decision.winningSide !== undefined) {
    setFields["rows.$[target].winningSide"] = decision.winningSide;
  }

  if (decision.settlementReason !== undefined) {
    setFields["rows.$[target].settlementReason"] = decision.settlementReason;
  }

  if (decision.settlementSequence !== undefined) {
    setFields["rows.$[target].settlementSequence"] =
      decision.settlementSequence;
  }

  const updatedBet = await Bet.findOneAndUpdate(
    {
      slipId: bet.slipId,
      status: ResultingStatus.BET_APPROVED,
      rows: {
        $elemMatch: {
          id: row.id,
          result: ResultingStatus.ROW_NO_RESULT,
        },
      },
    },
    {
      $set: setFields,
    },
    {
      new: true,
      arrayFilters: [
        {
          "target.id": row.id,
          "target.result": ResultingStatus.ROW_NO_RESULT,
        },
      ],
    }
  );

  return Boolean(updatedBet);
}

async function applyLossDecision(
  bet: any,
  row: any,
  decision: RowDecision
): Promise<boolean> {
  const resultingTimestamp = decision.occurredAt ?? new Date().toISOString();
  const setFields: Record<string, unknown> = {
    status: ResultingStatus.BET_LOSS,
    resultingTimestamp,
    terminalPublicationState: PUBLICATION_STATE_PENDING,
    accounting: unavailableAccounting(),
    "rows.$[target].result": ResultingStatus.ROW_LOSS,
    "rows.$[target].winningSelection": decision.winningSelection ?? "",
    "rows.$[target].resultingTimestamp": resultingTimestamp,
    "rows.$[target].settlementPublicationState": PUBLICATION_STATE_PENDING,
    "rows.$[target].pendingRemoval": false,
    "rows.$[remaining].result": ResultingStatus.ROW_VOID,
    "rows.$[remaining].winningSelection": "",
    "rows.$[remaining].resultingTimestamp": resultingTimestamp,
    "rows.$[remaining].settlementReason":
      LiveSettlementReason.ACCUMULATOR_SETTLED,
    "rows.$[remaining].settlementPublicationState":
      PUBLICATION_STATE_PENDING,
    "rows.$[remaining].pendingRemoval": false,
  };

  if (decision.winningSide !== undefined) {
    setFields["rows.$[target].winningSide"] = decision.winningSide;
  }

  if (decision.settlementReason !== undefined) {
    setFields["rows.$[target].settlementReason"] = decision.settlementReason;
  }

  if (decision.settlementSequence !== undefined) {
    setFields["rows.$[target].settlementSequence"] =
      decision.settlementSequence;
  }

  const updatedBet = await Bet.findOneAndUpdate(
    {
      slipId: bet.slipId,
      status: ResultingStatus.BET_APPROVED,
      rows: {
        $elemMatch: {
          id: row.id,
          result: ResultingStatus.ROW_NO_RESULT,
        },
      },
    },
    {
      $set: setFields,
    },
    {
      new: true,
      arrayFilters: [
        {
          "target.id": row.id,
          "target.result": ResultingStatus.ROW_NO_RESULT,
        },
        {
          "remaining.id": { $ne: row.id },
          "remaining.result": ResultingStatus.ROW_NO_RESULT,
        },
      ],
    }
  );

  return Boolean(updatedBet);
}

async function applyVoidDecision(
  bet: any,
  row: any,
  decision: RowDecision
): Promise<boolean> {
  const resultingTimestamp = decision.occurredAt ?? new Date().toISOString();
  const setFields: Record<string, unknown> = {
    "rows.$[target].result": ResultingStatus.ROW_VOID,
    "rows.$[target].winningSelection": decision.winningSelection ?? "",
    "rows.$[target].resultingTimestamp": resultingTimestamp,
    "rows.$[target].settlementPublicationState": PUBLICATION_STATE_PENDING,
    "rows.$[target].pendingRemoval": decision.removeRow === true,
  };

  if (decision.winningSide !== undefined) {
    setFields["rows.$[target].winningSide"] = decision.winningSide;
  }

  if (decision.settlementReason !== undefined) {
    setFields["rows.$[target].settlementReason"] = decision.settlementReason;
  }

  if (decision.settlementSequence !== undefined) {
    setFields["rows.$[target].settlementSequence"] =
      decision.settlementSequence;
  }

  const updatedBet = await Bet.findOneAndUpdate(
    {
      slipId: bet.slipId,
      status: ResultingStatus.BET_APPROVED,
      rows: {
        $elemMatch: {
          id: row.id,
          result: ResultingStatus.ROW_NO_RESULT,
        },
      },
    },
    {
      $set: setFields,
    },
    {
      new: true,
      arrayFilters: [
        {
          "target.id": row.id,
          "target.result": ResultingStatus.ROW_NO_RESULT,
        },
      ],
    }
  );

  return Boolean(updatedBet);
}

async function applyRowDecision(
  bet: any,
  row: any,
  decision: RowDecision
): Promise<boolean> {
  if (bet.cashBackFinancial || bet.accounting) {
    return mutateCashBackBet(
      bet._id,
      current => current.status === ResultingStatus.BET_APPROVED
        && current.rows.some(candidate => candidate.id === row.id && candidate.result === ResultingStatus.ROW_NO_RESULT),
      current => {
        const resultingTimestamp = decision.occurredAt ?? new Date().toISOString();
        const loss = decision.result === ResultingStatus.ROW_LOSS;
        const rows = current.rows.map(candidate => {
          const original = candidate.toObject();
          if (candidate.id === row.id) return {
            ...original, result: decision.result,
            winningSelection: decision.winningSelection ?? "",
            ...(decision.winningSide !== undefined ? { winningSide: decision.winningSide } : {}),
            ...(decision.settlementReason !== undefined ? { settlementReason: decision.settlementReason } : {}),
            ...(decision.settlementSequence !== undefined ? { settlementSequence: decision.settlementSequence } : {}),
            resultingTimestamp, settlementPublicationState: PUBLICATION_STATE_PENDING,
            pendingRemoval: decision.removeRow === true,
          };
          if (loss && candidate.result === ResultingStatus.ROW_NO_RESULT) return {
            ...original, result: ResultingStatus.ROW_VOID, winningSelection: "",
            resultingTimestamp, settlementReason: LiveSettlementReason.ACCUMULATOR_SETTLED,
            settlementPublicationState: PUBLICATION_STATE_PENDING, pendingRemoval: false,
          };
          return original;
        });
        return {
          status: loss ? ResultingStatus.BET_LOSS : ResultingStatus.BET_APPROVED,
          resolved: true,
          fields: {
            rows,
            accountingTimeUnavailable: current.accountingTimeUnavailable || decision.economicTimeAvailable !== true,
            accountingLatestResolvedAt: [current.accountingLatestResolvedAt, resultingTimestamp]
              .filter((time): time is string => Boolean(time)).sort().pop(),
            ...(loss ? { resultingTimestamp, terminalPublicationState: PUBLICATION_STATE_PENDING } : {}),
          },
        };
      }
    );
  }
  if (decision.result === ResultingStatus.ROW_LOSS) {
    return applyLossDecision(bet, row, decision);
  }

  if (decision.result === ResultingStatus.ROW_VOID) {
    return applyVoidDecision(bet, row, decision);
  }

  return applyWinningDecision(bet, row, decision);
}

function buildRowSettlement(
  bet: any,
  row: any
): SportSettleSlipRowEvent {
  if (row.sport === "TENNIS") {
    const data: ITennisSettleSlipRowEvent["data"] = {
      slipId: bet.slipId, slipRowId: row.id, sport: "TENNIS", eventId: row.eventId, oddsId: row.oddsId, productId: row.productId,
      betKind: row.betKind, result: row.result, settlementReason: row.settlementReason, winningSelection: row.winningSelection,
      ...(row.settlementSequence != null ? { settlementSequence: row.settlementSequence } : {}),
      ...(row.betKind === BetKind.LIVE ? { marketType: row.marketType, marketId: row.marketId,
        marketVersion: row.marketVersion, outcomeKey: row.outcomeKey } :
        row.marketBet ? { quoteId: row.marketBet.quoteId } : { productType: row.productType, outcomeKey: row.outcomeKey }),
    };
    assertTennisRowResult(row, data);
    return { data };
  }
  const settleRowData: ISettleSlipRowEvent["data"] = {
    slipId: bet.slipId,
    slipRowId: row.id,
    result: row.result,
    betKind: resolveRowBetKind(bet, row),
  };

  if (row.winningSelection !== undefined) {
    settleRowData.winningSelection = row.winningSelection;
  }

  if (row.winningSide !== undefined) {
    settleRowData.winningSide = row.winningSide;
  }

  if (row.marketId) {
    settleRowData.marketId = row.marketId;
  }

  if (row.marketType) {
    settleRowData.marketType = row.marketType;
  }

  if (typeof row.marketVersion === "number") {
    settleRowData.marketVersion = row.marketVersion;
  }

  if (row.settlementReason) {
    settleRowData.settlementReason = row.settlementReason;
  }

  if (typeof row.settlementSequence === "number") {
    settleRowData.settlementSequence = row.settlementSequence;
  }

  return { data: settleRowData };
}

async function publishPendingRowSettlements(
  bet: any,
  publishers: SettlementPublishers
): Promise<boolean> {
  if (bet.status === ResultingStatus.BET_CASH_BACK) return false;
  let publishedAny = false;

  for (const row of bet.rows) {
    if (
      row.result === ResultingStatus.ROW_NO_RESULT
      || row.settlementPublicationState === PUBLICATION_STATE_PUBLISHED
    ) {
      continue;
    }

    await publishers.settleSlipRowPublisher.publishWithConfirm(buildRowSettlement(bet, row));

    await Bet.updateOne(
      {
        slipId: bet.slipId,
        status: { $ne: ResultingStatus.BET_CASH_BACK },
      },
      {
        $inc: { __v: 1 },
        $set: {
          "rows.$[target].settlementPublicationState":
            PUBLICATION_STATE_PUBLISHED,
        },
      },
      {
        arrayFilters: [
          {
            "target.id": row.id,
            "target.settlementPublicationState": {
              $ne: PUBLICATION_STATE_PUBLISHED,
            },
          },
        ],
      }
    );

    publishedAny = true;
  }

  return publishedAny;
}

async function cleanupPublishedManualVoidRows(slipId: string): Promise<boolean> {
  const current = await Bet.findOne({ slipId });
  if (current && (current.cashBackFinancial || current.accounting)) {
    return mutateCashBackBet(
      current._id,
      bet => ACTIVE_SETTLEMENT_STATUS_VALUES.includes(bet.status as typeof ACTIVE_SETTLEMENT_STATUS_VALUES[number]) && bet.rows.some(
        row => row.pendingRemoval && row.settlementPublicationState === PUBLICATION_STATE_PUBLISHED
      ),
      bet => ({
        status: bet.status, resolved: true,
        fields: {
          accountingRemovedVoidRowIds: [...new Set([
            ...(bet.accountingRemovedVoidRowIds ?? []),
            ...bet.rows.filter(row => row.pendingRemoval && row.result === ResultingStatus.ROW_VOID
              && row.settlementPublicationState === PUBLICATION_STATE_PUBLISHED).map(row => row.id),
          ])],
          rows: bet.rows.filter(
            row => !(row.pendingRemoval && row.settlementPublicationState === PUBLICATION_STATE_PUBLISHED)
          ).map(row => row.toObject()),
        },
      })
    );
  }
  const result = await Bet.updateOne(
    {
      slipId,
      cashBackFinancial: { $exists: false },
      status: { $in: [...ACTIVE_SETTLEMENT_STATUS_VALUES] },
      rows: {
        $elemMatch: {
          pendingRemoval: true,
          settlementPublicationState: PUBLICATION_STATE_PUBLISHED,
        },
      },
    },
    {
      $pull: {
        rows: {
          pendingRemoval: true,
          settlementPublicationState: PUBLICATION_STATE_PUBLISHED,
        },
      },
    }
  );

  return result.modifiedCount > 0;
}

async function finalizeApprovedSlipIfReady(slipId: string): Promise<boolean> {
  const bet = await Bet.findOne({
    slipId,
    status: ResultingStatus.BET_APPROVED,
  });

  if (!bet) {
    return false;
  }

  if (
    bet.rows.some(
      (row: any) =>
        row.result === ResultingStatus.ROW_NO_RESULT
        || row.pendingRemoval
        || row.settlementPublicationState !== PUBLICATION_STATE_PUBLISHED
    )
  ) {
    return false;
  }

  const nonVoidRows = bet.rows.filter(
    (row: any) => row.result !== ResultingStatus.ROW_VOID
  );
  const nextStatus =
    nonVoidRows.length === 0
      ? ResultingStatus.BET_VOID
      : ResultingStatus.BET_WIN;

  if (bet.cashBackFinancial || bet.accounting) {
    return mutateCashBackBet(
      bet._id,
      current => current.status === ResultingStatus.BET_APPROVED && current.rows.every(
        row => row.result !== ResultingStatus.ROW_NO_RESULT && !row.pendingRemoval
          && row.settlementPublicationState === PUBLICATION_STATE_PUBLISHED
      ),
      current => ({
        status: current.rows.some(row => row.result !== ResultingStatus.ROW_VOID)
          ? ResultingStatus.BET_WIN : ResultingStatus.BET_VOID,
        resolved: true,
        fields: {
          resultingTimestamp: current.accountingLatestResolvedAt || new Date().toISOString(),
          terminalPublicationState: PUBLICATION_STATE_PENDING,
        },
      })
    );
  }

  const updatedBet = await Bet.findOneAndUpdate(
    {
      _id: bet._id,
      status: ResultingStatus.BET_APPROVED,
    },
    {
      $set: {
        status: nextStatus,
        resultingTimestamp: new Date().toISOString(),
        terminalPublicationState: PUBLICATION_STATE_PENDING,
        accounting: unavailableAccounting(),
      },
    },
    { new: true }
  );

  return Boolean(updatedBet);
}

async function confirmTerminalSettlement(
  bet: any,
  publishers: SettlementPublishers
): Promise<boolean> {
  if (
    !isSettledBetStatus(bet.status)
    || bet.terminalPublicationState === PUBLICATION_STATE_PUBLISHED
    || bet.rows.some(
      (row: any) =>
        row.pendingRemoval
        || row.result === ResultingStatus.ROW_NO_RESULT
        || row.settlementPublicationState !== PUBLICATION_STATE_PUBLISHED
    )
  ) {
    return false;
  }

  const now = new Date();
  const staleClaimBefore = new Date(now.getTime() - TERMINAL_CLAIM_STALE_MS);
  const claimId = randomUUID();

  // Durably claim the right to publish before we actually publish. This
  // gives us a tombstone (state + timestamp) that survives a crash, and
  // stops two concurrent reconcile passes (e.g. an event handler racing the
  // sweep worker) from both calling publishWithConfirm for the same slip.
  const claimedBet = await Bet.findOneAndUpdate(
    {
      _id: bet._id,
      $or: [
        {
          terminalPublicationState: {
            $exists: false,
          },
        },
        {
          terminalPublicationState: null,
        },
        {
          terminalPublicationState: {
            $in: ["", PUBLICATION_STATE_PENDING],
          },
        },
        {
          terminalPublicationState: PUBLICATION_STATE_PUBLISHING,
          $or: [
            {
              terminalPublicationClaimedAt: {
                $exists: false,
              },
            },
            {
              terminalPublicationClaimedAt: null,
            },
            {
              terminalPublicationClaimedAt: {
                $lte: staleClaimBefore,
              },
            },
          ],
        },
      ],
    },
    {
      $set: {
        terminalPublicationState: PUBLICATION_STATE_PUBLISHING,
        terminalPublicationClaimedAt: now,
        terminalPublicationClaimId: claimId,
      },
    },
    { new: true }
  );

  if (!claimedBet) {
    return false;
  }

  const data: ResultingSettleSlipEvent["data"] = {
    slipId: claimedBet.slipId,
    result: claimedBet.status,
    accounting: accountingEvidenceForBet(claimedBet, true),
  };
  const financial = claimedBet.cashBackFinancial;
  if (financial) {
    if (![BetStatus.WIN, BetStatus.LOSS, BetStatus.VOID].includes(financial.status)) {
      throw new Error("Terminal settlement has inconsistent cash-back financial status");
    }
    const status = financial.status;
    if (status !== BetStatus.WIN && status !== BetStatus.LOSS && status !== BetStatus.VOID) {
      throw new Error("Invalid remaining-principal settlement status");
    }
    data.cashBack = {
      settlementId: `${claimedBet.slipId}:${financial.revision}`,
      occurredAt: claimedBet.resultingTimestamp!,
      financial: {
        revision: financial.revision, status,
        originalStakeMinor: financial.originalStakeMinor,
        remainingStakeMinor: financial.remainingStakeMinor,
        cumulativeClosedStakeMinor: financial.cumulativeClosedStakeMinor,
        cumulativeReturnMinor: financial.cumulativeReturnMinor,
      },
      settlementBasisStakeMinor: financial.remainingStakeMinor,
    };
  }
  if (
    typeof claimedBet.resultingTimestamp === "string"
    && claimedBet.resultingTimestamp
  ) {
    data.occurredAt = claimedBet.resultingTimestamp;
  }

  try {
    await retainAccountingHistory(data.accounting, claimedBet.accountingLastMovement);
    await publishers.settleSlipPublisher.publishWithConfirm({
      data,
    });
  } catch (error) {
    // The publish definitely failed, so it is safe to release the claim
    // immediately rather than waiting out the stale-claim window.
    await Bet.updateOne(
      {
        _id: bet._id,
        terminalPublicationState: PUBLICATION_STATE_PUBLISHING,
        terminalPublicationClaimId: claimId,
      },
      {
        $set: {
          terminalPublicationState: PUBLICATION_STATE_PENDING,
        },
        $unset: {
          terminalPublicationClaimedAt: "",
          terminalPublicationClaimId: "",
        },
      }
    );

    throw error;
  }

  const updatedBet = await Bet.findOneAndUpdate(
    {
      _id: bet._id,
      terminalPublicationState: PUBLICATION_STATE_PUBLISHING,
      terminalPublicationClaimId: claimId,
    },
    {
      $set: {
        terminalPublicationState: PUBLICATION_STATE_PUBLISHED,
      },
      $unset: {
        terminalPublicationClaimedAt: "",
        terminalPublicationClaimId: "",
      },
    },
    { new: true }
  );

  return Boolean(updatedBet);
}

export async function archiveBet(finalizedBet: any): Promise<boolean> {
  if (finalizedBet.cashBackPending) return false;
  if ((finalizedBet.cashBackFinancial || finalizedBet.accounting) && finalizedBet.__v == null) {
    await Bet.updateOne(
      { _id: finalizedBet._id, $or: [{ __v: { $exists: false } }, { __v: null }] },
      { $set: { __v: 0 } }
    );
    finalizedBet = await Bet.findById(finalizedBet._id);
    if (!finalizedBet || finalizedBet.cashBackPending) return false;
  }
  if ((finalizedBet.cashBackFinancial || finalizedBet.accounting) && !finalizedBet.cashBackArchiving) {
    const sealed = await Bet.findOneAndUpdate(
      {
        _id: finalizedBet._id, __v: finalizedBet.__v,
        status: finalizedBet.status, terminalPublicationState: PUBLICATION_STATE_PUBLISHED,
        cashBackPending: { $exists: false }, cashBackArchiving: { $ne: true },
      },
      { $set: { cashBackArchiving: true }, $inc: { __v: 1 } },
      { new: true }
    );
    if (!sealed) return false;
    finalizedBet = sealed;
  }
  const jsonBet = finalizedBet.toObject();
  jsonBet.__v = finalizedBet.__v ?? 0;
  delete jsonBet._id;
  delete jsonBet.cashBackArchiving;

  await BetArchive.updateOne(
    { slipId: finalizedBet.slipId },
    { $setOnInsert: jsonBet },
    {
      upsert: true,
      runValidators: true,
      setDefaultsOnInsert: true,
    }
  );

  await clearPendingModerationResult(finalizedBet.slipId);

  const deleted = await Bet.deleteOne({
    _id: finalizedBet._id,
    status: finalizedBet.status,
    terminalPublicationState: PUBLICATION_STATE_PUBLISHED,
    cashBackPending: { $exists: false },
    ...(finalizedBet.cashBackFinancial || finalizedBet.accounting ? { cashBackArchiving: true, __v: finalizedBet.__v } : {}),
  });
  return deleted.deletedCount === 1;
}

async function archivePublishedBet(slipId: string): Promise<boolean> {
  const bet = await Bet.findOne({
    slipId,
    status: {
      $in: [...SETTLED_BET_STATUS_VALUES],
    },
    terminalPublicationState: PUBLICATION_STATE_PUBLISHED,
  });

  if (!bet) {
    return false;
  }
  if (bet.cashBackPending) return false;

  return archiveBet(bet);
}

export async function reconcileSlip(
  slipId: string,
  publishers: SettlementPublishers
): Promise<void> {
  await withSlipLock(slipId, async () => {
    while (true) {
      const bet = await Bet.findOne({ slipId });

      if (!bet) {
        return;
      }

      let progressed = false;

      if (hasPendingRowPublications(bet)) {
        if (await publishPendingRowSettlements(bet, publishers)) {
          progressed = true;
        }
      }

      if (await cleanupPublishedManualVoidRows(slipId)) {
        progressed = true;
      }

      if (await finalizeApprovedSlipIfReady(slipId)) {
        progressed = true;
      }

      const refreshedBet = await Bet.findOne({ slipId });

      if (!refreshedBet) {
        return;
      }

      if (await confirmTerminalSettlement(refreshedBet, publishers)) {
        progressed = true;
      }

      if (await archivePublishedBet(slipId)) {
        progressed = true;
      }

      if (!progressed) {
        return;
      }
    }
  });
}

/**
 * Finds slips whose terminal settlement has not fully converged: either fully
 * resulted but never finalized into a settled status, finalized but not yet
 * confirmed as published, or published but not yet archived. These slips
 * cannot always be
 * rediscovered by replaying the event that originally triggered them - e.g.
 * a manual-void row is removed from `rows` once published, so a later replay
 * of that same live update will no longer find a matching row. This sweep
 * lets the terminal settlement worker recover such slips independently of
 * any future event arriving for them.
 */
export async function findTerminalPendingSlipIds(
  limit: number = 100
): Promise<string[]> {
  const staleClaimBefore = new Date(Date.now() - TERMINAL_CLAIM_STALE_MS);
  const bets = await Bet.find({
    $or: [
      {
        status: {
          $in: [...SETTLED_BET_STATUS_VALUES],
        },
        $or: [
          {
            terminalPublicationState: PUBLICATION_STATE_PUBLISHED,
          },
          {
            terminalPublicationState: {
              $exists: false,
            },
          },
          {
            terminalPublicationState: null,
          },
          {
            terminalPublicationState: {
              $in: ["", PUBLICATION_STATE_PENDING],
            },
          },
          {
            terminalPublicationState: PUBLICATION_STATE_PUBLISHING,
            $or: [
              {
                terminalPublicationClaimedAt: {
                  $exists: false,
                },
              },
              {
                terminalPublicationClaimedAt: null,
              },
              {
                terminalPublicationClaimedAt: {
                  $lte: staleClaimBefore,
                },
              },
            ],
          },
        ],
      },
      {
        status: ResultingStatus.BET_APPROVED,
        rows: {
          $not: {
            $elemMatch: {
              $or: [
                { result: ResultingStatus.ROW_NO_RESULT },
                { pendingRemoval: true },
                {
                  settlementPublicationState: {
                    $ne: PUBLICATION_STATE_PUBLISHED,
                  },
                },
              ],
            },
          },
        },
      },
    ],
  })
    .select({ slipId: 1 })
    .limit(limit)
    .lean();

  return bets.map((bet: any) => bet.slipId as string);
}

async function settleApprovedPreMatchRows(
  bet: any,
  result: StoredFinalScore
): Promise<void> {
  for (const row of bet.rows) {
    if (
      row.eventId !== result.eventId
      || row.result !== ResultingStatus.ROW_NO_RESULT
      || !isPreMatchRow(bet, row)
    ) {
      continue;
    }

    const decision = evaluatePreMatchDecision(row, result);

    if (!decision) {
      continue;
    }

    const changed = await applyRowDecision(bet, row, decision);

    if (changed && decision.result === ResultingStatus.ROW_LOSS) {
      break;
    }
  }
}

async function settleApprovedLiveRows(
  bet: any,
  settlement: StoredLiveSettlement
): Promise<void> {
  for (const row of bet.rows) {
    if (
      row.sport === "TENNIS" || row.marketId !== settlement.marketId
      || row.marketVersion !== settlement.marketVersion
      || row.result !== ResultingStatus.ROW_NO_RESULT
      || !isLiveRow(bet, row)
    ) {
      continue;
    }

    if (
      settlement.marketType
      && row.marketType
      && row.marketType !== settlement.marketType
    ) {
      continue;
    }

    const decision = evaluateLiveDecision(row, settlement);
    const changed = await applyRowDecision(bet, row, decision);

    if (changed && decision.result === ResultingStatus.ROW_LOSS) {
      break;
    }
  }
}

async function replayFinalScoresForSlip(slipId: string): Promise<void> {
  const bet = await Bet.findOne({
    slipId,
    status: ResultingStatus.BET_APPROVED,
  });

  if (!bet) {
    return;
  }

  const eventIds = [...new Set(
    bet.rows
      .filter(
        (row: any) =>
          row.result === ResultingStatus.ROW_NO_RESULT && isPreMatchRow(bet, row)
      )
      .map((row: any) => row.eventId)
  )];

  if (eventIds.length === 0) {
    return;
  }

  const results = await FinalScoreLedger.find({
    sport: { $ne: "TENNIS" },
    eventId: { $in: eventIds },
  }).sort({
    occurredAt: 1,
    eventId: 1,
  });

  for (const result of results) {
    const currentBet = await Bet.findOne({
      slipId,
      status: ResultingStatus.BET_APPROVED,
    });

    if (!currentBet) {
      break;
    }

    await settleApprovedPreMatchRows(currentBet, result.toObject());
  }
}

async function replayLiveSettlementsForSlip(slipId: string): Promise<void> {
  const bet = await Bet.findOne({
    slipId,
    status: ResultingStatus.BET_APPROVED,
  });

  if (!bet) {
    return;
  }

  const keys = new Map<string, { marketId: string; marketVersion: number }>();

  for (const row of bet.rows) {
    if (
      row.sport === "TENNIS" || !isLiveRow(bet, row)
      || row.result !== ResultingStatus.ROW_NO_RESULT
      || !row.marketId
      || typeof row.marketVersion !== "number"
    ) {
      continue;
    }

    keys.set(`${row.marketId}:${row.marketVersion}`, {
      marketId: row.marketId,
      marketVersion: row.marketVersion,
    });
  }

  if (keys.size === 0) {
    return;
  }

  const settlements = await LiveSettlementLedger.find({
    sport: { $ne: "TENNIS" },
    $or: [...keys.values()].map((key) => ({
      marketId: key.marketId,
      marketVersion: key.marketVersion,
    })),
  }).sort({
    occurredAt: 1,
    settlementSequence: 1,
    marketId: 1,
    marketVersion: 1,
  });

  for (const settlement of settlements) {
    const currentBet = await Bet.findOne({
      slipId,
      status: ResultingStatus.BET_APPROVED,
    });

    if (!currentBet) {
      break;
    }

    await settleApprovedLiveRows(currentBet, settlement.toObject());
  }
}

async function replayStoredSettlementsForSlip(
  slipId: string,
  publishers: SettlementPublishers
): Promise<void> {
  await replayFinalScoresForSlip(slipId);
  await replayLiveSettlementsForSlip(slipId);
  await replayTennisRows(slipId);
  await replayCustomSettlementsForSlip(slipId);
  await reconcileSlip(slipId, publishers);
}

async function replayTennisRows(slipId: string) {
  const bet = await Bet.findOne({ slipId, status: ResultingStatus.BET_APPROVED, "rows.sport": "TENNIS" });
  if (!bet) return;
  for (const row of bet.rows) {
    if (row.sport !== "TENNIS" || row.result !== ResultingStatus.ROW_NO_RESULT) continue;
    const state = await TennisFinalLedger.findOne({ eventId: row.eventId, sport: "TENNIS" }).lean();
    if (!state) continue;
    if (row.home !== state.home || row.away !== state.away || row.eventTime !== state.kickoffAt) {
      throw new MarketValidationError("Tennis placement conflicts with fixture authority");
    }
    const final = payableTennisFinal(state);
    let decision: RowDecision;
    if (row.betKind === BetKind.LIVE) {
      const occurrence = await TennisLiveLedger.findOne({
        sport: "TENNIS", eventId: row.eventId, marketId: row.marketId, marketVersion: row.marketVersion,
      }).lean();
      if (!occurrence) continue;
      const s = occurrence.settlement;
      const { marketId, marketVersion, quoteVersion, quoteValidUntil, selectionId, targetLabel } = row;
      if (!marketId || !marketVersion || !quoteVersion || !quoteValidUntil || !selectionId || !targetLabel || row.marketType !== s.marketType) {
        throw new MarketValidationError("Missing or conflicting frozen tennis occurrence");
      }
      const result = gradeTennisLivePick({ sport: "TENNIS", home: state.home, away: state.away, eventId: row.eventId, betKind: BetKind.LIVE,
        marketType: s.marketType, target: row.target, targetLabel, marketId, marketVersion, quoteVersion, quoteValidUntil,
        selectionId, outcomeKey: tennisOutcomeKey(s.marketType, row.outcomeKey) }, row.eventId, s);
      decision = { result, occurredAt: occurrence.occurredAt, winningSelection: s.winningSelection,
        settlementReason: s.settlementReason, settlementSequence: s.settlementSequence };
    } else if (row.marketBet !== undefined) {
      const quote = parseTennisMarketBet(row.marketBet);
      if (quote.eventId !== row.eventId || quote.odds !== row.oddsValue) throw new MarketValidationError("Frozen tennis odds conflict");
      const manualPick = quote.selections.find(s => s.settlementMode === "MANUAL");
      if (manualPick && !final) continue; // Decision and trusted match closure may arrive in either order.
      const manual = manualPick ? await tennisManualGrade(row.eventId, manualPick) : undefined;
      if (manual && final && Date.parse(manual.occurredAt) < Math.max(Date.parse(state.kickoffAt), Date.parse(final.occurredAt))) {
        throw new MarketValidationError("Manual tennis decision predates match closure");
      }
      const outcomes = quote.selections.map(selection => {
        if (selection.settlementMode === "MANUAL") return manual?.result ?? "PENDING";
        if (final) return gradeTennisRule(selection.rule, final.result);
        if (selection.rule.kind === "OPENING_GAME_WINNER" && state.opening) return selection.rule.player === state.opening.winner ? "WIN" : "LOSS";
        return "PENDING";
      });
      const result = quote.kind === "BUILDER" ? gradeTennisBuilder(outcomes) : outcomes[0];
      if (result === "PENDING") continue;
      decision = { result: result === "WIN" ? ResultingStatus.ROW_WIN : result === "VOID" ? ResultingStatus.ROW_VOID : ResultingStatus.ROW_LOSS,
        occurredAt: manual?.occurredAt ?? final?.occurredAt ?? state.opening?.occurredAt, winningSelection: result === "WIN" ? row.oddsName : "",
        settlementReason: result === "VOID" ? "TENNIS_MANUAL_UNPROVED" : "TENNIS_DECIDED" };
    } else {
      const type = Object.values(TennisProductType).find(type => type === row.productType);
      if (!type) throw new MarketValidationError("Missing frozen tennis product");
      const opening = type === TennisProductType.OPENING_GAME_WINNER ? state.opening : undefined;
      if (!opening && !final) continue;
      const winner = opening?.winner ?? tennisFinalOutcome(type, final!.result);
      const voided = winner === "VOID_UNPROVED";
      decision = { occurredAt: opening?.occurredAt ?? final!.occurredAt,
        result: voided ? ResultingStatus.ROW_VOID : winner === tennisOutcomeKey(type, row.outcomeKey) ? ResultingStatus.ROW_WIN : ResultingStatus.ROW_LOSS,
        winningSelection: voided ? "" : winner, settlementReason: voided ? "TENNIS_MANUAL_UNPROVED" : "TENNIS_DECIDED" };
    }
    if (!decision.occurredAt) throw new MarketValidationError("Missing tennis economic time");
    const changed = await applyRowDecision(bet, row, { ...decision, economicTimeAvailable: true });
    if (changed && decision.result === ResultingStatus.ROW_LOSS) break;
  }
}

async function deliverTennisEvidence(state: TennisResultAuthority, publishers: SettlementPublishers, at?: string, settlements: TennisLiveSettlement[] = [], opening = false) {
  const final = payableTennisFinal(state);
  if (at && settlements.length) await persistTennisOccurrences(state, at, settlements);
  if (final && state.close) await persistTennisOccurrences(state, state.close.occurredAt, state.close.settlements);
  if (!final && !settlements.length && !opening) return;
  const bets = await Bet.find({ status: { $in: [...ACTIVE_SETTLEMENT_STATUS_VALUES] },
    rows: { $elemMatch: { sport: "TENNIS", eventId: state.eventId, ...(!final && !opening ? { marketId: { $in: settlements.map(s => s.marketId) } } : {}) } },
  }).select({ slipId: 1 }).lean();
  for (const { slipId } of bets) {
    await replayTennisRows(slipId);
    await reconcileSlip(slipId, publishers);
  }
}

async function replayCustomSettlementsForSlip(slipId: string): Promise<void> {
  const bet = await Bet.findOne({ slipId, status: ResultingStatus.BET_APPROVED });
  if (!bet) return;
  for (const row of bet.rows) {
    if (row.sport === "TENNIS" || row.marketBet === undefined || row.result !== ResultingStatus.ROW_NO_RESULT) continue;
    const quote = parseMarketBet(row.marketBet);
    if (quote.eventId !== row.eventId || quote.odds !== row.oddsValue || isLiveRow(bet, row)) {
      throw new MarketValidationError("Frozen market exposure does not match its stored row");
    }
    const manual = quote.selections.find(selection => selection.settlementMode === "MANUAL");
    let result: ReturnType<typeof evaluateMarketBetResult>;
    let occurredAt: string;
    let economicTimeAvailable: boolean;
    if (manual) {
      const ledger = await ManualMarketLedger.findOne({
        eventId: quote.eventId, marketId: manual.marketId, rulesRevision: manual.rulesRevision,
      }).lean();
      if (!ledger) continue;
      occurredAt = ledger.decision.decidedAt;
      economicTimeAvailable = true;
      const definition = parseMarketDefinition(ledger.template.definition);
      const outcome = definition.outcomes.find(item => item.key === manual.outcomeKey);
      if (ledger.template.id !== manual.templateId || ledger.template.version !== manual.templateVersion
        || definition.name !== manual.marketName || definition.terms !== manual.terms || outcome?.label !== manual.label) {
        throw new MarketValidationError("Manual result template does not match the accepted snapshot");
      }
      result = evaluateMarketBetResult(quote, {
        eventId: quote.eventId, manualDecision: parseManualMarketDecision(ledger.decision, definition),
      });
    } else {
      const score = await FinalScoreLedger.findOne({ eventId: quote.eventId, sport: { $ne: "TENNIS" } }).lean();
      if (!score) continue;
      occurredAt = score.occurredAt;
      economicTimeAvailable = score.timeBasis === "SOURCE";
      result = evaluateMarketBetResult(quote, {
        eventId: quote.eventId, finalScore: { home: score.homeScore, away: score.awayScore },
      });
    }
    if (result === null) continue;
    const decision: RowDecision = {
      occurredAt,
      economicTimeAvailable,
      result: result === "WIN" ? ResultingStatus.ROW_WIN
        : result === "LOSS" ? ResultingStatus.ROW_LOSS : ResultingStatus.ROW_VOID,
      winningSelection: result === "WIN" ? row.oddsName : "",
      removeRow: false,
    };
    const changed = await applyRowDecision(bet, row, decision);
    if (changed && result === "LOSS") break;
  }
}

export async function processManualMarketResult(
  event: ManualResultEvent,
  publishers: SettlementPublishers
): Promise<void> {
  const data = marketObject(event.data, ["decision", "template"], "Manual market result");
  const source = marketObject(data.template, ["id", "version", "definition", "publishedAt"], "Result template");
  const tennis = event.data.template?.definition?.schemaVersion === 2;
  const template = {
    id: marketKey(source.id, "Template id"), version: marketRevision(source.version),
    definition: tennis ? parseTennisMarketDefinition(source.definition) : parseMarketDefinition(source.definition),
    publishedAt: marketDomainTime(source.publishedAt, "Template publication time"),
  };
  const decision = (tennis ? parseTennisManualMarketDecision : parseManualMarketDecision)(data.decision, template.definition);
  const fingerprint = cashBackHash({ decision, template });
  const identity = { eventId: decision.eventId, marketId: decision.marketId, rulesRevision: decision.rulesRevision };
  try {
    await ManualMarketLedger.updateOne(identity, {
      $setOnInsert: { ...identity, fingerprint, decision, template, __v: 0 },
    }, { upsert: true });
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === 11000)) throw error;
  }
  const ledger = await ManualMarketLedger.findOne(identity).lean();
  if (!ledger || ledger.fingerprint !== fingerprint) throw new MarketValidationError("Conflicting immutable manual result");
  const bets = await Bet.find({
    status: { $in: [...ACTIVE_SETTLEMENT_STATUS_VALUES] },
    rows: { $elemMatch: {
      eventId: decision.eventId,
      sport: tennis ? "TENNIS" : { $in: [null, "FOOTBALL"] },
      "marketBet.selections": { $elemMatch: { marketId: decision.marketId, rulesRevision: decision.rulesRevision } },
    } },
  }).select({ slipId: 1 }).lean();
  for (const bet of bets) {
    if (tennis) await replayTennisRows(bet.slipId);
    else await replayCustomSettlementsForSlip(bet.slipId);
    await reconcileSlip(bet.slipId, publishers);
  }
}

async function discardArchivedPlacement(placedBet: CashBackBet | null): Promise<void> {
  if (!placedBet) return;
  await Bet.deleteOne({
    _id: placedBet._id, slipId: placedBet.slipId, status: ResultingStatus.BET_PENDING,
    cashBackPending: { $exists: false }, cashBackArchiving: { $ne: true },
  });
  const remaining = await Bet.findOne({ slipId: placedBet.slipId });
  if (remaining && !TERMINAL_BET_STATUSES.has(remaining.status)) {
    throw new Error("Archived slip retains a mutable placement");
  }
}

export async function upsertPlaceBet(
  event: SportPlaceBetEvent,
  publishers: SettlementPublishers
): Promise<void> {
  const { data } = event;

  const placementFingerprint = cashBackHash(data);
  const includesTennis = data.rows.some(row => row.sport === "TENNIS");
  const verifyPlacement = (stored: CashBackBet) => {
    if ((includesTennis || stored.rows.some(row => row.sport === "TENNIS"))
      && (stored.tennisPlacementFingerprint ?? stored.accountingBasis?.placementFingerprint) !== placementFingerprint) {
      throw new MarketValidationError("Conflicting immutable tennis placement");
    }
  };
  const archived = await BetArchive.findOne({ slipId: data.slipId });
  if (archived) {
    verifyPlacement(archived);
    await discardArchivedPlacement(await Bet.findOne({ slipId: data.slipId }));
    await clearPendingModerationResult(data.slipId);
    return;
  }

  const defaultBetKind = normalizeBetKind(data.betKind);
  const rows = dedupeRows(data.rows, defaultBetKind);
  const betKind = inferBetKind(rows, data.betKind);

  const placedBet = await Bet.findOneAndUpdate(
    {
      slipId: data.slipId,
    },
    {
      $setOnInsert: {
        ...cashBackPlacementState(data),
        ...accountingPlacementState(data),
        ...(includesTennis ? { tennisPlacementFingerprint: placementFingerprint } : {}),
        __v: 0,
        status: ResultingStatus.BET_PENDING,
        userId: data.userId,
        slipId: data.slipId,
        betKind,
        wager: data.wager,
        timestamp: event.timestamp ?? new Date().toISOString(),
        moderationTimestamp: "",
        resultingTimestamp: "",
        terminalPublicationState: "",
        rows,
      },
    },
    {
      upsert: true,
      new: true,
      runValidators: true,
      setDefaultsOnInsert: true,
    }
  );
  if (!placedBet) throw new Error("Missing authoritative placement after upsert");
  verifyPlacement(placedBet);

  // A duplicate may have observed no archive before the original was retired.
  // Never let that late upsert establish a second authoritative placement.
  const concurrentArchive = await BetArchive.findOne({ slipId: data.slipId });
  if (concurrentArchive) {
    await discardArchivedPlacement(placedBet);
    verifyPlacement(concurrentArchive);
    await clearPendingModerationResult(data.slipId);
    return;
  }

  if (
    await recoverPendingModerationForSlip(
      data.slipId,
      publishers,
      replayPendingModerationResult
    )
  ) {
    return;
  }

  const activeBet = await Bet.findOne({
    slipId: data.slipId,
  });

  if (activeBet?.status === ResultingStatus.BET_APPROVED) {
    await replayStoredSettlementsForSlip(data.slipId, publishers);
  }
}

export async function replayPendingModerationResult(
  event: IModerationResultEvent,
  publishers: SettlementPublishers
): Promise<PendingModerationReplayOutcome> {
  const { data } = event;

  const bet = await Bet.findOne({ slipId: data.slipId });
  if (await BetArchive.exists({ slipId: data.slipId })) return "RESOLVED";
  if (!bet) return "MISSING_AGGREGATE";

  if (TERMINAL_BET_STATUSES.has(bet.status)) {
    return "RESOLVED";
  }

  const nextStatus =
    data.result === ModerationStatus.APPROVED
      ? ResultingStatus.BET_APPROVED
      : ResultingStatus.BET_DECLINED;

  if (bet.cashBackFinancial) {
    if (data.betKind !== undefined && data.betKind !== bet.betKind) {
      throw new Error("Moderation cannot change a cash-back-aware placement kind");
    }
    await mutateCashBackBet(
      bet._id,
      current => [ResultingStatus.BET_PENDING, ResultingStatus.BET_APPROVED].includes(current.status)
        && current.status !== nextStatus,
      () => ({
        status: nextStatus, resolved: nextStatus === ResultingStatus.BET_DECLINED,
        fields: { moderationTimestamp: event.timestamp ?? new Date().toISOString() },
      }),
      "BET_NOT_CONFIRMED"
    );
    if (nextStatus === ResultingStatus.BET_APPROVED) await replayStoredSettlementsForSlip(data.slipId, publishers);
    return "RESOLVED";
  }

  const updatedBet = await Bet.findOneAndUpdate(
    {
      _id: bet._id,
      status: {
        $in: [ResultingStatus.BET_PENDING, ResultingStatus.BET_APPROVED],
      },
    },
    {
      $set: {
        status: nextStatus,
        betKind: normalizeBetKind(data.betKind ?? bet.betKind),
        moderationTimestamp: event.timestamp ?? new Date().toISOString(),
      },
    },
    { new: true }
  );

  if (!updatedBet) {
    const currentBet = await Bet.findById(bet._id);
    return !currentBet || TERMINAL_BET_STATUSES.has(currentBet.status)
      ? "RESOLVED"
      : "MISSING_AGGREGATE";
  }

  if (nextStatus === ResultingStatus.BET_APPROVED) {
    await replayStoredSettlementsForSlip(data.slipId, publishers);
  }

  return "RESOLVED";
}

export async function applyModerationResult(
  event: IModerationResultEvent,
  publishers: SettlementPublishers
): Promise<void> {
  const outcome = await replayPendingModerationResult(event, publishers);

  if (outcome === "MISSING_AGGREGATE") {
    await parkPendingModerationResult({
      ...event,
      data: {
        ...event.data,
        betKind: normalizeBetKind(event.data.betKind),
      },
    });
    return;
  }

  await clearPendingModerationResult(event.data.slipId);
}

export async function processFinalScore(
  event: SportResultEvent,
  publishers: SettlementPublishers
): Promise<void> {
  readEventSport(event.data.sport);
  if (event.data.sport === "TENNIS") {
    await deliverTennisEvidence(await recordTennisFinal({ ...event, data: event.data }), publishers);
    return;
  }
  if ("terminal" in event.data || "sets" in event.data || "result" in event.data) throw new MarketValidationError("Missing tennis final discriminator");
  const storedFinalScore = buildStoredFinalScore({ ...event, data: event.data });
  assertMarketScore(storedFinalScore.homeScore, storedFinalScore.awayScore);

  const authoritativeScore = await FinalScoreLedger.findOneAndUpdate(
    { eventId: storedFinalScore.eventId },
    { $setOnInsert: { ...storedFinalScore, __v: 0 } },
    {
      upsert: true,
      new: true,
      runValidators: true,
      setDefaultsOnInsert: true,
    }
  );
  if (!authoritativeScore) throw new Error("Final score authority was not persisted");
  if (readEventSport(authoritativeScore.sport) !== "FOOTBALL") throw new MarketValidationError("Conflicting final score sport");

  const bets = await Bet.find({
    status: {
      $in: [...ACTIVE_SETTLEMENT_STATUS_VALUES],
    },
    rows: {
      $elemMatch: {
        eventId: storedFinalScore.eventId,
        $or: [{ productName: { $in: [...PRE_MATCH_PRODUCTS] } }, { marketBet: { $exists: true } }],
      },
    },
  });

  const slipIds = new Set<string>();

  for (const bet of bets) {
    slipIds.add(bet.slipId);

    if (bet.status !== ResultingStatus.BET_APPROVED) {
      continue;
    }

    await settleApprovedPreMatchRows(bet, authoritativeScore.toObject());
    await replayCustomSettlementsForSlip(bet.slipId);
  }

  for (const slipId of slipIds) {
    await reconcileSlip(slipId, publishers);
  }
}

export async function processLiveUpdate(
  event: SportLiveUpdateEvent,
  publishers: SettlementPublishers
): Promise<void> {
  readEventSport(event.data.sport);
  if (event.data.sport === "TENNIS") {
    const d = event.data;
    const state = await recordTennisLive({ ...event, data: d });
    await deliverTennisEvidence(state, publishers, d.occurredAt, d.phase === "FULL_TIME" ? [] : d.settlements,
      d.incidents.some(i => i.type === "TENNIS_GAME_WON" && i.set === 1 && i.game === 1));
    return;
  }
  if ("tennisScore" in event.data) throw new MarketValidationError("Missing tennis live discriminator");
  const seenSettlements = new Set<string>();
  const slipIds = new Set<string>();

  for (const settlement of event.data.settlements) {
    const key = `${settlement.marketId}:${settlement.marketVersion}`;

    if (seenSettlements.has(key)) {
      continue;
    }

    seenSettlements.add(key);

    const storedSettlement = buildStoredLiveSettlement(event.data, settlement);

    const authoritativeSettlement = await LiveSettlementLedger.findOneAndUpdate(
      {
        marketId: storedSettlement.marketId,
        marketVersion: storedSettlement.marketVersion,
      },
      {
        $setOnInsert: { ...storedSettlement, __v: 0 },
      },
      {
        upsert: true,
        new: true,
        runValidators: true,
        setDefaultsOnInsert: true,
      }
    );
    if (!authoritativeSettlement) throw new Error("Live settlement authority was not persisted");
    if (readEventSport(authoritativeSettlement.sport) !== "FOOTBALL") throw new MarketValidationError("Conflicting live settlement sport");

    const bets = await Bet.find({
      status: {
        $in: [...ACTIVE_SETTLEMENT_STATUS_VALUES],
      },
      rows: {
        $elemMatch: {
          marketId: storedSettlement.marketId,
          marketVersion: storedSettlement.marketVersion,
        },
      },
    });

    for (const bet of bets) {
      slipIds.add(bet.slipId);

      if (bet.status !== ResultingStatus.BET_APPROVED) {
        continue;
      }

      await settleApprovedLiveRows(bet, authoritativeSettlement.toObject());
    }
  }

  for (const slipId of slipIds) {
    await reconcileSlip(slipId, publishers);
  }
}
