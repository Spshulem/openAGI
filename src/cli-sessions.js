import { redactCodingText } from "./coding/redact.js";

const CONTROL_OR_FORMAT_RE = (() => {
  try { return new RegExp(String.raw`[\p{Cc}\p{Cf}]`, "gu"); }
  catch { return /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF]/gu; }
})();

// Project only the fields needed to find a session. No transcript previews,
// raw prompts, credentials, or server-provided errors in terminal output.
const clean = value => typeof value === "string"
  ? redactCodingText(value).text.replace(CONTROL_OR_FORMAT_RE, " ").trim().slice(0, 240) : "";

export async function listSessions(client, { coding = false, query = "", limit = Infinity } = {}) {
  const rows = new Map();
  let offset = 0;
  let expected;
  let capped = false;
  do {
    const params = new URLSearchParams({ limit: "200", offset: String(offset) });
    const route = coding ? "/coding/api/chats?limit=1000" : "/fleet/api/sessions/lifecycle?" + params;
    const response = await client.request("GET", route);
    const body = response.json;
    if (!response.ok) {
      if (body?.error === "main-pairing-required") throw new Error("The paired main needs workspace authorization. Check openagi reconnect.");
      throw new Error(response.status ? "Session inventory unavailable (HTTP " + response.status + "). Check daemon access."
        : "Daemon unreachable. Run openagi doctor on this host.");
    }
    const page = coding ? body?.chats : body?.sessions;
    if (!Array.isArray(page)) throw new Error("The daemon did not return a session inventory.");
    for (const item of page) {
      const key = clean(coding ? item?.chatId : item?.key);
      if (!key) throw new Error("The session inventory is missing a session ID.");
      const row = { key, title: clean(item.title), status: clean(coding ? item.status : item.agentStatus),
        provider: clean(item.provider) || key.split(":")[0], repo: clean(item.repo),
        lastActivityAt: clean(coding ? item.updatedAt : item.lastActivityAt),
        ...(coding ? { executionState: clean(item.executionState) } : { lifecycleStatus: clean(item.lifecycleStatus) }) };
      rows.set(key, row);
    }
    if (coding) { capped = page.length >= 1000; break; }
    expected ??= body.totalMatching;
    if (body.offset !== offset || !Number.isSafeInteger(expected) || body.totalMatching !== expected ||
        rows.size !== offset + page.length || (body.hasMore && (!page.length || body.nextOffset !== rows.size || rows.size >= expected))) {
      throw new Error("Session inventory changed during pagination. Refresh the list.");
    }
    if (!body.hasMore) {
      if (rows.size !== expected) throw new Error("Incomplete session inventory. Refresh the list.");
      break;
    }
    offset = body.nextOffset;
  } while (true);
  const needle = query.toLowerCase();
  const sessions = [...rows.values()]
    .filter(row => !needle || Object.values(row).join(" ").toLowerCase().includes(needle))
    .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || a.key.localeCompare(b.key));
  return { total: sessions.length, capped, sessions: sessions.slice(0, limit) };
}
