import { isThreadKey, redactSecrets } from "../fleet/contracts.js";
import { findDashboardPlugin } from "./catalog.js";

const PREFIX = "/api/plugins";
const list = (value) => Array.isArray(value) ? value : [];
const copyText = (value, length = 160) => typeof value === "string" ? redactSecrets(value).trim().slice(0, length) : "";
const decisionId = (value) => typeof value === "string" && value.length <= 320 ? value : "";
const count = (value) => Number.isSafeInteger(value) && value > 0 ? value : 0;
const ok = (body) => ({ status: 200, body });
const error = (status, message) => ({ status, body: { error: message } });

export function projectBoard(data) {
  return {
    snapshotAt: copyText(data?.snapshotAt),
    total: count(data?.totals?.projects),
    projects: list(data?.projects).map((project) => ({
      name: copyText(project.name),
      goal: copyText(project.goal, 400),
      pinned: project.pinned === true,
      priority: copyText(project.priority),
      stage: copyText(project.stage),
      reason: copyText(project.stageReason, 300),
      running: count(project.counts?.running),
      active: count(project.counts?.activeWork),
      waitingCi: count(project.counts?.waitingCi),
      needsYou: count(project.counts?.needsYou),
      questionId: decisionId(list(project.openQuestions)[0]?.id)
    }))
  };
}

export function followUpInbox(data) {
  const seen = new Set();
  const items = [];
  // The deck already ranks and deduplicates approvals, applies snoozes and
  // suppresses routine recovery. Preserve its ordering and visibility rules.
  for (const card of list(data?.cards)) {
    const questionId = decisionId(card?.questionId);
    if (!questionId || seen.has(questionId) || card.needsYou === false
      || (card.askType === "fyi" && card.ownerBlocker !== true)) continue;
    seen.add(questionId);
    items.push({
      questionId,
      title: copyText(card.headline || card.title, 240) || "Open decision",
      kind: copyText(card.kindLabel) || "Decision",
      project: copyText(card.project) || "General",
      summary: copyText(card.body ?? card.summary, 400)
    });
  }
  return { snapshotAt: copyText(data?.snapshot?.at), total: items.length, items: items.slice(0, 150) };
}

function recentSessions(data) {
  const sessions = list(data?.snapshot?.threads)
    .filter((thread) => isThreadKey(thread?.key) && !thread.excluded && !thread.archived && thread.state !== "excluded")
    .map((thread) => ({
      key: thread.key,
      title: copyText(thread.title || thread.workspace, 240) || "Untitled session",
      workspace: copyText(thread.workspace || thread.repo),
      lastActivityAt: copyText(thread.lastActivityAt || thread.lastAgentAt)
    }))
    .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt) || a.title.localeCompare(b.title));
  return { total: sessions.length, sessions: sessions.slice(0, 150) };
}

export function handoffContext(thread) {
  const messages = list(thread?.conversation?.messages)
    .filter((message) => (message?.role === "user" || message?.role === "assistant") && typeof message.text === "string" && message.text.trim())
    .slice(-5)
    .map((message) => ({ role: message.role, text: copyText(message.text, 1000) }));
  return {
    title: copyText(thread?.title || thread?.workspace, 240) || "Untitled session",
    workspace: copyText(thread?.workspace || thread?.repo),
    state: copyText(thread?.state),
    reason: copyText(thread?.reason, 400),
    lastActivityAt: copyText(thread?.lastActivityAt || thread?.lastAgentAt),
    messages
  };
}

export function createDashboardPluginRoute({ settings, fleetRoute }) {
  async function fleet(path, url, actor) {
    const source = new URL(path, url);
    const result = await fleetRoute("GET", source.pathname, source, undefined, actor);
    return result?.status === 200 ? result.body : null;
  }

  return async function dashboardPluginRoute(method, pathname, url, readBody, actor) {
    if (pathname === PREFIX) {
      if (method !== "GET") return error(405, "Use GET.");
      return ok({ plugins: settings.catalog() });
    }
    const match = /^\/api\/plugins\/([a-z-]+)(\/view)?$/.exec(pathname);
    const plugin = match && findDashboardPlugin(match[1]);
    if (!plugin) return error(404, "Plugin not found.");
    const { id } = plugin;
    if (!match[2]) {
      if (method !== "POST") return error(405, "Use POST.");
      const body = await readBody();
      if (!body || typeof body !== "object" || Array.isArray(body)
        || Object.keys(body).length !== 1 || typeof body.enabled !== "boolean") {
        return error(400, "Provide a boolean enabled setting.");
      }
      return ok({ plugins: settings.set(id, body.enabled) });
    }
    if (method !== "GET") return error(405, "Use GET.");
    if (!settings.enabled(id)) return error(403, "Enable this plugin in Plugins first.");

    let data;
    if (id === "projects") {
      const portfolio = await fleet("/fleet/api/portfolio?limit=100", url, actor);
      if (portfolio) data = projectBoard(portfolio);
    } else if (id === "session-catch-up" && url.searchParams.has("thread")) {
      const key = url.searchParams.get("thread");
      // The fleet route validates the exact thread identity and never starts
      // or resumes a session for this read.
      if (!isThreadKey(key)) return error(400, "Choose a session.");
      const detail = await fleet("/fleet/api/threads/" + encodeURIComponent(key) + "?limit=12", url, actor);
      if (!detail?.thread) return error(404, "That session is no longer available.");
      data = { context: handoffContext(detail.thread) };
    } else {
      const state = await fleet("/fleet/api/state", url, actor);
      if (state) data = id === "follow-up" ? followUpInbox(state) : recentSessions(state);
    }
    if (!settings.enabled(id)) return error(403, "Enable this plugin in Plugins first.");
    return data ? ok(data) : error(503, "Supervisor data is temporarily unavailable.");
  };
}
