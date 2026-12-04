import { AddressInfo } from "net";
import http, { Server } from "http";
import request from "supertest";
import { app } from "../../app";

let server: Server;
let upstream: jest.Mock;
beforeEach(async () => {
  upstream = jest.fn((req: http.IncomingMessage, res: http.ServerResponse) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ revision: 1, rules: [], catalogue: [], defaultsVersion: 1,
      readiness: { transactions: "READY", accounting: { ready: false, code: "HISTORICAL_RECONCILIATION_REQUIRED" } } }));
  });
  server = http.createServer((req, res) => upstream(req, res));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  process.env.MODERATION_SERVICE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  delete process.env.MODERATION_SERVICE_URL;
  delete process.env.AUTH_SERVICE_URL;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

async function withAuth(handler: http.RequestListener, action: () => Promise<void>) {
  const auth = http.createServer(handler);
  await new Promise<void>(resolve => auth.listen(0, "127.0.0.1", resolve));
  process.env.AUTH_SERVICE_URL = `http://127.0.0.1:${(auth.address() as AddressInfo).port}`;
  try { await action(); }
  finally { await new Promise<void>(resolve => auth.close(() => resolve())); }
}

it("attributes every mutation only to the Auth-verified session and never forwards credentials or caller identity", async () => {
  const actor = { id: "0123456789abcdef01234567", displayName: "Renée Example" };
  const verify = jest.fn<ReturnType<http.RequestListener>, Parameters<http.RequestListener>>((req, res) => {
    expect(req.url).toBe("/api/auth/currentuser");
    expect(req.headers.cookie).toBe("session=test-session");
    expect(req.headers["x-risk-actor"]).toBeUndefined();
    res.end(JSON.stringify({ currentUser: { ...actor, email: "private@example.test", role: "USER" } }));
  });
  await withAuth(verify, async () => {
    await request(app).get("/api/backoffice/risk-centre/history").set("Cookie", "session=test-session").expect(200);
    expect(verify).not.toHaveBeenCalled();
    const calls = [
      request(app).post("/api/backoffice/risk-centre/rules"),
      request(app).put("/api/backoffice/risk-centre/rules/custom"),
      request(app).delete("/api/backoffice/risk-centre/rules/custom"),
      request(app).post("/api/backoffice/risk-centre/reset"),
    ];
    for (const call of calls) await call.set("Cookie", "session=test-session")
      .set("X-Risk-Actor", Buffer.from(JSON.stringify({ ...actor, displayName: "Forged" })).toString("base64"))
      .send({ expectedRevision: 1, requestId: "test" }).expect(200);
    expect(verify).toHaveBeenCalledTimes(4);
    for (const [req] of upstream.mock.calls.slice(1)) {
      expect(JSON.parse(Buffer.from(req.headers["x-risk-actor"], "base64").toString())).toEqual(actor);
      expect(req.headers.cookie).toBeUndefined();
      expect(JSON.stringify(req.headers)).not.toContain("private@example.test");
    }
  });
});

it("keeps anonymous and Auth-confirmed invalid sessions writable without accepting an actor header", async () => {
  const verify = jest.fn<ReturnType<http.RequestListener>, Parameters<http.RequestListener>>((_req, res) =>
    res.end(JSON.stringify({ currentUser: null })));
  await withAuth(verify, async () => {
    await request(app).post("/api/backoffice/risk-centre/reset").set("X-Risk-Actor", "forged").send({}).expect(200);
    expect(verify).not.toHaveBeenCalled();
    await request(app).post("/api/backoffice/risk-centre/reset").set("Cookie", "session=invalid")
      .set("X-Risk-Actor", "forged").send({}).expect(200);
    expect(verify).toHaveBeenCalledTimes(1);
    for (const [req] of upstream.mock.calls) expect(req.headers["x-risk-actor"]).toBeUndefined();
  });
});

it.each([
  [503, {}],
  [302, { currentUser: null }],
  [200, {}],
  [200, { currentUser: { id: "bad", displayName: "Not verified" } }],
])("refuses a session-bearing save when Auth cannot verify it (%s)", async (status, data) => {
  await withAuth((_req, res) => { res.statusCode = status; res.end(JSON.stringify(data)); }, async () => {
    const result = await request(app).post("/api/backoffice/risk-centre/reset").set("Cookie", "session=test-session").send({}).expect(503);
    expect(result.body.code).toBe("ATTRIBUTION_UNAVAILABLE");
    expect(upstream).not.toHaveBeenCalled();
  });
});

it("provides anonymous no-store management via the fixed moderation listener", async () => {
  const response = await request(app).get("/api/backoffice/risk-centre").expect(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(upstream.mock.calls[0][0].url).toBe("/api/moderation/risk-centre");
  expect(response.body.readiness.accounting.ready).toBe(false);
});
it("forwards stable mutation bodies and encoded factory identities without auth", async () => {
  let received = "";
  upstream.mockImplementation((req: http.IncomingMessage, res: http.ServerResponse) => {
    req.on("data", chunk => { received += chunk; });
    req.on("end", () => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ revision: 2 })); });
  });
  const body = { expectedRevision: 1, requestId: "save", rule: { id: "default:DELAY_MS" } };
  await request(app).put("/api/backoffice/risk-centre/rules/default%3ADELAY_MS").send(body).expect(200);
  expect(JSON.parse(received)).toEqual(body);
  expect(upstream.mock.calls[0][0].url).toBe("/api/moderation/risk-centre/rules/default%3ADELAY_MS");
});
it("serves the no-store market visibility read without adding a write route", async () => {
  const data = { revision: 14, hiddenMarketTypes: ["PRE_MATCH:CS"], hiddenTemplateIds: [] };
  upstream.mockImplementation((_req: http.IncomingMessage, res: http.ServerResponse) => res.end(JSON.stringify(data)));
  const path = "/api/backoffice/risk-centre/market-visibility";
  const response = await request(app).get(path).expect(200).expect("Cache-Control", "no-store");
  expect(response.body).toEqual(data);
  expect(upstream.mock.calls[0][0].url).toBe("/api/moderation/risk-centre/market-visibility");
  await request(app).post(path).send({}).expect(404);
  expect(upstream).toHaveBeenCalledTimes(1);
});
it("forwards bounded event catalogue and stress paths only to the fixed risk authority", async () => {
  await request(app).get("/api/backoffice/risk-centre/events?after=event-a&limit=10").expect(200);
  await request(app).get("/api/backoffice/risk-centre/events/event%3Aa?stakeMinor=29").expect(200);
  expect(upstream.mock.calls.map(call => call[0].url)).toEqual([
    "/api/moderation/risk-centre/events?after=event-a&limit=10",
    "/api/moderation/risk-centre/events/event%3Aa?stakeMinor=29",
  ]);
  await request(app).get("/api/backoffice/risk-centre/events/event-a/other").expect(404);
  await request(app).post("/api/backoffice/risk-centre/events").send({}).expect(404);
  expect(upstream).toHaveBeenCalledTimes(2);
});
it("preserves policy conflicts and never redirects public callers to another authority", async () => {
  upstream.mockImplementation((_req: http.IncomingMessage, res: http.ServerResponse) => {
    res.statusCode = 409; res.end(JSON.stringify({ code: "REVISION_CONFLICT", message: "Reload policy" }));
  });
  expect((await request(app).post("/api/backoffice/risk-centre/reset").send({}).expect(409)).body.code).toBe("REVISION_CONFLICT");
  await request(app).get("/api/backoffice/risk-centre/unknown").expect(404);
  expect(upstream).toHaveBeenCalledTimes(1);
  upstream.mockImplementation((_req: http.IncomingMessage, res: http.ServerResponse) => {
    res.statusCode = 302; res.setHeader("Location", "https://example.invalid"); res.end("{}");
  });
  expect((await request(app).get("/api/backoffice/risk-centre").expect(503)).body).toEqual({
    code: "RISK_UNAVAILABLE", message: "Risk authority is unavailable",
  });
});
it("rejects oversized requests and malformed upstream JSON with bounded public errors", async () => {
  await request(app).post("/api/backoffice/risk-centre/rules").send({ padding: "x".repeat(66000) }).expect(413);
  expect(upstream).not.toHaveBeenCalled();
  upstream.mockImplementation((_req: http.IncomingMessage, res: http.ServerResponse) => res.end("not JSON"));
  await request(app).get("/api/backoffice/risk-centre").expect(503);
});
