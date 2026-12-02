import { AListener, IMarketPublishedEvent, MarketValidationError, parseEventMarketConfiguration, QueueNames, TennisMarketPublication } from "@betstan/common";
import { ConsumeMessage } from "amqplib";
import { Event } from "../../model/Event";
import { projectTennisPublication } from "../../service/TennisPublicationProjection";

type PublicationEvent = { sender?: string; data: IMarketPublishedEvent["data"] | TennisMarketPublication };
export class MarketPublishedListener extends AListener<PublicationEvent> {
  serviceName = "backoffice_market_published";
  queue = QueueNames.MARKET_PUBLISHED;

  async init(): Promise<void> {
    await super.init();
    await this.channel.prefetch(1);
  }

  async onMessage({ data, sender }: PublicationEvent, message: ConsumeMessage) {
    try {
      if (data.schemaVersion === 2) {
        if (sender !== "event_market_published") throw new MarketValidationError("Wrong tennis market publisher");
        await projectTennisPublication(data);
      } else await this.apply(data);
      this.channel.ack(message);
    } catch (error) {
      const retry = !(error instanceof MarketValidationError);
      if (retry) await new Promise(resolve => setTimeout(resolve, 100)); // fixture fanout or a short source hold
      console.error("market_publication_not_applied", error);
      this.channel.nack(message, false, retry);
    }
  }

  private async apply(data: IMarketPublishedEvent["data"]) {
    if (data.kind === "MODEL_RETAINED") return;
    if (data.schemaVersion !== 1) throw new MarketValidationError("Unsupported market publication");
    const filter = {
      eventId: data.eventId, sport: { $in: [null, "FOOTBALL"] },
      customMarkets: { $elemMatch: { marketId: data.marketId, revision: data.revision, status: "PUBLISHING" } },
    };
    if (data.kind === "MARKET_AVAILABLE") {
      const configuration = parseEventMarketConfiguration(data.configuration);
      if (configuration.marketId !== data.marketId || configuration.eventId !== data.eventId
        || configuration.revision !== data.revision) throw new MarketValidationError("Market publication identity mismatch");
      await Event.updateOne({
        ...filter,
        customMarkets: { $elemMatch: { ...filter.customMarkets.$elemMatch, configuration } },
      }, { $set: {
        "customMarkets.$.status": "PUBLISHED",
        "customMarkets.$.publishedConfiguration": configuration,
      }, $unset: { "customMarkets.$.publicationError": 1 } });
    } else if (data.kind === "MARKET_REJECTED") {
      await Event.updateOne(filter, { $set: {
        "customMarkets.$.status": "REJECTED", "customMarkets.$.publicationError": data.reason,
      } });
    } else {
      throw new MarketValidationError("Unknown market publication kind");
    }
  }
}
