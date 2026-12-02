// Opt-in local integration test, outside Jest's mocked transport setup.
// Set TENNIS_TRANSPORT_CONTEXT, TENNIS_TRANSPORT_CONTAINER and MONGOMS_SYSTEM_BINARY.
// From backoffice/: node src/test/manualTennisBrokerProof.cjs
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { randomBytes, randomUUID } = require("node:crypto");
const { existsSync } = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");

require("ts-node/register/transpile-only");
const { proofTarget, loopbackBinding } = require("../../../moderation/src/risk/__test__/tennisTransportConfig.fixture.ts");
const { context, container } = proofTarget(process.env.TENNIS_TRANSPORT_CONTEXT, process.env.TENNIS_TRANSPORT_CONTAINER);

function docker(args, input) {
  const run = spawnSync("docker", ["--context", context, ...args], { input, encoding: "utf8", timeout: 30000 });
  assert.equal(run.status, 0, `docker ${args[0]} failed`); // do not log provisioning input or credentials
  return run.stdout.trim();
}

function isolatedRun() {
  assert(existsSync(process.env.MONGOMS_SYSTEM_BINARY ?? ""), "An installed local mongod is required");
  const endpoint = loopbackBinding(docker(["port", container, "5672"]));
  const id = `manual-${randomUUID()}`, password = randomBytes(32).toString("hex");
  const ctl = (...args) => docker(["exec", container, "rabbitmqctl", ...args]);
  ctl("add_vhost", id);
  try {
    docker(["exec", "-i", container, "rabbitmqctl", "add_user", id], `${password}\n`);
    try {
      ctl("set_permissions", "-p", id, id, ".*", ".*", ".*");
      const run = spawnSync(process.execPath, [__filename, "--child"], {
        cwd: path.join(__dirname, "../.."), stdio: "inherit", timeout: 90_000,
        env: { ...process.env, PROOF_AMQP: `amqp://${id}:${password}@${endpoint}/${id}`, MONGOMS_RUNTIME_DOWNLOAD: "false" },
      });
      assert.equal(run.status, 0, "transport proof failed");
    } finally { ctl("delete_user", id); }
  } finally { ctl("delete_vhost", id); }
  console.log("PASS removed own RabbitMQ user/vhost; broker left running");
}

async function exercise() {
  const uri = process.env.PROOF_AMQP;
  const target = new URL(uri);
  assert.equal(target.host, loopbackBinding(docker(["port", container, "5672"])));
  assert(target.protocol === "amqp:" && !target.search && !target.hash && target.password &&
    /^manual-[0-9a-f-]{36}$/.test(target.username) && target.pathname === `/${target.username}`, "Invalid proof endpoint");
  const gm = createRequire(path.resolve(__dirname, "../../../gamemaster/package.json"));
  const back = require("@betstan/common"), game = gm("@betstan/common");
  const backDb = require("mongoose"), gameDb = gm("mongoose");
  assert.notEqual(backDb, gameDb);
  const { Event: BackEvent } = require("../model/Event");
  const { Event: GameEvent } = gm("./src/model/Event");
  const { TennisInbox, listenForTennisRequests } = gm("./src/service/TennisRequests");
  const { GamemasterWorker } = gm("./src/worker/GamemasterWorker");
  const { app } = require("../app");
  const { listenForTennisDispositions } = require("../event/listener/TennisDisposition");
  const { getBackofficePublicationService } = require("../service/BackofficePublicationService");
  const FinalListener = require("../event/listener/EventResultListener").default;
  const mongo = await require("mongodb-memory-server").MongoMemoryServer.create({ instance: { ip: "127.0.0.1" } });
  const close = [() => mongo.stop()];
  async function until(label, read) {
    const deadline = Date.now() + 10_000;
    do {
      const result = await read();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    throw new Error(`Timed out: ${label}`);
  }
  try {
    for (const [db, name, bus] of [[backDb, "backoffice", back.messengerWrapper], [gameDb, "gamemaster", game.messengerWrapper]]) {
      await db.connect(mongo.getUri(name));
      close.push(() => db.disconnect());
      await bus.connect(uri);
      close.push(() => bus.connection.close());
    }
    const bo = back.messengerWrapper.connection, gc = game.messengerWrapper.connection;
    const finalListener = new FinalListener(bo);
    await finalListener.init(); finalListener.listen();
    const worker = new GamemasterWorker({ liveKickoffsEnabled: () => true });
    await worker.init();
    const tap = await gc.createChannel();
    const topics = { request: game.QueueNames.TENNIS_RESULT_REQUEST, live: game.QueueNames.LIVE_EVENT_UPDATE,
      final: game.QueueNames.EVENT_RESULT, disposition: game.QueueNames.TENNIS_RESULT_DISPOSITION };
    const observed = {};
    for (const [kind, exchange] of Object.entries(topics)) {
      await tap.assertExchange(exchange, "fanout");
      observed[kind] = (await tap.assertQueue("", { exclusive: true })).queue;
      await tap.bindQueue(observed[kind], exchange, "");
    }
    async function drain(kind, sender) {
      const messages = [];
      for (;;) {
        const msg = await tap.get(observed[kind], { noAck: true });
        if (!msg) return messages;
        const envelope = JSON.parse(msg.content);
        assert.equal(msg.fields.exchange, topics[kind]); assert.equal(envelope.sender, sender);
        assert.equal(msg.properties.deliveryMode, 2);
        messages.push(envelope.data);
      }
    }
    const server = app.listen(0, "127.0.0.1");
    await require("node:events").once(server, "listening");
    close.push(() => new Promise(resolve => server.close(resolve)));
    const http = require("supertest")(server);
    const post = (body, status) => http.post("/api/backoffice/result").send(body).expect("X-Backoffice-Access", "public").expect(status);
    const read = async (command) => (await http.get(`/api/backoffice/result/${command.eventId}/${command.requestId}`).expect(200)).body.resultRequest;
    const list = async id => (await http.get("/api/backoffice").expect(200)).body.find(item => item.eventId === id);
    async function fixture(eventId, time) {
      const data = { sport: "TENNIS", eventId, home: "One", away: "Two", name: "One - Two",
        time: time.toISOString(), tennisModel: game.createTennisPricingModel(eventId) };
      await BackEvent.create(data); await GameEvent.create(data);
    }
    await fixture("live", new Date());
    await fixture("future", new Date(Date.now() + 3600000));
    await worker.checkEventsOnce();
    const opening = (await drain("live", "gamemaster_live_event_update")).at(-1);
    assert.equal(opening.eventId, "live"); assert(opening.markets.length > 0);
    const command = { sport: "TENNIS", eventId: "live", requestId: "manual", expectedRevision: opening.sequence,
      sets: [{ homeGames: 6, awayGames: 0 }, { homeGames: 6, awayGames: 4 }] };
    const first = (await post(command, 202)).body.resultRequest;
    assert.equal(first.disposition, "PENDING");
    assert.deepEqual((await post(command, 202)).body.resultRequest, first);
    assert.equal((await BackEvent.findOne({ eventId: "live" }).select("+tennisReceipts")).tennisReceipts[0].publicationPending, undefined);
    // Reconstruct the durable state after a confirm but before the marker clear.
    // Let the real outbox publisher and the broker deliver the duplicate.
    await BackEvent.updateOne({ eventId: "live", "tennisReceipts.requestId": "manual" },
      { $set: { "tennisReceipts.$.publicationPending": true } });
    assert.equal(await getBackofficePublicationService(bo).replayPending(), 1);
    const commands = await drain("request", "backoffice_tennis_result_request");
    assert.deepEqual(commands, Array(2).fill({ ...command, receivedAt: first.receivedAt }));
    await listenForTennisRequests(gc);
    await until("request inbox", () => TennisInbox.exists({ _id: "manual", pending: true }));
    // Hold a competing, unexpired claim for one tick. Do not fast-forward
    // the inbox retry deadline: observe the worker's real persisted backoff.
    const lease = { token: randomUUID(), acquiredAt: new Date(), expiresAt: new Date(Date.now() + 60_000) };
    assert.equal((await GameEvent.updateOne({ eventId: "live", processingLease: null },
      { $set: { processingLease: lease } })).modifiedCount, 1);
    await worker.checkEventsOnce();
    const waiting = await TennisInbox.findById("manual").lean();
    assert(waiting.pending); assert.equal(waiting.decision, undefined);
    assert.equal((await drain("live", "gamemaster_live_event_update")).length, 0);
    assert.equal((await drain("final", "gamemaster_result_set")).length, 0);
    assert.equal((await GameEvent.updateOne({ eventId: "live", "processingLease.token": lease.token },
      { $unset: { processingLease: 1 } })).modifiedCount, 1);
    await until("persisted retry deadline", () => Date.now() >= waiting.retryAt.getTime());
    await worker.checkEventsOnce();
    const closes = await drain("live", "gamemaster_live_event_update");
    assert.equal(closes.length, 1);
    const [closed] = closes;
    assert.equal(closed.phase, "FULL_TIME"); assert.deepEqual(closed.markets, []);
    assert.equal(closed.sequence, opening.sequence + 1);
    assert.deepEqual(closed.settlements.map(s => s.marketId).sort(), opening.markets.map(m => m.marketId).sort());
    const finals = await drain("final", "gamemaster_result_set");
    assert.equal(finals.length, 1);
    assert.deepEqual(finals[0].terminal, { mode: "LIVE", closingSequence: closed.sequence });
    assert.equal(finals[0].eventId, "live");
    assert.deepEqual(finals[0].result, { source: "MANUAL", requestId: "manual", sets: command.sets, openingGameWinner: "HOME" });
    await until("canonical final before receipt", async () => (await list("live")).status === back.EventStatus.RESULTED);
    assert.deepEqual(await read(command), first);
    assert.equal((await tap.checkQueue("backoffice_tennis_result_disposition")).messageCount, 1);
    await listenForTennisDispositions(bo);
    await until("accepted receipt", async () => (await read(command)).disposition === "ACCEPTED");
    const accepted = await read(command);
    assert.deepEqual((await post(command, 200)).body.resultRequest, accepted);
    await post({ ...command, expectedRevision: 0 }, 409);
    assert.equal(accepted.receivedAt, first.receivedAt);
    const [decision, ...extra] = await drain("disposition", "gamemaster_tennis_result_disposition");
    assert.deepEqual(extra, []);
    assert.deepEqual(decision, { sport: "TENNIS", eventId: "live", requestId: "manual", expectedRevision: opening.sequence,
      receivedAt: first.receivedAt, disposition: "ACCEPTED", decidedAt: finals[0].occurredAt });
    assert.equal(await TennisInbox.countDocuments(), 1);
    console.log(`PASS foreign lease deferred decision, duplicate confirmed requests=2, inbox rows=1, closes=1, finals=1, ` +
      `closingSequence=${closed.sequence}, settled occurrences=${closed.settlements.length}; final applied while receipt PENDING, then ACCEPTED`);
    const early = { ...command, eventId: "future", requestId: "early", expectedRevision: 0 };
    const pending = (await post(early, 202)).body.resultRequest;
    await until("early request inbox", () => TennisInbox.exists({ _id: "early" }));
    await worker.checkEventsOnce();
    await until("early rejection", async () => (await read(early)).disposition === "REJECTED");
    const rejected = await read(early);
    assert.match(rejected.reason, /start/i); assert.equal(rejected.receivedAt, pending.receivedAt);
    const rejections = await drain("disposition", "gamemaster_tennis_result_disposition");
    assert.equal(rejections.length, 1);
    assert.deepEqual(rejections[0], { sport: early.sport, eventId: early.eventId, requestId: early.requestId,
      expectedRevision: 0, receivedAt: pending.receivedAt, decidedAt: rejected.decidedAt, disposition: "REJECTED", reason: rejected.reason });
    assert.deepEqual((await post(early, 200)).body.resultRequest, rejected);
    assert.equal((await list("future")).status, back.EventStatus.NO_RESULT);
    assert.equal((await drain("live", "gamemaster_live_event_update")).length, 0);
    assert.equal((await drain("final", "gamemaster_result_set")).length, 0);
    assert.equal(await TennisInbox.countDocuments(), 2);
    console.log("PASS pre-start REJECTED, public NO_RESULT, additional live messages=0, canonical finals=0");
  } finally {
    const failures = [];
    for (const release of close.reverse()) { try { await release(); } catch { failures.push("cleanup failed"); } }
    assert.equal(failures.length, 0);
  }
}

if (process.argv[2] === "--child") {
  exercise().catch(error => {
    // Never print a connection URI in diagnostic output.
    console.error(String(error.stack ?? error).replace(/amqp[s]?:\/\/[^\s]+/g, "[redacted]")); process.exitCode = 1;
  });
} else isolatedRun();
