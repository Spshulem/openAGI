// Native Workbench fleet source & delivery for OpenAGI FleetSupervisor.
// Reads live Workbench benches, projects, sessions, transcripts, PR artifacts,
// and open inbox decisions via WorkbenchClient (zero-dependency Supabase REST)
// and delivers owner/supervisor replies and decision answers back into Workbench.

import { WorkbenchClient, formatWorkbenchRef } from "../../integrations/workbench-client.js";
import { SUPERVISOR_PREFIX, clampText, cleanCardItem, parsePrRef, redactSecrets, repoFromRemote } from "../contracts.js";

function mapSessionStatus(status) {
  switch (String(status ?? "").toLowerCase()) {
    case "working": return "running";
    case "waiting": return "waiting";
    case "error": return "error";
    case "idle":
    case "done":
      return "idle";
    default:
      return "unknown";
  }
}

function extractPrRefFromArtifact(artifact, fallbackRepo = null) {
  const url = String(artifact?.url ?? "").trim();
  const m = /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/i.exec(url);
  if (m) return `${m[1]}#${m[2]}`;
  const num = Number(artifact?.meta?.number ?? artifact?.meta?.prNumber);
  if (fallbackRepo && Number.isInteger(num) && num > 0) return `${fallbackRepo}#${num}`;
  const parsed = parsePrRef(artifact?.title ?? "");
  return parsed ? `${parsed.repo}#${parsed.number}` : null;
}

function formatMessageText(m) {
  const b = m?.body && typeof m.body === "object" ? m.body : {};
  if (m.kind === "plan" && Array.isArray(b.steps)) {
    return `Plan: ${b.steps.map((st) => `[${st.status}] ${st.text}`).join("; ")}`;
  }
  if (m.kind === "page_edit") {
    return `Edited "${b.section ?? "page"}": ${b.why ?? ""}`;
  }
  if (m.kind === "card" || m.kind === "approval" || m.kind === "decision") {
    return String(b.title ?? b.question ?? b.summary ?? b.text ?? m.kind);
  }
  if (m.kind === "git") {
    return String(b.message ?? b.action ?? "git event");
  }
  return String(b.text ?? b.message ?? "");
}

function buildPendingCard(inboxRow) {
  if (!inboxRow || inboxRow.status !== "open") return null;
  const options = (inboxRow.body?.options ?? [])
    .map((o) => (typeof o === "string" ? o : o?.label))
    .filter((label) => typeof label === "string" && label.trim());
  const headline = clampText(redactSecrets(String(inboxRow.title ?? "Workbench decision")), 220);
  const context = typeof inboxRow.body?.context === "string"
    ? clampText(redactSecrets(inboxRow.body.context), 600)
    : "";
  const items = [
    cleanCardItem({
      index: 0,
      itemId: `wb:${inboxRow.id}`,
      header: inboxRow.kind === "approval" ? "Workbench approval" : "Workbench decision",
      question: context ? `${headline}\n\n${context}` : headline,
      options: options.length ? options : ["Mark done"],
      multiSelect: false,
      freeText: true,
      at: inboxRow.created_at ?? null
    })
  ].filter(Boolean);
  return {
    app: "workbench",
    kind: inboxRow.kind === "approval" ? "permission" : "question",
    cardId: `wb-${inboxRow.id}`,
    inboxId: inboxRow.id,
    at: inboxRow.created_at ?? null,
    count: items.length,
    headline,
    context,
    options: options.length ? options : ["Mark done"],
    items
  };
}

export function workbenchOpenChat(session, item, bench) {
  const ref = item && bench ? `/b/${bench.slug}/${item.number}/s/${session.id}` : null;
  return {
    app: "workbench",
    label: "Workbench",
    url: ref ? `workbench://${ref.replace(/^\//, "")}` : null,
    workbenchPath: ref,
    sessionId: session.id,
    itemId: item?.id ?? null,
    benchSlug: bench?.slug ?? null
  };
}

function isWorkbenchUnauthenticatedError(err) {
  const status = Number(err?.status ?? 0);
  const msg = String(err?.message ?? "");
  if (status === 401) return true;
  if (status === 503 && /not configured|not authenticated/i.test(msg)) return true;
  if (status === 400 && /invalid_grant|refresh_token_not_found|invalid refresh token|already used|jwt expired|session.*expired/i.test(msg)) return true;
  if (/desktop session token expired|not configured yet|not authenticated yet|no refresh token|jwt expired/i.test(msg)) return true;
  return false;
}

export async function listWorkbenchThreads(config, { client = null, now = Date.now() } = {}) {
  if (config?.workbench?.enabled === false) return [];
  const wb = client ?? new WorkbenchClient({
    dataDir: config?.workbench?.dataDir ?? config?.dataDir,
    url: config?.workbench?.url ?? undefined,
    anonKey: config?.workbench?.anonKey ?? undefined,
    authFile: config?.workbench?.authFile ?? undefined,
    liveAuthFile: config?.workbench?.liveAuthFile ?? undefined,
    timeoutMs: config?.workbench?.timeoutMs ?? 30_000
  });
  if (!wb.configured) return [];
  if (typeof wb.status === "function") {
    const st = wb.status();
    if (!st?.configured || !st?.connected || st?.expired) return [];
  }

  let workspaces = [{ slug: null, name: null }];
  if (wb._isServerTransport && typeof wb.listWorkspaces === "function") {
    try {
      const raw = await wb.listWorkspaces();
      const active = (Array.isArray(raw) ? raw : [])
        .filter((w) => w && w.slug && w.archived_at == null && w.status !== "archived")
        .map((w) => ({ slug: String(w.slug), name: w.name ? String(w.name) : String(w.slug) }));
      if (active.length) workspaces = active;
    } catch { /* fall back to default workspace */ }
  }

  const seenSessionIds = new Set();
  const threads = [];

  for (const ws of workspaces) {
    let listing;
    const retryDelayMs = Math.max(0, Number(config?.workbench?.retryDelayMs ?? 500));
    try {
      listing = await wb.listSessions({ limit: 80, ...(ws.slug ? { workspace: ws.slug } : {}) });
    } catch (err) {
      if (isWorkbenchUnauthenticatedError(err)) return threads;
      const isTimeout = err?.status === 504 || /timed out/i.test(String(err?.message ?? ""));
      if (isTimeout) {
        if (retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        try {
          listing = await wb.listSessions({ limit: 80, ...(ws.slug ? { workspace: ws.slug } : {}) });
        } catch (retryErr) {
          if (isWorkbenchUnauthenticatedError(retryErr)) return threads;
          if (workspaces.length > 1) continue;
          throw retryErr;
        }
      } else {
        if (workspaces.length > 1) continue;
        throw err;
      }
    }
    const { dir, itemsById, prByItem, sessions, userId } = listing;
    const uniqueSessions = sessions.filter((s) => {
      if (!s?.id || seenSessionIds.has(s.id)) return false;
      seenSessionIds.add(s.id);
      return true;
    });
    if (!uniqueSessions.length) continue;

    // Load open inbox items for the owner so pending Workbench decisions surface
    // directly in OpenAGI's Needs You deck.
    const openInboxBySession = new Map();
    try {
      const { data: inboxRows } = wb._isServerTransport
        ? await wb.serverReq("/inbox", { query: { with_done: false, limit: 60 }, ...(ws.slug ? { workspace: ws.slug } : {}) })
        : await wb.rest("inbox_items", {
            query: { select: "*", user_id: `eq.${userId}`, status: "eq.open", order: "created_at.desc", limit: 60 }
          });
      for (const row of inboxRows ?? []) {
        if (row.session_id && !openInboxBySession.has(row.session_id)) {
          openInboxBySession.set(row.session_id, row);
        }
      }
    } catch { /* inbox enrichment is best-effort */ }

    // Batch-read recent messages for the top 25 active/recent sessions so
    // Supervisor has live context and transcripts without N+1 queries.
    const recentIds = uniqueSessions.slice(0, 25).map((s) => s.id);
    const messagesBySession = new Map();
    if (recentIds.length) {
      try {
        if (wb._isServerTransport) {
          const perSession = [];
          const concurrency = 5;
          for (let i = 0; i < recentIds.length; i += concurrency) {
            const batch = recentIds.slice(i, i + concurrency);
            const settled = await Promise.all(
              batch.map((sid) =>
                wb.serverReq(`/sessions/${encodeURIComponent(sid)}/messages`, {
                  query: { kinds: "text,plan,card,page_edit,git,approval,decision", limit: 24 },
                  ...(ws.slug ? { workspace: ws.slug } : {})
                })
                  .then((r) => ({ sid, rows: Array.isArray(r.data?.messages) ? r.data.messages : [] }))
                  .catch(() => ({ sid, rows: [] }))
              )
            );
            perSession.push(...settled);
          }
          for (const { sid, rows } of perSession) {
            // Store newest-first in messagesBySession so the shared `.slice().reverse()` below renders oldest-first.
            messagesBySession.set(sid, rows.slice().reverse());
          }
        } else {
          const { data: msgs } = await wb.rest("messages", {
            query: {
              select: "id,session_id,author_type,author_id,kind,body,delivered,created_at",
              session_id: `in.(${recentIds.join(",")})`,
              kind: "in.(text,plan,card,page_edit,git,approval,decision)",
              order: "created_at.desc",
              limit: 300
            }
          });
          for (const m of msgs ?? []) {
            if (!messagesBySession.has(m.session_id)) messagesBySession.set(m.session_id, []);
            const bucket = messagesBySession.get(m.session_id);
            if (bucket.length < 24) bucket.push(m);
          }
        }
      } catch { /* message enrichment is best-effort */ }
    }

    for (const s of uniqueSessions) {
      const item = itemsById.get(s.item_id) ?? null;
      const bench = item ? dir.bench(item.bench_id) : null;
      const ref = item ? formatWorkbenchRef(bench, item.number) : null;
      const repoSlug = repoFromRemote(item?.repo_url ?? bench?.repo_url ?? "") ?? null;
      const prArt = item ? prByItem.get(item.id) : null;
      const prRef = prArt ? extractPrRefFromArtifact(prArt, repoSlug) : null;
      const rawMsgs = (messagesBySession.get(s.id) ?? []).slice().reverse();
      const conv = rawMsgs.map((m) => ({
        role: m.author_type === "agent" ? "assistant" : "user",
        text: redactSecrets(formatMessageText(m)).slice(0, 3000),
        at: m.created_at
      })).filter((m) => m.text.trim());

      const lastAgent = [...conv].reverse().find((m) => m.role === "assistant") ?? null;
      const lastUser = [...conv].reverse().find((m) => m.role === "user" && !m.text.startsWith(SUPERVISOR_PREFIX)) ?? null;
      const lastSup = [...conv].reverse().find((m) => m.role === "user" && m.text.startsWith(SUPERVISOR_PREFIX)) ?? null;
      const openInbox = openInboxBySession.get(s.id) ?? null;
      const pendingCard = buildPendingCard(openInbox);

      const cleanSessionTitle = s.title && s.title !== "Untitled" ? s.title : null;
      const displayTitle = [ref, cleanSessionTitle || item?.title || s.agent_role].filter(Boolean).join(" · ");
      const projectName = bench?.name || "Workbench";
      const subchannel = ref ? `${projectName}/${ref}` : null;
      const agentStatus = pendingCard ? "waiting" : mapSessionStatus(s.status);
      const isMine = s.owner_id === userId;

      threads.push({
        key: `workbench:${s.id}`,
        kind: "workbench",
        id: s.id,
        title: displayTitle,
        workspace: projectName,
        project: projectName,
        subchannel,
        repo: repoSlug,
        branch: s.branch ?? item?.branch ?? null,
        prRefs: prRef ? [prRef] : [],
        cwd: null,
        host: "workbench",
        agentStatus,
        live: s.status === "working" || s.status === "waiting",
        archived: false,
        excluded: null,
        watchOnly: !isMine,
        actorLabel: `Workbench · ${s.agent_role || "agent"}`,
        lastActivityAt: lastAgent?.at ?? lastUser?.at ?? s.updated_at ?? new Date(now).toISOString(),
        lastAgentAt: lastAgent?.at ?? s.updated_at ?? null,
        lastAgentText: clampText(lastAgent?.text || s.status_note || "", 1200),
        lastAgentTail: clampText(lastAgent?.text || s.status_note || "", 600),
        lastAgentFull: lastAgent?.text || s.status_note || "",
        lastUserAt: lastUser?.at ?? null,
        lastUserText: clampText(lastUser?.text ?? "", 400),
        lastSupervisorAt: lastSup?.at ?? null,
        openChat: workbenchOpenChat(s, item, bench),
        meta: {
          app: "workbench",
          workbenchSessionId: s.id,
          workbenchItemId: item?.id ?? null,
          workbenchItemRef: ref,
          workbenchItemTitle: item?.title ?? null,
          workbenchStage: item?.stage ?? null,
          workbenchBench: bench?.name ?? null,
          workbenchBenchSlug: bench?.slug ?? null,
          workbenchHarnessSessionId: s.harness_session_id ?? null,
          workbenchSdkSessionId: s.sdk_session_id ?? null,
          ...(ws.slug ? { workbenchWorkspace: ws.slug, workbenchWorkspaceName: ws.name } : {}),
          workbenchAgentRole: s.agent_role ?? null,
          workbenchOwnerId: s.owner_id,
          workbenchIsMine: isMine,
          workbenchStatusNote: s.status_note ?? null,
          workbenchAhead: s.ahead ?? 0,
          workbenchDirty: s.dirty ?? 0,
          workbenchDraftChanged: Array.isArray(s.draft_changed) ? s.draft_changed : [],
          workbenchWaitingOn: s.waiting_on ?? null,
          ...(pendingCard ? {
            pendingCard,
            ...(pendingCard.kind === "permission" ? { blockedOnOwner: true } : {}),
            pendingQuestion: pendingCard.headline
          } : {}),
          conversation: conv
        }
      });
    }
  }
  return threads;
}

export async function deliverWorkbench({ config, thread, text, ownerChoice = null, client = null } = {}) {
  const sessionId = thread?.meta?.workbenchSessionId
    ?? String(thread?.key ?? "").replace(/^workbench:/, "").trim();
  const workspace = thread?.meta?.workbenchWorkspace ?? null;
  const blocked = (detail) => ({ status: "blocked", route: "workbench-send", detail });
  if (!sessionId) return blocked("missing Workbench session id");

  const wb = client ?? new WorkbenchClient({
    dataDir: config?.workbench?.dataDir ?? config?.dataDir,
    url: config?.workbench?.url ?? undefined,
    anonKey: config?.workbench?.anonKey ?? undefined,
    authFile: config?.workbench?.authFile ?? undefined,
    liveAuthFile: config?.workbench?.liveAuthFile ?? undefined
  });
  if (!wb.configured) return blocked("Workbench is not connected to OpenAGI yet.");

  try {
    const pendingInboxId = thread?.meta?.pendingCard?.inboxId ?? null;
    if (ownerChoice && pendingInboxId) {
      const answered = await wb.answerDecision({ id: pendingInboxId, choice: ownerChoice, ...(workspace ? { workspace } : {}) });
      return {
        status: "sent",
        route: "workbench-send",
        detail: answered.detail || `Answered Workbench decision: ${ownerChoice}`
      };
    }
    const cleanText = String(text ?? "").trim();
    if (!cleanText) return blocked("empty message");
    const sent = await wb.sendMessage(sessionId, cleanText, { via: "openagi-supervisor", ...(workspace ? { workspace } : {}) });
    return {
      status: "sent",
      route: "workbench-send",
      messageId: sent.messageId ?? null,
      detail: sent.detail
    };
  } catch (err) {
    return blocked(clampText(redactSecrets(err?.message || String(err)), 200));
  }
}

export async function readWorkbenchTranscript(config, keyOrSessionId, { limit = 25, client = null, workspace = null } = {}) {
  const sessionId = String(keyOrSessionId ?? "").replace(/^workbench:/, "").trim();
  const wb = client ?? new WorkbenchClient({
    dataDir: config?.workbench?.dataDir ?? config?.dataDir,
    url: config?.workbench?.url ?? undefined,
    anonKey: config?.workbench?.anonKey ?? undefined,
    authFile: config?.workbench?.authFile ?? undefined,
    liveAuthFile: config?.workbench?.liveAuthFile ?? undefined
  });
  const data = await wb.readSession(sessionId, { limit, ...(workspace ? { workspace } : {}) });
  return {
    key: `workbench:${data.sessionId}`,
    kind: "workbench",
    title: [data.itemRef, data.title && data.title !== "Untitled" ? data.title : data.itemTitle].filter(Boolean).join(" · ") || data.sessionId,
    workspace: data.bench || "Workbench",
    project: data.bench || "Workbench",
    itemRef: data.itemRef,
    branch: data.branch,
    status: mapSessionStatus(data.status),
    workbenchStatus: data.status,
    owner: data.owner,
    isMine: data.isMine,
    statusNote: data.statusNote,
    openDecisions: data.openDecisions,
    jobs: data.jobs,
    messages: data.messages.map((m) => ({
      role: m.role === "user" && String(m.text ?? "").startsWith(SUPERVISOR_PREFIX) ? "supervisor" : m.role,
      author: m.author,
      kind: m.kind,
      text: redactSecrets(String(m.text ?? "")).slice(-3000),
      at: m.at
    }))
  };
}
