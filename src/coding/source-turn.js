import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { cleanNativeHandle, normalizeDirectProvider } from "./takeover.js";

// A native binding can predate a provider switch made in the source app.
// Check only the original local agent, never a backfill or a path supplied by
// another node. No daemon connection, model call or ownership change.
export function sourceTurn(chat, { home = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo"), now = Date.now() } = {}) {
  if (chat?.executionState !== "direct_owned") return null;
  const binding = chat.executionBinding ?? {};
  const original = binding.transferredFrom === "paseo" && binding.transferredExternalRef;
  const ref = chat.provenance?.find(p => p.sourceKind === "paseo" && p.sourcePath &&
    (original ? p.externalId === original : p.role === "primary_writer"));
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
    const provider = normalizeDirectProvider(record.provider ?? record.persistence?.provider);
    const handle = cleanNativeHandle(record.persistence?.sessionId ?? record.runtimeInfo?.sessionId, provider);
    return {
      fresh: Number.isFinite(last) && last <= now + 60_000 && now - last <= 30 * 60_000,
      sameWriter: Boolean(provider && provider === normalizeDirectProvider(binding.provider)
        && handle && handle === cleanNativeHandle(binding.nativeSessionId, provider))
    };
  } catch { return null; }
}
