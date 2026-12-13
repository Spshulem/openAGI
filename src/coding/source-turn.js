import fs from "node:fs";
import path from "node:path";
import os from "node:os";

// A native binding can predate a provider switch made in the source app.
// Check only the original local agent, never a backfill or a path supplied by
// another node. No daemon connection, model call or ownership change.
export function sourceTurn(chat, { home = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo"), now = Date.now() } = {}) {
  if (chat?.executionState !== "direct_owned") return null;
  const ref = chat.provenance?.find(p => p.sourceKind === "paseo" && p.role === "primary_writer" && p.sourcePath);
  if (!ref || typeof ref.sourcePath !== "string") return null;
  const id = String(ref.externalId ?? "").split(".").at(-1);
  if (!id || path.basename(ref.sourcePath) !== id + ".json") return null;
  try {
    const root = fs.realpathSync(path.join(home, "agents"));
    const file = fs.realpathSync(ref.sourcePath);
    if (!file.startsWith(root + path.sep) || path.basename(file) !== id + ".json") return null;
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    if (record.id !== id || record.archivedAt || !["running", "busy", "initializing"].includes(record.lastStatus)) return null;
    const last = Date.parse(record.lastActivityAt ?? record.updatedAt);
    const binding = chat.executionBinding ?? {};
    const handle = record.persistence?.sessionId;
    return {
      fresh: Number.isFinite(last) && last <= now + 60_000 && now - last <= 30 * 60_000,
      sameWriter: Boolean(handle && handle === binding.nativeSessionId && record.provider === binding.provider)
    };
  } catch { return null; }
}
