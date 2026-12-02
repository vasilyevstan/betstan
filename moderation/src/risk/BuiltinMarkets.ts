import { LiveMarketType } from "../compat/LiveContract";
import { EventSport, TennisLiveMarketType, TennisProductType } from "@betstan/common";

export interface BuiltinMarket {
  id: string;
  name: string;
  betKind: "PRE_MATCH" | "LIVE";
  sport: EventSport;
}
export const builtinMarkets: BuiltinMarket[] = [
  { id: "PRE_MATCH:1X2", name: "1X2", betKind: "PRE_MATCH", sport: "FOOTBALL" },
  { id: "PRE_MATCH:CS", name: "Correct Score", betKind: "PRE_MATCH", sport: "FOOTBALL" },
  ...Object.values(LiveMarketType).map(type => ({
    id: `LIVE:${type}`,
    name: `${type.toLowerCase().replace(/_/g, " ").replace(/^./, letter => letter.toUpperCase())} (live)`,
    betKind: "LIVE" as const,
    sport: "FOOTBALL" as const,
  })),
  ...Object.values(TennisProductType).map(type => ({ id: `PRE_MATCH:${type}`, name: tennisName(type), betKind: "PRE_MATCH" as const, sport: "TENNIS" as const })),
  ...Object.values(TennisLiveMarketType).map(type => ({ id: `LIVE:${type}`, name: tennisName(type), betKind: "LIVE" as const, sport: "TENNIS" as const })),
];
function tennisName(type: TennisProductType | TennisLiveMarketType) {
  return type.slice("TENNIS_".length).toLowerCase().replace(/_/g, " ").replace(/^./, c => c.toUpperCase());
}
export const builtinMarketId = (betKind: string, marketType: unknown, sport: unknown = "FOOTBALL"): string | undefined =>
  typeof marketType === "string" ? builtinMarkets.find(market => market.sport === sport && market.id === `${betKind}:${marketType}`)?.id : undefined;
