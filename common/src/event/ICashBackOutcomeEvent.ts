import { IEvent } from "./IEvent";
import type { EventSport } from "./Tennis";
import {
  CashBackAcceptedReceipt,
  CashBackOperationIdentity,
  CashBackOriginalManifest,
  CashBackQuote,
  CashBackRejectedReceipt,
  CashBackSelectionQuote,
  CashBackUnavailableReason,
} from "./CashBack";
import { CashBackSourceSnapshot } from "./ICashBackSourceEvent";
import { BetAccountingEvidence } from "../accounting/BetAccounting";

/** Internal offer proof; never forward this wholesale as a public HTTP DTO. */
export interface CashBackQuoteEvidence<S extends EventSport = "FOOTBALL"> {
  readonly quoteFingerprint: string;
  readonly originalManifest: CashBackOriginalManifest<S>;
  /** Validated against retained original selections AND monotonic resolved/void evidence. */
  readonly anySelectionResolved: false;
  readonly currentQuotes: readonly [CashBackSelectionQuote<S>, ...CashBackSelectionQuote<S>[]];
  /** Both owners for every selected event, ordered by (eventId, owner). */
  readonly sources: readonly [CashBackSourceSnapshot<S>, ...CashBackSourceSnapshot<S>[]];
}

/** Resulting -> Bet. Offers/unavailability cannot be mistaken for a durable decision. */
export interface ICashBackOutcomeEvent<S extends EventSport = "FOOTBALL"> extends IEvent {
  data: { readonly operation: CashBackOperationIdentity } & (
    | {
        readonly outcome: "QUOTED";
        readonly quote: CashBackQuote;
        readonly evidence: CashBackQuoteEvidence<S>;
        readonly receipt?: never;
      }
    | {
        readonly outcome: "UNAVAILABLE";
        readonly reason: CashBackUnavailableReason;
        readonly occurredAt: string;
        readonly quote?: never;
        readonly receipt?: never;
      }
    | {
        readonly outcome: "ACCEPTED";
        readonly receipt: CashBackAcceptedReceipt;
        readonly accounting?: BetAccountingEvidence;
        readonly receiptFingerprint: string;
        readonly quote?: never;
      }
    | {
        readonly outcome: "REJECTED";
        readonly receipt: CashBackRejectedReceipt;
        readonly receiptFingerprint: string;
        readonly quote?: never;
      }
  );
}
