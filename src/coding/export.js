// Lossless, portable OpenAGI coding-workspace export bundle.
// Exports canonical projects, workspaces, chats, append-only JSONL streams,
// human-readable Markdown transcripts, and redacted artifacts without touching
// any external platform directories (~/.paseo, ~/.codex, ~/.claude).

import fs from "node:fs";
import path from "node:path";
import { ensureDir, safeFilename, writeJsonAtomic } from "../file-utils.js";
import { nowIso } from "../utils.js";
import { redactCodingEvent, redactCodingText, stripSecretFields } from "./redact.js";

function renderChatMarkdown(chat, events, project, workspace) {
  const lines = [
    `# ${chat.title || chat.chatId}`,
    "",
    `- **Canonical Chat ID:** \`${chat.chatId}\``,
    `- **Project:** ${project?.name ?? chat.projectId}${project?.repoSlug ? ` (\`${project.repoSlug}\`)` : ""}`,
    `- **Host:** \`${chat.hostNodeId}\``,
    `- **Execution State:** \`${chat.executionState}\``,
    ...(chat.branch ? [`- **Branch:** \`${chat.branch}\``] : []),
    ...(workspace?.cwd ? [`- **Workspace:** \`${workspace.cwd}\``] : []),
    ...(chat.prRefs?.length ? [`- **PRs:** ${chat.prRefs.join(", ")}`] : []),
    ...(chat.archivedAt ? [`- **Archived At:** ${chat.archivedAt}`] : []),
    `- **Provenance:** ${(chat.provenance ?? []).map((p) => `${p.sourceKind}:${p.externalId} (${p.role ?? "linked"})`).join(", ") || "openagi"}`,
    "",
    "---",
    ""
  ];

  for (const ev of events) {
    if (ev.type === "failover_handoff") {
      lines.push(`> **Failover Handoff** (${ev.ts}) — ${ev.text || "Provider switched"}`, "");
      continue;
    }
    const label = ev.role === "user" ? "User" : ev.role === "assistant" ? "Assistant" : ev.role;
    const runner = ev.executedBy ? ` · \`${ev.executedBy}\`` : "";
    lines.push(`### ${label} (${ev.ts}${runner})`, "", ev.text || "_(empty)_", "");
    if (Array.isArray(ev.toolCalls) && ev.toolCalls.length > 0) {
      lines.push("<details><summary>Tool calls</summary>", "");
      for (const tc of ev.toolCalls) {
        lines.push(`- \`${tc.name ?? "tool"}\`${tc.status ? ` (${tc.status})` : ""}`);
      }
      lines.push("", "</details>", "");
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export function exportCodingBundle({
  store,
  outDir,
  projectIds = null,
  chatIds = null,
  includeArchived = true,
  redact = true
} = {}) {
  if (!store) throw new Error("exportCodingBundle requires a CodingStore.");
  if (!outDir || typeof outDir !== "string") throw new Error("exportCodingBundle requires an explicit outDir.");

  const resolvedOut = path.resolve(outDir);
  if (fs.existsSync(resolvedOut)) {
    const existingEntries = fs.readdirSync(resolvedOut);
    if (existingEntries.length > 0) {
      throw new Error(
        `export_dir_not_empty: Export destination "${resolvedOut}" already contains files. Choose a fresh or empty directory so stale bundle files are never mixed with the new export.`
      );
    }
  }
  const chatsOut = path.join(resolvedOut, "chats");
  const artifactsOut = path.join(resolvedOut, "artifacts");
  ensureDir(chatsOut);
  ensureDir(artifactsOut);
  try {
    fs.chmodSync(resolvedOut, 0o700);
    fs.chmodSync(chatsOut, 0o700);
    fs.chmodSync(artifactsOut, 0o700);
  } catch { /* ignore on non-POSIX */ }

  const projectSet = Array.isArray(projectIds) && projectIds.length ? new Set(projectIds) : null;
  const chatSet = Array.isArray(chatIds) && chatIds.length ? new Set(chatIds) : null;

  const projectsById = new Map(store.listProjects({ includeArchived: true }).map((p) => [p.projectId, p]));
  const workspacesById = new Map(store.listWorkspaces().map((w) => [w.workspaceId, w]));

  const allChats = typeof store.listAllChats === "function"
    ? store.listAllChats({ includeArchived })
    : store.listChats({ includeArchived, limit: 10000 });
  const selectedChats = allChats.filter((chat) => {
    if (chatSet && !chatSet.has(chat.chatId)) return false;
    if (projectSet && !projectSet.has(chat.projectId)) return false;
    return true;
  });

  const readCompleteTranscript = (chatId) => {
    if (typeof store.readAllEvents === "function") {
      return store.readAllEvents(chatId);
    }
    const collected = [];
    let afterSeq = 0;
    while (true) {
      const page = store.readEvents(chatId, { afterSeq, limit: 500 });
      const batch = page?.events ?? [];
      if (batch.length === 0) break;
      collected.push(...batch);
      const lastSeq = batch[batch.length - 1]?.seq;
      if (!page?.hasMore || !Number.isInteger(lastSeq) || lastSeq <= afterSeq) break;
      afterSeq = lastSeq;
    }
    return collected;
  };

  const manifestChats = [];
  const usedProjects = new Map();
  const usedWorkspaces = new Map();
  let totalEvents = 0;
  let totalArtifacts = 0;
  let totalRedacted = 0;

  for (const chat of selectedChats) {
    const project = projectsById.get(chat.projectId) ?? null;
    const workspace = chat.workspaceId ? (workspacesById.get(chat.workspaceId) ?? null) : null;
    if (project) usedProjects.set(project.projectId, project);
    if (workspace) usedWorkspaces.set(workspace.workspaceId, workspace);

    const rawEvents = readCompleteTranscript(chat.chatId);
    const events = redact
      ? rawEvents.map((ev) => {
          const res = redactCodingEvent(ev);
          totalRedacted += res.redactedCount;
          return res.event;
        })
      : rawEvents;

    const safeMeta = redact ? stripSecretFields(chat).value : chat;
    const baseName = safeFilename(chat.chatId);
    const jsonlPath = path.join(chatsOut, `${baseName}.jsonl`);
    const mdPath = path.join(chatsOut, `${baseName}.md`);

    const jsonlContent = events.map((ev) => JSON.stringify(ev)).join("\n") + (events.length ? "\n" : "");
    fs.writeFileSync(jsonlPath, jsonlContent, { mode: 0o600 });
    fs.writeFileSync(mdPath, renderChatMarkdown(safeMeta, events, project, workspace), { mode: 0o600 });
    totalEvents += events.length;

    // Copy any saved artifacts for this chat with redaction preserved.
    const srcArtDir = path.join(store.chatsDir, safeFilename(chat.chatId), "artifacts");
    const copiedArtifacts = [];
    if (fs.existsSync(srcArtDir)) {
      const dstArtDir = path.join(artifactsOut, baseName);
      ensureDir(dstArtDir);
      for (const entry of fs.readdirSync(srcArtDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const raw = fs.readFileSync(path.join(srcArtDir, entry.name), "utf8");
        const outText = redact ? redactCodingText(raw).text : raw;
        fs.writeFileSync(path.join(dstArtDir, entry.name), outText, { mode: 0o600 });
        copiedArtifacts.push(`artifacts/${baseName}/${entry.name}`);
        totalArtifacts += 1;
      }
    }

    manifestChats.push({
      chatId: safeMeta.chatId,
      projectId: safeMeta.projectId,
      workspaceId: safeMeta.workspaceId,
      hostNodeId: safeMeta.hostNodeId,
      title: safeMeta.title,
      executionState: safeMeta.executionState,
      archivedAt: safeMeta.archivedAt,
      eventCount: events.length,
      provenance: safeMeta.provenance ?? [],
      files: {
        jsonl: `chats/${baseName}.jsonl`,
        markdown: `chats/${baseName}.md`,
        artifacts: copiedArtifacts
      }
    });
  }

  const manifest = {
    schemaVersion: 1,
    format: "openagi-coding-export-v1",
    exportedAt: nowIso(),
    redacted: Boolean(redact),
    redactedCount: totalRedacted,
    counts: {
      projects: usedProjects.size,
      workspaces: usedWorkspaces.size,
      chats: manifestChats.length,
      events: totalEvents,
      artifacts: totalArtifacts
    },
    projects: [...usedProjects.values()],
    workspaces: [...usedWorkspaces.values()],
    chats: manifestChats
  };

  const manifestPath = path.join(resolvedOut, "manifest.json");
  writeJsonAtomic(manifestPath, manifest, 0o600);
  return { outDir: resolvedOut, manifestPath, manifest };
}
