// Local-only transport proof. CI supplies its own isolated service containers.
// Set TENNIS_TRANSPORT_CONTEXT and TENNIS_TRANSPORT_CONTAINER, then from resulting/:
// node src/test/runTennisCashBackProof.cjs [Jest test-name pattern]
const { execFileSync, spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { resolve } = require("node:path");
const { MongoMemoryServer } = require("mongodb-memory-server");

require("ts-node/register");
const { proofTarget, loopbackBinding } = require("../../../moderation/src/risk/__test__/tennisTransportConfig.fixture.ts");
const { isolatedCashBackBroker } = require("./cashBackTestBroker.ts");
async function prove() {
  const { context, container } = proofTarget(process.env.TENNIS_TRANSPORT_CONTEXT, process.env.TENNIS_TRANSPORT_CONTAINER);
  const docker = (args, input) => execFileSync("docker", ["--context", context, ...args],
    { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 20_000 }).trim();
  const socket = docker(["context", "inspect", context, "--format", "{{.Endpoints.docker.Host}}"]);
  if (!socket.startsWith("unix:///") || ["unix:///var/run/docker.sock", "unix:///run/docker.sock"].includes(socket)) {
    throw new Error("Expected a dedicated local test context socket");
  }
  const binding = loopbackBinding(docker(["port", container, "5672/tcp"]));
  const id = "cashback_it_" + randomBytes(16).toString("hex"), pw = randomBytes(24).toString("hex");
  const uri = `amqp://${id}:${pw}@${binding}/${id}`;
  if (!isolatedCashBackBroker(uri)) throw new Error("Incompatible cash-back transport binding");
  const ctl = (...args) => docker(["exec", container, "rabbitmqctl", "-q", ...args]);
  let createdHost = false, createdUser = false, mongo;
  try {
    ctl("add_vhost", id); createdHost = true;
    docker(["exec", "-i", container, "rabbitmqctl", "add_user", id], `${pw}\n`); createdUser = true;
    ctl("set_permissions", "-p", id, id, ".*", ".*", ".*");
    mongo = await MongoMemoryServer.create({ binary: { version: "7.0.14" } });
    const args = ["--runInBand", "--testMatch", "**/cashBackTransport.integration.ts",
      "-t", process.argv[2] ?? "settles only the partial tennis remainder", "--silent"];
    const child = spawn(process.execPath, [require.resolve("jest/bin/jest"), ...args], {
      cwd: resolve(__dirname, "../.."), stdio: "inherit", env: { ...process.env, CASH_BACK_INTEGRATION: "1",
        CASH_BACK_TEST_MONGO_BASE: mongo.getUri().replace(/\/$/, ""),
        CASH_BACK_TEST_RABBIT_URI: uri },
    });
    return await new Promise((ok, fail) => { child.once("error", fail); child.once("exit", code => ok(code ?? 1)); });
  } finally {
    try { if (mongo) await mongo.stop(); }
    finally { try { if (createdHost) ctl("delete_vhost", id); } finally { if (createdUser) ctl("delete_user", id); } }
  }
}
prove().then(code => { process.exitCode = code; }, () => {
  // Never log a thrown exec error containing generated test credentials.
  console.error("Isolated cash-back proof setup or cleanup failed"); process.exitCode = 2;
});
