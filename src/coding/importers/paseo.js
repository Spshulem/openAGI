// Clean-room Paseo importer (compatible with upstream Paseo v0.18.1 disk layout
// & optional RPC timeline hydration). Strictly read-only against $PASEO_HOME.
// Never opens daemon-keypair.json; always drops launchEnv and secret fields.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { repoFromRemote } from "../../fleet/contracts.js";
import { isSecretFile, redactCodingText, stripSecretFields } from "../redact.js";

function normalizePaseoRepoSlug(projectKey) {
  const raw = typeof projectKey === "string" ? projectKey.trim() : "";
  if (!raw) return null;
  const cleaned = redactCodingText(raw).text;
  const withoutPrefix = cleaned.replace(/^remote:/i, "").trim();
  const fromRemote = repoFromRemote(withoutPrefix)
    ?? repoFromRemote(withoutPrefix.includes("://") || withoutPrefix.startsWith("git@") ? withoutPrefix : `https://${withoutPrefix}`);
  if (fromRemote) return fromRemote;
  const slashMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(withoutPrefix);
  if (slashMatch) return slashMatch[1];
  return cleaned;
}

const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g;

export function unwrapAntigravityPluginSessionId(rawSessionId) {
  const s = String(rawSessionId ?? "").trim();
  if (!s.startsWith("plugin:")) return null;
  try {
    const parsed = JSON.parse(s.slice("plugin:".length));
    const convId = parsed?.data?.conversationId ?? parsed?.data?.threadId ?? parsed?.conversationId ?? null;
    return typeof convId === "string" && convId.trim() ? convId.trim() : null;
  } catch {
    return null;
  }
}

export function extractPaseoAliases(record) {
  const aliases = [];
  const seen = new Set();
  const push = (sourceKind, externalId) => {
    const kind = String(sourceKind ?? "").trim().toLowerCase();
    const id = String(externalId ?? "").trim();
    if (!kind || !id) return;
    const key = `${kind}:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    aliases.push({ sourceKind: kind, externalId: id });
  };

  const labels = record?.labels && typeof record.labels === "object" ? record.labels : {};
  const migSrc = labels["migration.source"];
  const migId = labels["migration.sourceId"];
  if (["codex", "claude", "conductor", "antigravity"].includes(String(migSrc ?? "").toLowerCase()) && migId) {
    push(migSrc, migId);
  }

  const rawProvider = String(record?.provider ?? record?.persistence?.provider ?? record?.runtimeInfo?.provider ?? "").toLowerCase();
  const candidates = [record?.persistence?.sessionId, record?.runtimeInfo?.sessionId].filter(Boolean);
  for (const rawId of candidates) {
    if (rawProvider === "antigravity" || rawProvider === "agy" || String(rawId).startsWith("plugin:")) {
      const unwrapped = unwrapAntigravityPluginSessionId(rawId);
      if (unwrapped) push("antigravity", unwrapped);
      else if (rawProvider === "antigravity" || rawProvider === "agy") push("antigravity", rawId);
    } else if (["codex", "claude"].includes(rawProvider)) {
      push(rawProvider, rawId);
    }
  }
  return aliases;
}

function extractPrRefs(text, extraUrls = []) {
  const refs = [];
  const addFrom = (str) => {
    for (const m of String(str ?? "").matchAll(PR_URL_RE)) {
      const ref = `${m[1]}#${m[2]}`;
      if (!refs.includes(ref)) refs.push(ref);
    }
  };
  for (const url of extraUrls) addFrom(url);
  addFrom(text);
  return refs;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export async function scanPaseoSource({
  paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), ".paseo"),
  hostNodeId = "local",
  serverId = "local",
  timelineFetcher = null,
  includeArchived = true,
  sinceMs = 0
} = {}) {
  const skippedSecretFiles = [];
  const droppedFields = new Set();
  let redactedTokens = 0;

  if (!paseoHome || !fs.existsSync(paseoHome)) {
    return { sourceKind: "paseo", available: false, candidates: [], skippedSecretFiles, droppedFields: [], redactedTokens: 0 };
  }

  // Record any denylisted secret files we deliberately refuse to open.
  try {
    for (const entry of fs.readdirSync(paseoHome, { withFileTypes: true })) {
      if (entry.isFile() && isSecretFile(entry.name)) {
        skippedSecretFiles.push(entry.name);
      }
    }
  } catch { /* ignore */ }

  const projectsFile = path.join(paseoHome, "projects", "projects.json");
  const workspacesFile = path.join(paseoHome, "projects", "workspaces.json");
  const projectsById = new Map();
  const workspacesById = new Map();

  const rawProjects = readJsonSafe(projectsFile);
  if (Array.isArray(rawProjects)) {
    for (const p of rawProjects) {
      if (p?.projectId) projectsById.set(String(p.projectId), p);
    }
  }
  const rawWorkspaces = readJsonSafe(workspacesFile);
  if (Array.isArray(rawWorkspaces)) {
    for (const w of rawWorkspaces) {
      if (w?.workspaceId) workspacesById.set(String(w.workspaceId), w);
    }
  }

  const agentsDir = path.join(paseoHome, "agents");
  const candidates = [];

  const walkAgents = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkAgents(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isSecretFile(entry.name)) {
        skippedSecretFiles.push(entry.name);
        continue;
      }
      if (!entry.name.endsWith(".json")) continue;
      const raw = readJsonSafe(full);
      if (!raw || typeof raw !== "object" || !raw.id) continue;

      const updatedAt = raw.updatedAt ?? raw.lastActivityAt ?? raw.createdAt ?? new Date().toISOString();
      const updatedMs = Date.parse(updatedAt) || 0;
      if (sinceMs > 0 && updatedMs > 0 && updatedMs < sinceMs) continue;
      if (!includeArchived && raw.archivedAt) continue;

      const { value: sanitized, droppedFields: dropped } = stripSecretFields(raw);
      for (const f of dropped) droppedFields.add(f);

      const ws = sanitized.workspaceId ? (workspacesById.get(String(sanitized.workspaceId)) ?? null) : null;
      const prj = ws?.projectId ? (projectsById.get(String(ws.projectId)) ?? null) : null;
      const aliases = extractPaseoAliases(sanitized);

      const titleRedacted = redactCodingText(sanitized.title ?? ws?.title ?? ws?.displayName ?? `Paseo ${sanitized.id}`);
      redactedTokens += titleRedacted.redactedCount;

      const rawProjectName = prj?.customName ?? prj?.displayName ?? (sanitized.cwd ? path.basename(sanitized.cwd) : "General");
      const projectNameRed = redactCodingText(String(rawProjectName));
      redactedTokens += projectNameRed.redactedCount;

      const rawDisplayName = ws?.title ?? ws?.displayName ?? null;
      const displayNameRed = rawDisplayName != null ? redactCodingText(String(rawDisplayName)) : null;
      if (displayNameRed) redactedTokens += displayNameRed.redactedCount;

      const rawBranch = ws?.branch ?? null;
      const branchRed = rawBranch != null ? redactCodingText(String(rawBranch)) : null;
      if (branchRed) redactedTokens += branchRed.redactedCount;

      const rawBaseBranch = ws?.baseBranch ?? null;
      const baseBranchRed = rawBaseBranch != null ? redactCodingText(String(rawBaseBranch)) : null;
      if (baseBranchRed) redactedTokens += baseBranchRed.redactedCount;

      const prRefs = extractPrRefs("", [ws?.autoArchivedChangeRequestUrl]);

      const archivedAt = sanitized.archivedAt ?? null;
      const executionState = archivedAt ? "history_only" : "linked_live";

      candidates.push({
        sourceKind: "paseo",
        hostNodeId,
        externalId: `${serverId}.${sanitized.id}`,
        rawAgentId: sanitized.id,
        serverId,
        sourcePath: full,
        aliases,
        title: titleRedacted.text,
        project: {
          name: projectNameRed.text,
          repoSlug: normalizePaseoRepoSlug(prj?.projectKey ?? prj?.repoSlug ?? null),
          rootPath: prj?.rootPath ?? ws?.mainRepoRoot ?? sanitized.cwd ?? null
        },
        workspace: {
          externalWorkspaceId: ws?.workspaceId ?? sanitized.workspaceId ?? null,
          cwd: sanitized.cwd ?? ws?.cwd ?? null,
          worktreeRoot: ws?.worktreeRoot ?? null,
          kind: ws?.kind ?? "local_checkout",
          branch: branchRed ? branchRed.text : null,
          baseBranch: baseBranchRed ? baseBranchRed.text : null,
          displayName: displayNameRed ? displayNameRed.text : null
        },
        provider: sanitized.provider ?? "paseo",
        model: sanitized.config?.model ?? sanitized.runtimeInfo?.model ?? null,
        status: archivedAt ? "archived" : (sanitized.lastStatus ?? "idle"),
        archivedAt,
        executionState,
        historyOnlyReason: archivedAt ? "paseo_archived" : null,
        executionBinding: {
          mode: executionState,
          runner: "paseo",
          hostNodeId,
          externalRef: `${serverId}.${sanitized.id}`
        },
        prRefs,
        createdAt: sanitized.createdAt ?? updatedAt,
        updatedAt,
        estimatedBytes: fs.statSync(full).size,
        loadEvents: async () => {
          // Paseo v0.18.1 treats agent-timelines/ as obsolete: hydrate from
          // live Paseo RPC when available; otherwise return [] and let Tier-1
          // dedup merge the underlying Codex/Claude JSONL transcript cleanly.
          if (typeof timelineFetcher !== "function") return { events: [], redactedTokens: 0 };
          const rows = await timelineFetcher({ serverId, agentId: sanitized.id, record: sanitized });
          const events = [];
          let localRedacted = 0;
          let idx = 0;
          for (const row of rows ?? []) {
            idx += 1;
            const item = row?.item ?? row;
            if (!item || typeof item !== "object") continue;
            const type = item.type;
            if (type !== "user_message" && type !== "assistant_message" && type !== "error") continue;
            const role = type === "user_message" ? "user" : type === "assistant_message" ? "assistant" : "system";
            const rawText = String(item.text ?? item.message ?? "");
            const red = redactCodingText(rawText);
            localRedacted += red.redactedCount;
            events.push({
              type: type === "error" ? "error" : "message",
              role,
              text: red.text,
              executedBy: `linked:paseo:${sanitized.provider ?? "agent"}`,
              sourceEventKey: `paseo:${serverId}.${sanitized.id}:${row.id ?? item.clientMessageId ?? idx}`,
              ts: row.timestamp ?? item.timestamp ?? updatedAt
            });
          }
          return { events, redactedTokens: localRedacted };
        }
      });
    }
  };

  if (fs.existsSync(agentsDir)) walkAgents(agentsDir);

  return {
    sourceKind: "paseo",
    available: true,
    candidates,
    skippedSecretFiles,
    droppedFields: [...droppedFields],
    redactedTokens
  };
}
