it("starts and restarts with odds telemetry enabled", async () => {
  const initializeTelemetry = jest.fn();
  const listen = jest.fn();
  function listener() {
    return { init: jest.fn().mockResolvedValue(undefined), listen: jest.fn() };
  }
  const connection = { close: jest.fn() };
  const previousEnv = { ...process.env };
  const processOn = jest.spyOn(process, "on").mockImplementation(() => process);

  jest.doMock("../service/TelemetryReporter", () => ({
    initializeEventTelemetry: initializeTelemetry,
  }));
  jest.doMock("@betstan/common", () => ({
    messengerWrapper: { connection, connect: jest.fn().mockResolvedValue(undefined) },
  }));
  jest.doMock("mongoose", () => ({
    __esModule: true,
    default: { connect: jest.fn().mockResolvedValue(undefined) },
  }));
  jest.doMock("../app", () => ({
    app: { listen },
    runtimeHealth: { brokerConnected: false, ready: false },
  }));
  jest.doMock("../messaging/listener/NewEventListener", () => ({ __esModule: true, default: listener }));
  jest.doMock("../messaging/listener/EventResultListener", () => ({ __esModule: true, default: listener }));
  jest.doMock("../messaging/listener/EventVisibilityListener", () => ({ __esModule: true, default: listener }));
  jest.doMock("../messaging/listener/MarketConfiguredListener", () => ({ MarketConfiguredListener: listener }));
  jest.doMock("../messaging/listener/liveEventListeners", () => ({
    createLiveEventListeners: () => ({ all: [] }),
  }));
  jest.doMock("../scheduler/EventScheduler", () => ({
    EventScheduler: function () { return { start: jest.fn().mockResolvedValue(undefined) }; },
  }));
  jest.doMock("../service/MarketProjectionService", () => ({
    MarketProjectionService: function () { return { start: jest.fn().mockResolvedValue(undefined) }; },
  }));
  jest.doMock("../model/Market", () => ({
    MarketProjection: { init: jest.fn().mockResolvedValue(undefined) },
    MarketQuote: { init: jest.fn().mockResolvedValue(undefined) },
  }));

  try {
    process.env.RABBITMQ_URI = "amqp://test";
    process.env.MONGO_URI = "mongodb://test";
    process.env.AUTH_SERVICE_URL = "http://test";
    for (let attempt = 1; attempt <= 2; attempt++) {
      jest.isolateModules(() => require("../index"));
      for (let tick = 0; tick < 10 && listen.mock.calls.length < attempt; tick++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(listen).toHaveBeenCalledTimes(attempt);
      expect(initializeTelemetry).toHaveBeenCalledTimes(attempt);
    }
  } finally {
    process.env = previousEnv;
    processOn.mockRestore();
    jest.resetModules();
  }
});
