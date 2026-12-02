import { AListener, IMarketConfiguredEvent, MarketValidationError, QueueNames, TennisMarketConfiguration } from "@betstan/common";
import { ConsumeMessage } from "amqplib";
import { storeMarketConfiguration } from "../../service/MarketProjectionService";

type ConfiguredEvent = { data: IMarketConfiguredEvent["data"] | TennisMarketConfiguration };
export class MarketConfiguredListener extends AListener<ConfiguredEvent> {
  serviceName = "event_market_configured";
  queue = QueueNames.MARKET_CONFIGURED;

  async init(): Promise<void> {
    await super.init();
    await this.channel.prefetch(1);
  }

  async onMessage(event: ConfiguredEvent, message: ConsumeMessage): Promise<void> {
    try {
      await storeMarketConfiguration(event.data);
      this.ack(message);
    } catch (error) {
      console.error("market_configuration_not_applied", error);
      this.channel.nack(message, false, !(error instanceof MarketValidationError));
    }
  }
}
