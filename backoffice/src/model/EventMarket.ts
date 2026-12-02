import {
  EventMarketConfiguration, ManualMarketDecision, MarketPricingInstruction, MarketTemplateVersion, TennisMarketConfiguration, TennisMarketTemplateVersion, TennisMarketPublication,
} from "@betstan/common";
import { Schema } from "mongoose";
import { MarketLayout } from "../service/MarketLayout";

export interface EventMarket {
  marketId: string;
  creationFingerprint: string;
  revision: number;
  rulesRevision: number;
  template: MarketTemplateVersion | TennisMarketTemplateVersion;
  layout?: MarketLayout;
  parameters: Record<string, number>;
  availability: "OPEN" | "SUSPENDED";
  pricing?: MarketPricingInstruction;
  status: "DRAFT" | "PUBLISHING" | "PUBLISHED" | "REJECTED";
  configuredAt: string;
  configuration?: EventMarketConfiguration | TennisMarketConfiguration;
  publishedConfiguration?: EventMarketConfiguration | TennisMarketConfiguration;
  publishedMarket?: Extract<TennisMarketPublication, { kind: "MARKET_AVAILABLE" }>;
  publicationPending?: boolean;
  publicationError?: string;
  decision?: ManualMarketDecision;
  resultPublicationPending?: boolean;
}

export const eventMarketSchema = new Schema<EventMarket>({
  marketId: { type: String, required: true },
  creationFingerprint: { type: String, required: true },
  revision: { type: Number, required: true },
  rulesRevision: { type: Number, required: true },
  template: { type: Schema.Types.Mixed, required: true },
  layout: { type: Schema.Types.Mixed, required: false },
  parameters: { type: Schema.Types.Mixed, required: true },
  availability: { type: String, required: true, enum: ["OPEN", "SUSPENDED"] },
  pricing: { type: Schema.Types.Mixed, required: false },
  status: { type: String, required: true, enum: ["DRAFT", "PUBLISHING", "PUBLISHED", "REJECTED"] },
  configuredAt: { type: String, required: true },
  configuration: { type: Schema.Types.Mixed, required: false },
  publishedConfiguration: { type: Schema.Types.Mixed, required: false },
  publishedMarket: { type: Schema.Types.Mixed },
  publicationPending: { type: Boolean, required: false },
  publicationError: { type: String, required: false },
  decision: { type: Schema.Types.Mixed, required: false },
  resultPublicationPending: { type: Boolean, required: false },
}, { _id: false, minimize: false });

export const publicEventMarket = ({ creationFingerprint: _fingerprint, publishedMarket: _receipt, ...market }: EventMarket) => market;
