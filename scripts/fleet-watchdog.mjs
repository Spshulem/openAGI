#!/usr/bin/env node
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveDataDir } from "../src/data-dir.js";
import { runWatchdog } from "../src/fleet/accountability-runner.js";

function parseArgs(argv) {
  let dataDir;
  let scope = process.env.OPENAGI_FLEET_NODE ? "hub" : "all";
  let check = false;
  for (let i = 0; i < argv.length; i += 1) {
    switch (argv[i]) {
      case "--check": check = true; break;
      case "--help": return { help: true };
      case "--data-dir":
        if (!argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error("Missing --data-dir value.");
        dataDir = path.resolve(argv[++i]);
        break;
      case "--scope": scope = argv[++i]; break;
      default: throw new Error("Unknown option. Run with --help.");
    }
  }
  if (!["all", "hub", "fleet"].includes(scope)) throw new Error("Scope must be all, hub, or fleet.");
  return { dataDir: dataDir ?? resolveDataDir(), scope, check };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: node scripts/fleet-watchdog.mjs [--data-dir DIR] [--scope all|hub|fleet] [--check]");
    return;
  }
  const report = await runWatchdog(args);
  console.log(JSON.stringify(report));
  if (args.check && report.status !== "healthy") process.exitCode = 2;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => {
    console.error("OpenAGI Fleet Watchdog could not complete the check or persist its report.");
    process.exitCode = 1;
  });
}
