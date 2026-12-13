// Optional read-only companion for a busy, already enrolled OpenAGI worker.
import { readNodeConfig } from "../src/cli-client.js";
import { resolveDataDir } from "../src/data-dir.js";
import { readOrCreateIdentity } from "../src/node-registry.js";
import { createNodeControlWorker } from "../src/node-control.js";
import { readHistoryPage } from "../src/coding/history-reader.js";

const dataDir = resolveDataDir();
const pairing = readNodeConfig(dataDir);
if (!pairing?.nodeToken || pairing.nodeEnrollmentConfirmed !== true || !pairing.remote) {
  throw new Error("Pair this worker with the OpenAGI hub first");
}
const { nodeId } = readOrCreateIdentity(dataDir);
const reader = createNodeControlWorker({
  remote: pairing.remote, token: pairing.nodeToken, nodeId, historyOnly: true,
  capabilities: () => [{ id: "coding-history", operations: ["page"], ready: true }],
  execute: command => readHistoryPage(dataDir, command, nodeId)
});
reader.start();
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => reader.stop());
