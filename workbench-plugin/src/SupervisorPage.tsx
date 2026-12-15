import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Bot,
  Check,
  CheckCircle2,
  FolderGit2,
  GitPullRequest,
  ListTodo,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  Search,
  Send,
  Settings,
  ShieldCheck
} from "lucide-react";
import { notify, timeAgo, useGo } from "@workbench/plugin";
import {
  Button,
  Count,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
  Markdown,
  Tag,
  Textarea
} from "@workbench/plugin/ui";
import { OpenAGIClient } from "./client";
import { ConnectionForm, useOpenAGIConnection } from "./connection";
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

const MODES: { id: SupervisorMode; label: string }[] = [
  { id: "observe", label: "Observe" },
  { id: "propose", label: "Propose" },
  { id: "auto", label: "Auto" }
];

function normalizeOptions(card: SupervisorCard): SupervisorOption[] {
  if (!Array.isArray(card.options) || card.options.length === 0) return [];
  return card.options.map((opt) => (typeof opt === "string" ? { label: opt, answer: opt } : opt));
}

function formatMessageText(m: ThreadTranscriptMessage): string {
  if (typeof m.text === "string" && m.text.trim()) return m.text;
  if (typeof m.content === "string" && m.content.trim()) return m.content;
  return "";
}

export function SupervisorPage(): React.JSX.Element {
  const go = useGo();
  const { connection } = useOpenAGIConnection();
  const [tab, setTab] = useState<TabKey>("needs-you");
  const [state, setState] = useState<SupervisorState | null>(null);
  const [loading, setLoading] = useState(true);
  const [sseLive, setSseLive] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [modeSaving, setModeSaving] = useState(false);
  const [actingCardId, setActingCardId] = useState<string | null>(null);
  const [cardReplies, setCardReplies] = useState<Record<string, string>>({});
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [configOpen, setConfigOpen] = useState(false);

  // Threads state
  const [threadFilter, setThreadFilter] = useState("");
  const [selectedThreadKey, setSelectedThreadKey] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<ThreadTranscriptMessage[]>([]);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [nudgeText, setNudgeText] = useState("");
  const [nudging, setNudging] = useState(false);

  // Chat & Tasks state
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [chatSending, setChatSending] = useState(false);
  const [tasks, setTasks] = useState<SupervisorTask[]>([]);
  const [newTaskTitle, setNewTaskTitle] = useState("");
  const [taskBusy, setTaskBusy] = useState(false);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const client = useMemo(() => {
    try {
      return new OpenAGIClient(connection);
    } catch {
      return null;
    }
  }, [connection.url, connection.token]);

  const refreshState = useCallback(async (): Promise<void> => {
    if (!client) {
      setState({
        connected: false,
        error: "Invalid OpenAGI URL. Click Connection to configure.",
        mode: "observe",
        needsYouCount: 0,
        cards: [],
        threads: [],
        workbench: null,
        scannedAt: null
      });
      setLoading(false);
      return;
    }
    try {
      const next = await client.getState();
      setState(next);
    } catch (err) {
      setState({
        connected: false,
        error: err instanceof Error ? err.message : String(err),
        mode: "observe",
        needsYouCount: 0,
        cards: [],
        threads: [],
        workbench: null,
        scannedAt: null
      });
    } finally {
      setLoading(false);
    }
  }, [client]);

  const refreshChatAndTasks = useCallback(async (): Promise<void> => {
    if (!client) return;
    try {
      const [history, taskList] = await Promise.all([
        client.getChatHistory(60).catch(() => ({ messages: [], active: [] })),
        client.listTasks("user").catch(() => [])
      ]);
      setChatMessages(history.messages);
      setTasks(taskList);
    } catch {
      // Handled by main status indicator
    }
  }, [client]);

  useEffect(() => {
    setLoading(true);
    void refreshState();
    void refreshChatAndTasks();
  }, [refreshState, refreshChatAndTasks]);

  // Live SSE + fallback poll
  useEffect(() => {
    if (!client) return;
    const stopSse = client.subscribeEvents(
      (eventName) => {
        void refreshState();
        if (eventName === "conversation.updated" || eventName === "tasks") {
          void refreshChatAndTasks();
        }
      },
      (live) => setSseLive(live)
    );
    const interval = window.setInterval(() => {
      void refreshState();
      if (tab === "chat") void refreshChatAndTasks();
    }, connection.pollIntervalSec * 1000);
    return () => {
      stopSse();
      window.clearInterval(interval);
    };
  }, [client, connection.pollIntervalSec, refreshState, refreshChatAndTasks, tab]);

  // Selected thread transcript
  const filteredThreads = useMemo(() => {
    const all = state?.threads ?? [];
    const q = threadFilter.trim().toLowerCase();
    if (!q) return all;
    return all.filter((t) =>
      [t.title, t.project, t.repo, t.branch, t.workspace, t.kind, t.lastAgentText]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(q)
    );
  }, [state?.threads, threadFilter]);

  const selectedThread: FleetThread | null = useMemo(() => {
    if (!selectedThreadKey) return filteredThreads[0] ?? null;
    return filteredThreads.find((t) => t.key === selectedThreadKey) ?? filteredThreads[0] ?? null;
  }, [filteredThreads, selectedThreadKey]);

  const loadTranscript = useCallback(
    async (key: string): Promise<void> => {
      if (!client) return;
      setTranscriptLoading(true);
      try {
        const msgs = await client.readThread(key, 40);
        setTranscript(msgs);
      } catch (err) {
        notify.error(err instanceof Error ? err.message : "Could not load transcript.");
      } finally {
        setTranscriptLoading(false);
      }
    },
    [client]
  );

  useEffect(() => {
    if (tab === "threads" && selectedThread?.key) {
      void loadTranscript(selectedThread.key);
    }
  }, [tab, selectedThread?.key, loadTranscript]);

  useEffect(() => {
    if (tab === "chat") {
      chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [tab, chatMessages.length]);

  const handleScan = async (): Promise<void> => {
    if (!client) return;
    setScanning(true);
    try {
      await client.scan();
      await refreshState();
      notify.success("Fleet scan completed.");
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Scan failed.");
    } finally {
      setScanning(false);
    }
  };

  const handleSetMode = async (mode: SupervisorMode): Promise<void> => {
    if (!client || state?.mode === mode) return;
    setModeSaving(true);
    try {
      await client.setMode(mode);
      await refreshState();
      notify.success(`Supervisor mode set to ${mode}.`);
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not switch mode.");
    } finally {
      setModeSaving(false);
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
      await refreshState();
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
      notify.success("Reply sent to Supervisor.");
      await refreshState();
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not send reply.");
    } finally {
      setActingCardId(null);
    }
  };

  const handleSendNudge = async (): Promise<void> => {
    const msg = nudgeText.trim();
    if (!client || !selectedThread || !msg) return;
    setNudging(true);
    try {
      await client.sendThread(selectedThread.key, msg);
      setNudgeText("");
      notify.success("Sent message to thread.");
      await loadTranscript(selectedThread.key);
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not send message.");
    } finally {
      setNudging(false);
    }
  };

  const handleSendChat = async (): Promise<void> => {
    const text = chatInput.trim();
    if (!client || !text) return;
    setChatSending(true);
    setChatInput("");
    setChatMessages((prev) => [...prev, { role: "user", text, at: new Date().toISOString() }]);
    try {
      await client.sendChat(text);
      await refreshChatAndTasks();
      await refreshState();
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not send Supervisor message.");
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
      await refreshChatAndTasks();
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
      await refreshChatAndTasks();
    } catch (err) {
      notify.error(err instanceof Error ? err.message : "Could not complete task.");
    } finally {
      setTaskBusy(false);
    }
  };

  const openCount = state?.needsYouCount ?? 0;
  const threadCount = state?.threads.length ?? 0;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        background: "var(--surface-page)",
        color: "var(--fg-body)",
        overflow: "hidden"
      }}
    >
      {/* Header */}
      <header
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          padding: "14px 20px",
          borderBottom: "1px solid var(--border)"
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <ShieldCheck size={20} style={{ color: "var(--fg-brand)" }} />
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <h1 style={{ margin: 0, fontSize: 16, fontWeight: 600, color: "var(--fg-primary)" }}>
                Supervisor
              </h1>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 11,
                  padding: "2px 8px",
                  borderRadius: 999,
                  border: "1px solid var(--border)",
                  color: state?.connected ? "var(--fg-secondary)" : "var(--fg-destructive)"
                }}
              >
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: "50%",
                    background: state?.connected
                      ? sseLive
                        ? "var(--fg-brand)"
                        : "var(--fg-warning)"
                      : "var(--fg-destructive)"
                  }}
                />
                {state?.connected ? (sseLive ? "Live" : "Connected") : "Offline"}
              </span>
            </div>
            <div style={{ fontSize: 12, color: "var(--fg-tertiary)", marginTop: 2 }}>
              {connection.url}
              {state?.scannedAt ? ` · scanned ${timeAgo(state.scannedAt)}` : ""}
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {/* Mode segmented control */}
          <div
            style={{
              display: "inline-flex",
              padding: 2,
              borderRadius: 8,
              border: "1px solid var(--border)",
              background: "var(--card)"
            }}
          >
            {MODES.map((m) => {
              const active = state?.mode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  disabled={!state?.connected || modeSaving}
                  onClick={() => void handleSetMode(m.id)}
                  style={{
                    border: 0,
                    borderRadius: 6,
                    padding: "4px 10px",
                    fontSize: 12,
                    fontWeight: active ? 600 : 500,
                    cursor: state?.connected ? "pointer" : "default",
                    background: active ? "var(--surface-brand)" : "transparent",
                    color: active ? "var(--fg-on-brand)" : "var(--fg-secondary)"
                  }}
                >
                  {m.label}
                </button>
              );
            })}
          </div>

          <Button
            variant="outline"
            size="sm"
            disabled={!state?.connected || scanning}
            onClick={() => void handleScan()}
          >
            {scanning ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            <span style={{ marginLeft: 6 }}>Scan</span>
          </Button>

          <Button variant="outline" size="sm" onClick={() => setConfigOpen(true)}>
            <Settings size={14} />
            <span style={{ marginLeft: 6 }}>Connection</span>
          </Button>
        </div>
      </header>

      {/* Navigation tabs */}
      <nav
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          padding: "8px 20px",
          borderBottom: "1px solid var(--border)"
        }}
      >
        {(
          [
            { id: "needs-you", label: "Needs You", icon: AlertCircle, count: openCount },
            { id: "threads", label: "Fleet Threads", icon: FolderGit2, count: threadCount },
            { id: "chat", label: "Chat & Tasks", icon: MessageSquare, count: tasks.length }
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                padding: "6px 12px",
                borderRadius: 6,
                border: "1px solid " + (active ? "var(--border)" : "transparent"),
                background: active ? "var(--card)" : "transparent",
                color: active ? "var(--fg-primary)" : "var(--fg-secondary)",
                fontSize: 13,
                fontWeight: active ? 600 : 500,
                cursor: "pointer"
              }}
            >
              <Icon size={14} />
              <span>{item.label}</span>
              {item.count > 0 && <Count>{item.count}</Count>}
            </button>
          );
        })}
      </nav>

      {/* Body */}
      <main style={{ flex: 1, minHeight: 0, overflow: "auto", padding: 20 }}>
        {loading ? (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              height: "100%",
              gap: 8,
              color: "var(--fg-tertiary)",
              fontSize: 13
            }}
          >
            <Loader2 size={16} className="animate-spin" />
            <span>Connecting to OpenAGI…</span>
          </div>
        ) : !state?.connected ? (
          <div style={{ maxWidth: 480, margin: "40px auto" }}>
            <EmptyState title="Not connected to OpenAGI">
              <p style={{ margin: "0 0 12px", fontSize: 13, color: "var(--fg-secondary)" }}>
                {state?.error || "Make sure your OpenAGI daemon is running and configure your Bearer token."}
              </p>
              <div
                style={{
                  textAlign: "left",
                  padding: 16,
                  borderRadius: 10,
                  border: "1px solid var(--border)",
                  background: "var(--card)"
                }}
              >
                <ConnectionForm onSaved={() => void refreshState()} />
              </div>
            </EmptyState>
          </div>
        ) : tab === "needs-you" ? (
          <div style={{ maxWidth: 880, margin: "0 auto", display: "flex", flexDirection: "column", gap: 14 }}>
            {state.cards.length === 0 ? (
              <EmptyState title="All clear — nothing waiting on you">
                Your fleet is running cleanly. Hit <strong>Scan</strong> or switch to{" "}
                <strong>Fleet Threads</strong> to inspect active sessions.
              </EmptyState>
            ) : (
              state.cards.map((card) => {
                const options = normalizeOptions(card);
                const busy = actingCardId === card.id;
                return (
                  <article
                    key={card.id}
                    style={{
                      borderRadius: 10,
                      border: "1px solid var(--border)",
                      background: "var(--card)",
                      padding: 16,
                      display: "flex",
                      flexDirection: "column",
                      gap: 10
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        justifyContent: "space-between",
                        gap: 12
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 6 }}>
                          {card.kind && <Tag>{card.kind}</Tag>}
                          {card.project && <Tag>{card.project}</Tag>}
                          {card.branch && <Tag>{card.branch}</Tag>}
                          {card.prRef && (
                            <Tag>
                              <GitPullRequest size={11} style={{ marginRight: 4, display: "inline" }} />
                              {card.prRef}
                            </Tag>
                          )}
                          {card.ciState && <Tag>CI: {card.ciState}</Tag>}
                          {(card.risky || card.mergeAsk) && (
                            <Tag>
                              <span style={{ color: "var(--fg-warning)" }}>Confirm required</span>
                            </Tag>
                          )}
                        </div>
                        <h2
                          style={{
                            margin: 0,
                            fontSize: 15,
                            fontWeight: 600,
                            color: "var(--fg-primary)"
                          }}
                        >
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
                          <ArrowUpRight size={13} style={{ marginLeft: 4 }} />
                        </Button>
                      )}
                    </div>

                    {card.brief ? (
                      <div
                        style={{
                          display: "grid",
                          gridTemplateColumns: "auto 1fr",
                          gap: "6px 12px",
                          fontSize: 13,
                          padding: 10,
                          borderRadius: 8,
                          background: "var(--surface-page)",
                          border: "1px solid var(--border)"
                        }}
                      >
                        {card.brief.goal && (
                          <>
                            <span style={{ color: "var(--fg-tertiary)", fontWeight: 500 }}>Goal</span>
                            <span>{card.brief.goal}</span>
                          </>
                        )}
                        {card.brief.status && (
                          <>
                            <span style={{ color: "var(--fg-tertiary)", fontWeight: 500 }}>Status</span>
                            <span>{card.brief.status}</span>
                          </>
                        )}
                        {card.brief.decision && (
                          <>
                            <span style={{ color: "var(--fg-tertiary)", fontWeight: 500 }}>Decision</span>
                            <span style={{ color: "var(--fg-primary)", fontWeight: 500 }}>
                              {card.brief.decision}
                            </span>
                          </>
                        )}
                        {(card.brief.recommendation || card.recommendation) && (
                          <>
                            <span style={{ color: "var(--fg-tertiary)", fontWeight: 500 }}>Rec</span>
                            <span style={{ color: "var(--fg-brand)" }}>
                              {card.brief.recommendation || card.recommendation}
                            </span>
                          </>
                        )}
                      </div>
                    ) : card.summary ? (
                      <div style={{ fontSize: 13 }}>
                        <Markdown markdown={card.summary} />
                      </div>
                    ) : null}

                    {/* Action buttons */}
                    {options.length > 0 && (
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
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
                            {busy ? <Loader2 size={13} className="animate-spin" /> : opt.label}
                          </Button>
                        ))}
                      </div>
                    )}

                    {/* Free-form reply */}
                    <div style={{ display: "flex", gap: 8, marginTop: 2 }}>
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
                        placeholder="Or reply directly with guidance…"
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || !(cardReplies[card.id] || "").trim()}
                        onClick={() => void handleCardReply(card)}
                      >
                        <Send size={13} />
                      </Button>
                    </div>
                  </article>
                );
              })
            )}
          </div>
        ) : tab === "threads" ? (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "minmax(260px, 340px) minmax(0, 1fr)",
              gap: 16,
              height: "100%"
            }}
          >
            {/* Thread list */}
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                border: "1px solid var(--border)",
                borderRadius: 10,
                background: "var(--card)",
                overflow: "hidden"
              }}
            >
              <div style={{ padding: 10, borderBottom: "1px solid var(--border)" }}>
                <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                  <Search
                    size={13}
                    style={{ position: "absolute", left: 10, color: "var(--fg-tertiary)" }}
                  />
                  <Input
                    value={threadFilter}
                    onChange={(e) => setThreadFilter(e.target.value)}
                    placeholder="Filter fleet threads…"
                    style={{ paddingLeft: 30 }}
                  />
                </div>
              </div>
              <div style={{ flex: 1, overflow: "auto" }}>
                {filteredThreads.length === 0 ? (
                  <div style={{ padding: 20, fontSize: 13, color: "var(--fg-tertiary)" }}>
                    No matching threads.
                  </div>
                ) : (
                  filteredThreads.map((t) => {
                    const active = selectedThread?.key === t.key;
                    return (
                      <button
                        key={t.key}
                        type="button"
                        onClick={() => setSelectedThreadKey(t.key)}
                        style={{
                          width: "100%",
                          textAlign: "left",
                          padding: "10px 12px",
                          border: 0,
                          borderBottom: "1px solid var(--border)",
                          background: active ? "var(--surface-hover)" : "transparent",
                          cursor: "pointer",
                          display: "flex",
                          flexDirection: "column",
                          gap: 4
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            gap: 8,
                            alignItems: "center"
                          }}
                        >
                          <span
                            style={{
                              fontSize: 13,
                              fontWeight: 600,
                              color: "var(--fg-primary)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap"
                            }}
                          >
                            {t.title || t.project || t.key}
                          </span>
                          {t.lastActivityAt && (
                            <span style={{ fontSize: 11, color: "var(--fg-tertiary)", flexShrink: 0 }}>
                              {timeAgo(t.lastActivityAt)}
                            </span>
                          )}
                        </div>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                          {t.kind && <Tag>{t.kind}</Tag>}
                          {(t.agentStatus || t.state) && <Tag>{t.agentStatus || t.state}</Tag>}
                          {t.branch && <Tag>{t.branch}</Tag>}
                        </div>
                        {t.lastAgentText && (
                          <div
                            style={{
                              fontSize: 12,
                              color: "var(--fg-tertiary)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap"
                            }}
                          >
                            {t.lastAgentText}
                          </div>
                        )}
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            {/* Thread detail + nudge */}
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                border: "1px solid var(--border)",
                borderRadius: 10,
                background: "var(--card)",
                overflow: "hidden"
              }}
            >
              {!selectedThread ? (
                <div style={{ padding: 24 }}>
                  <EmptyState title="Select a thread">
                    Pick an active agent session on the left to inspect its transcript and send a nudge.
                  </EmptyState>
                </div>
              ) : (
                <>
                  <div
                    style={{
                      padding: "12px 16px",
                      borderBottom: "1px solid var(--border)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 12
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div
                        style={{
                          fontSize: 14,
                          fontWeight: 600,
                          color: "var(--fg-primary)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap"
                        }}
                      >
                        {selectedThread.title || selectedThread.project || selectedThread.key}
                      </div>
                      <div style={{ fontSize: 12, color: "var(--fg-tertiary)" }}>
                        {[selectedThread.repo, selectedThread.branch, selectedThread.workspace]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      {selectedThread.openChat?.workbenchPath && (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => go(selectedThread.openChat!.workbenchPath!)}
                        >
                          Open in Workbench
                          <ArrowUpRight size={13} style={{ marginLeft: 4 }} />
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => void loadTranscript(selectedThread.key)}
                      >
                        <RefreshCw size={13} />
                      </Button>
                    </div>
                  </div>

                  <div
                    style={{
                      flex: 1,
                      overflow: "auto",
                      padding: 16,
                      display: "flex",
                      flexDirection: "column",
                      gap: 10
                    }}
                  >
                    {transcriptLoading ? (
                      <div style={{ fontSize: 13, color: "var(--fg-tertiary)" }}>Loading transcript…</div>
                    ) : transcript.length === 0 ? (
                      <div style={{ fontSize: 13, color: "var(--fg-tertiary)" }}>
                        No transcript messages available for this thread.
                      </div>
                    ) : (
                      transcript.map((m, idx) => {
                        const text = formatMessageText(m);
                        if (!text) return null;
                        const isUser = m.role === "user";
                        return (
                          <div
                            key={idx}
                            style={{
                              padding: "10px 12px",
                              borderRadius: 8,
                              border: "1px solid var(--border)",
                              background: isUser ? "var(--surface-hover)" : "var(--surface-page)",
                              fontSize: 13
                            }}
                          >
                            <div
                              style={{
                                fontSize: 11,
                                fontWeight: 600,
                                color: "var(--fg-tertiary)",
                                marginBottom: 4,
                                textTransform: "uppercase"
                              }}
                            >
                              {m.role || "agent"}
                            </div>
                            <Markdown markdown={text} />
                          </div>
                        );
                      })
                    )}
                  </div>

                  <div
                    style={{
                      padding: 12,
                      borderTop: "1px solid var(--border)",
                      display: "flex",
                      gap: 8
                    }}
                  >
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
                      {nudging ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
                      <span style={{ marginLeft: 6 }}>Send</span>
                    </Button>
                  </div>
                </>
              )}
            </div>
          </div>
        ) : (
          /* Chat & Tasks */
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "minmax(0, 1fr) minmax(260px, 340px)",
              gap: 16,
              height: "100%"
            }}
          >
            {/* Supervisor chat */}
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                border: "1px solid var(--border)",
                borderRadius: 10,
                background: "var(--card)",
                overflow: "hidden"
              }}
            >
              <div
                style={{
                  padding: "12px 16px",
                  borderBottom: "1px solid var(--border)",
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  fontWeight: 600,
                  fontSize: 14,
                  color: "var(--fg-primary)"
                }}
              >
                <Bot size={16} />
                <span>Supervisor Chat</span>
              </div>

              <div
                style={{
                  flex: 1,
                  overflow: "auto",
                  padding: 16,
                  display: "flex",
                  flexDirection: "column",
                  gap: 10
                }}
              >
                {chatMessages.length === 0 ? (
                  <EmptyState title="Talk to the Supervisor">
                    Ask what your fleet is working on, unblock a PR, or delegate follow-up work.
                  </EmptyState>
                ) : (
                  chatMessages.map((msg, idx) => {
                    const isUser = msg.role === "user";
                    return (
                      <div
                        key={msg.id || idx}
                        style={{
                          alignSelf: isUser ? "flex-end" : "flex-start",
                          maxWidth: "85%",
                          padding: "10px 14px",
                          borderRadius: 10,
                          border: "1px solid var(--border)",
                          background: isUser ? "var(--surface-brand-soft)" : "var(--surface-page)",
                          fontSize: 13
                        }}
                      >
                        <Markdown markdown={msg.text} />
                        {msg.at && (
                          <div style={{ fontSize: 10, color: "var(--fg-tertiary)", marginTop: 4 }}>
                            {timeAgo(msg.at)}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
                <div ref={chatEndRef} />
              </div>

              <div
                style={{
                  padding: 12,
                  borderTop: "1px solid var(--border)",
                  display: "flex",
                  gap: 8,
                  alignItems: "flex-end"
                }}
              >
                <Textarea
                  rows={2}
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      void handleSendChat();
                    }
                  }}
                  placeholder="Ask Supervisor… (⌘Enter to send)"
                />
                <Button
                  size="sm"
                  disabled={chatSending || !chatInput.trim()}
                  onClick={() => void handleSendChat()}
                >
                  {chatSending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
                </Button>
              </div>
            </div>

            {/* Tasks queue */}
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                border: "1px solid var(--border)",
                borderRadius: 10,
                background: "var(--card)",
                overflow: "hidden"
              }}
            >
              <div
                style={{
                  padding: "12px 14px",
                  borderBottom: "1px solid var(--border)",
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  fontWeight: 600,
                  fontSize: 14,
                  color: "var(--fg-primary)"
                }}
              >
                <ListTodo size={16} />
                <span>Tasks</span>
                <Count>{tasks.length}</Count>
              </div>

              <div
                style={{
                  padding: 10,
                  borderBottom: "1px solid var(--border)",
                  display: "flex",
                  gap: 6
                }}
              >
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
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={taskBusy || !newTaskTitle.trim()}
                  onClick={() => void handleCreateTask()}
                >
                  <Plus size={14} />
                </Button>
              </div>

              <div style={{ flex: 1, overflow: "auto", padding: 10, display: "flex", flexDirection: "column", gap: 6 }}>
                {tasks.length === 0 ? (
                  <div style={{ padding: 12, fontSize: 12, color: "var(--fg-tertiary)" }}>
                    No open tasks in your queue.
                  </div>
                ) : (
                  tasks.map((t) => (
                    <div
                      key={t.id}
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "8px 10px",
                        borderRadius: 8,
                        border: "1px solid var(--border)",
                        background: "var(--surface-page)",
                        fontSize: 13
                      }}
                    >
                      <span style={{ flex: 1, color: "var(--fg-primary)" }}>{t.title}</span>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={taskBusy}
                        title="Mark complete"
                        onClick={() => void handleCompleteTask(t.id)}
                      >
                        <Check size={14} />
                      </Button>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </main>

      {/* Confirmation dialog for risky / merge / destructive card actions */}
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
              <CheckCircle2 size={14} style={{ marginRight: 6 }} />
              Confirm
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Connection modal */}
      <Dialog open={configOpen} onOpenChange={setConfigOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Supervisor Connection</DialogTitle>
            <DialogDescription>
              Connect this Workbench app to your OpenAGI daemon. Credentials are stored privately in
              your user-scoped Workbench storage.
            </DialogDescription>
          </DialogHeader>
          <ConnectionForm
            onSaved={() => {
              setConfigOpen(false);
              void refreshState();
              void refreshChatAndTasks();
            }}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}
