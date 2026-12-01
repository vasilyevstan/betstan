import { createHash } from "crypto";
import type { TennisFinalResult, TennisPlayer } from "../event/Tennis";
import { marketKey, marketNumber, marketObject, MarketValidationError, MAX_BUILDER_SELECTIONS } from "./MarketRules";
import { MARKET_MARGIN, MAX_MARKET_ODDS, MIN_MARKET_ODDS } from "./MarketPricing";

export interface TennisPricingModel {
  version: 1;
  id: string;
  openingServer: TennisPlayer;
  homeServePointProbability: number;
  awayServePointProbability: number;
}

export interface TennisPriceCell {
  homeSets: number;
  awaySets: number;
  openingGameWinner: TennisPlayer;
  probability: number;
}

/** Public fixture strengths, not the private seed used to choose the winner of any point. */
export function createTennisPricingModel(eventId: string): TennisPricingModel {
  const hash = createHash("sha256").update(`tennis-model-v1:${marketKey(eventId, "Event id")}`).digest();
  return {
    version: 1, id: `tennis-v1-${hash.toString("hex").slice(0, 24)}`, openingServer: hash[0] % 2 === 0 ? "HOME" : "AWAY",
    homeServePointProbability: (54 + hash[1] % 12) / 100, awayServePointProbability: (54 + hash[2] % 12) / 100,
  };
}

export type TennisRule =
  | { kind: "MATCH_WINNER" | "OPENING_GAME_WINNER"; player: TennisPlayer }
  | { kind: "CORRECT_SET_SCORE"; homeSets: number; awaySets: number }
  | { kind: "PLAYER_SETS"; player: TennisPlayer; sets: number }
  | { kind: "TOTAL_SETS"; sets: 2 | 3 };

function player(value: unknown): TennisPlayer {
  if (value === "HOME" || value === "AWAY") return value;
  throw new MarketValidationError("Tennis rule must identify one of the players");
}

function serveChance(value: unknown): number {
  const p = marketNumber(value, "Serve point probability");
  if (p < 0.4 || p > 0.75) throw new MarketValidationError("Serve point probability must be between 0.4 and 0.75");
  return p;
}

export function parseTennisPricingModel(value: unknown): TennisPricingModel {
  const model = marketObject(value, ["id", "version", "openingServer", "homeServePointProbability", "awayServePointProbability"], "Tennis model");
  if (model.version !== 1) throw new MarketValidationError("Unsupported tennis pricing model");
  return { version: 1, id: marketKey(model.id, "Tennis pricing model id"), openingServer: player(model.openingServer),
    homeServePointProbability: serveChance(model.homeServePointProbability), awayServePointProbability: serveChance(model.awayServePointProbability) };
}

export function parseTennisRule(value: unknown): TennisRule {
  const input = marketObject(value, ["kind", "player", "sets", "homeSets", "awaySets"], "Tennis rule");
  switch (input.kind) {
    case "MATCH_WINNER":
    case "OPENING_GAME_WINNER":
      marketObject(input, ["kind", "player"], "Winner rule");
      return { kind: input.kind, player: player(input.player) };
    case "CORRECT_SET_SCORE": {
      marketObject(input, ["kind", "homeSets", "awaySets"], "Set score rule");
      const { homeSets: h, awaySets: a } = input;
      if ((h === 2 && (a === 0 || a === 1)) || (a === 2 && (h === 0 || h === 1))) {
        return { kind: input.kind, homeSets: h, awaySets: a };
      }
      break;
    }
    case "PLAYER_SETS":
      marketObject(input, ["kind", "player", "sets"], "Player sets rule");
      if (input.sets === 0 || input.sets === 1 || input.sets === 2) {
        return { kind: input.kind, player: player(input.player), sets: input.sets };
      }
      break;
    case "TOTAL_SETS":
      marketObject(input, ["kind", "sets"], "Total sets rule");
      if (input.sets === 2 || input.sets === 3) return { kind: input.kind, sets: input.sets };
  }
  throw new MarketValidationError("Unsupported tennis scoring rule");
}

/** Win-by-two tail: at a tied deuce each two-point block either decides or resets.
 * In a tiebreak its service order may reverse, but both products are unchanged. */
function winContest(target: number, pointChance: (index: number) => number): number {
  const memo = new Map<number, number>();
  const at = (home: number, away: number): number => {
    if (home >= target && home - away >= 2) return 1;
    if (away >= target && away - home >= 2) return 0;
    const key = home * (target + 1) + away;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    const p = pointChance(home + away);
    let result: number;
    if (home === target - 1 && away === home) {
      const q = pointChance(home + away + 1);
      result = p * q / (p * q + (1 - p) * (1 - q));
    } else result = p * at(home + 1, away) + (1 - p) * at(home, away + 1);
    memo.set(key, result);
    return result;
  };
  return at(0, 0);
}

interface GameState { hs: number; as: number; hg: number; ag: number; first: TennisPlayer; mass: number }

/** Integrate all legal games, carrying service across sets. No private match seed is an input. */
export function tennisPriceCells(value: unknown): TennisPriceCell[] {
  const model = parseTennisPricingModel(value);
  const point = [model.homeServePointProbability, 1 - model.awayServePointProbability];
  const games = point.map(p => winContest(4, () => p));
  const tiebreaks = point.map((_, first) => winContest(7, index =>
    point[(first + Math.floor((index + 1) / 2)) % 2]));
  const initial = model.openingServer === "HOME" ? 0 : 1;
  let frontier: GameState[] = [
    { hs: 0, as: 0, hg: 1, ag: 0, first: "HOME", mass: games[initial] },
    { hs: 0, as: 0, hg: 0, ag: 1, first: "AWAY", mass: 1 - games[initial] },
  ];
  const cells = new Map<string, TennisPriceCell>();
  for (let played = 1; frontier.length; played++) {
    const server = (initial + played) % 2;
    const next = new Map<string, GameState>();
    for (const { hs, as, hg, ag, first, mass } of frontier) {
      const p = hg === 6 && ag === 6 ? tiebreaks[server] : games[server];
      for (const homeWins of [true, false]) {
        let h = hg + Number(homeWins), a = ag + Number(!homeWins);
        let homeSets = hs, awaySets = as;
        const weight = mass * (homeWins ? p : 1 - p);
        if (Math.max(h, a) === 7 || (Math.max(h, a) === 6 && Math.abs(h - a) >= 2)) {
          homeSets += Number(homeWins);
          awaySets += Number(!homeWins);
          h = a = 0;
        }
        if (homeSets === 2 || awaySets === 2) {
          const key = `${homeSets}:${awaySets}:${first}`;
          const cell = cells.get(key);
          if (cell) cell.probability += weight;
          else cells.set(key, { homeSets, awaySets, openingGameWinner: first, probability: weight });
        } else {
          const key = `${homeSets}:${awaySets}:${h}:${a}:${first}`;
          const state = next.get(key);
          if (state) state.mass += weight;
          else next.set(key, { hs: homeSets, as: awaySets, hg: h, ag: a, first, mass: weight });
        }
      }
    }
    frontier = [...next.values()];
  }
  return [...cells.values()];
}

type Facts = Pick<TennisPriceCell, "homeSets" | "awaySets"> & { openingGameWinner: TennisPlayer | "VOID_UNPROVED" };

export function matchesTennisRule(rule: TennisRule, facts: Facts): boolean | "VOID" {
  switch (rule.kind) {
    case "MATCH_WINNER": return (facts.homeSets === 2 ? "HOME" : "AWAY") === rule.player;
    case "OPENING_GAME_WINNER": return facts.openingGameWinner === "VOID_UNPROVED" ? "VOID" : facts.openingGameWinner === rule.player;
    case "CORRECT_SET_SCORE": return facts.homeSets === rule.homeSets && facts.awaySets === rule.awaySets;
    case "PLAYER_SETS": return (rule.player === "HOME" ? facts.homeSets : facts.awaySets) === rule.sets;
    case "TOTAL_SETS": return facts.homeSets + facts.awaySets === rule.sets;
  }
}

export function priceTennisCombination(model: unknown, rules: readonly TennisRule[]): number {
  if (!rules.length || rules.length > MAX_BUILDER_SELECTIONS) throw new MarketValidationError("Select 1-10 tennis outcomes");
  const parsed = rules.map(parseTennisRule);
  const cells = tennisPriceCells(model);
  const eligible = cells.filter(cell => parsed.every(rule => matchesTennisRule(rule, cell) === true));
  if (!eligible.length || eligible.length === cells.length) throw new MarketValidationError("Tennis selection is impossible or already certain");
  const probability = eligible.reduce((p, cell) => p + cell.probability, 0);
  return Math.min(MAX_MARKET_ODDS, Math.max(MIN_MARKET_ODDS, Math.round(100 / (probability * MARKET_MARGIN)) / 100));
}

export function gradeTennisRule(raw: TennisRule, result: TennisFinalResult): "WIN" | "LOSS" | "VOID" {
  const homeSets = result.sets.filter(set => set.homeGames > set.awayGames).length;
  const won = matchesTennisRule(parseTennisRule(raw), { homeSets, awaySets: result.sets.length - homeSets, openingGameWinner: result.openingGameWinner });
  return won === "VOID" ? won : won ? "WIN" : "LOSS";
}

export function gradeTennisBuilder(picks: readonly ("WIN" | "LOSS" | "VOID" | "PENDING")[]): "WIN" | "LOSS" | "VOID" | "PENDING" {
  if (picks.length < 2 || picks.length > MAX_BUILDER_SELECTIONS
      || picks.some(pick => !["WIN", "LOSS", "VOID", "PENDING"].includes(pick))) throw new MarketValidationError("Invalid tennis Builder decisions");
  return picks.includes("LOSS") ? "LOSS" : picks.includes("PENDING") ? "PENDING" : picks.includes("VOID") ? "VOID" : "WIN";
}
