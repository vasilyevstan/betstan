import express, { NextFunction, Request, Response } from "express";
import { confirmedFixtureFilter, Event } from "../model/Event";
import {
  BadRequestError,
  BetKind,
  BettingStatus,
  EventPhase,
  EventVisibility,
  LiveMarketStatus,
  messengerWrapper,
  TennisProductType, TennisLiveMarketType, parseTennisMarketTarget, tennisLiveMarketId, tennisOutcomeKey,
} from "@betstan/common";
import { LiveMarketType, TeamSide } from "../compat/LiveContract";
import EventOddsSelectedPublisher from "../messaging/publisher/EventOddsSelectedPublisher";
import { verifyAdminRequest } from "../service/VerifyAdminSession";
import { refreshGuestCookie, resolveOddsPrincipal } from "../service/GuestIdentity";
import { reportOddsSelected } from "../service/TelemetryReporter";

const router = express.Router();

const reportAcceptedSelection = (req: Request, occurredAt: Date): void => {
  try {
    reportOddsSelected(Boolean(req.currentUser?.id), occurredAt);
  } catch {
    console.error("event_telemetry_publish_failed");
  }
};

const LIVE_MARKET_NAMES: Record<LiveMarketType, string> = {
  [LiveMarketType.NEXT_YELLOW_CARD]: "Next Yellow Card",
  [LiveMarketType.NEXT_RED_CARD]: "Next Red Card",
  [LiveMarketType.NEXT_CORNER]: "Next Corner Kick",
  [LiveMarketType.NEXT_PENALTY]: "Next Penalty",
  [LiveMarketType.NEXT_THROW_IN]: "Next Throw-In",
  [LiveMarketType.NEXT_FREE_KICK]: "Next Free Kick",
  [LiveMarketType.NEXT_GOAL_KICK]: "Next Goal Kick",
  [LiveMarketType.HALF_TIME_RESULT]: "Half Time Result",
  [LiveMarketType.SECOND_HALF_TIME_RESULT]: "Second Half Time Result",
  [LiveMarketType.SECOND_HALF_SCORE]: "Second Half Score",
  [LiveMarketType.KICKOFF_TEAM]: "Kickoff Team",
  [LiveMarketType.FIRST_MINUTE_GOAL]: "Goal In First Minute",
};

/**
 * The two pre-kickoff live-slip markets are the only markets ever published
 * under phase PRE_MATCH; every other live market requires a genuinely
 * in-play phase.
 */
const PRE_KICKOFF_MARKET_TYPES = new Set<LiveMarketType>([
  LiveMarketType.KICKOFF_TEAM,
  LiveMarketType.FIRST_MINUTE_GOAL,
]);

const isTennisMarket = (type: LiveMarketType | TennisLiveMarketType): type is TennisLiveMarketType =>
  type.startsWith("TENNIS_");

let _publisher: EventOddsSelectedPublisher | null = null;
const getPublisher = async (): Promise<EventOddsSelectedPublisher> => {
  if (!_publisher) {
    _publisher = new EventOddsSelectedPublisher(messengerWrapper.connection);
    await _publisher.init();
  }
  return _publisher;
};

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const parseInteger = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    return Number(value);
  }
  return null;
};

const isLiveSelectionPhase = (
  phase: string | undefined,
  marketType?: string
): boolean => {
  if (phase === undefined || phase === EventPhase.FULL_TIME) {
    return false;
  }
  if (phase === EventPhase.PRE_MATCH) {
    // Pre-kickoff candidacy: only the two dedicated pre-kickoff markets are
    // selectable while the event is still in phase PRE_MATCH.
    return [...PRE_KICKOFF_MARKET_TYPES].some(type => type === marketType);
  }
  return true;
};

const getSelectionName = (
  side: TeamSide,
  event: { home?: string | null; away?: string | null }
): string => {
  if (side === TeamSide.HOME) {
    return event.home || TeamSide.HOME;
  }
  if (side === TeamSide.AWAY) {
    return event.away || TeamSide.AWAY;
  }
  if (side === TeamSide.DRAW) {
    return "Draw";
  }
  if (side === TeamSide.YES) {
    return "Yes";
  }
  if (side === TeamSide.NO) {
    return "No";
  }
  return "None";
};

const getEventTime = (event: {
  time?: Date | string;
  live?: { kickoffAt?: string | null } | null;
}): string => {
  if (event.time instanceof Date) {
    return event.time.toISOString();
  }
  if (typeof event.time === "string") {
    return event.time;
  }
  return event.live?.kickoffAt || new Date().toISOString();
};

const hasPrematchStarted = (event: {
  time?: Date | string;
  live?: { phase?: string; kickoffAt?: string | null } | null;
}): boolean => {
  if (event.live && isLiveSelectionPhase(event.live.phase)) {
    return true;
  }

  const kickoffSource =
    event.live?.kickoffAt || (event.time instanceof Date ? event.time : event.time);
  if (!kickoffSource) {
    return false;
  }

  const kickoffAt = new Date(kickoffSource);
  return !Number.isNaN(kickoffAt.getTime()) && Date.now() >= kickoffAt.getTime();
};

const isLiveSelectionRequest = (body: Record<string, unknown>): boolean =>
  [
    body.marketId,
    body.marketVersion,
    body.quoteVersion,
    body.selectionId,
  ].some((value) => value !== undefined);

const isQuoteValidAt = (
  validUntil: unknown,
  selectedAt: Date
): validUntil is string => {
  if (!isNonEmptyString(validUntil)) {
    return false;
  }

  const validUntilMs = Date.parse(validUntil);
  return Number.isFinite(validUntilMs) && selectedAt.getTime() < validUntilMs;
};

router.post(
  "/api/event/odds",
  async (req: Request, res: Response, next: NextFunction) => {
    const body = req.body as Record<string, unknown>;
    const { eventId, productId, oddsId, marketId, selectionId } = body;
    const marketVersion = parseInteger(body.marketVersion);
    const quoteVersion = parseInteger(body.quoteVersion);

    if (!isNonEmptyString(eventId)) {
      return next(new BadRequestError("eventId must be provided"));
    }

    const event = await Event.findOne({ eventId, ...confirmedFixtureFilter }).lean();

    if (!event) {
      return next(new BadRequestError("Event not found"));
    }

    if (event.visibility === EventVisibility.OFFLINE) {
      try {
        const adminStatus = await verifyAdminRequest(req);
        if (adminStatus !== 204) {
          return res.status(adminStatus).send({
            errors: [{
              message:
                adminStatus === 401
                  ? "Authentication required"
                  : "Administrator role required",
            }],
          });
        }
      } catch (_error) {
        console.error("Offline event authorization failed");
        return res.status(503).send({
          errors: [{ message: "Authorization service unavailable" }],
        });
      }
    }

    if (isLiveSelectionRequest(body)) {
      if (event.liveEnabled === false) {
        return next(new BadRequestError("This event is pre-match only"));
      }
      if (
        !isNonEmptyString(marketId) ||
        !isNonEmptyString(selectionId) ||
        marketVersion === null ||
        quoteVersion === null
      ) {
        return next(
          new BadRequestError(
            "Live selections require marketId, selectionId, marketVersion and quoteVersion"
          )
        );
      }

      const live = event.live;
      const selectedMarket =
        live && Array.isArray(live.currentMarkets)
          ? live.currentMarkets.find((market) => market.marketId === marketId)
          : undefined;

      if (
        !live ||
        !isLiveSelectionPhase(live.phase, selectedMarket?.marketType) ||
        live.bettingStatus !== BettingStatus.OPEN
      ) {
        return next(new BadRequestError("Live betting is not open for this event"));
      }

      if (!selectedMarket) {
        return next(new BadRequestError("Market does not exist"));
      }

      if (selectedMarket.status !== LiveMarketStatus.OPEN) {
        return next(new BadRequestError("Market is not open"));
      }

      if (
        selectedMarket.marketVersion !== marketVersion ||
        selectedMarket.quoteVersion !== quoteVersion
      ) {
        return next(new BadRequestError("Market version mismatch"));
      }

      const selectedAt = new Date();
      const quoteValidUntil = selectedMarket.quoteValidUntil;
      if (!isQuoteValidAt(quoteValidUntil, selectedAt)) {
        return next(new BadRequestError("Live quote is stale"));
      }

      const selectedSelection = selectedMarket.selections.find(
        (marketSelection) => marketSelection.selectionId === selectionId
      );

      if (!selectedSelection) {
        return next(new BadRequestError("Selection does not exist"));
      }

      const publisher = await getPublisher();
      const principal = resolveOddsPrincipal(req);
      const liveType = Object.values(LiveMarketType).find(type => type === selectedMarket.marketType);
      const tennisType = Object.values(TennisLiveMarketType).find(type => type === selectedMarket.marketType);
      const common = {
          userId: principal.userId,
          eventId: event.eventId,
          eventName: event.name,
          oddsId: `${selectedMarket.marketId}:${selectedSelection.selectionId}`,
          oddsValue: selectedSelection.odds,
          oddsName:
            selectedSelection.label
            || getSelectionName(selectedSelection.side, event),
          productName: liveType ? LIVE_MARKET_NAMES[liveType] : tennisType
            ? tennisType.slice(7).toLowerCase().replace(/_/g, " ") : selectedMarket.marketType,
          productId: selectedMarket.marketId,
          eventTime: getEventTime(event),
          betKind: BetKind.LIVE as const,
          marketId: selectedMarket.marketId,
          marketVersion: selectedMarket.marketVersion,
          quoteVersion: selectedMarket.quoteVersion,
          selectionId: selectedSelection.selectionId,
          side: selectedSelection.side,
          selectedAt: selectedAt.toISOString(),
          quoteValidUntil,
      };
      if (event.sport === "TENNIS") {
        if (!tennisType || live.phase !== "TENNIS_PLAY" || !event.home || !event.away || !selectedMarket.targetLabel) {
          return next(new BadRequestError("Invalid live tennis market"));
        }
        const target = parseTennisMarketTarget(tennisType, selectedMarket.target);
        const prefix = `${tennisLiveMarketId(eventId, tennisType, target)}:${marketVersion}:`;
        if (selectedMarket.marketId !== tennisLiveMarketId(eventId, tennisType, target) || !selectionId.startsWith(prefix)) {
          return next(new BadRequestError("Invalid tennis occurrence"));
        }
        publisher.publish({ data: { ...common, sport: "TENNIS", marketType: tennisType, home: event.home, away: event.away,
          target, targetLabel: selectedMarket.targetLabel, outcomeKey: tennisOutcomeKey(tennisType, selectionId.slice(prefix.length)) } });
      } else {
        if (isTennisMarket(selectedMarket.marketType) || live.phase === "TENNIS_PLAY") return next(new BadRequestError("Market does not belong to this sport"));
        publisher.publish({ data: { ...common, marketType: selectedMarket.marketType } });
      }

      refreshGuestCookie(req, res, principal);
      reportAcceptedSelection(req, selectedAt);
      res.sendStatus(200);
      return;
    }

    if (!isNonEmptyString(productId) || !isNonEmptyString(oddsId)) {
      return next(new BadRequestError("productId and oddsId must be provided"));
    }

    if (event.sport === "TENNIS" && event.status === "RESULTED") {
      return next(new BadRequestError("This tennis match has finished"));
    }
    if (hasPrematchStarted(event)) {
      return next(new BadRequestError("Pre-match selections close at kickoff"));
    }

    const selectedProduct = Array.isArray(event.products)
      ? event.products.find((eventProduct) => eventProduct.id === productId)
      : undefined;

    if (!selectedProduct) {
      return next(new BadRequestError("Product does not exist"));
    }

    const selectedOdds = Array.isArray(selectedProduct.odds)
      ? selectedProduct.odds.find((eventOdds) => eventOdds.id === oddsId)
      : undefined;

    if (!selectedOdds) {
      return next(new BadRequestError("Odds does not exist"));
    }

    const publisher = await getPublisher();
    const principal = resolveOddsPrincipal(req);
    const selectedAt = new Date();

    const data = {
        userId: principal.userId,
        eventId: event.eventId,
        eventName: event.name,
        oddsId: selectedOdds.id,
        oddsValue: selectedOdds.value as number,
        oddsName: selectedOdds.name as string,
        productName: selectedProduct.name,
        productId: selectedProduct.id,
        eventTime: getEventTime(event),
        betKind: BetKind.PRE_MATCH as const,
        selectedAt: selectedAt.toISOString(),
    };
    if (event.sport === "TENNIS") {
      const productType = Object.values(TennisProductType).find(type => type === selectedProduct.type);
      if (!productType || !event.home || !event.away) return next(new BadRequestError("Invalid tennis product"));
      const outcomeKey = tennisOutcomeKey(productType, selectedOdds.outcomeKey);
      if (outcomeKey === "YES" || outcomeKey === "NO") return next(new BadRequestError("Invalid tennis pre-match outcome"));
      publisher.publish({ data: { ...data, sport: "TENNIS", home: event.home, away: event.away, productType, outcomeKey } });
    } else {
      if (selectedOdds.outcomeKey !== undefined || Object.values(TennisProductType).some(type => type === selectedProduct.type)) {
        return next(new BadRequestError("Product does not belong to this sport"));
      }
      publisher.publish({ data });
    }

    refreshGuestCookie(req, res, principal);
    reportAcceptedSelection(req, selectedAt);
    res.sendStatus(200);
  }
);

export { router as EventOddsClicked };
