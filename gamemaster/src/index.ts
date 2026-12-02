import { createServer, Server } from "http";
import mongoose from "mongoose";
import { messengerWrapper } from "@betstan/common";

import NewEventListener from "./event/listener/NewEventListener";
import { GamemasterWorker, liveKickoffsAllowedAt } from "./worker/GamemasterWorker";
import EventResultListener from "./event/listener/EventResultListener";
import { CashBackSourceListener } from "./event/listener/CashBackSourceListener";
import { listenForTennisRequests } from "./service/TennisRequests";

export const startWorkerProbeServer = async (
  port = Number(process.env.PORT ?? 3000),
  isReady: () => boolean = () => false
): Promise<Server> =>
  new Promise((resolve, reject) => {
    const server = createServer((request, response) => {
      if (request.method === "GET" && request.url === "/health") {
        const ready = mongoose.connection.readyState === 1 && isReady();
        response.writeHead(ready ? 200 : 503, {
          "Content-Type": "application/json", "Cache-Control": "no-store",
        });
        response.end(JSON.stringify({
          status: ready ? "green" : "red",
          liveBettingEnabled: liveKickoffsAllowedAt(new Date()),
        }));
        return;
      }
      response.statusCode = 204;
      response.end();
    });
    server.once("error", reject);
    server.listen(port, () => resolve(server));
  });

const closeServer = (server: Server | undefined): Promise<void> =>
  new Promise((resolve, reject) => {
    if (!server) {
      resolve();
      return;
    }
    server.close((error) => (error ? reject(error) : resolve()));
  });

export interface GamemasterProcess {
  exit(code?: number): unknown;
  on(event: string, listener: (...args: any[]) => void): unknown;
}

export const installGamemasterProcessHandlers = (
  closeResources: () => Promise<void>,
  runtimeProcess: GamemasterProcess = process
) => {
  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (exitCode: number, code: string): Promise<void> => {
    if (!shutdownPromise) {
      console.log(code);
      shutdownPromise = closeResources().then(
        () => {
          runtimeProcess.exit(exitCode);
        },
        () => {
          console.error("gamemaster_shutdown_failed");
          runtimeProcess.exit(1);
        }
      );
    }
    return shutdownPromise;
  };
  runtimeProcess.on("uncaughtException", () => {
    void shutdown(1, "gamemaster_uncaught_exception");
  });
  runtimeProcess.on("unhandledRejection", () => {
    void shutdown(1, "gamemaster_unhandled_rejection");
  });
  const handleSignal = () => {
    void shutdown(0, "gamemaster_signal");
  };
  runtimeProcess.on("SIGINT", handleSignal);
  runtimeProcess.on("SIGTERM", handleSignal);
  return { shutdown };
};

export const startUp = async (listenForProbes = false) => {
  console.log("Starting up...");
  if (!process.env.RABBITMQ_URI) {
    throw new Error("Missing RABBITMQ_URI variable");
  }
  if (!process.env.MONGO_URI) {
    throw new Error("Missing MONGO_URI variable");
  }

  let probeServer: Server | undefined;
  console.log("Connecting to: ", process.env.RABBITMQ_URI);
  await messengerWrapper.connect(process.env.RABBITMQ_URI);
  let brokerReady = true;
  await mongoose.connect(process.env.MONGO_URI);
  console.log("Connected to database");

  const newEventListener = new NewEventListener(messengerWrapper.connection);
  await newEventListener.init();
  const eventResultListener = new EventResultListener(
    messengerWrapper.connection
  );
  await eventResultListener.init();
  const cashBackSourceListener = new CashBackSourceListener(messengerWrapper.connection);
  await cashBackSourceListener.init();
  const gameMaster = new GamemasterWorker();
  await gameMaster.init();
  await listenForTennisRequests(messengerWrapper.connection);

  const closeResources = async () => {
    brokerReady = false;
    gameMaster.stop();
    await closeServer(probeServer);
    await mongoose.connection.close();
    await mongoose.disconnect();
  };

  const handlers = installGamemasterProcessHandlers(closeResources);
  const connection = messengerWrapper.connection;
  if ("on" in connection && typeof connection.on === "function") {
    connection.on("close", () => { brokerReady = false; void handlers.shutdown(1, "gamemaster_broker_closed"); });
    connection.on("error", () => { brokerReady = false; void handlers.shutdown(1, "gamemaster_broker_failed"); });
  }

  newEventListener.listen();
  eventResultListener.listen();
  cashBackSourceListener.listen();
  gameMaster.work();
  if (listenForProbes) {
    probeServer = await startWorkerProbeServer(undefined, () => brokerReady && gameMaster.isHealthy());
  }

  return { gameMaster, probeServer };
};

if (require.main === module) {
  void startUp(true).catch(() => {
    console.error("gamemaster_startup_failed");
    process.exit(1);
  });
}
