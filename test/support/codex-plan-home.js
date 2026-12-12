import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function codexPlanHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-plan-fixture-"));
  fs.mkdirSync(path.join(home, ".codex"));
  fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({
    auth_mode: "chatgpt", tokens: { access_token: "fixture" }
  }));
  process.on("exit", () => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}
