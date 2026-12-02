const {
  createTennisPricingModel, generateTennisMarketOdds, parseTennisMarketConfiguration,
  priceTennisCombination, tennisProductId, TennisProductType,
} = require("@betstan/common");
const { Event } = require("../../../model/Event");
const { MarketPublishedListener } = require("../MarketPublishedListener");

const eventId = "fixture", marketId = "sets", occurredAt = "2026-01-02T03:04:05.000Z";
const model = createTennisPricingModel(eventId);
const identity = { schemaVersion: 2, sport: "TENNIS", eventId, occurredAt };
function nativeWire() {
  const standardSelections = Object.values(TennisProductType).flatMap(type => {
    const product = tennisProductId(eventId, type);
    const picks = type === TennisProductType.CORRECT_SET_SCORE
      ? [[2, 0], [2, 1], [1, 2], [0, 2]].map(([homeSets, awaySets]) =>
        [`SETS_${homeSets}_${awaySets}`, { kind: "CORRECT_SET_SCORE", homeSets, awaySets }])
      : ["HOME", "AWAY"].map(player => [player, { kind: type === TennisProductType.MATCH_WINNER ? "MATCH_WINNER" : "OPENING_GAME_WINNER", player }]);
    return picks.map(([key, rule]) => ({ origin: "STANDARD", marketId: product, outcomeKey: `${product}_${key}`,
      rulesRevision: 1, quoteRevision: 1, templateId: product, templateVersion: 1, marketName: type, label: key,
      terms: "Best of three sets", settlementMode: "FINAL_SCORE", pricingMethod: "SCORE_MODEL", rule,
      odds: priceTennisCombination(model, [rule]) }));
  });
  return { ...identity, kind: "MODEL_RETAINED", model, standardSelections };
}
function marketWire(method) {
  const definition = { schemaVersion: 2, sport: "TENNIS", name: "Total sets", terms: "Best of three sets",
    outcomeMode: "EXCLUSIVE", coverage: "COMPLETE", parameters: [], settlementMode: method === "OPERATOR" ? "MANUAL" : "FINAL_SCORE",
    outcomes: [2, 3].map(sets => ({ key: `sets-${sets}`, label: `${sets} sets`,
      ...(method === "SCORE_MODEL" ? { rule: { kind: "TOTAL_SETS", sets } } : {}) })) };
  const pricing = method === "SCORE_MODEL" ? { method } : { method, odds: { "sets-2": 1.5, "sets-3": 3 } };
  const configuration = parseTennisMarketConfiguration({ schemaVersion: 2, sport: "TENNIS", eventId, marketId,
    revision: 2, rulesRevision: 1, configuredAt: occurredAt, template: { id: "library", version: 1, definition, publishedAt: occurredAt },
    parameters: {}, pricing, availability: "OPEN" });
  return { ...identity, kind: "MARKET_AVAILABLE", marketId, revision: 2, configuration,
    ...(method === "SCORE_MODEL" ? { model, preview: generateTennisMarketOdds(definition, {}, model) } : { preview: pricing }) };
}

const fixture = { eventId, sport: "TENNIS", tennisModel: model, name: "One - Two", home: "One", away: "Two", time: "2030-01-01T00:00:00.000Z" };
const read = () => Event.findOne({ eventId }).select("+cashBackAuthorityRevision +tennisModelPublication +customMarkets +cashBackHold").lean();
async function deliver(data) {
  const listener = new MarketPublishedListener({});
  const channel = { ack: jest.fn(), nack: jest.fn() };
  listener.channel = channel;
  const msg = {};
  await listener.onMessage(JSON.parse(JSON.stringify({ sender: "event_market_published", data })), msg);
  if (channel.ack.mock.calls.length) {
    expect(channel.nack).not.toHaveBeenCalled();
    return "ACK";
  }
  expect(channel.nack).toHaveBeenCalledTimes(1);
  return channel.nack.mock.calls[0][2] ? "RETRY" : "REJECT";
}

it("writes one native receipt, retries a held fixture and never replaces an immutable receipt", async () => {
  const wire = nativeWire();
  await Event.create({ ...fixture, cashBackHold: { requestFingerprint: "held", grant: {} } });
  expect(await deliver(wire)).toBe("RETRY");
  expect((await read()).tennisModelPublication).toBeUndefined();
  await Event.updateOne({ eventId }, { $unset: { cashBackHold: 1 } });
  expect(await deliver(wire)).toBe("ACK");
  expect(await deliver(wire)).toBe("ACK");
  expect(await deliver({ ...wire, occurredAt: fixture.time })).toBe("REJECT");
  expect(await read()).toMatchObject({ cashBackAuthorityRevision: 1, tennisModelPublication: wire });
});

it.each(["OPERATOR", "SCORE_MODEL"])("fences a %s custom publication against a concurrent hold on the same revision", async method => {
  const wire = marketWire(method);
  const { configuration } = wire;
  await Event.create({ ...fixture, cashBackAuthorityRevision: 7, customMarkets: [{ ...configuration, configuration,
    creationFingerprint: "draft", status: "PUBLISHING" }] });
  expect(await deliver({ ...wire, preview: { method, odds: {} } })).toBe("REJECT");
  const [disposition, hold] = await Promise.all([
    deliver(wire),
    Event.updateOne({ eventId, cashBackAuthorityRevision: 7, cashBackHold: { $exists: false } },
      { $set: { cashBackHold: { requestFingerprint: "racing", grant: {} } } }),
  ]);
  if (hold.modifiedCount) {
    expect(disposition).toBe("RETRY");
    const held = await read();
    expect(held.cashBackAuthorityRevision).toBe(7);
    expect(held.customMarkets[0].publishedMarket).toBeUndefined();
    await Event.updateOne({ eventId, "cashBackHold.requestFingerprint": "racing" }, { $unset: { cashBackHold: 1 } });
  } else expect(disposition).toBe("ACK");
  expect(await deliver(wire)).toBe("ACK");
  expect(await deliver(wire)).toBe("ACK");
  expect(await deliver({ ...wire, occurredAt: fixture.time })).toBe("REJECT");
  expect(await read()).toMatchObject({ cashBackAuthorityRevision: 8, customMarkets: [{
    status: "PUBLISHED", publishedConfiguration: configuration, publishedMarket: wire,
  }] });
});
