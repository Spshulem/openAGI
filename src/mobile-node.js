import { THREAD_KIND_PATTERN } from "./fleet/contracts.js";
import { isNodeReconnectMobileRoute } from "./node-reconnect.js";

// The phone is a full client, so its credential is broader than the G2
// wearable's. Breadth is only safe when it is explicit: this module is the
// single enumerated answer to "what may a phone token do", kept as pure data
// so the gate in hosted-interface.js has nothing to get creative about.
export const MOBILE_PLATFORM = "mobile";

// Capability objects, not bare strings — sanitizeNodeCapabilities()
// (src/node-control.js) only keeps entries shaped like these, the same
// { id, ready, operations, detail } shape EVEN_G2_CAPABILITIES uses
// (src/integrations/g2-channel.js). A bare-string array here would be
// stripped to [] the moment it passed through that sanitizer, which is
// exactly what was happening: a phone's stored capabilities were always
// empty and GET /nodes could never say what a phone actually does.
export const MOBILE_CAPABILITIES = Object.freeze([
  Object.freeze({
    id: "mobile-task-client",
    ready: true,
    operations: Object.freeze(["list", "create", "update", "delete", "complete"]),
    detail: "Reads, creates, edits, completes, and deletes tasks in the user queue from the phone."
  }),
  Object.freeze({
    id: "mobile-approval-client",
    ready: true,
    operations: Object.freeze(["approve", "deny"]),
    detail: "Approves or denies queued agent actions from the phone."
  }),
  Object.freeze({
    id: "mobile-chat-client",
    ready: true,
    operations: Object.freeze(["send", "history"]),
    detail: "Sends chat messages to the agent from the phone and reads the shared device threads."
  }),
  Object.freeze({
    id: "mobile-fleet-client",
    ready: true,
    operations: Object.freeze(["read", "answer", "mode", "send", "scan"]),
    detail: "Reads the coding-fleet supervisor, answers its questions, changes its mode, sends proposed nudges, and runs a scan from the phone."
  }),
  Object.freeze({
    id: "mobile-lifelog-client",
    ready: true,
    operations: Object.freeze(["read"]),
    detail: "Reads and searches retained G2 conversation moments from the phone."
  })
]);

export const MOBILE_NODE_NAME_MAX = 60;

// A task/action id as minted by createId(): letters, digits, underscore, dash.
// Deliberately excludes "." and "/" so no id can carry a path segment.
const ID = "[a-zA-Z0-9_-]{1,120}";
// A fleet thread key ("conductor:<id>"), its colon raw or percent-encoded.
const FLEET_THREAD = `(?:${THREAD_KIND_PATTERN})(?::|%3A)[A-Za-z0-9_.-]{1,120}`;

const EXACT = new Set([
  "GET /mobile/summary",
  "GET /mobile/capabilities",
  // The phone's own push registration (relay pass + envelope key).
  "POST /mobile/push",
  "DELETE /mobile/push",
  "GET /mobile/push/status",
  "GET /tasks",
  "POST /tasks",
  "GET /tasks/clarifications",
  "GET /tasks/agent-cleanup",
  "POST /tasks/agent-cleanup",
  "GET /pending-actions",
  "POST /pending-actions/dismiss-all",
  "POST /message",
  "GET /events",
  "GET /brief/today",
  "POST /brief/focus/dismiss",
  "GET /recap/daily",
  "GET /plan/daily",
  "GET /outreach/digest",
  "POST /nodes/heartbeat",
  "POST /nodes/revoke",
  "POST /nodes/speech-token",
  // The /fleet supervisor's JSON API only. The /fleet page itself and any
  // other /fleet/api/ path stay owner-only.
  "GET /fleet/api/state",
  "GET /fleet/api/load-balancer",
  "GET /fleet/api/activity-summary",
  "GET /fleet/api/analytics",
  "GET /fleet/api/walkthrough",
  // Catch-up on open (phone and Watch) and the owner's "seen" cursor.
  "GET /fleet/api/catch-up",
  "GET /fleet/api/catch-up/actions",
  "POST /fleet/api/catch-up/seen",
  "GET /fleet/api/diagnose",
  "GET /fleet/api/search",
  "GET /fleet/api/search/index",
  "POST /fleet/api/search/reindex",
  "GET /fleet/api/workspaces",
  "GET /fleet/api/hierarchy",
  "GET /fleet/api/portfolio",
  "GET /fleet/api/morning-brief",
  "GET /fleet/api/requests",
  "GET /fleet/api/ask-supervisor",
  "GET /fleet/api/active-work",
  "POST /fleet/api/active-work",
  "POST /fleet/api/active-work/scan",
  "GET /fleet/api/goals",
  "GET /fleet/api/precedents/habits",
  "POST /fleet/api/precedents/mine",
  "GET /fleet/api/projects",
  "POST /fleet/api/projects",
  "GET /fleet/api/repo-status",
  "GET /fleet/api/suggestions",
  "GET /fleet/api/fixes",
  "POST /fleet/api/scan",
  "POST /fleet/api/reconcile",
  "POST /fleet/api/mode",
  "POST /fleet/api/walkthrough",
  "POST /fleet/api/preferences",
  "POST /fleet/api/route",
  "POST /fleet/api/dispatch",
  "POST /fleet/api/themes/sync",
  "POST /fleet/api/tasks/claim",
  "POST /fleet/api/sessions/start",
  "GET /fleet/api/sessions/lifecycle",
  "POST /fleet/api/sessions/tag",
  "GET /fleet/api/prs/audit",
  "POST /fleet/api/cards/batch",
  "POST /fleet/api/handoff-files",
  // The owner's own message to one fleet thread (its chat's reply box).
  "POST /fleet/api/send",
  // Shared device threads and the read-only lifelog. Owner decision: paired
  // phones may read the lifelog.
  "GET /conversations/agent/messages",
  "GET /conversations/supervisor/messages",
  // How each turn the phone named stands, when it reconnects with sends it
  // never heard back about.
  "GET /conversations/agent/turns",
  "GET /conversations/supervisor/turns",
  // Stop a running reply so a corrected message goes first.
  "POST /conversations/agent/interrupt",
  "POST /conversations/supervisor/interrupt",
  // The hub's queue for a shared conversation: read it, add to it.
  "GET /conversations/agent/queue",
  "GET /conversations/supervisor/queue",
  "POST /conversations/agent/queue",
  "POST /conversations/supervisor/queue",
  "POST /conversations/supervisor/append",
  "GET /conversations/supervisor/reasoning-effort",
  "POST /conversations/supervisor/reasoning-effort",
  "GET /conversations",
  "POST /conversations",
  "GET /lifelog/moments",
  // Phone workspace (docs/superpowers/specs/2026-10-16-openagi-phone-workspace-design.md).
  "GET /budget",
  "POST /budget",
  "GET /settings/models",
  "POST /settings/models",
  "POST /settings/models/test",
  "GET /voice/status",
  "POST /voice/toggle",
  "GET /workspace/persona",
  "PUT /workspace/persona",
  "GET /workspace/skills",
  "GET /workspace/jobs",
  "GET /workspace/integrations",
  // The phone's offline copy of this agent, and what it did offline.
  "GET /mobile/mirror",
  "POST /mobile/offline-import",
  // Sign in with ChatGPT on the daemon in this app (phone-only mode).
  "POST /auth/chatgpt/start",
  "GET /auth/chatgpt/status",
  "POST /auth/chatgpt/signout",
  // Unified Coding Workspace (Phase 1: Projects -> Chats, search, history, import preview/run).
  // POST /coding/api/export stays owner-only and is deliberately absent here.
  "GET /coding/api/discover",
  "GET /coding/api/projects",
  "GET /coding/api/workspaces",
  "GET /coding/api/chats",
  "POST /coding/api/chats/start",
  "GET /coding/api/direct/status",
  "GET /coding/api/migration-audit",
  "POST /coding/api/paseo/takeover",
  "GET /coding/api/leases",
  "GET /coding/api/approvals",
  "GET /coding/api/search",
  "GET /coding/api/import/jobs",
  "POST /coding/api/import/preview",
  "POST /coding/api/import/run",
  // Unified Coding Workspace Slice 5: Browser sessions, takeover, Private Login, profile vault & audit.
  "GET /coding/api/browser/sessions",
  "POST /coding/api/browser/sessions",
  "GET /coding/api/browser/profiles",
  "POST /coding/api/browser/profiles",
  "GET /coding/api/browser/audit"
]);

const PATTERNS = [
  // Edit/hold, remove, or send now one queued message (conversation-queue.js).
  { method: "PATCH", re: /^\/conversations\/(agent|supervisor)\/queue\/[A-Za-z0-9_-]{8,128}$/ },
  { method: "DELETE", re: /^\/conversations\/(agent|supervisor)\/queue\/[A-Za-z0-9_-]{8,128}$/ },
  { method: "POST", re: /^\/conversations\/(agent|supervisor)\/queue\/[A-Za-z0-9_-]{8,128}\/send-now$/ },
  { method: "PUT", re: /^\/workspace\/integrations\/(linear|buildbetter)$/ },
  { method: "DELETE", re: /^\/workspace\/integrations\/(linear|buildbetter)$/ },
  { method: "POST", re: /^\/workspace\/integrations\/(linear|buildbetter)\/sync$/ },
  { method: "GET", re: new RegExp(`^/fleet/api/suggestions/${ID}$`) },
  { method: "POST", re: new RegExp(`^/fleet/api/suggestions/${ID}$`) },
  { method: "GET", re: /^\/workspace\/skills\/[a-z0-9][a-z0-9-]{0,62}$/ },
  { method: "PUT", re: /^\/workspace\/skills\/[a-z0-9][a-z0-9-]{0,62}$/ },
  { method: "DELETE", re: /^\/workspace\/skills\/[a-z0-9][a-z0-9-]{0,62}$/ },
  { method: "POST", re: /^\/workspace\/jobs\/[A-Za-z0-9_.:-]{1,120}$/ },
  { method: "GET", re: new RegExp(`^/tasks/${ID}$`) },
  { method: "PATCH", re: new RegExp(`^/tasks/${ID}$`) },
  { method: "DELETE", re: new RegExp(`^/tasks/${ID}$`) },
  { method: "POST", re: new RegExp(`^/tasks/${ID}/complete$`) },
  { method: "POST", re: new RegExp(`^/tasks/clarifications/${ID}/answer$`) },
  { method: "POST", re: new RegExp(`^/pending-actions/${ID}/approve$`) },
  { method: "POST", re: new RegExp(`^/pending-actions/${ID}/deny$`) },
  { method: "POST", re: new RegExp(`^/fleet/api/questions/${ID}(?:/answer)?$`) },
  { method: "GET", re: /^\/fleet\/api\/cards\/[A-Za-z0-9:%_-]{1,160}\/merge-options$/ },
  { method: "POST", re: /^\/fleet\/api\/cards\/[A-Za-z0-9:%_-]{1,160}\/act$/ },
  { method: "POST", re: new RegExp(`^/fleet/api/active-work/${ID}/(?:act|verify)$`) },
  { method: "POST", re: new RegExp(`^/fleet/api/requests/${ID}/status$`) },
  { method: "POST", re: new RegExp(`^/fleet/api/actions/${ID}/send$`) },
  { method: "POST", re: new RegExp(`^/fleet/api/fixes/${ID}/(stop|revise)$`) },
  // One fleet thread's detail/transcript/settings, and the owner's Push now, Mute, Unmute, failover, settings, and OpenAGI Project/Theme organization.
  { method: "DELETE", re: /^\/fleet\/api\/projects\/[A-Za-z0-9_-]{1,80}$/ },
  { method: "GET", re: new RegExp(`^/fleet/api/threads/${FLEET_THREAD}(?:/(?:transcript|settings|live))?$`) },
  { method: "POST", re: new RegExp(`^/fleet/api/threads/${FLEET_THREAD}/(?:push|mute|unmute|organize|archive|unarchive|failover|settings)$`) },
  // Canonical coding chat detail, paginated history, diff, queue receipts, approvals, verify-resumable, failover, and reply.
  { method: "GET", re: /^\/coding\/api\/chats\/chat_[0-9a-f-]{36}(?:\/(?:events|diff|queue))?$/i },
  { method: "POST", re: /^\/coding\/api\/chats\/chat_[0-9a-f-]{36}\/(?:verify-resumable|reply|queue|failover|takeover)$/i },
  { method: "PATCH", re: /^\/coding\/api\/chats\/chat_[0-9a-f-]{36}\/queue\/[A-Za-z0-9_-]{4,128}$/i },
  { method: "DELETE", re: /^\/coding\/api\/chats\/chat_[0-9a-f-]{36}\/queue\/[A-Za-z0-9_-]{4,128}$/i },
  { method: "POST", re: /^\/coding\/api\/chats\/chat_[0-9a-f-]{36}\/queue\/[A-Za-z0-9_-]{4,128}\/send-now$/i },
  { method: "POST", re: /^\/coding\/api\/approvals\/[A-Za-z0-9_-]{4,128}\/resolve$/i },
  // Coding Browser live takeover, Private Login, handback, input, save-profile, close, profile revoke/logout, and loopback preview proxy.
  { method: "GET", re: /^\/coding\/api\/browser\/sessions\/bsess_[A-Za-z0-9_-]{4,80}$/ },
  { method: "POST", re: /^\/coding\/api\/browser\/sessions\/bsess_[A-Za-z0-9_-]{4,80}\/(?:takeover|private-login|handback|input|save-profile|close)$/ },
  { method: "POST", re: /^\/coding\/api\/browser\/profiles\/[A-Za-z0-9][A-Za-z0-9._-]{0,79}\/(?:revoke|logout)$/ },
  { method: "GET", re: /^\/coding\/api\/browser\/preview\/bsess_[A-Za-z0-9_-]{4,80}(?:\/.*)?$/ },
  // Authenticated Hub media assets (inline screenshots, videos, HTML & visual attachments).
  { method: "GET", re: /^\/api\/media\/med_[a-f0-9]{16,32}$/ },
  { method: "HEAD", re: /^\/api\/media\/med_[a-f0-9]{16,32}$/ },
  // 3x/day Chief-of-Staff brief schedule read, update, and manual run.
  { method: "GET", re: /^\/fleet\/api\/brief-schedule(?:\/run)?$/ },
  { method: "PUT", re: /^\/fleet\/api\/brief-schedule(?:\/run)?$/ },
  { method: "POST", re: /^\/fleet\/api\/brief-schedule(?:\/run)?$/ },
  // 1-click Day-1 customer bootstrap (repo discovery, auto-pin, starter goals, brief schedule).
  { method: "POST", re: /^\/fleet\/api\/bootstrap$/ }
];

export function isMobileRouteAllowed(method, pathname) {
  if (typeof method !== "string" || typeof pathname !== "string") return false;
  if (pathname.includes("..") || pathname.includes("//")) return false;
  // A paired phone may approve a short-lived reconnect request, but it never
  // receives a node credential. Keep the route shape in one place so the
  // hosted auth gate and worker relay cannot accidentally broaden it.
  if (isNodeReconnectMobileRoute(method, pathname)) return true;
  if (EXACT.has(`${method} ${pathname}`)) return true;
  // "GET /tasks/clarifications" is exact; the ID pattern must not swallow it.
  if (pathname === "/tasks/clarifications" || pathname === "/tasks/agent-cleanup") return false;
  return PATTERNS.some((p) => p.method === method && p.re.test(pathname));
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f\x7f]/g;

export function boundedMobileNodeName(value) {
  const raw = typeof value === "string" ? value : "";
  const clean = raw.replace(CONTROL_CHARS, "").trim();
  if (!clean) return "Phone";
  return clean.slice(0, MOBILE_NODE_NAME_MAX);
}
