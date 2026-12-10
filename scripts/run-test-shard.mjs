#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const shardIndex = Number.parseInt(process.argv[2] ?? "1", 10);
const shardTotal = Number.parseInt(process.argv[3] ?? "1", 10);

if (!Number.isSafeInteger(shardIndex) || !Number.isSafeInteger(shardTotal) || shardTotal < 1 || shardIndex < 1 || shardIndex > shardTotal) {
  console.error(`Usage: node scripts/run-test-shard.mjs <shardIndex 1..N> <shardTotal N>`);
  process.exit(2);
}

const testDir = path.resolve("test");
const allFiles = fs.readdirSync(testDir)
  .filter((name) => name.endsWith(".test.js"))
  .sort((a, b) => a.localeCompare(b, "en"))
  .map((name) => path.join("test", name));

// Round-robin assignment keeps heavy/alphabetically-clustered suites balanced across shards.
const shardFiles = allFiles.filter((_, idx) => (idx % shardTotal) === (shardIndex - 1));
console.log(`[test-shard ${shardIndex}/${shardTotal}] running ${shardFiles.length} of ${allFiles.length} test files`);

if (shardFiles.length === 0) process.exit(0);

const result = spawnSync(
  process.execPath,
  ["--test", "--test-concurrency=1", "--import", "./test/support/hermetic-env.js", ...shardFiles],
  { stdio: "inherit" }
);

process.exit(result.status ?? 1);
