import { APublisher, IMarketConfiguredEvent, IMarketSettledEvent, QueueNames, TennisMarketConfiguration, TennisMarketTemplateVersion } from "@betstan/common";

export class MarketConfiguredPublisher extends APublisher<{ data: IMarketConfiguredEvent["data"] | TennisMarketConfiguration }> {
  serviceName = "backoffice_market_configured";
  queue = QueueNames.MARKET_CONFIGURED;
}

export class MarketSettledPublisher extends APublisher<{ data: { decision: IMarketSettledEvent["data"]["decision"]; template: IMarketSettledEvent["data"]["template"] | TennisMarketTemplateVersion } }> {
  serviceName = "backoffice_market_settled";
  queue = QueueNames.MARKET_SETTLED;
}
