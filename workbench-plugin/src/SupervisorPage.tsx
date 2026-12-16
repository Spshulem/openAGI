import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Bot,
  Check,
  CheckCircle2,
  FolderGit2,
  GitPullRequest,
  Link2,
  ListTodo,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Square
} from "lucide-react";
import {
  AgentReadinessBanner,
  notify,
  RoleBadge,
  SessionChat,
  SessionComposer,
  timeAgo,
  useCollection,
  useGo,
  useKv,
  useManagerThreads,
  useMe,
  useSearchParams,
  type StoredRecord,
  type WbStatus
} from "@workbench/plugin";
import {
  Button,
  Chip,
  Count,
  CountChip,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
  Markdown,
  SegmentedTabs,
  StatusSquare,
  Tag,
  Textarea
} from "@workbench/plugin/ui";
import type { Message } from "../sdk/types/shared/types";
import { OpenAGIClient } from "./client";
import { ConnectionForm, useOpenAGIConnection } from "./connection";
import {
  useWorkbenchFleet,
  type WorkbenchInboxView,
  type WorkbenchSessionView
} from "./workbench-fleet";
import type {
  ChatMessage,
  FleetThread,
  SupervisorCard,
  SupervisorMode,
  SupervisorOption,
  SupervisorState,
  SupervisorTask,
  ThreadTranscriptMessage
} from "./types";

type TabKey = "needs-you" | "threads" | "chat";

type PendingConfirm = {
  card: SupervisorCard;
  option: SupervisorOption;
};

type SelectedThreadRef =
  | { source: "workbench"; id: string }
  | { source: "openagi"; key: string };

type ProposalData = {
  session_id: string;
  item_id?: string | null;
  bench_id?: string | null;
  owner_id: string;
  title: string;
  summary: string;
  kind: "stalled" | "error" | "decision" | "handoff";
  status: "open" | "accepted" | "dismissed";
  suggested_action?: string;
  created_at: string;
  resolved_at?: string | null;
};

const MODES: { id: SupervisorMode; label: string }[] = [
  { id: "observe", label: "Observe" },
  { id: "propose", label: "Propose" },
  { id: "auto", label: "Auto" }
];

const CHAT_SUGGESTIONS = [
  "What changed today?",
  "What's blocked?",
  "Triage the fleet",
  "What needs me?"
];

const SCAN_PROMPT =
  "Triage the fleet right now (use supervisor__triage_fleet and my_decisions). Summarize blockers, stalled/errored sessions, and what needs a decision, respecting the active mode.";

function normalizeOptions(card: SupervisorCard): SupervisorOption[] {
  if (!Array.isArray(card.options) || card.options.length === 0) return [];
  return card.options.map((opt) => (typeof opt === "string" ? { label: opt, answer: opt } : opt));
}

function formatMessageText(m: ThreadTranscriptMessage): string {
  if (typeof m.text === "string" && m.text.trim()) return m.text;
  if (typeof m.content === "string" && m.content.trim()) return m.content;
  return "";
}

function formatWorkbenchMessage(m: Message): string {
  const b = m.body ?? {};
  if (typeof b.text === "string" && b.text.trim()) return b.text;
  if (typeof b.summary === "string" && b.summary.trim()) return b.summary;
  if (typeof b.title === "string" && b.title.trim()) return b.title;
  if (typeof b.tool === "string") return `[${b.tool}]`;
  return m.kind;
}

function wbStatusOf(raw: string): WbStatus {
  if (raw === "working") return "working";
  if (raw === "waiting") return "needs";
  if (raw === "error") return "blocked";
  if (raw === "done") return "done";
  return "idle";
}

function modeLabel(mode: SupervisorMode): string {
  return MODES.find((m) => m.id === mode)?.label ?? "Propose";
}

export function SupervisorPage(): React.JSX.Element {
  const go = useGo();
  const wb = useWorkbenchFleet();
  const [searchParams] = useSearchParams();
  const { connection } = useOpenAGIConnection();
  const modeKv = useKv<SupervisorMode>("supervisor-mode");
  const mode: SupervisorMode =
    modeKv.value === "observe" || modeKv.value === "auto" || modeKv.value === "propose"
      ? modeKv.value
      : "propose";
  const proposalsCol = useCollection<ProposalData>("proposals", { benchId: null, limit: 50 });
  const openProposals = useMemo(
    () => proposalsCol.records.filter((r) => r.data.status === "open"),
    [proposalsCol.records]
  );

  const [tab, setTab] = useState<TabKey>("chat");
  const [oaState, setOaState] = useState<SupervisorState | null>(null);
  const [sseLive, setSseLive] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [modeSaving, setModeSaving] = useState(false);
  const [actingCardId, setActingCardId] = useState<string | null>(null);
  const [resolvingInboxId, setResolvingInboxId] = useState<string | null>(null);
  const [resolvingProposalId, setResolvingProposalId] = useState<string | null>(null);
  const [proposalNudges, setProposalNudges] = useState<Record<string, string>>({});
  const [cardReplies, setCardReplies] = useState<Record<string, string>>({});
  const [sessionNudges, setSessionNudges] = useState<Record<string, string>>({});
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [configOpen, setConfigOpen] = useState(false);

  // Threads state (Workbench + optional OpenAGI fleet)
  const [threadFilter, setThreadFilter] = useState("");
  const [selectedRef, setSelectedRef] = useState<SelectedThreadRef | null>(null);
  const [wbTranscript, setWbTranscript] = useState<Message[]>([]);
  const [oaTranscript, setOaTranscript] = useState<ThreadTranscriptMessage[]>([]);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [nudgeText, setNudgeText] = useState("");
  const [nudging, setNudging] = useState(false);

  // Optional OpenAGI daemon chat & tasks state
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [chatSending, setChatSending] = useState(false);
  const [tasks, setTasks] = useState<SupervisorTask[]>([]);
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [taskBusy, setTaskBusy] = useState(false);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const reqTab = searchParams.get("tab");
    if (reqTab === "needs-you" || reqTab === "threads" || reqTab === "chat") {
      setTab(reqTab);
    }
    const reqThread = searchParams.get("thread");
    if (reqThread) setSelectedRef({ source: "openagi", key: reqThread });
    const reqSession = searchParams.get("session");
    if (reqSession) setSelectedRef({ source: "workbench", id: reqSession });
    const reqQ = searchParams.get("q");
    if (reqQ !== null) setThreadFilter(reqQ);
  }, [searchParams]);

  useEffect(() => {
    const syncFromHash = (): void => {
      const rawHash = window.location.hash || "";
      const qIdx = rawHash.indexOf("?");
      if (qIdx === -1) return;
      const params = new URLSearchParams(rawHash.slice(qIdx + 1));
      const reqTab = params.get("tab");
      if (reqTab === "needs-you" || reqTab === "threads" || reqTab === "chat") {
        setTab(reqTab);
      }
      const reqThread = params.get("thread");
      if (reqThread) {
        setSelectedRef({ source: "openagi", key: reqThread });
      }
      const reqSession = params.get("session");
      if (reqSession) {
        setSelectedRef({ source: "workbench", id: reqSession });
      }
      const reqQ = params.get("q");
      if (reqQ !== null) {
        setThreadFilter(reqQ);
      }
    };
    syncFromHash();
    window.addEventListener("hashchange", syncFromHash);
    return () => window.removeEventListener("hashchange", syncFromHash);
  }, []);

  const client = useMemo(() => {
    if (!connection.enabled) return null;
    try {
      return new OpenAGIClient(connection);
    } catch {
      return null;
    }
  }, [connection.enabled, connection.url, connection.token]);

  const refreshOpenAGIState = useCallback(async (): Promise<void> => {
    if (!client) {
      setOaState(null);
      setSseLive(false);
      return;
    }
    try {
      const next = await client.getState();
      setOaState(next);
    } catch (err) {
      setOaState({
        connected: false,
        error: err instanceof Error ? err.message : String(err),
        mode,
        needsYouCount: 0,
        cards: [],
        threads: [],
        workbench: null,
        scannedAt: null
      });
    }
  }, [client, mode]);

  const refreshOpenAGIChatAndTasks = useCallback(async (): Promise<void> => {
    if (!client) {
      setChatMessages([]);
      setTasks([]);
      return;
    }
    try {
      const [history, taskList] = await Promise.all([
        client.getChatHistory(60).catch(() => ({ messages: [], active: [] })),
        client.listTasks("user").catch(() => [])
      ]);
      setChatMessages(history.messages);
      setTasks(taskList);
    } catch {
      // Optional OpenAGI status stays non-blocking
    }
  }, [client]);

  useEffect(() => {
    void refreshOpenAGIState();
    void refreshOpenAGIChatAndTasks();
  }, [refreshOpenAGIState, refreshOpenAGIChatAndTasks]);

  useEffect(() => {
    if (!client) return;
    const stopSse = client.subscribeEvents(
      (eventName) => {
        void refreshOpenAGIState();
        if (eventName === "conversation.updated" || eventName === "tasks") {
          void refreshOpenAGIChatAndTasks();
        }
      },
      (live) => setSseLive(live)
    );
    const interval = window.setInterval(() => {
      void refreshOpenAGIState();
      if (tab === "chat") void refreshOpenAGIChatAndTasks();
    }, connection.pollIntervalSec * 1000);
    return () => {
      stopSse();
      window.clearInterval(interval);
    };
  }, [client, connection.pollIntervalSec, refreshOpenAGIState, refreshOpenAGIChatAndTasks, tab]);

  const oaConnected = Boolean(oaState?.connected);
  const oaCards = oaConnected ? (oaState?.cards ?? []) : [];
  const oaThreads = oaConnected ? (oaState?.threads ?? []) : [];

  const filteredWbSessions = useMemo(() => {
    const q = threadFilter.trim().toLowerCase();
    if (!q) return wb.sessions;
    return wb.sessions.filter((s) =>
      [s.title, s.agent_role, s.status, s.status_note, s.itemRef, s.itemTitle, s.benchName]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(q)
    );
  }, [wb.sessions, threadFilter]);

  const filteredOaThreads = useMemo(() => {
    const q = threadFilter.trim().toLowerCase();
    if (!q) return oaThreads;
    return oaThreads.filter((t) =>
      [t.title, t.project, t.repo, t.branch, t.workspace, t.kind, t.lastAgentText]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(q)
    );
  }, [oaThreads, threadFilter]);

  const resolvedSelection = useMemo<
    | { source: "workbench"; session: WorkbenchSessionView }
    | { source: "openagi"; thread: FleetThread }
    | null
  >(() => {
    if (selectedRef?.source === "workbench") {
      const hit = filteredWbSessions.find((s) => s.id === selectedRef.id);
      if (hit) return { source: "workbench", session: hit };
    }
    if (selectedRef?.source === "openagi") {
      const hit = filteredOaThreads.find((t) => t.key === selectedRef.key);
      if (hit) return { source: "openagi", thread: hit };
    }
    if (filteredWbSessions[0]) return { source: "workbench", session: filteredWbSessions[0] };
    if (filteredOaThreads[0]) return { source: "openagi", thread: filteredOaThreads[0] };
    return null;
  }, [selectedRef, filteredWbSessions, filteredOaThreads]);

  const loadSelectedTranscript = useCallback(async (): Promise<void> => {
    if (!resolvedSelection) {
      setWbTranscript([]);
      setOaTranscript([]);
      return;
    }
    setTranscriptLoading(true);
    try {
      if (resolvedSelection.source === "workbench") {
        const msgs = await wb.loadSessionMessages(resolvedSelection.session.id);
        setWbTranscript(msgs);
        setOaTranscript([]);
      } else if (client) {
        const msgs = await client.readThread(resolvedSelection.thread.key, 40);
        setOaTranscript(msgs);
        setWbTranscript([]);
      }
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not load session history.");
    } finally {
      setTranscriptLoading(false);
    }
  }, [resolvedSelection, wb, client]);

  useEffect(() => {
    if (tab === "threads" && resolvedSelection) {
      void loadSelectedTranscript();
    }
  }, [tab, resolvedSelection, loadSelectedTranscript]);

  useEffect(() => {
    if (tab === "chat") {
      chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [tab, chatMessages.length]);

  const handleScan = async (): Promise<void> => {
    setScanning(true);
    try {
      await Promise.all([
        wb.refresh(),
        client && oaConnected ? client.scan().then(refreshOpenAGIState).catch(() => {}) : Promise.resolve()
      ]);
      setTab("chat");
      await wb.sendSupervisorMessage(SCAN_PROMPT, mode);
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not start Supervisor scan.");
    } finally {
      setScanning(false);
    }
  };

  const handleSetMode = async (next: SupervisorMode): Promise<void> => {
    if (mode === next) return;
    setModeSaving(true);
    try {
      await modeKv.set(next);
      if (client && oaConnected) {
        await client.setMode(next).catch(() => {});
        await refreshOpenAGIState();
      }
      notify.success(`Supervisor mode set to ${modeLabel(next)}.`);
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not switch mode.");
    } finally {
      setModeSaving(false);
    }
  };

  const handleResolveInbox = async (row: WorkbenchInboxView, choice: string | null): Promise<void> => {
    setResolvingInboxId(row.id);
    try {
      await wb.resolveInboxItem(row.id, choice);
      notify.success(choice ? `Selected "${choice}".` : "Resolved.");
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not resolve item.");
    } finally {
      setResolvingInboxId(null);
    }
  };

  const handleAttentionNudge = async (session: WorkbenchSessionView): Promise<void> => {
    const msg = (sessionNudges[session.id] || "").trim();
    if (!msg) return;
    setActingCardId(session.id);
    try {
      await wb.nudgeWorkbenchSession(session.id, msg);
      setSessionNudges((prev) => ({ ...prev, [session.id]: "" }));
      notify.success(`Sent message to ${session.title || session.agent_role}.`);
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not send message.");
    } finally {
      setActingCardId(null);
    }
  };

  const executeCardOption = async (
    card: SupervisorCard,
    option: SupervisorOption,
    confirmed: boolean
  ): Promise<void> => {
    if (!client) return;
    setActingCardId(card.id);
    try {
      await client.actCard(card.id, {
        ...(option.action ? { action: option.action } : {}),
        ...(option.answer !== undefined ? { answer: option.answer } : {}),
        confirmed,
        ...(card.cardRevision ? { cardRevision: card.cardRevision } : {})
      });
      notify.success(`Applied "${option.label}".`);
      await refreshOpenAGIState();
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Action failed.");
    } finally {
      setActingCardId(null);
    }
  };

  const handleOptionClick = (card: SupervisorCard, option: SupervisorOption): void => {
    const needsConfirm = Boolean(
      option.needsConfirm || option.destructive || card.risky || card.mergeAsk
    );
    if (needsConfirm) {
      setPendingConfirm({ card, option });
      return;
    }
    void executeCardOption(card, option, false);
  };

  const handleCardReply = async (card: SupervisorCard): Promise<void> => {
    const reply = (cardReplies[card.id] || "").trim();
    if (!client || !reply) return;
    setActingCardId(card.id);
    try {
      await client.actCard(card.id, {
        reply,
        ...(card.cardRevision ? { cardRevision: card.cardRevision } : {})
      });
      setCardReplies((prev) => ({ ...prev, [card.id]: "" }));
      notify.success("Reply sent to OpenAGI Supervisor.");
      await refreshOpenAGIState();
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not send reply.");
    } finally {
      setActingCardId(null);
    }
  };

  const handleSendNudge = async (): Promise<void> => {
    const msg = nudgeText.trim();
    if (!resolvedSelection || !msg) return;
    setNudging(true);
    try {
      if (resolvedSelection.source === "workbench") {
        await wb.nudgeWorkbenchSession(resolvedSelection.session.id, msg);
        notify.success("Sent message to session.");
      } else if (client) {
        await client.sendThread(resolvedSelection.thread.key, msg);
        notify.success("Sent message to fleet thread.");
      }
      setNudgeText("");
      await loadSelectedTranscript();
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not send message.");
    } finally {
      setNudging(false);
    }
  };

  const handleSendOpenAGIChat = async (): Promise<void> => {
    const text = chatInput.trim();
    if (!client || !text) return;
    setChatSending(true);
    setChatInput("");
    setChatMessages((prev) => [...prev, { role: "user", text, at: new Date().toISOString() }]);
    try {
      await client.sendChat(text);
      await refreshOpenAGIChatAndTasks();
      await refreshOpenAGIState();
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not send OpenAGI Supervisor message.");
    } finally {
      setChatSending(false);
    }
  };

  const handleCreateTask = async (): Promise<void> => {
    const title = newTaskTitle.trim();
    if (!client || !title) return;
    setTaskBusy(true);
    try {
      await client.createTask(title);
      setNewTaskTitle("");
      await refreshOpenAGIChatAndTasks();
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not add task.");
    } finally {
      setTaskBusy(false);
    }
  };

  const handleCompleteTask = async (taskId: string): Promise<void> => {
    if (!client) return;
    setTaskBusy(true);
    try {
      await client.completeTask(taskId);
      await refreshOpenAGIChatAndTasks();
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not complete task.");
    } finally {
      setTaskBusy(false);
    }
  };

  const handleResolveProposal = async (
    rec: StoredRecord<ProposalData>,
    resolution: "accepted" | "dismissed",
    nudgeMsg?: string
  ): Promise<void> => {
    setResolvingProposalId(rec.id);
    try {
      await proposalsCol.update(
        rec.id,
        { ...rec.data, status: resolution, resolved_at: new Date().toISOString() },
        { ifUpdatedAt: rec.updated_at }
      );
      if (resolution === "accepted" && nudgeMsg && nudgeMsg.trim()) {
        await wb.nudgeWorkbenchSession(rec.data.session_id, nudgeMsg.trim());
        setProposalNudges((prev) => ({ ...prev, [rec.id]: "" }));
        notify.success("Proposal accepted and nudge sent.");
      } else {
        notify.success(resolution === "accepted" ? "Proposal accepted." : "Proposal dismissed.");
      }
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not update proposal.");
    } finally {
      setResolvingProposalId(null);
    }
  };

  const needsYouTotal =
    wb.openInbox.length + openProposals.length + wb.attentionSessions.length + oaCards.length;
  const sessionsTotal = wb.sessions.length + oaThreads.length;
  const supWorking =
    wb.supervisorThread?.status === "working" || wb.supervisorThread?.status === "waiting";

  return (
    <div
      style={{
        display: "flex",
        flex: 1,
        minHeight: 0,
        flexDirection: "column",
        background: "var(--surface-page)",
        color: "var(--fg-body)",
        overflow: "hidden"
      }}
    >
      {/* Header matching Manager chrome */}
      <header
        className="app-drag"
        style={{
          display: "flex",
          minHeight: 52,
          flexShrink: 0,
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          borderBottom: "1px solid var(--border)",
          padding: "8px 14px 8px 20px"
        }}
      >
        <div style={{ display: "flex", minWidth: 0, alignItems: "center", gap: 10 }}>
          <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-[6px] bg-surface-hover text-fg-secondary">
            <ShieldCheck className="size-4" strokeWidth={1.75} />
          </span>
          <h1 style={{ margin: 0, flexShrink: 0, fontSize: 15, fontWeight: 600, color: "var(--fg-primary)" }}>
            Supervisor
          </h1>
          <RoleBadge />
          <span className="min-w-0 truncate text-[12.5px] text-fg-tertiary">
            Fleet oversight across every bench and project{oaConnected ? " · OpenAGI connected" : ""}
          </span>
        </div>

        <div className="no-drag" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <SegmentedTabs
            variant="switcher"
            size={28}
            ariaLabel="Supervisor mode"
            value={mode}
            onChange={(v) => {
              if (!modeSaving) void handleSetMode(v as SupervisorMode);
            }}
            items={MODES.map((m) => ({ value: m.id, label: m.label }))}
          />

          <Button
            variant="outline"
            size="sm"
            disabled={scanning}
            onClick={() => void handleScan()}
          >
            {scanning ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
            <span>Scan</span>
          </Button>

          {wb.canInterrupt && supWorking && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void wb.interruptSupervisor()}
            >
              <Square className="size-3 fill-current" />
              <span>Stop</span>
            </Button>
          )}

          <Button variant="outline" size="sm" onClick={() => setConfigOpen(true)}>
            <Link2 className="size-3.5" />
            <span>OpenAGI</span>
            {connection.enabled && (
              <span
                className="size-1.5 rounded-full"
                style={{
                  background: oaConnected ? "var(--primary)" : "var(--fg-warning)"
                }}
              />
            )}
          </Button>
        </div>
      </header>

      {/* Navigation tabs */}
      <div
        style={{
          display: "flex",
          flexShrink: 0,
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          borderBottom: "1px solid var(--border)",
          padding: "6px 20px"
        }}
      >
        <SegmentedTabs
          variant="pill"
          ariaLabel="Supervisor sections"
          value={tab}
          onChange={(v) => setTab(v as TabKey)}
          items={[
            {
              value: "chat",
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <MessageSquare className="size-3.5" />
                  <span>Chat</span>
                  {oaConnected && tasks.length > 0 && <Count>{tasks.length}</Count>}
                </span>
              )
            },
            {
              value: "needs-you",
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <AlertCircle className="size-3.5" />
                  <span>Needs you</span>
                  {needsYouTotal > 0 && <CountChip>{needsYouTotal}</CountChip>}
                </span>
              )
            },
            {
              value: "threads",
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <FolderGit2 className="size-3.5" />
                  <span>Sessions</span>
                  {sessionsTotal > 0 && <Count>{sessionsTotal}</Count>}
                </span>
              )
            }
          ]}
        />
        {connection.enabled && !oaConnected && (
          <button
            type="button"
            onClick={() => setConfigOpen(true)}
            className="text-[11.5px] text-fg-tertiary hover:text-fg-secondary"
          >
            OpenAGI offline (optional){sseLive ? "" : ""}
          </button>
        )}
      </div>

      {/* Main body */}
      {tab === "chat" ? (
        <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
          {/* Primary: Unified Manager + Supervisor chat */}
          <div style={{ display: "flex", flex: 1, minWidth: 0, minHeight: 0, flexDirection: "column" }}>
            {wb.supervisorThread ? (
              <SessionChat
                key={wb.supervisorThread.id}
                thread={wb.supervisorThread}
                speaker={{ name: "Supervisor", kind: "manager" }}
                busy="Supervisor is looking…"
                className="mx-auto w-full max-w-[760px] px-6"
              />
            ) : (
              <div className="min-h-0 flex-1 overflow-y-auto">
                <p className="mx-auto max-w-[760px] px-6 py-8 text-[13px] text-fg-tertiary">
                  Supervisor watches every bench and project on your local CLI runner (mode:{" "}
                  <strong className="font-medium text-fg-secondary">{modeLabel(mode)}</strong>). Ask
                  anything across projects, unblock stuck sessions, or click Scan above.
                </p>
              </div>
            )}

            <div className="mx-auto w-full max-w-[760px] shrink-0 px-6 pb-5">
              <div className="mb-2 flex flex-wrap gap-1.5">
                {CHAT_SUGGESTIONS.map((q) => (
                  <Chip
                    key={q}
                    className="h-6 rounded-full px-2.5 [font-size:12px]! text-fg-secondary"
                    onClick={() => void wb.sendSupervisorMessage(q, mode)}
                  >
                    {q}
                  </Chip>
                ))}
              </div>
              <AgentReadinessBanner />
              {wb.supervisorThread ? (
                <SessionComposer
                  key={wb.supervisorThread.id}
                  sessionId={wb.supervisorThread.id}
                  agentName="Supervisor"
                  onSend={async (text) => {
                    await wb.sendSupervisorMessage(text, mode);
                  }}
                />
              ) : (
                <SessionComposer
                  key="new-supervisor"
                  agentName="Supervisor"
                  onSend={async (text) => {
                    await wb.sendSupervisorMessage(text, mode);
                  }}
                />
              )}
            </div>
          </div>

          {/* Optional OpenAGI daemon chat + tasks sidebar when connected */}
          {oaConnected && (
            <aside
              style={{
                display: "flex",
                width: 340,
                flexShrink: 0,
                flexDirection: "column",
                borderLeft: "1px solid var(--border)",
                background: "var(--card)"
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  borderBottom: "1px solid var(--border)",
                  padding: "10px 16px"
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, fontWeight: 600, color: "var(--fg-primary)" }}>
                  <Bot style={{ width: 16, height: 16 }} />
                  <span>OpenAGI Fleet</span>
                </div>
                <Tag>Connected</Tag>
              </div>

              <div style={{ minHeight: 0, flex: 1, overflowY: "auto", padding: 12, display: "flex", flexDirection: "column", gap: 12 }}>
                {/* Daemon Chat */}
                <section style={{ display: "flex", flexDirection: "column", gap: 8, borderRadius: 8, border: "1px solid var(--border)", background: "var(--surface-page)", padding: 12 }}>
                  <div style={{ fontSize: 12, fontWeight: 500, color: "var(--fg-secondary)" }}>OpenAGI Daemon Chat</div>
                  <div style={{ maxHeight: 220, overflowY: "auto", display: "flex", flexDirection: "column", gap: 8 }}>
                    {chatMessages.length === 0 ? (
                      <div style={{ fontSize: 12, color: "var(--fg-tertiary)" }}>
                        No recent daemon messages.
                      </div>
                    ) : (
                      chatMessages.map((msg, idx) => (
                        <div
                          key={msg.id || idx}
                          style={{
                            borderRadius: 6,
                            border: "1px solid var(--border)",
                            background: "var(--card)",
                            padding: 8,
                            fontSize: 12
                          }}
                        >
                          <div style={{ marginBottom: 2, fontSize: 10, textTransform: "uppercase", color: "var(--fg-tertiary)" }}>
                            {msg.role}
                          </div>
                          <Markdown markdown={msg.text} />
                        </div>
                      ))
                    )}
                    <div ref={chatEndRef} />
                  </div>
                  <div style={{ display: "flex", alignItems: "flex-end", gap: 6 }}>
                    <Textarea
                      rows={2}
                      value={chatInput}
                      onChange={(e) => setChatInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                          e.preventDefault();
                          void handleSendOpenAGIChat();
                        }
                      }}
                      placeholder="Message OpenAGI daemon…"
                      className="min-h-[44px] text-[12px]"
                    />
                    <Button
                      size="icon-sm"
                      disabled={chatSending || !chatInput.trim()}
                      onClick={() => void handleSendOpenAGIChat()}
                    >
                      {chatSending ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
                    </Button>
                  </div>
                </section>

                {/* OpenAGI Tasks */}
                <section className="flex flex-col gap-2 rounded-lg border border-subtle bg-card p-3">
                  <div className="flex items-center gap-1.5 text-[12px] font-medium text-fg-secondary">
                    <ListTodo className="size-3.5" />
                    <span>OpenAGI Tasks</span>
                    <Count>{tasks.length}</Count>
                  </div>
                  <div className="flex gap-1.5">
                    <Input
                      value={newTaskTitle}
                      onChange={(e) => setNewTaskTitle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleCreateTask();
                        }
                      }}
                      placeholder="Add a task…"
                      className="h-8 text-[12px]"
                    />
                    <Button
                      size="icon-sm"
                      variant="outline"
                      disabled={taskBusy || !newTaskTitle.trim()}
                      onClick={() => void handleCreateTask()}
                    >
                      <Plus className="size-3.5" />
                    </Button>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    {tasks.map((t) => (
                      <div
                        key={t.id}
                        className="flex items-center justify-between gap-2 rounded-md border border-subtle bg-page px-2.5 py-1.5 text-[12px]"
                      >
                        <span className="min-w-0 flex-1 truncate text-fg-primary">{t.title}</span>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          disabled={taskBusy}
                          title="Mark complete"
                          onClick={() => void handleCompleteTask(t.id)}
                        >
                          <Check className="size-3.5" />
                        </Button>
                      </div>
                    ))}
                  </div>
                </section>
              </div>
            </aside>
          )}
        </div>
      ) : tab === "needs-you" ? (
        <div style={{ minHeight: 0, flex: 1, overflowY: "auto", padding: 20 }}>
          <div style={{ maxWidth: 820, margin: "0 auto", display: "flex", flexDirection: "column", gap: 14 }}>
            {wb.loading && needsYouTotal === 0 ? (
              <div className="flex items-center gap-2 py-8 text-[13px] text-fg-tertiary">
                <Loader2 className="size-4 animate-spin" />
                <span>Checking benches and sessions…</span>
              </div>
            ) : needsYouTotal === 0 ? (
              <EmptyState title="All clear — nothing waiting on you">
                Your sessions are moving cleanly. Click <strong>Scan</strong> to run a fresh check on
                your local CLI, or inspect all activity under <strong>Sessions</strong>.
              </EmptyState>
            ) : (
              <>
                {/* Proactive Supervisor proposals from V8 fleet watcher */}
                {openProposals.map((rec) => {
                  const busy = resolvingProposalId === rec.id;
                  const nudgeVal = proposalNudges[rec.id] ?? "";
                  return (
                    <article
                      key={`wb-proposal:${rec.id}`}
                      className="flex flex-col gap-2.5 rounded-lg border border-subtle bg-card p-4"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                            <Tag accent>{rec.data.kind}</Tag>
                            <Tag>Supervisor proposal</Tag>
                            <span className="text-[11px] text-fg-tertiary">
                              {timeAgo(rec.data.created_at)}
                            </span>
                          </div>
                          <h2 className="text-[14px] font-semibold text-fg-primary">
                            {rec.data.title}
                          </h2>
                          <p className="mt-1 text-[12.5px] text-fg-secondary">{rec.data.summary}</p>
                          {rec.data.suggested_action && (
                            <p className="mt-1 text-[12px] text-fg-tertiary">
                              Suggested: {rec.data.suggested_action}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <Input
                          value={nudgeVal}
                          onChange={(e) =>
                            setProposalNudges((prev) => ({ ...prev, [rec.id]: e.target.value }))
                          }
                          placeholder="Optional nudge to send on accept…"
                          className="min-w-[200px] flex-1"
                        />
                        <Button
                          size="sm"
                          disabled={busy}
                          onClick={() =>
                            void handleResolveProposal(
                              rec,
                              "accepted",
                              nudgeVal.trim() || rec.data.suggested_action
                            )
                          }
                        >
                          {busy ? <Loader2 className="size-3.5 animate-spin" /> : "Accept & nudge"}
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void handleResolveProposal(rec, "dismissed")}
                        >
                          Dismiss
                        </Button>
                      </div>
                    </article>
                  );
                })}

                {/* Workbench open inbox decisions / approvals / reviews */}
                {wb.openInbox.map((row) => {
                  const rawOpts = Array.isArray(row.body?.options)
                    ? (row.body.options as { label?: string; recommended?: boolean }[])
                    : [];
                  const busy = resolvingInboxId === row.id;
                  return (
                    <article
                      key={`wb-inbox:${row.id}`}
                      className="flex flex-col gap-2.5 rounded-lg border border-subtle bg-card p-4"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                            <Tag accent>{row.kind}</Tag>
                            {row.benchName && <Tag>{row.benchName}</Tag>}
                            {row.itemRef && <Tag>{row.itemRef}</Tag>}
                            <span className="text-[11px] text-fg-tertiary">
                              {timeAgo(row.created_at)}
                            </span>
                          </div>
                          <h2 className="text-[14px] font-semibold text-fg-primary">{row.title}</h2>
                          {row.itemTitle && (
                            <div className="mt-0.5 text-[12px] text-fg-secondary">{row.itemTitle}</div>
                          )}
                        </div>
                        {row.workbenchPath && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => go(row.workbenchPath!)}
                          >
                            <span>Open in project</span>
                            <ArrowUpRight className="size-3.5" />
                          </Button>
                        )}
                      </div>

                      <div className="flex flex-wrap gap-2">
                        {rawOpts.length > 0 ? (
                          rawOpts.map((opt, idx) => {
                            const label = String(opt.label ?? "").trim();
                            if (!label) return null;
                            return (
                              <Button
                                key={`${row.id}-${idx}`}
                                size="sm"
                                variant={opt.recommended || idx === 0 ? "default" : "outline"}
                                disabled={busy}
                                onClick={() => void handleResolveInbox(row, label)}
                              >
                                {busy ? <Loader2 className="size-3.5 animate-spin" /> : label}
                              </Button>
                            );
                          })
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() => void handleResolveInbox(row, null)}
                          >
                            {busy ? <Loader2 className="size-3.5 animate-spin" /> : "Mark resolved"}
                          </Button>
                        )}
                      </div>
                    </article>
                  );
                })}

                {/* Workbench waiting / errored sessions */}
                {wb.attentionSessions.map((s) => {
                  const busy = actingCardId === s.id;
                  return (
                    <article
                      key={`wb-sess:${s.id}`}
                      className="flex flex-col gap-2.5 rounded-lg border border-subtle bg-card p-4"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                            <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-fg-secondary">
                              <StatusSquare status={wbStatusOf(s.status)} />
                              <span>{s.status}</span>
                            </span>
                            {s.benchName && <Tag>{s.benchName}</Tag>}
                            {s.itemRef && <Tag>{s.itemRef}</Tag>}
                            <span className="text-[11px] text-fg-tertiary">
                              {timeAgo(s.updated_at)}
                            </span>
                          </div>
                          <h2 className="text-[14px] font-semibold text-fg-primary">
                            {s.title || s.agent_role}
                          </h2>
                          {s.status_note && (
                            <p className="mt-1 text-[12.5px] text-fg-secondary">{s.status_note}</p>
                          )}
                        </div>
                        {s.workbenchPath && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => go(s.workbenchPath!)}
                          >
                            <span>Open session</span>
                            <ArrowUpRight className="size-3.5" />
                          </Button>
                        )}
                      </div>

                      <div className="flex gap-2">
                        <Input
                          value={sessionNudges[s.id] || ""}
                          onChange={(e) =>
                            setSessionNudges((prev) => ({ ...prev, [s.id]: e.target.value }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.shiftKey) {
                              e.preventDefault();
                              void handleAttentionNudge(s);
                            }
                          }}
                          placeholder="Send guidance or nudge to this session…"
                        />
                        <Button
                          size="sm"
                          disabled={busy || !(sessionNudges[s.id] || "").trim()}
                          onClick={() => void handleAttentionNudge(s)}
                        >
                          {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
                          <span>Nudge</span>
                        </Button>
                      </div>
                    </article>
                  );
                })}

                {/* Optional OpenAGI fleet cards */}
                {oaCards.map((card) => {
                  const options = normalizeOptions(card);
                  const busy = actingCardId === card.id;
                  return (
                    <article
                      key={`oa:${card.id}`}
                      className="flex flex-col gap-2.5 rounded-lg border border-subtle bg-card p-4"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="mb-1.5 flex flex-wrap gap-1.5">
                            <Tag>OpenAGI</Tag>
                            {card.kind && <Tag>{card.kind}</Tag>}
                            {card.project && <Tag>{card.project}</Tag>}
                            {card.branch && <Tag>{card.branch}</Tag>}
                            {card.prRef && (
                              <Tag>
                                <GitPullRequest className="mr-1 inline size-3" />
                                {card.prRef}
                              </Tag>
                            )}
                            {card.ciState && <Tag>CI: {card.ciState}</Tag>}
                          </div>
                          <h2 className="text-[14px] font-semibold text-fg-primary">
                            {card.headline || card.title || card.id}
                          </h2>
                        </div>

                        {card.openChat?.workbenchPath && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => go(card.openChat!.workbenchPath!)}
                          >
                            <span>Open in Workbench</span>
                            <ArrowUpRight className="size-3.5" />
                          </Button>
                        )}
                      </div>

                      {card.summary && (
                        <div className="text-[13px]">
                          <Markdown markdown={card.summary} />
                        </div>
                      )}

                      {options.length > 0 && (
                        <div className="flex flex-wrap gap-2">
                          {options.map((opt, idx) => (
                            <Button
                              key={`${card.id}-opt-${idx}`}
                              size="sm"
                              variant={
                                opt.destructive
                                  ? "destructive"
                                  : opt.primary || idx === 0
                                    ? "default"
                                    : "outline"
                              }
                              disabled={busy}
                              onClick={() => handleOptionClick(card, opt)}
                            >
                              {busy ? <Loader2 className="size-3.5 animate-spin" /> : opt.label}
                            </Button>
                          ))}
                        </div>
                      )}

                      <div className="flex gap-2">
                        <Input
                          value={cardReplies[card.id] || ""}
                          onChange={(e) =>
                            setCardReplies((prev) => ({ ...prev, [card.id]: e.target.value }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.shiftKey) {
                              e.preventDefault();
                              void handleCardReply(card);
                            }
                          }}
                          placeholder="Reply directly with guidance…"
                        />
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy || !(cardReplies[card.id] || "").trim()}
                          onClick={() => void handleCardReply(card)}
                        >
                          <Send className="size-3.5" />
                        </Button>
                      </div>
                    </article>
                  );
                })}
              </>
            )}
          </div>
        </div>
      ) : (
        /* Sessions tab: Workbench sessions + optional OpenAGI fleet threads */
        <div style={{ minHeight: 0, flex: 1, overflow: "hidden", padding: 20 }}>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "minmax(250px, 330px) minmax(0, 1fr)",
              gap: 16,
              height: "100%"
            }}
          >
            {/* Session list */}
            <div
              style={{
                display: "flex",
                minHeight: 0,
                flexDirection: "column",
                overflow: "hidden",
                borderRadius: 10,
                border: "1px solid var(--border)",
                background: "var(--card)"
              }}
            >
              <div style={{ borderBottom: "1px solid var(--border)", padding: 10 }}>
                <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                  <Search style={{ pointerEvents: "none", position: "absolute", left: 10, width: 14, height: 14, color: "var(--fg-tertiary)" }} />
                  <Input
                    value={threadFilter}
                    onChange={(e) => setThreadFilter(e.target.value)}
                    placeholder="Filter sessions…"
                    style={{ paddingLeft: 30 }}
                  />
                </div>
              </div>
              <div style={{ minHeight: 0, flex: 1, overflowY: "auto" }}>
                {filteredWbSessions.length === 0 && filteredOaThreads.length === 0 ? (
                  <div className="p-4 text-[13px] text-fg-tertiary">No matching sessions.</div>
                ) : (
                  <>
                    {filteredWbSessions.map((s) => {
                      const active =
                        resolvedSelection?.source === "workbench" &&
                        resolvedSelection.session.id === s.id;
                      return (
                        <button
                          key={`wb:${s.id}`}
                          type="button"
                          onClick={() => setSelectedRef({ source: "workbench", id: s.id })}
                          className={`flex w-full flex-col gap-1 border-b border-subtle px-3 py-2.5 text-left hover:bg-row-hover ${
                            active ? "bg-surface-hover" : ""
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg-primary">
                              {s.title || s.agent_role}
                            </span>
                            <span className="shrink-0 text-[11px] text-fg-tertiary">
                              {timeAgo(s.updated_at)}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="inline-flex items-center gap-1 text-[11px] text-fg-secondary">
                              <StatusSquare status={wbStatusOf(s.status)} />
                              <span>{s.status}</span>
                            </span>
                            {s.itemRef && <Tag>{s.itemRef}</Tag>}
                            {s.benchName && <Tag>{s.benchName}</Tag>}
                          </div>
                          {s.status_note && (
                            <div className="truncate text-[12px] text-fg-tertiary">
                              {s.status_note}
                            </div>
                          )}
                        </button>
                      );
                    })}

                    {filteredOaThreads.map((t) => {
                      const active =
                        resolvedSelection?.source === "openagi" &&
                        resolvedSelection.thread.key === t.key;
                      return (
                        <button
                          key={`oa:${t.key}`}
                          type="button"
                          onClick={() => setSelectedRef({ source: "openagi", key: t.key })}
                          className={`flex w-full flex-col gap-1 border-b border-subtle px-3 py-2.5 text-left hover:bg-row-hover ${
                            active ? "bg-surface-hover" : ""
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg-primary">
                              {t.title || t.project || t.key}
                            </span>
                            {t.lastActivityAt && (
                              <span className="shrink-0 text-[11px] text-fg-tertiary">
                                {timeAgo(t.lastActivityAt)}
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap gap-1">
                            <Tag>OpenAGI</Tag>
                            {t.kind && <Tag>{t.kind}</Tag>}
                            {(t.agentStatus || t.state) && <Tag>{t.agentStatus || t.state}</Tag>}
                          </div>
                          {t.lastAgentText && (
                            <div className="truncate text-[12px] text-fg-tertiary">
                              {t.lastAgentText}
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </>
                )}
              </div>
            </div>

            {/* Session detail + nudge */}
            <div
              style={{
                display: "flex",
                minHeight: 0,
                flexDirection: "column",
                overflow: "hidden",
                borderRadius: 10,
                border: "1px solid var(--border)",
                background: "var(--card)"
              }}
            >
              {!resolvedSelection ? (
                <div className="p-6">
                  <EmptyState title="Select a session">
                    Pick a session on the left to read its recent history or send a nudge.
                  </EmptyState>
                </div>
              ) : resolvedSelection.source === "workbench" ? (
                <>
                  <div className="flex items-center justify-between gap-3 border-b border-subtle px-4 py-3">
                    <div className="min-w-0">
                      <div className="truncate text-[14px] font-semibold text-fg-primary">
                        {resolvedSelection.session.title || resolvedSelection.session.agent_role}
                      </div>
                      <div className="truncate text-[12px] text-fg-tertiary">
                        {[
                          resolvedSelection.session.itemRef,
                          resolvedSelection.session.itemTitle,
                          resolvedSelection.session.benchName
                        ]
                          .filter(Boolean)
                          .join(" · ") || resolvedSelection.session.agent_role}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {resolvedSelection.session.workbenchPath && (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => go(resolvedSelection.session.workbenchPath!)}
                        >
                          <span>Open session</span>
                          <ArrowUpRight className="size-3.5" />
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        size="icon-sm"
                        onClick={() => void loadSelectedTranscript()}
                      >
                        <RefreshCw className="size-3.5" />
                      </Button>
                    </div>
                  </div>

                  <div className="min-h-0 flex-1 overflow-y-auto p-4 flex flex-col gap-2.5">
                    {transcriptLoading ? (
                      <div className="text-[13px] text-fg-tertiary">Loading session history…</div>
                    ) : wbTranscript.length === 0 ? (
                      <div className="text-[13px] text-fg-tertiary">
                        No messages in this session yet.
                      </div>
                    ) : (
                      wbTranscript.map((m) => (
                        <div
                          key={m.id}
                          className={`rounded-lg border border-subtle p-3 text-[13px] ${
                            m.author_type === "user" ? "bg-surface-hover" : "bg-page"
                          }`}
                        >
                          <div className="mb-1 text-[11px] font-medium uppercase text-fg-tertiary">
                            {m.author_type} · {timeAgo(m.created_at)}
                          </div>
                          <Markdown markdown={formatWorkbenchMessage(m)} />
                        </div>
                      ))
                    )}
                  </div>

                  <div className="flex gap-2 border-t border-subtle p-3">
                    <Input
                      value={nudgeText}
                      onChange={(e) => setNudgeText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          void handleSendNudge();
                        }
                      }}
                      placeholder="Send a nudge or follow-up to this session…"
                    />
                    <Button
                      size="sm"
                      disabled={nudging || !nudgeText.trim()}
                      onClick={() => void handleSendNudge()}
                    >
                      {nudging ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
                      <span>Send</span>
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-3 border-b border-subtle px-4 py-3">
                    <div className="min-w-0">
                      <div className="truncate text-[14px] font-semibold text-fg-primary">
                        {resolvedSelection.thread.title ||
                          resolvedSelection.thread.project ||
                          resolvedSelection.thread.key}
                      </div>
                      <div className="truncate text-[12px] text-fg-tertiary">
                        {[
                          resolvedSelection.thread.repo,
                          resolvedSelection.thread.branch,
                          resolvedSelection.thread.workspace
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {resolvedSelection.thread.openChat?.workbenchPath && (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => go(resolvedSelection.thread.openChat!.workbenchPath!)}
                        >
                          <span>Open in Workbench</span>
                          <ArrowUpRight className="size-3.5" />
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        size="icon-sm"
                        onClick={() => void loadSelectedTranscript()}
                      >
                        <RefreshCw className="size-3.5" />
                      </Button>
                    </div>
                  </div>

                  <div className="min-h-0 flex-1 overflow-y-auto p-4 flex flex-col gap-2.5">
                    {transcriptLoading ? (
                      <div className="text-[13px] text-fg-tertiary">Loading transcript…</div>
                    ) : oaTranscript.length === 0 ? (
                      <div className="text-[13px] text-fg-tertiary">
                        No transcript messages available for this thread.
                      </div>
                    ) : (
                      oaTranscript.map((m, idx) => {
                        const text = formatMessageText(m);
                        if (!text) return null;
                        return (
                          <div
                            key={idx}
                            className={`rounded-lg border border-subtle p-3 text-[13px] ${
                              m.role === "user" ? "bg-surface-hover" : "bg-page"
                            }`}
                          >
                            <div className="mb-1 text-[11px] font-medium uppercase text-fg-tertiary">
                              {m.role || "agent"}
                            </div>
                            <Markdown markdown={text} />
                          </div>
                        );
                      })
                    )}
                  </div>

                  <div className="flex gap-2 border-t border-subtle p-3">
                    <Input
                      value={nudgeText}
                      onChange={(e) => setNudgeText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                          e.preventDefault();
                          void handleSendNudge();
                        }
                      }}
                      placeholder="Send a nudge or instruction to this thread…"
                    />
                    <Button
                      size="sm"
                      disabled={nudging || !nudgeText.trim()}
                      onClick={() => void handleSendNudge()}
                    >
                      {nudging ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
                      <span>Send</span>
                    </Button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Confirmation dialog for risky / merge / destructive OpenAGI card actions */}
      <Dialog
        open={Boolean(pendingConfirm)}
        onOpenChange={(open) => {
          if (!open) setPendingConfirm(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Confirm Supervisor action</DialogTitle>
            <DialogDescription>
              {pendingConfirm
                ? `Run "${pendingConfirm.option.label}" on "${pendingConfirm.card.headline || pendingConfirm.card.title || pendingConfirm.card.id}"?`
                : ""}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPendingConfirm(null)}>
              Cancel
            </Button>
            <Button
              variant={pendingConfirm?.option.destructive ? "destructive" : "default"}
              onClick={() => {
                if (!pendingConfirm) return;
                const { card, option } = pendingConfirm;
                setPendingConfirm(null);
                void executeCardOption(card, option, true);
              }}
            >
              <CheckCircle2 className="mr-1.5 size-3.5" />
              <span>Confirm</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Optional OpenAGI Fleet Sync modal */}
      <Dialog open={configOpen} onOpenChange={setConfigOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Optional OpenAGI Fleet Sync</DialogTitle>
            <DialogDescription>
              Supervisor works out of the box on your Workbench local CLI runner. Connect an OpenAGI
              daemon here only if you want external Paseo/Claude/Codex/iMessage fleet sync too.
            </DialogDescription>
          </DialogHeader>
          <ConnectionForm
            onSaved={() => {
              setConfigOpen(false);
              void refreshOpenAGIState();
              void refreshOpenAGIChatAndTasks();
            }}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Live subtitle rendered under the Supervisor row in Home's sidebar & mobile Agents list. */
export function SupervisorRowLine(): React.JSX.Element {
  const me = useMe();
  const { data: threads } = useManagerThreads(me);
  const modeKv = useKv<SupervisorMode>("supervisor-mode");
  const supThread = threads?.find((t) => t.agent_role === "supervisor");
  if (supThread?.status === "working") return <>Looking…</>;
  if (supThread?.status === "waiting") return <>Waiting on you</>;
  const mode: SupervisorMode =
    modeKv.value === "observe" || modeKv.value === "auto" || modeKv.value === "propose"
      ? modeKv.value
      : "propose";
  return <>{`${modeLabel(mode)} · Fleet triage & oversight`}</>;
}

/** Live open-proposal badge rendered on the Supervisor Home row when proposals wait triage. */
export function SupervisorRowBadge(): React.JSX.Element | null {
  const proposalsCol = useCollection<ProposalData>("proposals", { benchId: null, limit: 50 });
  const openCount = useMemo(
    () => proposalsCol.records.filter((r) => r.data.status === "open").length,
    [proposalsCol.records]
  );
  if (openCount === 0) return null;
  return <CountChip>{openCount}</CountChip>;
}
