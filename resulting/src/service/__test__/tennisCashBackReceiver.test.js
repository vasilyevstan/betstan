// Consumer contract: remote source replies arrive as JSON. Resulting owns
// the placement manifest, first-reply slot, grant validation and money CAS.
const {createHash} = require("node:crypto");
const {BetKind, EventStatus, EventVisibility, EventPhase, BettingStatus, LiveMarketStatus, TennisProductType,
  TennisLiveMarketType, tennisProductId, tennisLiveMarketId, marketSelectionKey, parseTennisMarketBet, messengerWrapper} = require("@betstan/common");
const coordinatorModule = require("../CashBackCoordinator");
const {CashBackRequestListener} = require("../../event/listener/CashBackRequestListener");
const {CashBackSourceReplyListener} = require("../../event/listener/CashBackSourceReplyListener");
const {CashBackOperation} = require("../../model/CashBackOperation");
const {Bet} = require("../../model/Bet");
const {cashBackPlacementState} = require("../cashBackState");
const {applyModerationResult, upsertPlaceBet} = require("../resulting");
const {createPlaceBetEvent, createPreMatchRow, createModerationEvent} = require("../../test/resultingTestUtils");
const SettleSlipPublisher = require("../../event/publisher/SettleSlipPublisher").default;
const SettleSlipRowPublisher = require("../../event/publisher/SettleSlipRowPublisher").default;
const hash = text => createHash("sha256").update(text).digest("hex");
const clone = data => JSON.parse(JSON.stringify(data));

function tennisRow(kind, kickoff, until) {
  const eventId = "court", now = new Date().toISOString();
  const row = {...createPreMatchRow({eventId, id:"row", eventTime:kickoff, oddsValue:2, betKind:BetKind.PRE_MATCH}),
    sport:"TENNIS", home:"One", away:"Two"};
  const productType = TennisProductType.MATCH_WINNER, productId = tennisProductId(eventId, productType);
  if (kind === "native") return {...row, productId, productType, oddsId:`${productId}_HOME`, outcomeKey:"HOME"};
  if (kind === "live") {
    const target = {kind:"POINT",set:1,game:1,point:1}, marketType = TennisLiveMarketType.NEXT_POINT_WINNER;
    const marketId = tennisLiveMarketId(eventId, marketType, target), selectionId = `${marketId}:1:HOME`;
    return {...row, betKind:BetKind.LIVE, productId:marketId, oddsId:`${marketId}:${selectionId}`, marketId, marketType,
      selectionId, outcomeKey:"HOME", target, targetLabel:"Point one", quoteValidUntil:until, marketVersion:1, quoteVersion:2};
  }
  const custom = {origin:"TEMPLATE", marketId:"custom", outcomeKey:"over", quoteRevision:1, rulesRevision:1, templateId:"library",
    templateVersion:1, marketName:"Total", label:"Over", terms:"Frozen terms", ...(kind === "operator" ?
      {settlementMode:"MANUAL",pricingMethod:"OPERATOR"} : {settlementMode:"FINAL_SCORE",pricingMethod:"SCORE_MODEL",rule:{kind:"TOTAL_SETS",sets:3}})};
  const picks = kind !== "builder" ? [custom] : [custom,{...custom, origin:"STANDARD", templateId:productId, marketId:productId,
    outcomeKey:`${productId}_HOME`,rule:{kind:"MATCH_WINNER",player:"HOME"}}];
  const marketBet = parseTennisMarketBet({kind:kind === "builder" ? "BUILDER":"SINGLE", schemaVersion:2, sport:"TENNIS", eventId,
    issuedAt:now, expiresAt:new Date(Date.parse(now)+30000).toISOString(), odds:2, quoteId:"placed", selections:picks, ...(kind === "operator" ? {} : {modelId:"retained-model"})});
  return {...row, marketBet, productId:kind === "builder" ? `${eventId}-builder`:"custom",
    oddsId:hash(JSON.stringify(marketBet.selections.map(marketSelectionKey))).slice(0,32)};
}

async function setup(kind, mixed = false) {
  const until = new Date(Date.now()+60000).toISOString();
  const live = kind === "live", kickoff = live ? new Date(Date.now()-60000).toISOString() : until;
  const row = tennisRow(kind,kickoff,until), betKind = row.betKind;
  const rows = mixed ? [row,createPreMatchRow({eventId:"legacy", id:"legacy-row", betKind, eventTime:kickoff, oddsValue:3})] : [row];
  const connection = messengerWrapper.connection;
  const publishers = {settleSlipPublisher:new SettleSlipPublisher(connection), settleSlipRowPublisher:new SettleSlipRowPublisher(connection)};
  const operation = {operationId:"op", clientOperationId:"client", fingerprint:"fp", slipId:"slip", userId:"owner", betKind};
  await upsertPlaceBet(createPlaceBetEvent({...operation, wager:100, rows}), publishers);
  await applyModerationResult(createModerationEvent("slip"),publishers);
  const queue = [], coordinator = new coordinatorModule.CashBackCoordinator(connection, {
    source:{initConfirmChannel:async()=>{},publishWithConfirm:async ({data})=>queue.push(clone(data))},
    outcome:{initConfirmChannel:async()=>{},publishWithConfirm:async()=>{}},
  });
  jest.spyOn(coordinatorModule,"getCashBackCoordinator").mockReturnValue(coordinator);
  const requests = new CashBackRequestListener(connection), replies = new CashBackSourceReplyListener(connection);
  await coordinator.init(); await requests.init(); await replies.init();
  const submit = (data,sender="bet_cash_back_request") => requests.onMessage({sender,data:{operation,requestedAt:new Date().toISOString(),...data}}, {});
  const receive = (data,sender=`${data.request.participant.owner.toLowerCase()}_cash_back_source_reply`) =>
    replies.onMessage({sender,data:clone(data)}, {});
  const source = request => {
    const {owner,eventId} = request.participant, now = new Date().toISOString();
    if (request.action === "RELEASE") return {outcome:"RELEASED", request,
      fenceGeneration:request.grantedGeneration+1, decisionTime:now};
    if (request.action === "RESERVE") return {outcome:"GRANTED", request, grantedGeneration:request.grantedGeneration,
      decisionTime:now, evidence:request.expected.evidence};
    const pricingOwner = eventId === row.eventId && owner === (live ? "GAMEMASTER":"BACKOFFICE");
    const quotes = request.selections.map(s=>({...s, odds:"4",quoteFingerprint:hash(s.slipRowId),quoteValidUntil:until,
      ...(live ? {marketStatus:LiveMarketStatus.OPEN,quoteVersion:3}:{})}));
    const evidence = {eventId,owner,authorityFingerprint:hash(eventId+owner),occurredAt:now,kickoffAt:kickoff,
      cutoffAt:live && owner==="BACKOFFICE" ? null:until,
      lifecycle:owner==="BACKOFFICE" ? {status:EventStatus.NO_RESULT,visibility:EventVisibility.ONLINE} :
        {status:EventStatus.NO_RESULT,phase:live?"TENNIS_PLAY":EventPhase.PRE_MATCH,bettingStatus:BettingStatus.OPEN,sequence:live?3:0},
      quoteEvidence:pricingOwner ? {kind:live?"LIVE":"TENNIS_PRE_MATCH",quotes} : {kind:owner==="BACKOFFICE"?"LIFECYCLE_ONLY":"PRE_MATCH_STATIC"}};
    return {outcome:"SNAPSHOT",request,snapshot:{baseGeneration:4, observedAt:now, evidence}};
  };
  const pump = async probe => {
    for (let count=0;queue.length;count++) {
      if (count>24) throw Error("Obligations did not drain");
      const reply = source(queue.shift());
      if (probe) await probe(reply);
      await receive(reply);
    }
  };
  return {row,requests,replies,submit,receive,pump,queue,operation,source,
    quote:()=>submit({action:"QUOTE",portion:{mode:"PARTIAL",stakeMinor:4000}}),
    read:()=>CashBackOperation.findOne({operationId:"op"}).lean()};
}
afterEach(()=>jest.restoreAllMocks());

it.each(["native","model","operator","builder","live"])("prices and confirms the frozen %s row only from its bound source", async kind => {
  const mixed = kind === "native", f = await setup(kind,mixed);
  await f.quote(); await f.pump();
  const {quote,evidence} = await f.read();
  expect(quote).toMatchObject({closedStakeMinor:4000,returnMinor:2000,remainingStakeMinorAfter:6000});
  expect(evidence.currentQuotes).toHaveLength(mixed?2:1);
  const exact = evidence.currentQuotes.find(q=>q.sport==="TENNIS");
  expect(exact).toMatchObject({slipRowId:f.row.id,productId:f.row.productId,oddsId:f.row.oddsId,odds:"4"});
  if (f.row.marketBet) expect(exact.exposure.marketBet).toEqual(f.row.marketBet);
  await f.submit({action:"CONFIRM",quoteId:quote.quoteId});
  await f.pump(async reply=>{
    if (reply.outcome!=="GRANTED") return;
    expect(reply.request.expected.evidence).toEqual(evidence.sources.find(s=>
      s.evidence.owner===reply.request.participant.owner && s.evidence.eventId===reply.request.participant.eventId).evidence);
    // Neither a generation from a previous hold nor a grant with a substituted
    // authority receipt may satisfy this obligation.
    for (const bad of [{...reply,grantedGeneration:4},{...reply,evidence:{...reply.evidence,authorityFingerprint:hash("stale")}}]) {
      const n = f.replies.channel.nack.mock.calls.length;
      await f.receive(bad);
      expect(f.replies.channel.nack).toHaveBeenCalledTimes(n+1);
    }
  });
  const receipt = (await f.read()).outcome.receipt;
  expect(receipt).toMatchObject({outcome:"ACCEPTED", financial:{remainingStakeMinor:6000,cumulativeReturnMinor:2000}});
  await f.submit({action:"CONFIRM",quoteId:quote.quoteId});
  expect((await f.read()).outcome.receipt).toEqual(receipt);
});

it.each(["native","live"])("preserves the first-reply slot after malformed or cross-target %s authority", async kind => {
  const live = kind==="live", f = await setup(kind);
  await f.quote();
  await f.pump(async reply=>{
    const mutate = async change => {
      const wire = clone(reply);
      change(wire.snapshot.evidence);
      await f.receive(wire);
      expect(await CashBackOperation.exists({"snapshotReplies.request.requestId":wire.request.requestId})).toBeNull();
    };
    const proof = reply.snapshot.evidence.quoteEvidence;
    if (!proof.quotes) {
      await mutate(e=>{e.quoteEvidence={kind:live?"PRE_MATCH_STATIC":"LIFECYCLE_ONLY"};});
      return;
    }
    for (const patch of [{slipRowId:"other"},{oddsId:"other"},{productId:"other"},{eventId:"other"},{sport:"FOOTBALL"},
      {odds:"0.1"},{quoteValidUntil:reply.snapshot.observedAt},{quoteFingerprint:"not-a-fingerprint"},
      ...(live ? [{marketVersion:2},{marketId:"other"},{selectionId:"other"},{target:{...f.row.target,point:2}},
        {marketStatus:"CLOSED"},{quoteVersion:0}] : [{exposure:{...f.row.exposure,outcomeKey:"AWAY"}}])]) {
      await mutate(e=>Object.assign(e.quoteEvidence.quotes[0],patch));
    }
    await mutate(e=>{e.cutoffAt=reply.snapshot.observedAt;});
    await mutate(e=>{e.quoteEvidence.quotes.push(e.quoteEvidence.quotes[0]);});
    if (live) await mutate(e=>{e.lifecycle.sequence=0;});
  });
  expect((await f.read()).stage).toBe("QUOTED");
});

it("rejects forged envelopes, malformed actions and failed request processing without acknowledging them", async () => {
  const f = await setup("native");
  for (const [action,sender] of [["QUOTE","other"],["OTHER","bet_cash_back_request"],["QUOTE","bet_cash_back_request"]]) {
    await f.submit({action},sender);
  }
  expect(f.requests.ack).not.toHaveBeenCalled();
  expect(f.requests.channel.nack).toHaveBeenCalledTimes(3);
  await f.quote();
  const reply = f.source(f.queue[0]);
  await f.receive(reply,"other");
  await f.receive({...reply,request:{...reply.request,participant:{owner:"UNKNOWN"}}},"unknown_cash_back_source_reply");
  expect(f.replies.channel.nack).toHaveBeenCalledTimes(2);
  expect(f.replies.ack).not.toHaveBeenCalled();
  await f.pump();
  expect((await f.read()).stage).toBe("QUOTED");
});

it.each(["native","model","live"])("refuses a %s row replaced after placement and does not request a price", async kind => {
  const f = await setup(kind);
  const field = kind === "native" ? "outcomeKey" : kind === "live" ? "target.point" : "marketBet.quoteId";
  await Bet.collection.updateOne({slipId:"slip"},{$set:{[`rows.0.${field}`]:kind==="live"?2:"replacement"}});
  await f.quote();
  expect(f.queue).toHaveLength(0);
  expect((await f.read()).outcome).toMatchObject({outcome:"UNAVAILABLE",reason:"AUTHORITY_UNAVAILABLE"});
});

it("never initializes financial authority for ambiguous or cross-wired tennis placements", () => {
  const time = new Date(Date.now()+60000).toISOString();
  for (const kind of ["builder","live","native"]) {
    const row = tennisRow(kind,time,time), state = rows => cashBackPlacementState({wager:100,betKind:row.betKind,rows});
    for (const patch of [{oddsId:"other"},{productId:"other"},...(kind==="live"?[{marketVersion:2},{selectionId:"other"}]:[])]) {
      expect(state([{...row,...patch}])).toEqual({cashBackUnavailableReason:"AUTHORITY_UNAVAILABLE"});
    }
    expect(state([row,{...row,id:"second"}])).toEqual({cashBackUnavailableReason:"AUTHORITY_UNAVAILABLE"});
    if (kind==="builder") expect(state([{...row,betKind:BetKind.LIVE}])).toEqual({cashBackUnavailableReason:"MARKET_BET_UNSUPPORTED"});
  }
});
