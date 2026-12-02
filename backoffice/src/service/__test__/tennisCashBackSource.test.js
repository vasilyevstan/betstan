const { createHash } = require("node:crypto");
const { APublisher, BetKind, createTennisPricingModel, marketSelectionKey, parseTennisMarketBet,
  generateTennisMarketOdds, priceTennisCombination, tennisProductId, TennisProductType } = require("@betstan/common");
const { Event } = require("../../model/Event");
const { projectTennisPublication } = require("../TennisPublicationProjection");
const { tennisMarketStarters } = require("../TennisMarketStarters");
const { CashBackSourceListener } = require("../../event/listener/CashBackSourceListener");
const { handleCashBackSourceRequest: handle } = require("../CashBackSourceService");

const eventId = "cash-back-court", model = createTennisPricingModel(eventId);
const identity = { eventId, sport: "TENNIS", betKind: BetKind.PRE_MATCH };
const nativePicks = Object.values(TennisProductType).flatMap(type => {
  const marketId = tennisProductId(eventId, type);
  const choices = type === TennisProductType.CORRECT_SET_SCORE
    ? [[2,0],[2,1],[1,2],[0,2]].map(([homeSets, awaySets]) => [`SETS_${homeSets}_${awaySets}`, {kind: "CORRECT_SET_SCORE", homeSets, awaySets}])
    : ["HOME", "AWAY"].map(player => [player, {kind: type === TennisProductType.MATCH_WINNER ? "MATCH_WINNER" : "OPENING_GAME_WINNER", player}]);
  return choices.map(([side, rule]) => ({origin: "STANDARD", marketId, outcomeKey: `${marketId}_${side}`,
    templateId: marketId, templateVersion: 1, rulesRevision: 1, quoteRevision: 1, settlementMode: "FINAL_SCORE",
    terms: "Best of three sets", pricingMethod: "SCORE_MODEL", label: side, marketName: type, rule, odds: priceTennisCombination(model, [rule])}));
});

async function fixture(method = "SCORE_MODEL") {
  const now = new Date().toISOString(), time = new Date(Date.now() + 60000).toISOString();
  const manual = method === "OPERATOR";
  const { definition } = tennisMarketStarters.find(s => s.id === (manual ? "tennis-manual" : "tennis-total-sets"));
  const marketId = "custom", pricing = manual ? { method, odds: { HOME: 4, AWAY: 2 } } : { method };
  const configuration = { schemaVersion: 2, sport: "TENNIS", eventId, marketId, revision: 2, rulesRevision: 1,
    template: { id: "library", version: 1, publishedAt: now, definition }, parameters: {}, pricing, availability: "OPEN", configuredAt: now };
  await Event.create({ eventId, time, name: "One - Two", home: "One", away: "Two", sport: "TENNIS", tennisModel: model,
    customMarkets: [{ ...configuration, configuration, creationFingerprint: "draft", status: "PUBLISHING" }] });
  const pub = { schemaVersion: 2, sport: "TENNIS", eventId, occurredAt: now };
  await projectTennisPublication({...pub, kind:"MODEL_RETAINED", model, standardSelections: nativePicks});
  await projectTennisPublication({...pub, kind:"MARKET_AVAILABLE", marketId, revision:2, configuration,
    ...(manual ? {preview:pricing} : {model, preview:generateTennisMarketOdds(definition, {}, model)})});
  const native = nativePicks.map(p => ({ ...identity, slipRowId: p.outcomeKey, productId: p.marketId, oddsId:p.outcomeKey,
    exposure:{kind:"NATIVE", productType:p.marketName, outcomeKey:p.outcomeKey.slice(p.marketId.length+1)} }));
  const custom = { origin:"TEMPLATE", marketId, outcomeKey:manual ? "HOME":"over", templateId:"library", templateVersion:1,
    rulesRevision:1, quoteRevision:1, settlementMode:definition.settlementMode, pricingMethod:method, marketName:definition.name,
    label:"Frozen label", terms:definition.terms, ...(manual ? {} : {rule:{kind:"TOTAL_SETS", sets:3}}) };
  const quoted = builder => {
    const {odds: _price, ...standard} = nativePicks.find(p => p.rule.kind === "MATCH_WINNER" && p.rule.player === "HOME");
    const picks = builder ? [standard, custom] : [custom];
    const marketBet = parseTennisMarketBet({schemaVersion:2, sport:"TENNIS", eventId, quoteId:"placed", issuedAt:now, expiresAt:new Date(Date.parse(now)+30000).toISOString(),
      kind:builder ? "BUILDER":"SINGLE", odds:2, selections:picks, ...(manual ? {} : {modelId:model.id})});
    return {...identity, productId:builder ? `${eventId}-builder`:marketId, slipRowId:"quoted",
      oddsId:createHash("sha256").update(JSON.stringify(marketBet.selections.map(marketSelectionKey))).digest("hex").slice(0,32),
      exposure:{kind:"QUOTED", marketBet}};
  };
  const snapshot = (...selections) => ({action:"SNAPSHOT", operation:{userId:"owner", slipId:"slip", fingerprint:"fp",
    operationId:"op", clientOperationId:"client", betKind:BetKind.PRE_MATCH}, participant:{eventId, owner:"BACKOFFICE"},
    requestId:"snapshot", requestedAt:now, selections});
  return {native, quoted, snapshot, time};
}

function reserve(reply) {
  expect(reply.outcome).toBe("SNAPSHOT");
  const {selections, ...base} = reply.request;
  return {...base, action:"RESERVE", requestId:"reserve", expected:reply.snapshot,
    grantedGeneration:reply.snapshot.baseGeneration+1, deadline:new Date(Date.now()+7000).toISOString(),
    quote:{quoteId:"quote", quoteFingerprint:"fp", expectedRevision:0, originalManifestFingerprint:"manifest"}};
}

it.each(["OPERATOR","SCORE_MODEL"])("reprices exact native and %s identities and persists only an exact grant", async method => {
  const {native, quoted, snapshot, time} = await fixture(method);
  const selection = quoted(method === "SCORE_MODEL");
  const request = snapshot(...native, selection);
  const reply = await handle(request);
  const reservation = reserve(reply);
  const quotes = reply.snapshot.evidence.quoteEvidence.quotes;
  expect(quotes).toHaveLength(request.selections.length);
  nativePicks.forEach((p,i) => expect(quotes[i]).toMatchObject({...native[i], odds:String(p.odds), quoteValidUntil:time}));
  const expected = method === "OPERATOR" ? 4 : priceTennisCombination(model, selection.exposure.marketBet.selections.map(p=>p.rule));
  expect(quotes.at(-1)).toMatchObject({...selection, odds:String(expected), quoteValidUntil:time});
  if (method === "SCORE_MODEL") {
    const single = await handle(snapshot(quoted(false)));
    expect(single.snapshot.evidence.quoteEvidence.quotes[0].odds).toBe(String(priceTennisCombination(model,[{kind:"TOTAL_SETS",sets:3}])));
  }
  const grant = await handle(reservation);
  expect(grant).toMatchObject({outcome:"GRANTED", grantedGeneration:1, evidence:reply.snapshot.evidence});
  expect(await handle(JSON.parse(JSON.stringify(reservation)))).toEqual(grant);
  expect(await handle({...reservation, requestId:"another"})).toMatchObject({outcome:"DENIED",reason:"CONTENDED"});
});

it.each([
  ["model receipt missing", {$unset:{tennisModelPublication:1}}, "UNKNOWN_AUTHORITY"],
  ["source revision advanced", {$inc:{cashBackAuthorityRevision:1}}, "AUTHORITY_CHANGED"],
  ["generation advanced", {$inc:{cashBackGeneration:2}}, "GENERATION_CONFLICT"],
  ["custom receipt missing", {$unset:{"customMarkets.0.publishedMarket":1}}, "UNKNOWN_AUTHORITY"],
  ["public price conflict", {$set:{"customMarkets.0.publishedMarket.preview.odds.over":99}}, "UNKNOWN_AUTHORITY"],
  ["market suspended", {$set:{"customMarkets.0.availability":"SUSPENDED"}}, "SUSPENDED"],
  ["market closing", {$set:{"customMarkets.0.resultPublicationPending":true}}, "RESOLVED"],
  ["publication pending", {$set:{"customMarkets.0.publicationPending":true}}, "AUTHORITY_CHANGE_PENDING"],
  ["rule changed", {$inc:{"customMarkets.0.rulesRevision":1}}, "QUOTE_CHANGED"],
])("does not reserve the previously quoted Builder when %s", async (_description, update, reason) => {
  const {quoted,snapshot} = await fixture();
  const reservation = reserve(await handle(snapshot(quoted(true))));
  await Event.collection.updateOne({eventId},update);
  expect(await handle(reservation)).toMatchObject({outcome:"DENIED", reason});
  expect(await Event.exists({eventId,cashBackHold:{$exists:true}})).toBeNull();
});

it("refuses a substituted original selection, even at the same odds or label", async () => {
  const {native,quoted,snapshot} = await fixture();
  for (const selection of [{...native[0], sport:"FOOTBALL"}, {...native[0], eventId:"other"},
    {...native[0], oddsId:native[1].oddsId}, {...native[0], exposure:{...native[0].exposure,productType:"CORRECT_SET_SCORE"}},
    {...quoted(false),productId:"other"}, {...quoted(true),oddsId:"other"}]) {
    expect(await handle(snapshot(selection))).toMatchObject({outcome:"DENIED",reason:"UNKNOWN_AUTHORITY"});
  }
});

it("acknowledges the Backoffice obligation only after confirmed reply; ignores the peer and rejects invalid envelopes", async () => {
  const {native,snapshot} = await fixture();
  const data = snapshot(native[0]), msg = {}, listener = new CashBackSourceListener({});
  const publish = APublisher.prototype.publishWithConfirm;
  await listener.init();
  expect(listener.channel.prefetch).toHaveBeenCalledWith(1);
  const deliver = (sender, owner) => listener.onMessage({sender,data:{...data,participant:{eventId,owner}}}, msg);
  await deliver("other","BACKOFFICE"); await deliver("resulting_cash_back_source","unknown");
  expect(listener.channel.nack).toHaveBeenCalledTimes(2);
  await deliver("resulting_cash_back_source","GAMEMASTER");
  expect(listener.ack).toHaveBeenCalledTimes(1);
  expect(publish).not.toHaveBeenCalled();
  publish.mockRejectedValueOnce(new Error("confirm lost"));
  await deliver("resulting_cash_back_source","BACKOFFICE");
  expect(listener.channel.nack).toHaveBeenCalledTimes(3);
  expect(listener.ack).toHaveBeenCalledTimes(1);
  await deliver("resulting_cash_back_source","BACKOFFICE");
  expect(publish.mock.lastCall[0].data).toMatchObject({outcome:"SNAPSHOT",request:data});
  expect(listener.ack).toHaveBeenCalledTimes(2);
});
