#!/usr/bin/env node
import { parseArgs } from "node:util";
import { NativeCutoverError, runNativeCutover } from "../src/coding/native-cutover.js";

const help = `Usage: node scripts/native-cutover.mjs <preflight|dry-run|apply|rollback>
  --data-dir DIR --paseo-home DIR [--details]
  [--codex-home DIR] [--claude-home DIR] [--antigravity-home DIR]

Preflight and dry-run only read local state and print private JSON counts.
After reviewing the plan, quiesce OpenAGI, Paseo, their schedulers and all
provider writers for the selected sessions. Keep them stopped during apply
or rollback. Both require --writers-stopped --plan-id ID. The tool cannot
fence a separately running daemon. Do not stop an active turn to migrate it.

If interrupted, rerun the same apply or rollback command with the same ID.
The owner-only native-cutover.json in --data-dir stores the before/after
records; keep it private. If a process died leaving native-cutover.lock,
verify its PID is gone before removing only that lock and retrying. If
preconditions changed during an interrupted apply, roll back before replanning.
Rollback refuses to overwrite edits or undo sessions that have since run.
Archive a finished journal privately before starting a different cutover.

Schedules are imported as inert records. Trigger ownership stays with Paseo;
this tool neither launches prompts nor changes the source schedule or any
allowlist. Import missing chat history first using the existing importer.
`;

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean" },
      "data-dir": { type: "string" },
      "paseo-home": { type: "string" },
      "codex-home": { type: "string" },
      "claude-home": { type: "string" },
      "antigravity-home": { type: "string" },
      "plan-id": { type: "string" },
      "writers-stopped": { type: "boolean" },
      details: { type: "boolean" }
    }
  });
  if (values.help) {
    process.stdout.write(help);
  } else {
    if (positionals.length !== 1) throw new NativeCutoverError("one_mode_required");
    const report = runNativeCutover({
      mode: positionals[0], dataDir: values["data-dir"], paseoHome: values["paseo-home"],
      codexHome: values["codex-home"], claudeHome: values["claude-home"],
      antigravityHome: values["antigravity-home"], planId: values["plan-id"],
      writersStopped: values["writers-stopped"], details: values.details
    });
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  }
} catch (error) {
  // Filesystem exceptions can contain private workspace paths. Reports never
  // print raw exceptions, transcript content, or credentials.
  process.stderr.write(JSON.stringify({ ok: false, error: error.code ?? "cutover_failed", hint: "See --help for preconditions and recovery." }) + "\n");
  process.exitCode = 1;
}
