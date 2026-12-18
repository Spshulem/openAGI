import type {
  ChatMessage,
  FleetThread,
  OpenAGIConnection,
  OpenAGISearchHit,
  SupervisorCard,
  SupervisorMode,
  SupervisorState,
  SupervisorTask,
  ThreadTranscriptMessage,
  WorkbenchSyncStatus
} from "./types";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function validateOpenAGIUrl(raw: string): URL {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("OpenAGI URL is required.");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid OpenAGI URL: "${trimmed}"`);
  }
  const isHttps = parsed.protocol === "https:";
  const isLoopbackHttp = parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw new Error("OpenAGI URL must use HTTPS or loopback HTTP (127.0.0.1 / localhost).");
  }
  return parsed;
}

export class OpenAGIClient {
  private readonly origin: URL;
  private readonly token: string;

  constructor(conn: Pick<OpenAGIConnection, "url" | "token">) {
    this.origin = validateOpenAGIUrl(conn.url);
    this.token = conn.token.trim();
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const out: Record<string, string> = {
      "x-openagi-client": "workbench-plugin",
      ...extra
    };
    if (this.token) {
      out.authorization = `Bearer ${this.token}`;
    }
    return out;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timeoutMs = method === "GET" ? 20_000 : 120_000;
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(new URL(path, this.origin).toString(), {
        method,
        headers: this.headers(body === undefined ? {} : { "content-type": "application/json" }),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal
      });
      const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok) {
        const msg =
          (typeof payload?.error === "string" && payload.error) ||
          (typeof payload?.message === "string" && payload.message) ||
          `OpenAGI HTTP ${res.status}`;
        throw new Error(msg);
      }
      return payload as T;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        throw new Error(`OpenAGI request timed out (${method} ${path}).`);
      }
      throw err;
    } finally {
      window.clearTimeout(timer);
    }
  }

  async getState(): Promise<SupervisorState> {
    const [state, wb] = await Promise.all([
      this.request<Record<string, unknown>>("GET", "/fleet/api/state"),
      this.request<WorkbenchSyncStatus>("GET", "/integrations/workbench/status").catch(() => null)
    ]);

    const rawCards = Array.isArray(state?.cards) ? (state.cards as SupervisorCard[]) : [];
    const snapshot =
      state?.snapshot && typeof state.snapshot === "object"
        ? (state.snapshot as Record<string, unknown>)
        : null;
    const rawThreads = Array.isArray(snapshot?.threads)
      ? (snapshot.threads as FleetThread[])
      : Array.isArray(state?.threads)
        ? (state.threads as FleetThread[])
        : [];
    const counts =
      state?.counts && typeof state.counts === "object"
        ? (state.counts as Record<string, unknown>)
        : null;
    const needsYouCount = Number.isFinite(Number(counts?.needsYou))
      ? Number(counts?.needsYou)
      : rawCards.length;
    const rawMode = state?.mode;
    const mode: SupervisorMode =
      rawMode === "propose" || rawMode === "auto" || rawMode === "observe" ? rawMode : "observe";

    return {
      connected: true,
      mode,
      needsYouCount,
      cards: rawCards,
      threads: rawThreads,
      workbench: wb,
      scannedAt: typeof snapshot?.at === "string" ? snapshot.at : null
    };
  }

  async scan(): Promise<unknown> {
    return this.request("POST", "/fleet/api/scan", {});
  }

  async setMode(mode: SupervisorMode): Promise<unknown> {
    return this.request("POST", "/fleet/api/mode", { mode });
  }

  async actCard(
    id: string,
    payload: {
      op?: string;
      value?: string | number | null;
      confirmed?: boolean;
      cardRevision?: string;
    }
  ): Promise<unknown> {
    const response = await this.request<Record<string, unknown>>(
      "POST",
      `/fleet/api/cards/${encodeURIComponent(id)}/act`,
      payload
    );
    const result = response?.result;
    if (result && typeof result === "object" && (result as Record<string, unknown>).ok === false) {
      const detail = (result as Record<string, unknown>).detail;
      throw new Error(typeof detail === "string" && detail.trim() ? detail : "OpenAGI could not apply this action.");
    }
    return response;
  }

  async readThread(key: string, limit = 40): Promise<ThreadTranscriptMessage[]> {
    const encoded = encodeURIComponent(key);
    try {
      const res = await this.request<Record<string, unknown>>(
        "GET",
        `/fleet/api/threads/${encoded}/transcript?limit=${limit}`
      );
      const t =
        res?.transcript && typeof res.transcript === "object"
          ? (res.transcript as Record<string, unknown>)
          : res;
      return Array.isArray(t?.messages) ? (t.messages as ThreadTranscriptMessage[]) : [];
    } catch {
      const res = await this.request<Record<string, unknown>>(
        "GET",
        `/fleet/api/threads/${encoded}/conversation`
      );
      return Array.isArray(res?.messages) ? (res.messages as ThreadTranscriptMessage[]) : [];
    }
  }

  async sendThread(key: string, message: string): Promise<unknown> {
    return this.request("POST", "/fleet/api/send", { threadKey: key, message });
  }

  async readCodingChat(chatId: string, limit = 100): Promise<ThreadTranscriptMessage[]> {
    const res = await this.request<Record<string, unknown>>(
      "GET",
      `/coding/api/chats/${encodeURIComponent(chatId)}/events?limit=${Math.max(1, Math.min(200, limit))}`
    );
    const events = Array.isArray(res?.events) ? (res.events as Record<string, unknown>[]) : [];
    return events.map((event) => ({
      role: typeof event.role === "string" ? event.role : "assistant",
      text:
        typeof event.text === "string"
          ? event.text
          : typeof event.content === "string"
            ? event.content
            : typeof event.message === "string"
              ? event.message
              : "",
      timestamp:
        typeof event.at === "string"
          ? event.at
          : typeof event.createdAt === "string"
            ? event.createdAt
            : null
    }));
  }

  async sendCodingChat(chatId: string, message: string): Promise<unknown> {
    return this.request("POST", `/coding/api/chats/${encodeURIComponent(chatId)}/reply`, { text: message });
  }

  async getChatHistory(limit = 60): Promise<{ messages: ChatMessage[]; active: unknown[] }> {
    const res = await this.request<Record<string, unknown>>(
      "GET",
      `/conversations/supervisor/messages?limit=${limit}`
    );
    const raw = Array.isArray(res?.messages) ? (res.messages as Record<string, unknown>[]) : [];
    const messages: ChatMessage[] = [];
    for (const m of raw) {
      const text = typeof m.text === "string" ? m.text : String(m.content ?? "");
      if (!text.trim()) continue;
      const role: ChatMessage["role"] =
        m.role === "user" || m.role === "assistant" || m.role === "system" ? m.role : "assistant";
      messages.push({
        id: typeof m.id === "string" ? m.id : undefined,
        role,
        text,
        at:
          typeof m.at === "string"
            ? m.at
            : typeof m.createdAt === "string"
              ? m.createdAt
              : typeof m.timestamp === "string"
                ? m.timestamp
                : null
      });
    }
    return { messages, active: Array.isArray(res?.active) ? res.active : [] };
  }

  async sendChat(
    text: string,
    opts?: { focusedCardId?: string; focusedThreadKey?: string }
  ): Promise<unknown> {
    return this.request("POST", "/message", {
      text,
      thread: "supervisor",
      ...(opts?.focusedCardId ? { focusedCardId: opts.focusedCardId } : {}),
      ...(opts?.focusedThreadKey ? { focusedThreadKey: opts.focusedThreadKey } : {})
    });
  }

  async listTasks(queue = "user"): Promise<SupervisorTask[]> {
    const res = await this.request<Record<string, unknown>>(
      "GET",
      `/tasks?queue=${encodeURIComponent(queue)}&status=active`
    );
    return Array.isArray(res?.tasks) ? (res.tasks as SupervisorTask[]) : [];
  }

  async createTask(title: string): Promise<unknown> {
    return this.request("POST", "/tasks", { title, queue: "user", source: "supervisor" });
  }

  async completeTask(id: string): Promise<unknown> {
    return this.request("POST", `/tasks/${encodeURIComponent(id)}/complete`, {});
  }

  async getPrecedents(limit = 200): Promise<Record<string, unknown>[]> {
    try {
      const res = await this.request<{ precedents?: Record<string, unknown>[] }>(
        "GET",
        `/fleet/api/precedents?limit=${limit}`
      );
      if (Array.isArray(res?.precedents)) return res.precedents;
    } catch {
      // Fallback for daemons that only expose /fleet/api/precedents/habits
    }
    const habitsRes = await this.request<{ habits?: Record<string, unknown>[] }>(
      "GET",
      "/fleet/api/precedents/habits"
    ).catch(() => ({ habits: [] }));
    return Array.isArray(habitsRes?.habits) ? habitsRes.habits : [];
  }

  async getGoalContracts(limit = 200): Promise<Record<string, unknown>[]> {
    const res = await this.request<{ contracts?: Record<string, unknown>[] | Record<string, Record<string, unknown>> }>(
      "GET",
      `/fleet/api/goals?limit=${limit}`
    ).catch(() => ({ contracts: [] }));
    if (Array.isArray(res?.contracts)) return res.contracts;
    if (res?.contracts && typeof res.contracts === "object") {
      return Object.values(res.contracts);
    }
    return [];
  }

  async getProjects(): Promise<Record<string, unknown>[]> {
    const res = await this.request<{ organization?: { projects?: Record<string, unknown>[] } }>(
      "GET",
      "/fleet/api/projects"
    ).catch(() => ({ organization: undefined }));
    const projects = res?.organization?.projects;
    return Array.isArray(projects) ? projects : [];
  }

  async testConnection(): Promise<{ mode: SupervisorMode; threads: number; cards: number }> {
    const state = await this.getState();
    return {
      mode: state.mode,
      threads: state.threads.length,
      cards: state.cards.length
    };
  }

  private async quickSearchLocal(
    terms: string[],
    limit: number,
    signal?: AbortSignal
  ): Promise<OpenAGISearchHit[]> {
    const req = async <T>(path: string): Promise<T> => {
      const url = new URL(path, this.origin);
      const res = await fetch(url.toString(), {
        method: "GET",
        headers: this.headers(),
        signal
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as T;
    };

    const [fleetRes, taskRes] = await Promise.all([
      req<Record<string, unknown>>("/fleet/api/state").catch(() => null),
      req<Record<string, unknown>>("/tasks?queue=user").catch(() => null)
    ]);
    if (!fleetRes && !taskRes) {
      throw new Error("Could not reach OpenAGI.");
    }

    const out: OpenAGISearchHit[] = [];
    const matches = (fields: Array<string | null | undefined>): boolean => {
      const hay = fields.filter(Boolean).join(" ").toLowerCase();
      return terms.every((t) => hay.includes(t));
    };

    const cards = Array.isArray(fleetRes?.cards) ? (fleetRes!.cards as Record<string, unknown>[]) : [];
    for (const c of cards) {
      const id = String(c.id ?? "");
      const title = String(c.title ?? c.headline ?? "Decision");
      const summary = typeof c.summary === "string" ? c.summary : "";
      const project = typeof c.project === "string" ? c.project : null;
      const threadKey = typeof c.threadKey === "string" ? c.threadKey : "";
      if (!matches([title, summary, project, String(c.branch ?? "")])) continue;
      out.push({
        id: `card:${id}`,
        kind: "decision",
        title,
        subtitle: project ? `${project} · Needs you` : "Needs you",
        snippet: summary || null,
        path: threadKey
          ? `/home?item=plugin:supervisor&tab=threads&thread=${encodeURIComponent(threadKey)}`
          : "/home?item=plugin:supervisor&tab=needs-you",
        badge: "Needs you",
        updatedAt: null
      });
    }

    const snapshot = fleetRes?.snapshot && typeof fleetRes.snapshot === "object"
      ? (fleetRes.snapshot as Record<string, unknown>)
      : null;
    const threads = Array.isArray(snapshot?.threads)
      ? (snapshot.threads as Record<string, unknown>[])
      : Array.isArray(fleetRes?.threads)
        ? (fleetRes!.threads as Record<string, unknown>[])
        : [];
    for (const t of threads) {
      const key = String(t.key ?? "");
      if (!key) continue;
      const title = String(t.title ?? key);
      const project = typeof t.project === "string" ? t.project : typeof t.workspace === "string" ? t.workspace : null;
      const lastText = typeof t.lastAgentText === "string" ? t.lastAgentText : null;
      const openChat = t.openChat as { workbenchPath?: string | null } | null | undefined;
      if (
        !matches([
          title,
          project,
          String(t.repo ?? ""),
          String(t.branch ?? ""),
          String(t.kind ?? ""),
          lastText
        ])
      ) {
        continue;
      }
      out.push({
        id: `thread:${key}`,
        kind: "thread",
        title,
        subtitle: [project, t.branch, t.agentStatus].filter(Boolean).join(" · ") || "Agent thread",
        snippet: lastText,
        path: openChat?.workbenchPath || `/home?item=plugin:supervisor&tab=threads&thread=${encodeURIComponent(key)}`,
        badge: typeof t.kind === "string" ? t.kind : "Fleet",
        updatedAt: typeof t.lastActivityAt === "string" ? t.lastActivityAt : null
      });
    }

    const tasks = Array.isArray(taskRes?.tasks) ? (taskRes!.tasks as Record<string, unknown>[]) : [];
    for (const tk of tasks) {
      const id = String(tk.id ?? "");
      const title = String(tk.title ?? "");
      if (!id || !matches([title, String(tk.status ?? "")])) continue;
      out.push({
        id: `task:${id}`,
        kind: "task",
        title,
        subtitle: `Supervisor task · ${String(tk.status ?? "open")}`,
        snippet: null,
        path: "/home?item=plugin:supervisor&tab=chat",
        badge: "Task",
        updatedAt: typeof tk.updatedAt === "string" ? tk.updatedAt : null
      });
    }

    return out.slice(0, limit);
  }

  /**
   * Search OpenAGI & Paseo sessions:
   * - `quick`: fast match over fleet threads, Needs You cards, and Supervisor tasks
   * - `deep`: queries `/coding/api/search` (coding transcripts + Supervisor + fleet history),
   *   falling back to local quick search if an older daemon lacks `/coding/api/search`.
   */
  async search(
    query: string,
    mode: "quick" | "deep",
    limit = 20,
    signal?: AbortSignal
  ): Promise<OpenAGISearchHit[]> {
    const trimmed = query.trim();
    const terms = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];

    if (mode === "deep") {
      try {
        const url = new URL("/coding/api/search", this.origin);
        url.searchParams.set("q", trimmed);
        url.searchParams.set("includeSupervisor", "1");
        url.searchParams.set("limit", String(limit));
        const res = await fetch(url.toString(), {
          method: "GET",
          headers: this.headers(),
          signal
        });
        if (res.ok) {
          const data = (await res.json()) as { hits?: Record<string, unknown>[] };
          const rawHits = Array.isArray(data.hits) ? data.hits : [];
          if (rawHits.length > 0) {
            return rawHits.slice(0, limit).map((h, i) => {
              const sourceKind = String(h.sourceKind ?? "openagi");
              const threadKey = typeof h.threadKey === "string" ? h.threadKey : "";
              const chatId = typeof h.chatId === "string" ? h.chatId : null;
              const project = typeof h.project === "string" ? h.project : null;
              const title = String(h.title ?? project ?? "OpenAGI session");
              const path =
                sourceKind === "supervisor"
                  ? "/home?item=plugin:supervisor&tab=chat"
                  : threadKey
                    ? `/home?item=plugin:supervisor&tab=threads&thread=${encodeURIComponent(threadKey)}`
                    : chatId
                      ? `/home?item=plugin:supervisor&tab=threads&chatId=${encodeURIComponent(chatId)}`
                    : `/home?item=plugin:supervisor&tab=threads&q=${encodeURIComponent(trimmed)}`;
              return {
                id: String(h.eventId ?? h.messageId ?? `${sourceKind}:${i}:${title}`),
                chatId: typeof h.chatId === "string" ? h.chatId : null,
                kind: sourceKind,
                title,
                subtitle: [project, h.role].filter(Boolean).join(" · ") || null,
                snippet: typeof h.snippet === "string" ? h.snippet : null,
                path,
                badge: sourceKind,
                updatedAt: typeof h.at === "string" ? h.at : typeof h.ts === "string" ? h.ts : null
              };
            });
          }
        }
      } catch (err) {
        if ((err as { name?: string })?.name === "AbortError") throw err;
      }
    }

    return this.quickSearchLocal(terms, limit, signal);
  }

  /**
   * Streams OpenAGI's /events SSE endpoint using fetch() so Bearer auth works
   * cross-origin from Tauri/Workbench. Calls `onEvent` on `fleet` or
   * `conversation.updated` frames, and reconnects with bounded backoff.
   */
  subscribeEvents(onEvent: (eventName: string) => void, onStatus?: (live: boolean) => void): () => void {
    let stopped = false;
    let controller = new AbortController();

    const loop = async (): Promise<void> => {
      let backoff = 1500;
      while (!stopped) {
        controller = new AbortController();
        try {
          const res = await fetch(new URL("/events", this.origin).toString(), {
            method: "GET",
            headers: this.headers({ accept: "text/event-stream" }),
            signal: controller.signal
          });
          if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
          backoff = 1500;
          onStatus?.(true);
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          let eventName = "";
          while (!stopped) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let nl = buf.indexOf("\n");
            while (nl !== -1) {
              const line = buf.slice(0, nl).replace(/\r$/, "");
              buf = buf.slice(nl + 1);
              if (line.startsWith("event:")) {
                eventName = line.slice(6).trim();
              } else if (line === "") {
                if (
                  eventName === "fleet" ||
                  eventName === "conversation.updated" ||
                  eventName === "tasks"
                ) {
                  onEvent(eventName);
                }
                eventName = "";
              }
              nl = buf.indexOf("\n");
            }
          }
        } catch {
          onStatus?.(false);
        }
        if (stopped) break;
        await new Promise<void>((resolve) => {
          const timer = window.setTimeout(resolve, backoff);
          controller.signal.addEventListener(
            "abort",
            () => {
              window.clearTimeout(timer);
              resolve();
            },
            { once: true }
          );
        });
        backoff = Math.min(backoff * 2, 15_000);
      }
    };

    void loop();
    return () => {
      stopped = true;
      controller.abort();
    };
  }
}
