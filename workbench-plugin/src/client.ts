import type {
  ChatMessage,
  FleetThread,
  OpenAGIConnection,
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
      action?: string;
      answer?: string;
      reply?: string;
      confirmed?: boolean;
      cardRevision?: string;
    }
  ): Promise<unknown> {
    return this.request("POST", `/fleet/api/cards/${encodeURIComponent(id)}/act`, payload);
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
    return this.request("POST", "/fleet/api/send", { key, message });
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
      `/tasks?queue=${encodeURIComponent(queue)}`
    );
    return Array.isArray(res?.tasks) ? (res.tasks as SupervisorTask[]) : [];
  }

  async createTask(title: string): Promise<unknown> {
    return this.request("POST", "/tasks", { title, queue: "user", source: "supervisor" });
  }

  async completeTask(id: string): Promise<unknown> {
    return this.request("POST", `/tasks/${encodeURIComponent(id)}/complete`, {});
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
