import { EventEmitter } from "events";
import { PassThrough } from "stream";
import { Channel } from "amqplib";
import { IAmqpConnection } from "@betstan/common";
import { EventTelemetryReporter } from "../TelemetryReporter";

it("isolates declaration failure from the shared connection and business channel", async () => {
  const { Connection } = require("amqplib/lib/connection");
  const { Channel: AmqpChannel } = require("amqplib/lib/channel_model");
  const defs = require("amqplib/lib/defs");

  const stream = new PassThrough();
  const connection = new Connection(stream);
  connection.channelMax = 65535;
  connection.sendMethod = jest.fn().mockReturnValue(true);
  connection.sendMessage = jest.fn().mockReturnValue(true);

  const telemetryChannel = new AmqpChannel(connection).allocate();
  const businessChannel = new AmqpChannel(connection).allocate();
  const connectionClosed = jest.fn();
  const businessClosed = jest.fn();
  const frameError = jest.fn();

  connection.on("error", () => {});
  connection.on("close", connectionClosed);
  connection.on("frameError", frameError);
  // amqplib installs this handler after a successful connection handshake.
  connection.on("frameError", connection.onSocketError.bind(connection));
  businessChannel.on("close", businessClosed);

  const logger = { error: jest.fn() };
  const reporter = new EventTelemetryReporter(
    {
      createChannel: async () => telemetryChannel,
    } as unknown as IAmqpConnection,
    logger
  );

  try {
    const initialization = reporter.initialize();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(telemetryChannel.reply).toEqual(expect.any(Function));
    expect(connection.sendMethod).toHaveBeenCalledWith(
      telemetryChannel.ch,
      defs.ExchangeDeclare,
      expect.objectContaining({
        exchange: "telemetry:event:v1",
        type: "fanout",
        durable: true,
      })
    );

    let frame: unknown = {
      id: defs.ChannelClose,
      channel: telemetryChannel.ch,
      fields: {
        replyCode: 403,
        replyText: "ACCESS_REFUSED",
        classId: 40,
        methodId: 10,
      },
    };
    connection.recvFrame = () => {
      const received = frame;
      frame = undefined;
      return received;
    };
    connection.accept = (received: { channel: number }) =>
      connection.channels[received.channel].channel.accept(received);
    connection.acceptLoop();

    await expect(initialization).resolves.toBeUndefined();
    expect(connectionClosed).not.toHaveBeenCalled();
    expect(businessClosed).not.toHaveBeenCalled();
    expect(frameError).not.toHaveBeenCalled();
    expect(businessChannel.publish("business:test", "", Buffer.from("{}"))).toBe(true);
    expect(logger.error).toHaveBeenCalledWith("event_telemetry_disabled");
  } finally {
    if (connectionClosed.mock.calls.length === 0) {
      connection.toClosed("test cleanup");
    }
    stream.destroy();
  }
});

const harness = () => {
  const channel = Object.assign(new EventEmitter(), {
    assertExchange: jest.fn().mockResolvedValue(undefined),
    publish: jest.fn().mockReturnValue(true),
    close: jest.fn().mockResolvedValue(undefined),
  }) as unknown as jest.Mocked<Channel>;
  const connection = {
    createChannel: jest.fn().mockResolvedValue(channel),
  } as unknown as IAmqpConnection;
  const logger = { error: jest.fn() };
  const reporter = new EventTelemetryReporter(
    connection, logger,
    () => new Date("2026-09-10T03:00:00.000Z"),
    () => "9A6B8A5F-D9EA-4F4C-8C0A-7D39B9A55C12"
  );
  return { channel, connection, logger, reporter };
};

it.each([
  [true, "ODDS_SELECTED_LOGGED_IN"],
  [false, "ODDS_SELECTED_ANONYMOUS"],
])("publishes an exact identity-free observation for logged-in=%s", async (loggedIn, metric) => {
  const { channel, connection, reporter } = harness();
  await reporter.initialize();
  await reporter.initialize();
  const occurredAt = new Date("2026-09-09T23:59:59.999Z");
  reporter.reportOddsSelected(loggedIn as boolean, occurredAt);
  expect(connection.createChannel).toHaveBeenCalledTimes(1);
  expect(channel.assertExchange).toHaveBeenCalledWith(
    "telemetry:event:v1", "fanout", { durable: true }
  );
  const [exchange, key, content, options] = channel.publish.mock.calls[0];
  expect([exchange, key, options]).toEqual([
    "telemetry:event:v1", "",
    { contentType: "application/json", persistent: true },
  ]);
  expect(JSON.parse(content.toString())).toEqual({
    data: {
      metric,
      eventId: "9a6b8a5f-d9ea-4f4c-8c0a-7d39b9a55c12",
      occurredAt: occurredAt.toISOString(),
    },
    timestamp: occurredAt.toISOString(),
    sender: "event",
  });
});

it("contains initialization and publication failures without leaking their cause", async () => {
  const failed = harness();
  (failed.connection.createChannel as jest.Mock)
    .mockRejectedValueOnce(new Error("private broker details"));
  await expect(failed.reporter.initialize()).resolves.toBeUndefined();
  expect(() => failed.reporter.reportOddsSelected(false)).not.toThrow();
  expect(failed.logger.error).toHaveBeenCalledWith("event_telemetry_disabled");
  const publishing = harness();
  await publishing.reporter.initialize();
  publishing.channel.publish.mockImplementationOnce(() => {
    throw new Error("private payload");
  });
  expect(() => publishing.reporter.reportOddsSelected(true)).not.toThrow();
  expect(publishing.logger.error).toHaveBeenCalledWith("event_telemetry_publish_failed");
});

it("does not publish while initializing or after channel failure", async () => {
  const { channel, reporter } = harness();
  reporter.reportOddsSelected(false);
  expect(channel.publish).not.toHaveBeenCalled();
  await reporter.initialize();
  channel.emit("error", new Error("private channel"));
  reporter.reportOddsSelected(true);
  expect(channel.publish).not.toHaveBeenCalled();
});
