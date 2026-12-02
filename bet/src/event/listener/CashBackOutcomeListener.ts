import { ConsumeMessage } from "amqplib";
import { AListener, EventSport, ICashBackOutcomeEvent, QueueNames } from "@betstan/common";
import { getCashBackFacade } from "../../service/CashBackFacade";

export class CashBackOutcomeListener extends AListener<ICashBackOutcomeEvent<EventSport>> {
  queue = QueueNames.CASH_BACK_OUTCOME;
  serviceName = "bet_cash_back_outcome";

  async init(): Promise<void> {
    await super.init();
    await this.channel.prefetch(1);
  }

  async onMessage(event: ICashBackOutcomeEvent<EventSport>, message: ConsumeMessage): Promise<void> {
    if (event?.sender !== "resulting_cash_back_outcome" ||
      !["QUOTED", "UNAVAILABLE", "ACCEPTED", "REJECTED"].includes(event.data?.outcome)) {
      console.error("bet_cash_back_invalid_outcome_sender");
      this.channel.nack(message, false, false);
      return;
    }
    try { await getCashBackFacade(this.connection).receiveOutcome(event.data); }
    catch {
      // Bet keeps QUOTE_PENDING/CONFIRM_PENDING and repeats its request.
      this.channel.nack(message, false, false);
      return;
    }
    this.ack(message);
  }
}
