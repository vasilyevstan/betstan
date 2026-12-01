import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";

jest.mock("@betstan/common", () => {
  const actual = jest.requireActual("@betstan/common");
  const ack = jest.fn();
  const channel = {
    prefetch: jest.fn(),
    ack,
    nack: jest.fn(),
    assertExchange: jest.fn(),
    assertQueue: jest.fn(),
    bindQueue: jest.fn(),
    publish: jest.fn(),
  };

  class AListener<T> {
    public ack = ack;
    public channel = channel;
    constructor(public connection: unknown) {}
    async init() {}
  }

  class APublisher<T> {
    protected confirmChannel = channel;
    constructor(public connection: unknown) {}
    async init() {}
    async initConfirmChannel() {}
    publish(_event: T) {}
    async publishWithConfirm(_event: T) {}
  }
  APublisher.prototype.init = jest.fn(async () => {});
  APublisher.prototype.initConfirmChannel = jest.fn(async () => {});
  APublisher.prototype.publish = jest.fn();
  APublisher.prototype.publishWithConfirm = jest.fn(async () => {});

  return {
    ...actual,
    AListener,
    APublisher,
    messengerWrapper: { connection: {} },
  };
});

jest.setTimeout(60000);

let mongo: any;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  const mongoUri = mongo.getUri();

  await mongoose.connect(mongoUri, {});

  mongoose.connection.on("error", (e) => {
    console.log(e);
  });
});

beforeEach(async () => {
  jest.clearAllMocks();
  const collections = await mongoose.connection.db.collections();

  for (let collection of collections) {
    await collection.deleteMany({});
  }
});

afterAll(async () => {
  if (mongo) {
    await mongo.stop();
  }
  await mongoose.connection.close();
});
