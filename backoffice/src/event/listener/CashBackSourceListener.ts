import { ConsumeMessage } from "amqplib";
import {
  AListener,
  APublisher, EventSport,
  ICashBackSourceReplyEvent,
  ICashBackSourceRequestEvent,
  QueueNames,
} from "@betstan/common";
import { handleCashBackSourceRequest } from "../../service/CashBackSourceService";

class CashBackSourceReplyPublisher extends APublisher<ICashBackSourceReplyEvent<EventSport>> {
  queue = QueueNames.CASH_BACK_SOURCE_REPLY;
  serviceName = "backoffice_cash_back_source_reply";
}

export class CashBackSourceListener extends AListener<ICashBackSourceRequestEvent<EventSport>> {
  queue = QueueNames.CASH_BACK_SOURCE_REQUEST;
  serviceName = "backoffice_cash_back_source";
  private readonly publisher = new CashBackSourceReplyPublisher(this.connection);

  async init(): Promise<void> {
    await super.init();
    await this.channel.prefetch(1);
    await this.publisher.initConfirmChannel();
  }

  async onMessage(event: ICashBackSourceRequestEvent<EventSport>, message: ConsumeMessage): Promise<void> {
    if (event?.sender !== "resulting_cash_back_source" || !["BACKOFFICE", "GAMEMASTER"].includes(event.data?.participant?.owner)) {
      console.error("backoffice_cash_back_invalid_sender");
      this.channel.nack(message, false, false);
      return;
    }
    if (event.data?.participant?.owner === "GAMEMASTER") {
      this.ack(message);
      return;
    }
    try {
      const reply = await handleCashBackSourceRequest(event.data);
      await this.publisher.publishWithConfirm({ data: reply });
    } catch {
      // The coordinator retries this durable obligation unchanged.
      this.channel.nack(message, false, false);
      return;
    }
    this.ack(message);
  }
}
