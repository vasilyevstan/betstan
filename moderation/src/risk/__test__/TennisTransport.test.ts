import { execFile, fork } from "child_process";
import { randomUUID } from "crypto";
import { once } from "events";
import express from "express";
import { createServer } from "http";
import { AddressInfo } from "net";
import { resolve } from "path";
import { promisify } from "util";
import amqp from "amqplib";
import mongoose from "mongoose";
import {
  BetKind, BettingStatus, ITennisLiveUpdateEvent, LiveMarketStatus, QueueNames, TeamSide, TennisLiveMarketType, tennisLiveMarketId,
} from "@betstan/common";
import { Bet } from "../../model/Bet";
import { projectTennis } from "../../service/TennisMirror";
import { fingerprint } from "../Policy";
import { initializeRisk, RiskPosition } from "../Store";
import { loopbackBinding, proofTarget } from "./tennisTransportConfig.fixture";

jest.unmock("@betstan/common");
const execute = promisify(execFile);
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// Never fall back to the default Docker context, vhost, broker user or port.
async function docker(context: string, args: string[]) {
  try { return (await execute("docker", ["--context", context, ...args], { timeout: 20000 })).stdout.trim(); }
  catch { throw new Error("Named disposable broker command failed"); } // do not log arguments
}
const proof = process.env.TENNIS_TRANSPORT_PROOF === "1" ? it : it.skip;

it("refuses implicit/default targets and non-exclusive loopback mappings", () => {
  for (const context of [undefined, "", "default", "desktop-linux", "--context"]) {
    expect(() => proofTarget(context, "test-broker")).toThrow();
  }
  expect(() => proofTarget("proof-context", undefined)).toThrow();
  for (const mapping of ["", "0.0.0.0:1234", "[::]:1234", "localhost:1234", "127.0.0.1:65536",
    "127.0.0.1:1234\n0.0.0.0:1234", "127.0.0.1:1234\n[::1]:1234"]) {
    expect(() => loopbackBinding(mapping)).toThrow();
  }
  expect(loopbackBinding("[::1]:1234\n")).toBe("[::1]:1234");
});

proof("confirms Slip's frozen submission, verifies over HTTP, and deduplicates a real post-commit redelivery after receiver death", async () => {
  const { context, container } = proofTarget(process.env.TENNIS_TRANSPORT_CONTEXT, process.env.TENNIS_TRANSPORT_CONTAINER);
  const endpoint = await docker(context, ["context", "inspect", context, "--format", "{{.Endpoints.docker.Host}}"]);
  if (!endpoint.startsWith("unix:///") || endpoint === "unix:///var/run/docker.sock" || endpoint === "unix:///run/docker.sock") {
    throw new Error("Expected a dedicated local test context socket");
  }
  const binding = loopbackBinding(await docker(context, ["port", container, "5672/tcp"]));
  const ctl = (...args: string[]) => docker(context, ["exec", "--user", "rabbitmq", container, "rabbitmqctl", ...args]);
  const scope = `tennis-proof-${randomUUID()}`, password = randomUUID();
  const uri = `amqp://${scope}:${password}@${binding}/${scope}`;
  const cleanup: (() => Promise<unknown>)[] = [];
  // Use Slip's own installed dependencies/models, in a distinct synthetic DB.
  const slipRoot = resolve(__dirname, "../../../../slip");
  const fromSlip = (path: string) => require(resolve(slipRoot, path));
  const slipMongo = fromSlip("node_modules/mongoose");
  const { Slip, SLIP_DRAFT_UNIQUE_INDEX_KEYS, SLIP_DRAFT_UNIQUE_INDEX_PARTIAL_FILTER, SLIP_DRAFT_UNIQUE_INDEX_NAME } = fromSlip("src/model/Slip");
  const { upsertDraftSlipRow, toPublishedSubmittedEventData } = fromSlip("src/model/slipSupport");
  const { SlipSubmissionWorker, submitDraftSlipAtomically } = fromSlip("src/service/SlipSubmissionWorker");
  try {
    await ctl("add_vhost", scope); cleanup.push(() => ctl("delete_vhost", scope));
    await ctl("add_user", scope, password); cleanup.push(() => ctl("delete_user", scope));
    await ctl("set_permissions", "-p", scope, scope, ".*", ".*", ".*");
    const connection = await amqp.connect(uri); cleanup.push(() => connection.close());
    const channel = await connection.createConfirmChannel();
    const db = `mongodb://127.0.0.1:${mongoose.connection.port}/${mongoose.connection.name}`;
    await slipMongo.connect(db, { dbName: "slip_tennis_transport", autoIndex: false });
    cleanup.push(() => slipMongo.disconnect());
    await Slip.collection.createIndex(SLIP_DRAFT_UNIQUE_INDEX_KEYS, {
      name: SLIP_DRAFT_UNIQUE_INDEX_NAME, unique: true, partialFilterExpression: SLIP_DRAFT_UNIQUE_INDEX_PARTIAL_FILTER,
    });
    await initializeRisk();
    for (const [exchange, queue] of [[QueueNames.SLIP_BET, "moderation_place_bet"], [QueueNames.MODERATION_RESULT, "results"]]) {
      await channel.assertExchange(exchange, "fanout");
      await channel.assertQueue(queue, { durable: true });
      await channel.bindQueue(queue, exchange, "");
    }
    const worker = new SlipSubmissionWorker(connection, { confirmTimeoutMs: 5000 });
    await worker.init(); cleanup.push(() => worker.stop());
    const requests: { body: unknown; status: number }[] = [];
    const kickoff = new Date(Date.now() - 60000).toISOString();
    const http = express();
    // Event is explicitly outside this proof. Only its catalogue is synthetic.
    http.get("/api/event/events/:id/markets", (req, res) => res.json({ event: {
      eventId: req.params.id, sport: "TENNIS", home: "One", away: "Two", time: kickoff,
      visibility: "ONLINE", status: "NO_RESULT", liveEnabled: true,
    } }));
    http.use(express.json(), (req, res, next) => {
      if (req.path === "/internal/placement-receipts/verify") res.on("finish", () => requests.push({ body: req.body, status: res.statusCode }));
      next();
    }, fromSlip("src/route/PlacementReceipt").PlacementReceipt);
    const server = createServer(http);
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    cleanup.push(() => new Promise<void>((ok, fail) => server.close(err => err ? fail(err) : ok())));
    const httpUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    async function consume(slipId: string, loseAck: boolean, redelivered: boolean) {
      const child = fork(resolve(__dirname, "tennisTransportReceiver.fixture.ts"), [], {
        cwd: resolve(__dirname, "../../.."), execArgv: ["-r", require.resolve("ts-node/register/transpile-only")],
        silent: true, env: { ...process.env, TENNIS_TRANSPORT_RECEIVER: "1" },
      });
      let report: unknown;
      child.on("message", msg => { report = msg; });
      const expired = setTimeout(() => child.kill("SIGKILL"), 20000);
      try {
        const exited = once(child, "exit");
        child.send({ uri, http: httpUrl, db, loseAck });
        expect((await exited)[0]).toBe(loseAck ? 73 : 0);
        expect(report).toEqual({ slipId, redelivered });
      } finally { clearTimeout(expired); }
    }
    async function submit(mode: "timely" | "late" | "altered") {
      const eventId = `match-${mode}`, userId = `user-${mode}`;
      const target = { kind: "OUT", occurrence: 4 } as const, marketType = TennisLiveMarketType.NEXT_OUT;
      const marketId = tennisLiveMarketId(eventId, marketType, target), selectionId = `${marketId}:1:AWAY`;
      const expiry = Date.now() + (mode === "late" ? -1000 : 2000);
      const identity = { marketId, marketType, marketVersion: 1, quoteVersion: 1, target, targetLabel: "Fourth out",
        quoteValidUntil: new Date(expiry).toISOString() };
      const data: ITennisLiveUpdateEvent["data"] = { eventId, eventName: "One - Two", home: "One", away: "Two", sport: "TENNIS",
        kickoffAt: kickoff, occurredAt: kickoff, sequence: 1, phase: "TENNIS_PLAY", bettingStatus: BettingStatus.OPEN,
        incidents: [], settlements: [], tennisScore: { sets: [], homeGames: 0, awayGames: 0, homePoints: 1, awayPoints: 0, tiebreak: false, server: "HOME" },
        markets: [{ ...identity, status: LiveMarketStatus.OPEN, selections: [{ selectionId, side: TeamSide.AWAY, odds: 2 }] }] };
      await projectTennis(data);
      expect(await upsertDraftSlipRow(userId, BetKind.LIVE, { ...identity, _id: new slipMongo.Types.ObjectId(),
        eventId, eventName: data.eventName, sport: "TENNIS", home: data.home, away: data.away, betKind: BetKind.LIVE,
        oddsId: selectionId, oddsName: "Away", oddsValue: 2, productId: marketId, productName: "Next Out", timestamp: kickoff,
        outcomeKey: "AWAY", side: TeamSide.AWAY, selectionId })).toMatchObject({ accepted: true });
      const draft = await Slip.findOne({ userId }).lean();
      const slipId = String(draft._id), placementAttemptId = randomUUID();
      const frozen = await submitDraftSlipAtomically({ userId, userName: "Test", slipId, placementAttemptId, wager: 10,
        betKind: BetKind.LIVE, expectedBoardRevision: draft.boardRevision, expectedBoardFingerprint: draft.boardFingerprint });
      const wire = toPublishedSubmittedEventData(frozen.submittedEvent);
      expect(wire).toMatchObject({ slipId, placementAttemptId, submittedAt: frozen.submittedAt });
      expect(Date.parse(wire.submittedAt) < expiry).toBe(mode !== "late");
      if (mode === "altered") {
        // Distinct real frozen slip, but the first delivered envelope has the wrong attempt.
        wire.placementAttemptId = randomUUID();
        channel.publish(QueueNames.SLIP_BET, "", Buffer.from(JSON.stringify({ data: wire })), { persistent: true });
        await channel.waitForConfirms();
      } else {
        expect(await worker.publishSlipNow(slipId)).toMatchObject({ outcome: "published" });
        expect((await Slip.findById(slipId).lean()).publication.state).toBe("PUBLISHED");
      }
      await pause(Math.max(5, expiry + 5 - Date.now()));
      await projectTennis({ ...data, occurredAt: new Date().toISOString(), sequence: 2, bettingStatus: BettingStatus.SUSPENDED, markets: [] });
      return { slipId, wire, expiry };
    }
    for (const mode of ["timely", "late", "altered"] as const) {
      const { slipId, wire, expiry } = await submit(mode);
      const before = requests.length;
      await consume(slipId, mode === "timely", false);
      expect(requests.slice(before)).toEqual([{ body: { slipId, fingerprint: fingerprint(wire) }, status: mode === "altered" ? 409 : 204 }]);
      const bet = await Bet.findOne({ slipId }).lean();
      expect(bet?.status).toBe(mode === "timely" ? "APPROVED" : "DECLINED");
      if (mode !== "timely") expect(bet?.declineReason).toBe(mode === "late" ? "STALE_QUOTE" : "INVALID_SELECTION");
      expect(Date.parse(bet!.moderationTimestamp!)).toBeGreaterThan(expiry);
      if (mode === "timely") {
        await consume(slipId, false, true);
        expect(await Bet.findOne({ slipId }).lean()).toEqual(bet);
        expect(requests.length).toBe(before + 1);
      }
      const msg = await channel.get("results", { noAck: true });
      if (!msg) throw new Error("Missing confirmed Moderation decision");
      expect(JSON.parse(msg.content.toString()).data).toMatchObject({ slipId, decisionId: `moderation:${slipId}`, result: bet!.status });
      expect(await channel.get("results", { noAck: true })).toBe(false);
    }
    expect(await Bet.countDocuments()).toBe(3);
    expect(await RiskPosition.countDocuments({ state: "ACCEPTED", reserved: true })).toBe(1);
    expect(await RiskPosition.countDocuments({ state: "DECLINED", reserved: false })).toBe(2);
  } finally {
    const failed: unknown[] = [];
    for (const close of cleanup.reverse()) { try { await close(); } catch (e) { failed.push(e); } }
    if (failed.length) throw new Error("Test resource cleanup failed");
  }
}, 120000);
