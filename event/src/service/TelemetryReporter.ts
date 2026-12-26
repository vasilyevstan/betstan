import { Channel } from "amqplib";
import { randomUUID } from "crypto";
import { IAmqpConnection } from "@betstan/common";

export class EventTelemetryReporter {
  private channel?: Channel;
  private initialized = false;

  constructor(
    private readonly connection: IAmqpConnection,
    private readonly logger: Pick<Console, "error"> = console,
    private readonly now: () => Date = () => new Date(),
    private readonly uuid: () => string = randomUUID
  ) {}

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    let channel: Channel | undefined;
    try {
      channel = await this.connection.createChannel();
      channel.on("error", () => {
        this.channel = undefined;
        this.logger.error("event_telemetry_disabled");
      });
      channel.on("close", () => {
        this.channel = undefined;
      });
      await channel.assertExchange("telemetry:event:v1", "fanout", {
        durable: true,
      });
      this.channel = channel;
    } catch {
      this.channel = undefined;
      await channel?.close().catch(() => undefined);
      this.logger.error("event_telemetry_disabled");
    }
  }

  reportOddsSelected(isLoggedIn: boolean, occurredAt?: Date): void {
    const channel = this.channel;
    if (!channel) return;
    try {
      const timestamp = (occurredAt ?? this.now()).toISOString();
      channel.publish(
        "telemetry:event:v1",
        "",
        Buffer.from(JSON.stringify({
          data: {
            metric: isLoggedIn
              ? "ODDS_SELECTED_LOGGED_IN" : "ODDS_SELECTED_ANONYMOUS",
            eventId: this.uuid().toLowerCase(),
            occurredAt: timestamp,
          },
          timestamp,
          sender: "event",
        })),
        { contentType: "application/json", persistent: true }
      );
    } catch {
      this.logger.error("event_telemetry_publish_failed");
    }
  }
}

let reporter: EventTelemetryReporter | undefined;

export const initializeEventTelemetry = (connection: IAmqpConnection): void => {
  if (reporter) return;
  const instance = new EventTelemetryReporter(connection);
  reporter = instance;
  void Promise.resolve().then(() => instance.initialize()).catch(() => {
    console.error("event_telemetry_disabled");
  });
};

export const reportOddsSelected = (isLoggedIn: boolean, occurredAt: Date): void => {
  reporter?.reportOddsSelected(isLoggedIn, occurredAt);
};
