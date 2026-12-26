import request from "supertest";
import jwt from "jsonwebtoken";
import { createHash } from "crypto";
import { app } from "../../app";
import { Event } from "../../model/Event";
import {
  BetKind,
  BettingStatus,
  EventPhase,
  EventStatus,
  EventVisibility,
  LiveMarketStatus,
} from "@betstan/common";
import { LiveMarketType, TeamSide } from "../../compat/LiveContract";
import EventOddsSelectedPublisher from "../../messaging/publisher/EventOddsSelectedPublisher";
import { setAdminSessionVerifierForTests } from "../../service/VerifyAdminSession";
import * as telemetry from "../../service/TelemetryReporter";

const buildSessionCookie = (role: "USER" | "ADMIN") => {
  const token = jwt.sign(
    {
      id: "user-id",
      email: "acceptance-admin",
      role,
      timestamp: new Date(),
    },
    process.env.JWT_KEY!
  );
  const session = Buffer.from(JSON.stringify({ jwt: token })).toString("base64");
  return [`session=${session}`];
};

const createPreMatchEvent = async (time = new Date(Date.now() + 60 * 60 * 1000)) => {
  return Event.create({
    eventId: "test-event-id",
    name: "Team A - Team B",
    home: "Team A",
    away: "Team B",
    time,
    status: EventStatus.NO_RESULT,
    visibility: EventVisibility.ONLINE,
    products: [
      {
        id: "product-1",
        type: "1X2",
        name: "1X2",
        odds: [
          { id: "odds-1", name: "Team A", value: 1.5 },
          { id: "odds-2", name: "draw", value: 3.0 },
          { id: "odds-3", name: "Team B", value: 2.5 },
        ],
      },
    ],
  });
};

const createLiveEvent = async (
  overrides: Partial<Record<string, unknown>> = {}
) => {
  const now = Date.now();
  return Event.create({
    eventId: "test-event-id",
    name: "Team A - Team B",
    home: "Team A",
    away: "Team B",
    time: new Date(now - 30 * 60 * 1000),
    status: EventStatus.NO_RESULT,
    visibility: EventVisibility.ONLINE,
    products: [],
    live: {
      sequence: 12,
      occurredAt: new Date(now - 60 * 1000).toISOString(),
      kickoffAt: new Date(now - 30 * 60 * 1000).toISOString(),
      minute: 30,
      phase: EventPhase.FIRST_HALF,
      homeScore: 1,
      awayScore: 0,
      bettingStatus: BettingStatus.OPEN,
      incidentHistory: [],
      currentMarkets: [
        {
          marketId: "market-1",
          marketType: LiveMarketType.NEXT_CORNER,
          marketVersion: 2,
          quoteVersion: 4,
          quoteValidUntil: new Date(now + 60 * 1000).toISOString(),
          status: LiveMarketStatus.OPEN,
          selections: [
            { selectionId: "home", side: TeamSide.HOME, odds: 1.8 },
            { selectionId: "away", side: TeamSide.AWAY, odds: 2.1 },
          ],
        },
      ],
      ...overrides,
    },
  });
};

const preMatchProducts = [
  {
    id: "product-1",
    type: "1X2",
    name: "1X2",
    odds: [
      { id: "odds-1", name: "Team A", value: 1.5 },
      { id: "odds-2", name: "draw", value: 3.0 },
      { id: "odds-3", name: "Team B", value: 2.5 },
    ],
  },
];

describe("accepted odds-selection telemetry", () => {
  let report: jest.SpyInstance;
  beforeEach(() => {
    report = jest.spyOn(telemetry, "reportOddsSelected").mockImplementation(() => {});
  });
  afterEach(() => report.mockRestore());

  it.each([
    ["pre-match", false], ["pre-match", true],
    ["live", false], ["live", true],
  ])("classifies %s requests from authentication, not the guest principal (%s)", async (kind, loggedIn) => {
    if (kind === "live") await createLiveEvent();
    else await createPreMatchEvent();
    const body = kind === "live"
      ? { eventId: "test-event-id", marketId: "market-1", marketVersion: 2, quoteVersion: 4, selectionId: "home" }
      : { eventId: "test-event-id", productId: "product-1", oddsId: "odds-1" };
    const selection = request(app).post("/api/event/odds").send({
      ...body, userId: "submitted-owner", loginState: loggedIn ? "anonymous" : "logged_in",
    });
    if (loggedIn) selection.set("Cookie", buildSessionCookie("USER"));
    else selection.set("Cookie", `betstan_guest=${"a".repeat(32)}`);
    await selection.expect(200);
    expect(report).toHaveBeenCalledTimes(1);
    const published = (EventOddsSelectedPublisher.prototype.publish as jest.Mock).mock.calls[0][0];
    expect(report).toHaveBeenCalledWith(loggedIn, new Date(published.data.selectedAt));
    if (!loggedIn) expect(published.data.userId).toMatch(/^guest:/);
  });

  it("counts separate accepted requests but not rejected selections", async () => {
    await createPreMatchEvent();
    const body = { eventId: "test-event-id", productId: "product-1", oddsId: "odds-1" };
    for (let index = 0; index < 2; index += 1) {
      await request(app).post("/api/event/odds").send(body).expect(200);
    }
    await request(app).post("/api/event/odds")
      .send({ ...body, oddsId: "missing-odds" }).expect(400);
    expect(report).toHaveBeenCalledTimes(2);
    expect(EventOddsSelectedPublisher.prototype.publish).toHaveBeenCalledTimes(2);
  });

  it("preserves acceptance and the guest cookie when reporting throws", async () => {
    await createPreMatchEvent();
    report.mockImplementationOnce(() => { throw new Error("private telemetry"); });
    const logger = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await request(app).post("/api/event/odds").send({
        eventId: "test-event-id", productId: "product-1", oddsId: "odds-1",
      }).expect(200);
      expect(response.headers["set-cookie"]).toEqual(
        expect.arrayContaining([expect.stringContaining("betstan_guest=")])
      );
      expect(EventOddsSelectedPublisher.prototype.publish).toHaveBeenCalledTimes(1);
      expect(logger).toHaveBeenCalledWith("event_telemetry_publish_failed");
    } finally {
      logger.mockRestore();
    }
  });

  it("does not report an unauthorized offline selection", async () => {
    const event = await createPreMatchEvent();
    event.visibility = EventVisibility.OFFLINE;
    await event.save();
    await request(app).post("/api/event/odds").send({
      eventId: "test-event-id", productId: "product-1", oddsId: "odds-1",
    }).expect(401);
    expect(report).not.toHaveBeenCalled();
  });
});

it("refuses direct live selection for a pre-match-only event even if a stale live market exists", async () => {
  const event = await createLiveEvent();
  event.liveEnabled = false;
  await event.save();
  const response = await request(app).post("/api/event/odds").send({
    eventId: event.eventId, marketId: "market-1", marketVersion: 2, quoteVersion: 4, selectionId: "home",
  }).expect(400);
  expect(response.body.errors[0].msg).toContain("pre-match only");
  expect(EventOddsSelectedPublisher.prototype.publish).not.toHaveBeenCalled();
});

it("publishes server-authoritative pre-match selections and ignores client kind/odds", async () => {
  const event = await createPreMatchEvent();

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      productId: "product-1",
      oddsId: "odds-1",
      betKind: BetKind.LIVE,
      oddsValue: 999,
      oddsName: "spoofed",
    })
    .expect(200);

  expect(EventOddsSelectedPublisher.prototype.publish).toHaveBeenCalledTimes(1);
  expect(EventOddsSelectedPublisher.prototype.publish).toHaveBeenCalledWith({
    data: expect.objectContaining({
      eventId: "test-event-id",
      productId: "product-1",
      oddsId: "odds-1",
      oddsValue: 1.5,
      oddsName: "Team A",
      betKind: BetKind.PRE_MATCH,
      eventTime: event.time.toISOString(),
    }),
  });
});

it("keeps offline acceptance events unavailable to non-admin users", async () => {
  const event = await createPreMatchEvent();
  event.visibility = EventVisibility.OFFLINE;
  await event.save();
  const selection = {
    eventId: "test-event-id",
    productId: "product-1",
    oddsId: "odds-1",
  };

  await request(app).post("/api/event/odds").send(selection).expect(401);
  await request(app)
    .post("/api/event/odds")
    .set("Cookie", buildSessionCookie("USER"))
    .send(selection)
    .expect(403);
  expect(EventOddsSelectedPublisher.prototype.publish).not.toHaveBeenCalled();

  await request(app)
    .post("/api/event/odds")
    .set("Cookie", buildSessionCookie("ADMIN"))
    .send(selection)
    .expect(200);
  expect(EventOddsSelectedPublisher.prototype.publish).toHaveBeenCalledTimes(1);
});

it("rejects a demoted administrator for an offline acceptance event", async () => {
  const event = await createPreMatchEvent();
  event.visibility = EventVisibility.OFFLINE;
  await event.save();
  setAdminSessionVerifierForTests(async () => 403);

  await request(app)
    .post("/api/event/odds")
    .set("Cookie", buildSessionCookie("ADMIN"))
    .send({
      eventId: "test-event-id",
      productId: "product-1",
      oddsId: "odds-1",
    })
    .expect(403);

  expect(EventOddsSelectedPublisher.prototype.publish).not.toHaveBeenCalled();
});
it("returns 400 when event not found", async () => {
  await request(app)
    .post("/api/event/odds")
    .send({ eventId: "nonexistent", productId: "product-1", oddsId: "odds-1" })
    .expect(400);
});

it("returns 400 when eventId is missing", async () => {
  await request(app)
    .post("/api/event/odds")
    .send({ productId: "product-1", oddsId: "odds-1" })
    .expect(400);
});

it("rejects pre-match selections at or after kickoff", async () => {
  await createPreMatchEvent(new Date(Date.now() - 1000));

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      productId: "product-1",
      oddsId: "odds-1",
    })
    .expect(400);
});

it("rejects pre-match selections when product or odds fields are missing", async () => {
  await createPreMatchEvent();

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      productId: "product-1",
    })
    .expect(400);
});

it("rejects pre-match selections when the product does not exist", async () => {
  await createPreMatchEvent();

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      productId: "missing-product",
      oddsId: "odds-1",
    })
    .expect(400);
});

it("rejects pre-match selections when the odds do not exist", async () => {
  await createPreMatchEvent();

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      productId: "product-1",
      oddsId: "missing-odds",
    })
    .expect(400);
});

it("publishes normalized live selections with server-authoritative values", async () => {
  await createLiveEvent();

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      marketId: "market-1",
      marketVersion: 2,
      quoteVersion: 4,
      selectionId: "home",
      productId: "spoofed-product",
      oddsId: "spoofed-odds",
      oddsValue: 999,
      betKind: BetKind.PRE_MATCH,
    })
    .expect(200);

  expect(EventOddsSelectedPublisher.prototype.publish).toHaveBeenCalledTimes(1);
  expect(EventOddsSelectedPublisher.prototype.publish).toHaveBeenCalledWith({
    data: expect.objectContaining({
      eventId: "test-event-id",
      productId: "market-1",
      productName: "Next Corner Kick",
      oddsId: "market-1:home",
      oddsName: "Team A",
      oddsValue: 1.8,
      betKind: BetKind.LIVE,
      marketId: "market-1",
      marketType: LiveMarketType.NEXT_CORNER,
      marketVersion: 2,
      quoteVersion: 4,
      selectionId: "home",
      side: TeamSide.HOME,
    }),
  });
});

it("publishes the exact labelled legacy Second Half Score selection", async () => {
  const marketType = LiveMarketType.SECOND_HALF_SCORE;
  await createLiveEvent({
    currentMarkets: [
      {
        marketId: `test-event-id:${marketType}`,
        marketType,
        marketVersion: 1,
        quoteVersion: 3,
        quoteValidUntil: new Date(Date.now() + 60_000).toISOString(),
        status: LiveMarketStatus.OPEN,
        selections: [
          {
            selectionId: `test-event-id:${marketType}:1:SCORE_1_0`,
            side: TeamSide.NONE,
            odds: 5.5,
            label: "1 - 0",
          },
        ],
      },
    ],
  });

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      marketId: `test-event-id:${marketType}`,
      marketVersion: 1,
      quoteVersion: 3,
      selectionId: `test-event-id:${marketType}:1:SCORE_1_0`,
    })
    .expect(200);

  expect(EventOddsSelectedPublisher.prototype.publish).toHaveBeenCalledWith({
    data: expect.objectContaining({
      productName: "Second Half Score",
      oddsName: "1 - 0",
      selectionId: `test-event-id:${marketType}:1:SCORE_1_0`,
      side: TeamSide.NONE,
    }),
  });
});

it("publishes a Second Half Time Result selection with exact identity", async () => {
  const marketType = LiveMarketType.SECOND_HALF_TIME_RESULT;
  await createLiveEvent({
    currentMarkets: [
      {
        marketId: `test-event-id:${marketType}`,
        marketType,
        marketVersion: 1,
        quoteVersion: 3,
        quoteValidUntil: new Date(Date.now() + 60_000).toISOString(),
        status: LiveMarketStatus.OPEN,
        selections: [
          {
            selectionId: `test-event-id:${marketType}:1:${TeamSide.DRAW}`,
            side: TeamSide.DRAW,
            odds: 3.25,
          },
        ],
      },
    ],
  });

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      marketId: `test-event-id:${marketType}`,
      marketVersion: 1,
      quoteVersion: 3,
      selectionId: `test-event-id:${marketType}:1:${TeamSide.DRAW}`,
    })
    .expect(200);

  expect(EventOddsSelectedPublisher.prototype.publish).toHaveBeenCalledWith({
    data: expect.objectContaining({
      productName: "Second Half Time Result",
      oddsName: "Draw",
      selectionId: `test-event-id:${marketType}:1:${TeamSide.DRAW}`,
      side: TeamSide.DRAW,
    }),
  });
});

it.each([
  [
    "pre-match phase",
    {
      phase: EventPhase.PRE_MATCH,
    },
  ],
  [
    "full-time phase",
    {
      phase: EventPhase.FULL_TIME,
    },
  ],
  [
    "suspended event betting status",
    {
      bettingStatus: BettingStatus.SUSPENDED,
    },
  ],
])("rejects live selections when the event is not open in %s", async (_label, liveOverrides) => {
  await createLiveEvent(liveOverrides);

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      marketId: "market-1",
      marketVersion: 2,
      quoteVersion: 4,
      selectionId: "home",
    })
    .expect(400);
});

it("rejects live selections when the market is not open", async () => {
  await createLiveEvent({
    currentMarkets: [
      {
        marketId: "market-1",
        marketType: LiveMarketType.NEXT_CORNER,
        marketVersion: 2,
        quoteVersion: 4,
        status: LiveMarketStatus.SUSPENDED,
        selections: [{ selectionId: "home", side: TeamSide.HOME, odds: 1.8 }],
      },
    ],
  });

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      marketId: "market-1",
      marketVersion: 2,
      quoteVersion: 4,
      selectionId: "home",
    })
    .expect(400);
});

it("rejects live selections when required live identifiers are missing", async () => {
  await createLiveEvent();

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      marketId: "market-1",
      marketVersion: 2,
      selectionId: "home",
    })
    .expect(400);
});

it("rejects live selections when the event has no live state", async () => {
  await createPreMatchEvent();

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      marketId: "market-1",
      marketVersion: 2,
      quoteVersion: 4,
      selectionId: "home",
    })
    .expect(400);
});

it("rejects live selections when the market does not exist", async () => {
  await createLiveEvent();

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      marketId: "missing-market",
      marketVersion: 2,
      quoteVersion: 4,
      selectionId: "home",
    })
    .expect(400);
});

it("rejects live selections when the market version does not match", async () => {
  await createLiveEvent();

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      marketId: "market-1",
      marketVersion: 3,
      quoteVersion: 4,
      selectionId: "home",
    })
    .expect(400);
});

it("rejects live selections when the quote version does not match", async () => {
  await createLiveEvent();

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      marketId: "market-1",
      marketVersion: 2,
      quoteVersion: 5,
      selectionId: "home",
    })
    .expect(400);
});

it("rejects live selections when the server-side selection does not exist", async () => {
  await createLiveEvent();

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      marketId: "market-1",
      marketVersion: 2,
      quoteVersion: 4,
      selectionId: "missing",
    })
    .expect(400);
});

it.each([
  ["missing", undefined],
  ["invalid", "not-a-date"],
  ["expired", new Date(Date.now() - 1_000).toISOString()],
])("rejects live selections with %s quote expiry", async (_label, quoteValidUntil) => {
  await createLiveEvent();

  if (quoteValidUntil === undefined) {
    await Event.updateOne(
      { eventId: "test-event-id" },
      { $unset: { "live.currentMarkets.0.quoteValidUntil": 1 } }
    );
  } else {
    await Event.updateOne(
      { eventId: "test-event-id" },
      { $set: { "live.currentMarkets.0.quoteValidUntil": quoteValidUntil } }
    );
  }

  const response = await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      marketId: "market-1",
      marketVersion: 2,
      quoteVersion: 4,
      selectionId: "home",
    })
    .expect(400);

  expect(response.body.errors[0].msg).toEqual("Live quote is stale");
  expect(EventOddsSelectedPublisher.prototype.publish).not.toHaveBeenCalled();
});

it("accepts string live versions, away selections, and string event times", async () => {
  const quoteValidUntil = new Date(Date.now() + 60_000).toISOString();
  await Event.collection.insertOne({
    eventId: "string-live-event",
    name: "Team A - Team B",
    home: "Team A",
    away: "Team B",
    time: "2030-01-01T12:00:00.000Z",
    status: EventStatus.NO_RESULT,
    visibility: EventVisibility.ONLINE,
    products: [],
    live: {
      sequence: 4,
      occurredAt: "2030-01-01T12:05:00.000Z",
      kickoffAt: "2030-01-01T12:00:00.000Z",
      minute: 10,
      phase: EventPhase.FIRST_HALF,
      homeScore: 0,
      awayScore: 0,
      bettingStatus: BettingStatus.OPEN,
      incidentHistory: [],
      currentMarkets: [
        {
          marketId: "market-1",
          marketType: LiveMarketType.NEXT_CORNER,
          marketVersion: 2,
          quoteVersion: 4,
          quoteValidUntil,
          status: LiveMarketStatus.OPEN,
          selections: [
            { selectionId: "away", side: TeamSide.AWAY, odds: 2.1 },
          ],
        },
      ],
    },
  });

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "string-live-event",
      marketId: "market-1",
      marketVersion: "2",
      quoteVersion: "4",
      selectionId: "away",
    })
    .expect(200);

  expect(EventOddsSelectedPublisher.prototype.publish).toHaveBeenCalledWith({
    data: expect.objectContaining({
      eventId: "string-live-event",
      oddsName: "Team B",
      eventTime: "2030-01-01T12:00:00.000Z",
      marketVersion: 2,
      quoteVersion: 4,
      quoteValidUntil,
    }),
  });
});

it("falls back to stored kickoff time for pre-match eventTime when no event time exists", async () => {
  const kickoffAt = "2030-01-01T12:15:00.000Z";
  await Event.collection.insertOne({
    eventId: "kickoff-fallback-event",
    name: "Team A - Team B",
    home: "Team A",
    away: "Team B",
    status: EventStatus.NO_RESULT,
    visibility: EventVisibility.ONLINE,
    products: preMatchProducts,
    live: {
      sequence: 0,
      occurredAt: kickoffAt,
      kickoffAt,
      minute: 0,
      phase: EventPhase.PRE_MATCH,
      homeScore: 0,
      awayScore: 0,
      bettingStatus: BettingStatus.OPEN,
      incidentHistory: [],
      currentMarkets: [],
    },
  });

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "kickoff-fallback-event",
      productId: "product-1",
      oddsId: "odds-1",
    })
    .expect(200);

  expect(EventOddsSelectedPublisher.prototype.publish).toHaveBeenCalledWith({
    data: expect.objectContaining({
      eventId: "kickoff-fallback-event",
      eventTime: kickoffAt,
    }),
  });
});

it("uses public fallback labels for live selections when team names or mappings are missing", async () => {
  const quoteValidUntil = new Date(Date.now() + 60_000).toISOString();
  await Event.collection.insertOne({
    eventId: "label-fallback-event",
    name: "Fallback",
    status: EventStatus.NO_RESULT,
    visibility: EventVisibility.ONLINE,
    products: [],
    live: {
      sequence: 3,
      occurredAt: "2030-01-01T12:04:00.000Z",
      kickoffAt: "2030-01-01T12:00:00.000Z",
      minute: 4,
      phase: EventPhase.FIRST_HALF,
      homeScore: 0,
      awayScore: 0,
      bettingStatus: BettingStatus.OPEN,
      incidentHistory: [],
      currentMarkets: [
        {
          marketId: "market-home",
          marketType: LiveMarketType.NEXT_PENALTY,
          marketVersion: 1,
          quoteVersion: 1,
          quoteValidUntil,
          status: LiveMarketStatus.OPEN,
          selections: [
            { selectionId: "home", side: TeamSide.HOME, odds: 1.1 },
          ],
        },
        {
          marketId: "market-draw",
          marketType: "CUSTOM_MARKET",
          marketVersion: 2,
          quoteVersion: 2,
          quoteValidUntil,
          status: LiveMarketStatus.OPEN,
          selections: [
            { selectionId: "draw", side: TeamSide.DRAW, odds: 3.3 },
          ],
        },
      ],
    },
  });

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "label-fallback-event",
      marketId: "market-home",
      marketVersion: 1,
      quoteVersion: 1,
      selectionId: "home",
    })
    .expect(200);

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "label-fallback-event",
      marketId: "market-draw",
      marketVersion: 2,
      quoteVersion: 2,
      selectionId: "draw",
    })
    .expect(200);

  expect(EventOddsSelectedPublisher.prototype.publish).toHaveBeenNthCalledWith(
    1,
    {
      data: expect.objectContaining({
        eventId: "label-fallback-event",
        oddsName: TeamSide.HOME,
        productName: "Next Penalty",
      }),
    }
  );
  expect(EventOddsSelectedPublisher.prototype.publish).toHaveBeenNthCalledWith(
    2,
    {
      data: expect.objectContaining({
        eventId: "label-fallback-event",
        oddsName: "Draw",
        productName: "CUSTOM_MARKET",
        quoteValidUntil,
      }),
    }
  );
});

const createPreKickoffLiveEvent = async (
  overrides: Partial<Record<string, unknown>> = {}
) => {
  const now = Date.now();
  // Within the 10-minute pre-kickoff live-betting window: kickoff is still
  // ahead, but the two pre-kickoff markets have already been published.
  const kickoffAt = new Date(now + 5 * 60 * 1000);
  return Event.create({
    eventId: "test-event-id",
    name: "Team A - Team B",
    home: "Team A",
    away: "Team B",
    time: kickoffAt,
    status: EventStatus.NO_RESULT,
    visibility: EventVisibility.ONLINE,
    products: [],
    live: {
      sequence: 0,
      occurredAt: new Date(now).toISOString(),
      kickoffAt: kickoffAt.toISOString(),
      minute: 0,
      phase: EventPhase.PRE_MATCH,
      homeScore: 0,
      awayScore: 0,
      bettingStatus: BettingStatus.OPEN,
      incidentHistory: [],
      currentMarkets: [
        {
          marketId: "test-event-id:KICKOFF_TEAM",
          marketType: LiveMarketType.KICKOFF_TEAM,
          marketVersion: 1,
          quoteVersion: 1,
          quoteValidUntil: kickoffAt.toISOString(),
          status: LiveMarketStatus.OPEN,
          selections: [
            {
              selectionId: "test-event-id:KICKOFF_TEAM:1:HOME",
              side: TeamSide.HOME,
              odds: 1.95,
            },
            {
              selectionId: "test-event-id:KICKOFF_TEAM:1:AWAY",
              side: TeamSide.AWAY,
              odds: 1.95,
            },
          ],
        },
        {
          marketId: "test-event-id:FIRST_MINUTE_GOAL",
          marketType: LiveMarketType.FIRST_MINUTE_GOAL,
          marketVersion: 1,
          quoteVersion: 1,
          quoteValidUntil: kickoffAt.toISOString(),
          status: LiveMarketStatus.OPEN,
          selections: [
            {
              selectionId: "test-event-id:FIRST_MINUTE_GOAL:1:YES",
              side: TeamSide.YES,
              odds: 12.5,
            },
            {
              selectionId: "test-event-id:FIRST_MINUTE_GOAL:1:NO",
              side: TeamSide.NO,
              odds: 1.05,
            },
          ],
        },
      ],
      ...overrides,
    },
  });
};

it.each([
  [LiveMarketType.KICKOFF_TEAM, "test-event-id:KICKOFF_TEAM", "test-event-id:KICKOFF_TEAM:1:HOME", TeamSide.HOME, "Team A"],
  [LiveMarketType.KICKOFF_TEAM, "test-event-id:KICKOFF_TEAM", "test-event-id:KICKOFF_TEAM:1:AWAY", TeamSide.AWAY, "Team B"],
  [LiveMarketType.FIRST_MINUTE_GOAL, "test-event-id:FIRST_MINUTE_GOAL", "test-event-id:FIRST_MINUTE_GOAL:1:YES", TeamSide.YES, "Yes"],
  [LiveMarketType.FIRST_MINUTE_GOAL, "test-event-id:FIRST_MINUTE_GOAL", "test-event-id:FIRST_MINUTE_GOAL:1:NO", TeamSide.NO, "No"],
])(
  "publishes a %s selection (%s) during the pre-kickoff PRE_MATCH phase",
  async (marketType, marketId, selectionId, side, expectedOddsName) => {
    await createPreKickoffLiveEvent();

    await request(app)
      .post("/api/event/odds")
      .send({
        eventId: "test-event-id",
        marketId,
        marketVersion: 1,
        quoteVersion: 1,
        selectionId,
      })
      .expect(200);

    expect(EventOddsSelectedPublisher.prototype.publish).toHaveBeenCalledWith({
      data: expect.objectContaining({
        eventId: "test-event-id",
        betKind: BetKind.LIVE,
        marketId,
        marketType,
        marketVersion: 1,
        quoteVersion: 1,
        selectionId,
        side,
        oddsName: expectedOddsName,
        productName:
          marketType === LiveMarketType.KICKOFF_TEAM
            ? "Kickoff Team"
            : "Goal In First Minute",
      }),
    });
  }
);

it("rejects a pre-kickoff market selection once its quote has expired at kickoff", async () => {
  const now = Date.now();
  const kickoffAt = new Date(now - 1000);
  await createPreKickoffLiveEvent({
    kickoffAt: kickoffAt.toISOString(),
    currentMarkets: [
      {
        marketId: "test-event-id:KICKOFF_TEAM",
        marketType: LiveMarketType.KICKOFF_TEAM,
        marketVersion: 1,
        quoteVersion: 1,
        quoteValidUntil: kickoffAt.toISOString(),
        status: LiveMarketStatus.OPEN,
        selections: [
          {
            selectionId: "test-event-id:KICKOFF_TEAM:1:HOME",
            side: TeamSide.HOME,
            odds: 1.95,
          },
        ],
      },
    ],
  });

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      marketId: "test-event-id:KICKOFF_TEAM",
      marketVersion: 1,
      quoteVersion: 1,
      selectionId: "test-event-id:KICKOFF_TEAM:1:HOME",
    })
    .expect(400);

  expect(EventOddsSelectedPublisher.prototype.publish).not.toHaveBeenCalled();
});

it("rejects a pre-kickoff market selection once it has closed at kickoff", async () => {
  await createPreKickoffLiveEvent({
    currentMarkets: [
      {
        marketId: "test-event-id:KICKOFF_TEAM",
        marketType: LiveMarketType.KICKOFF_TEAM,
        marketVersion: 1,
        quoteVersion: 1,
        status: LiveMarketStatus.SETTLED,
        selections: [
          {
            selectionId: "test-event-id:KICKOFF_TEAM:1:HOME",
            side: TeamSide.HOME,
            odds: 1.95,
          },
        ],
      },
    ],
  });

  await request(app)
    .post("/api/event/odds")
    .send({
      eventId: "test-event-id",
      marketId: "test-event-id:KICKOFF_TEAM",
      marketVersion: 1,
      quoteVersion: 1,
      selectionId: "test-event-id:KICKOFF_TEAM:1:HOME",
    })
    .expect(400);

  expect(EventOddsSelectedPublisher.prototype.publish).not.toHaveBeenCalled();
});

describe("guest identity stamping", () => {
  const GUEST_COOKIE = "betstan_guest";
  const GUEST_ID = "0123456789abcdef0123456789abcdef";
  const OTHER_GUEST_ID = "fedcba9876543210fedcba9876543210";
  const GUEST_ID_FORMAT = /^[a-f0-9]{32}$/;
  const THIRTY_DAYS_SECONDS = 30 * 24 * 60 * 60;
  // The published principal is a one-way hash of the cookie text, because publishers log the payload.
  // Known answer computed outside the code under test: printf '%s' <GUEST_ID> | shasum -a 256
  const GUEST_PRINCIPAL = "guest:3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9";
  const GUEST_PRINCIPAL_FORMAT = /^guest:[a-f0-9]{64}$/;
  const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");
  const guestPrincipalOf = (cookieValue: string) => `guest:${sha256Hex(cookieValue)}`;

  const livePick = {
    eventId: "test-event-id",
    marketId: "market-1",
    marketVersion: 2,
    quoteVersion: 4,
    selectionId: "home",
  };
  const preMatchPick = {
    eventId: "test-event-id",
    productId: "product-1",
    oddsId: "odds-1",
  };

  const clickPaths = [
    { label: "live", seed: () => createLiveEvent(), pick: livePick },
    { label: "pre-match", seed: () => createPreMatchEvent(), pick: preMatchPick },
  ];

  const publishedPayloads = () =>
    jest
      .mocked(EventOddsSelectedPublisher.prototype.publish)
      .mock.calls.map(([published]) => published);

  const publishedUserIds = () => publishedPayloads().map((published) => published.data.userId);

  /** The raw cookie value is a bearer credential: it may travel only in Set-Cookie, never in what is published and logged. */
  const expectPayloadsOmit = (...secrets: string[]) => {
    const published = JSON.stringify(publishedPayloads());
    for (const secret of secrets) {
      expect(published).not.toContain(secret);
    }
  };

  const parseSetCookie = (setCookie: string) => {
    const [pair, ...rest] = setCookie.split(";").map((part) => part.trim());
    const attributes: Record<string, string> = {};
    for (const attribute of rest) {
      const separator = attribute.indexOf("=");
      const key = separator === -1 ? attribute : attribute.slice(0, separator);
      attributes[key.toLowerCase()] =
        separator === -1 ? "" : attribute.slice(separator + 1);
    }
    const separator = pair.indexOf("=");
    return {
      name: pair.slice(0, separator),
      value: pair.slice(separator + 1),
      attributes,
    };
  };

  /** Asserts the one and only Set-Cookie is the guest cookie and returns its id. */
  const expectOnlyGuestCookie = (
    response: request.Response,
    { secure = false } = {}
  ): string => {
    const setCookie = response.get("Set-Cookie") ?? [];
    expect(setCookie).toHaveLength(1);

    const cookie = parseSetCookie(setCookie[0]);
    expect(cookie.name).toBe(GUEST_COOKIE);
    expect(cookie.value).toMatch(GUEST_ID_FORMAT);
    expect(Object.keys(cookie.attributes).sort()).toEqual(
      ["expires", "httponly", "max-age", "path", "samesite", ...(secure ? ["secure"] : [])].sort()
    );
    expect(cookie.attributes).toMatchObject({
      httponly: "",
      samesite: "Lax",
      path: "/",
      "max-age": String(THIRTY_DAYS_SECONDS),
    });
    expect(
      Math.abs(
        Date.parse(cookie.attributes.expires) - (Date.now() + THIRTY_DAYS_SECONDS * 1000)
      )
    ).toBeLessThan(60_000);

    return cookie.value;
  };

  describe.each(clickPaths)("on the $label path", ({ seed, pick }) => {
    it.each([
      ["without a guest cookie", undefined],
      ["with a valid guest cookie", `${GUEST_COOKIE}=${GUEST_ID}`],
    ])("stamps a signed-in user and never touches the guest cookie %s", async (_label, guestCookie) => {
      await seed();
      const cookies = [buildSessionCookie("USER")[0], guestCookie]
        .filter(Boolean)
        .join("; ");

      const response = await request(app)
        .post("/api/event/odds")
        .set("Cookie", cookies)
        .send(pick)
        .expect(200);

      expect(response.headers["set-cookie"]).toBeUndefined();
      expect(publishedUserIds()).toEqual(["user-id"]);
      expectPayloadsOmit(GUEST_ID, sha256Hex(GUEST_ID));
    });

    it("mints a distinct guest identity for each cookie-less guest click", async () => {
      await seed();

      const first = await request(app).post("/api/event/odds").send(pick).expect(200);
      const second = await request(app).post("/api/event/odds").send(pick).expect(200);

      const firstId = expectOnlyGuestCookie(first);
      const secondId = expectOnlyGuestCookie(second);
      expect(secondId).not.toBe(firstId);
      expect(publishedUserIds()).toEqual([guestPrincipalOf(firstId), guestPrincipalOf(secondId)]);
      expectPayloadsOmit(firstId, secondId);
    });

    it.each([
      ["a new guest", undefined],
      ["a guest with an existing cookie", GUEST_ID],
    ])(
      "publishes only guest:<sha256 of the cookie> for %s, never the cookie value",
      async (_label, existingId) => {
        await seed();
        const click = request(app).post("/api/event/odds");
        if (existingId !== undefined) {
          click.set("Cookie", `${GUEST_COOKIE}=${existingId}`);
        }

        const response = await click.send(pick).expect(200);

        const cookieValue = expectOnlyGuestCookie(response);
        if (existingId !== undefined) {
          expect(cookieValue).toBe(existingId);
        }
        const [published] = publishedPayloads();
        expect(publishedPayloads()).toHaveLength(1);
        expect(published.data.userId).toMatch(GUEST_PRINCIPAL_FORMAT);
        expect(published.data.userId).toBe(guestPrincipalOf(cookieValue));
        expect(JSON.stringify(published)).not.toContain(cookieValue);
      }
    );

    it("publishes the same principal on every click with the same cookie and another one for another cookie", async () => {
      await seed();

      for (const id of [GUEST_ID, GUEST_ID, OTHER_GUEST_ID]) {
        await request(app)
          .post("/api/event/odds")
          .set("Cookie", `${GUEST_COOKIE}=${id}`)
          .send(pick)
          .expect(200);
      }

      expect(publishedUserIds()).toEqual([
        GUEST_PRINCIPAL,
        GUEST_PRINCIPAL,
        guestPrincipalOf(OTHER_GUEST_ID),
      ]);
      expectPayloadsOmit(GUEST_ID, OTHER_GUEST_ID);
    });

    it("reuses a valid guest cookie and refreshes it", async () => {
      await seed();

      const response = await request(app)
        .post("/api/event/odds")
        .set("Cookie", `theme=dark; ${GUEST_COOKIE}=${GUEST_ID}; other=1`)
        .send(pick)
        .expect(200);

      expect(expectOnlyGuestCookie(response)).toBe(GUEST_ID);
      expect(publishedUserIds()).toEqual([GUEST_PRINCIPAL]);
      expectPayloadsOmit(GUEST_ID);
    });

    it.each([
      ["uppercase hex", GUEST_ID.toUpperCase()],
      ["a short id", GUEST_ID.slice(1)],
      ["a long id", `${GUEST_ID}0`],
      ["non-hex text", "g".repeat(32)],
      ["a principal-prefixed id", `guest:${GUEST_ID}`],
      ["a published guest principal", GUEST_PRINCIPAL],
      ["the 64 character hash inside a principal", sha256Hex(GUEST_ID)],
      ["an empty value", ""],
    ])("replaces a malformed guest cookie (%s)", async (_label, malformed) => {
      await seed();

      const response = await request(app)
        .post("/api/event/odds")
        .set("Cookie", `${GUEST_COOKIE}=${malformed}`)
        .send(pick)
        .expect(200);

      const mintedId = expectOnlyGuestCookie(response);
      expect(mintedId).not.toBe(malformed);
      expect(publishedUserIds()).toEqual([guestPrincipalOf(mintedId)]);
      expectPayloadsOmit(mintedId);
    });

    it("takes the first guest cookie, and does not fall through when it is malformed", async () => {
      await seed();

      const valid = await request(app)
        .post("/api/event/odds")
        .set("Cookie", `${GUEST_COOKIE}=${GUEST_ID}; ${GUEST_COOKIE}=${OTHER_GUEST_ID}`)
        .send(pick)
        .expect(200);
      const malformedFirst = await request(app)
        .post("/api/event/odds")
        .set("Cookie", `${GUEST_COOKIE}=nope; ${GUEST_COOKIE}=${OTHER_GUEST_ID}`)
        .send(pick)
        .expect(200);

      expect(expectOnlyGuestCookie(valid)).toBe(GUEST_ID);
      const replacementId = expectOnlyGuestCookie(malformedFirst);
      expect(replacementId).not.toBe(OTHER_GUEST_ID);
      expect(publishedUserIds()).toEqual([GUEST_PRINCIPAL, guestPrincipalOf(replacementId)]);
      expectPayloadsOmit(GUEST_ID, OTHER_GUEST_ID, replacementId);
    });

    it.each([
      ["https", true],
      ["HTTPS", true],
      ["https,http", true],
      ["http", false],
      ["http,https", false],
      [undefined, false],
    ])("sets Secure only when x-forwarded-proto is https (%s)", async (proto, secure) => {
      await seed();
      const click = request(app).post("/api/event/odds");
      if (proto !== undefined) {
        click.set("x-forwarded-proto", proto);
      }

      const response = await click.send(pick).expect(200);

      expectOnlyGuestCookie(response, { secure });
    });
  });

  it.each([
    ["a missing event id", async () => undefined, { productId: "product-1", oddsId: "odds-1" }, 400],
    ["an unknown event", () => createPreMatchEvent(), { ...preMatchPick, eventId: "nonexistent" }, 400],
    [
      "an offline event",
      async () => {
        const event = await createPreMatchEvent();
        event.visibility = EventVisibility.OFFLINE;
        await event.save();
      },
      preMatchPick,
      401,
    ],
    ["unknown pre-match odds", () => createPreMatchEvent(), { ...preMatchPick, oddsId: "missing-odds" }, 400],
    [
      "a pre-match pick at kickoff",
      () => createPreMatchEvent(new Date(Date.now() - 1000)),
      preMatchPick,
      400,
    ],
    ["a live market version mismatch", () => createLiveEvent(), { ...livePick, marketVersion: 3 }, 400],
    [
      "a stale live quote",
      async () => {
        await createLiveEvent();
        await Event.updateOne(
          { eventId: "test-event-id" },
          {
            $set: {
              "live.currentMarkets.0.quoteValidUntil": new Date(Date.now() - 1_000).toISOString(),
            },
          }
        );
      },
      livePick,
      400,
    ],
  ])("sets no guest cookie and publishes nothing for %s", async (_label, seed, body, status) => {
    await seed();

    for (const cookie of [undefined, `${GUEST_COOKIE}=${GUEST_ID}`, `${GUEST_COOKIE}=nope`]) {
      const click = request(app).post("/api/event/odds");
      if (cookie !== undefined) {
        click.set("Cookie", cookie);
      }

      const response = await click.send(body).expect(status);

      expect(response.headers["set-cookie"]).toBeUndefined();
    }
    expect(EventOddsSelectedPublisher.prototype.publish).not.toHaveBeenCalled();
  });
});
