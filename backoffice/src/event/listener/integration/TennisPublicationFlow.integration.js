// Two service-owned Mongo databases. Only the broker hop is captured: no test
// writes a receipt, invents a model publication, or seeds a published market.
// Opt-in from the repository root, with both services pinned to the published contract:
// (cd event && npm ci) && (cd backoffice && npm ci && npm run test:ci -- --runInBand --testMatch='**/*.integration.js' --runTestsByPath src/event/listener/integration/TennisPublicationFlow.integration.js)
const request = require("supertest");
const mongoose = require("mongoose");
const path = require("path");
const { app } = require("../../../app");
const { Event } = require("../../../model/Event");
const common = require("@betstan/common");
const { MarketPublishedListener } = require("../MarketPublishedListener");
const BackCreation = require("../NewEventListener").default;
const { handleCashBackSourceRequest } = require("../../../service/CashBackSourceService");
const eventPath = path.resolve(__dirname, "../../../../../event");
const eventRequire = name => require(require.resolve(name, { paths: [eventPath] }));
const eventDb = eventRequire("mongoose");
const { MarketProjectionService } = require(`${eventPath}/src/service/MarketProjectionService`);
const { createMarketQuote, marketQuoteSelection } = require(`${eventPath}/src/service/MarketQuoteService`);
const EventCreation = require(`${eventPath}/src/messaging/listener/NewEventListener`).default;
const { MarketConfiguredListener } = require(`${eventPath}/src/messaging/listener/MarketConfiguredListener`);
const { EventScheduler } = require(`${eventPath}/src/scheduler/EventScheduler`);
const { SchedulerGeneration } = require(`${eventPath}/src/model/SchedulerGeneration`);
const messages = [];
const channel = { ack: jest.fn(), nack: jest.fn(), close: jest.fn(), assertExchange: jest.fn() };
const bus = { createConfirmChannel: async () => channel };
const worker = new MarketProjectionService(bus);
function listener(Type) {
  const instance = new Type(bus);
  instance.channel = channel;
  return instance;
}
const deliver = (Type, envelope) => listener(Type).onMessage(JSON.parse(JSON.stringify(envelope)), {});
const last = (sender, test) => {
  const message = messages.filter(m => m.sender === sender && test(m.data)).pop();
  expect(message).toBeDefined();
  return message;
};
const state = eventId => Event.findOne({ eventId }).select("+tennisModelPublication +customMarkets +cashBackAuthorityRevision +cashBackHold").lean();
const flags = { EXTENSIBLE_MARKETS_ENABLED: process.env.EXTENSIBLE_MARKETS_ENABLED, TENNIS_CREATION_ENABLED: process.env.TENNIS_CREATION_ENABLED,
  BACKOFFICE_SERVICE_URL: process.env.BACKOFFICE_SERVICE_URL };
let server, loseModelConfirmFor;

beforeAll(async () => {
  expect(eventDb).not.toBe(mongoose);
  await eventDb.connect(`mongodb://127.0.0.1:${mongoose.connection.port}/publication_event`);
  process.env.EXTENSIBLE_MARKETS_ENABLED = process.env.TENNIS_CREATION_ENABLED = "true";
  server = app.listen(0, "127.0.0.1");
  await require("events").once(server, "listening");
  process.env.BACKOFFICE_SERVICE_URL = `http://127.0.0.1:${server.address().port}`;
  for (const Publisher of new Set([common.APublisher, eventRequire("@betstan/common").APublisher])) {
    jest.spyOn(Publisher.prototype, "publishWithConfirm").mockImplementation(async function ({ data }) {
      messages.push(JSON.parse(JSON.stringify({ sender: this.serviceName, data })));
      if (loseModelConfirmFor === data.eventId && data.sport === "TENNIS" && data.kind === "MODEL_RETAINED") {
        loseModelConfirmFor = undefined;
        throw new Error("Confirmation lost after delivery");
      }
    });
  }
});
afterAll(async () => {
  await worker.stop();
  if (server) await new Promise(resolve => server.close(resolve));
  await eventDb.disconnect();
  jest.restoreAllMocks();
  for (const [k, old] of Object.entries(flags)) if (old === undefined) delete process.env[k]; else process.env[k] = old;
});

it.each(["backoffice", "scheduler"])("projects native, modeled and operator receipts from %s creation without crossing a reserve", async origin => {
  let eventId, scheduled;
  if (origin === "backoffice") {
    const r = await request(app).post("/api/backoffice/new_event").send({ sport: "TENNIS", home: "One", away: "Two", kickoffDelaySeconds: 1800 });
    expect(r.status).toBe(200);
    eventId = r.body.event.eventId;
    await deliver(EventCreation, last("backoffice_new_event", d => d.id === eventId));
  } else {
    let now = new Date(Date.now() + 600000);
    const scheduler = new EventScheduler({ config: { enabled: true, createTennis: true, poolSize: 3, horizonMinutes: 10, tickMs: 60000, maxInsertsPerTick: 3 },
      now: () => now, publisherFactory: () => ({ initConfirmChannel: async () => {}, init: async () => {},
        publishWithConfirm: async ({ data }) => messages.push({ sender: "event_new_event", data }) }) });
    await scheduler.runOnce();
    now = new Date((await SchedulerGeneration.findById("scheduled-fixtures")).firstPairedIndex * 200000);
    await scheduler.runOnce();
    scheduled = last("event_new_event", d => d.sport === "TENNIS");
    eventId = scheduled.data.id;
  }
  loseModelConfirmFor = eventId;
  const firstPublisher = new MarketProjectionService(bus);
  try { await firstPublisher.replayPending(); } finally { await firstPublisher.stop(); }
  const firstModel = last("event_market_published", d => d.eventId === eventId && d.kind === "MODEL_RETAINED");
  await worker.replayPending(); // new publisher replays the persisted domain time, even after an uncertain confirm
  const model = last("event_market_published", d => d.eventId === eventId && d.kind === "MODEL_RETAINED");
  expect(model).not.toBe(firstModel);
  expect(model).toEqual(firstModel);
  if (scheduled) {
    await deliver(MarketPublishedListener, model); // fanout can beat NEW_EVENT
    expect(channel.nack).toHaveBeenLastCalledWith({}, false, true);
    await deliver(BackCreation, scheduled);
  }
  await deliver(MarketPublishedListener, model);
  expect(channel.ack).toHaveBeenLastCalledWith({});
  expect(await state(eventId)).toMatchObject({ cashBackAuthorityRevision: 1, tennisModelPublication: model.data });
  await deliver(MarketPublishedListener, model);
  await deliver(MarketPublishedListener, { ...model, data: { ...model.data, occurredAt: "2000-01-01T00:00:00.000Z" } });
  expect(channel.nack).toHaveBeenLastCalledWith({}, false, false);
  expect(await state(eventId)).toMatchObject({ cashBackAuthorityRevision: 1, tennisModelPublication: model.data });

  const pick = model.data.standardSelections.find(s => s.rule.kind === "MATCH_WINNER" && s.rule.player === "HOME");
  const now = () => new Date().toISOString();
  const snapshot = { action: "SNAPSHOT", requestId: "snapshot", requestedAt: now(), participant: { owner: "BACKOFFICE", eventId },
    operation: { operationId: "hold", clientOperationId: "client", fingerprint: "fingerprint", userId: "user", slipId: "slip", betKind: "PRE_MATCH" },
    selections: [{ sport: "TENNIS", betKind: "PRE_MATCH", eventId, slipRowId: "row", productId: pick.marketId, oddsId: pick.outcomeKey,
      exposure: { kind: "NATIVE", productType: "TENNIS_MATCH_WINNER", outcomeKey: "HOME" } }] };
  for (const [starterId, pricing] of [["tennis-total-sets", { method: "SCORE_MODEL" }],
    ["tennis-manual", { method: "OPERATOR", odds: { HOME: 3, AWAY: 1.5 } }]]) {
    const t = await request(app).post("/api/backoffice/market-templates").send({ starterId, requestId: starterId }).expect(201);
    const url = `/api/backoffice/events/${eventId}/markets`;
    const draft = await request(app).post(url).send({ requestId: starterId, templateId: t.body.templateId, templateVersion: 1, parameters: {}, pricing }).expect(201);
    const { marketId } = draft.body;
    await request(app).put(`${url}/${marketId}`).send({ revision: 1, publish: true }).expect(202);
    await deliver(MarketConfiguredListener, last("backoffice_market_configured", d => d.marketId === marketId));
    await worker.replayPending();
    const market = last("event_market_published", d => d.marketId === marketId && d.kind === "MARKET_AVAILABLE");
    const rev = (await state(eventId)).cashBackAuthorityRevision;
    await deliver(MarketPublishedListener, { ...market, data: { ...market.data, preview: { method: "OPERATOR", odds: {} } } });
    expect(channel.nack).toHaveBeenLastCalledWith({}, false, false);
    expect((await state(eventId)).cashBackAuthorityRevision).toBe(rev);
    {
      const observed = await handleCashBackSourceRequest(snapshot);
      expect(observed.outcome).toBe("SNAPSHOT");
      const reserve = { action: "RESERVE", requestId: "reserve", requestedAt: now(), participant: snapshot.participant, operation: snapshot.operation,
        expected: observed.snapshot, grantedGeneration: observed.snapshot.baseGeneration + 1,
        quote: { quoteId: "q", quoteFingerprint: "price", expectedRevision: 0, originalManifestFingerprint: "manifest" },
        deadline: new Date(Date.now() + 7000).toISOString() };
      // Exercise both an already-held grant and an actual race against a snapshot predating the publication.
      const simultaneous = pricing.method === "OPERATOR";
      const [grant] = await Promise.all([handleCashBackSourceRequest(reserve),
        simultaneous ? deliver(MarketPublishedListener, market) : Promise.resolve()]);
      if (!simultaneous) expect(grant.outcome).toBe("GRANTED");
      if (grant.outcome === "GRANTED") {
        await deliver(MarketPublishedListener, market);
        expect(channel.nack).toHaveBeenLastCalledWith({}, false, true);
        expect((await state(eventId)).cashBackAuthorityRevision).toBe(rev);
        expect((await state(eventId)).customMarkets.find(m => m.marketId === marketId).publishedMarket).toBeUndefined();
        const released = await handleCashBackSourceRequest({ action: "RELEASE", requestId: "release", requestedAt: now(),
          reserveRequestId: reserve.requestId, participant: snapshot.participant, operation: snapshot.operation,
          baseGeneration: observed.snapshot.baseGeneration, grantedGeneration: reserve.grantedGeneration,
          decision: { issuer: "RESULTING", decisionId: "decision", receiptFingerprint: "receipt", outcome: "REJECTED",
            quoteId: "q", quoteFingerprint: "price", expectedRevision: 0, revision: 1, decisionTime: now() } });
        expect(released.outcome).toBe("RELEASED");
      } else {
        expect(grant.outcome).toBe("DENIED");
        expect((await state(eventId)).cashBackAuthorityRevision).toBe(rev + 1);
      }
    }
    await deliver(MarketPublishedListener, market);
    await deliver(MarketPublishedListener, market);
    await deliver(MarketPublishedListener, { ...market, data: { ...market.data, preview: { method: "OPERATOR", odds: {} } } });
    expect(channel.nack).toHaveBeenLastCalledWith({}, false, false);
    const stored = await state(eventId);
    expect(stored.cashBackAuthorityRevision).toBe(rev + 1);
    expect(stored.customMarkets.find(m => m.marketId === marketId)).toMatchObject({ publishedMarket: market.data, publishedConfiguration: market.data.configuration });
    const modeled = pricing.method === "SCORE_MODEL";
    const selections = [{ marketId, quoteRevision: 2, origin: "TEMPLATE", outcomeKey: modeled ? "over" : "HOME" }];
    if (modeled) selections.push({ marketId: pick.marketId, quoteRevision: 1, origin: "STANDARD", outcomeKey: pick.outcomeKey });
    const quote = await createMarketQuote("user", eventId, { requestId: `${eventId}-${starterId}`, kind: modeled ? "BUILDER" : "SINGLE", selections });
    const row = await marketQuoteSelection("user", quote.quoteId);
    const repriced = await handleCashBackSourceRequest({ ...snapshot, selections: [{ ...snapshot.selections[0],
      oddsId: row.oddsId, productId: row.productId, exposure: { kind: "QUOTED", marketBet: row.marketBet } }] });
    expect(repriced).toMatchObject({ outcome: "SNAPSHOT", snapshot: { evidence: { quoteEvidence: {
      kind: "TENNIS_PRE_MATCH", quotes: [{ odds: String(quote.odds) }],
    } } } });
  }
});
