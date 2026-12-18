import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { stopSession, subscribe, useMe, useRpc } from "@workbench/plugin";
import type { Bench, InboxItem, Item, Message, Session } from "../sdk/types/shared/types";
import type { SessionSummary } from "../sdk/types/shared/api/sessions";
import type { SupervisorMode } from "./types";

export type WorkbenchSessionView = SessionSummary & {
  benchSlug: string | null;
  benchName: string | null;
  benchKey: string | null;
  itemNumber: number | null;
  itemTitle: string | null;
  itemRef: string | null;
  workbenchPath: string | null;
};

export type WorkbenchInboxView = InboxItem & {
  benchName: string | null;
  itemRef: string | null;
  itemTitle: string | null;
  workbenchPath: string | null;
};

export function useWorkbenchFleet() {
  const rpc = useRpc();
  const me = useMe();
  const [benches, setBenches] = useState<Bench[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [summaries, setSummaries] = useState<SessionSummary[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [managerThreads, setManagerThreads] = useState<Session[]>([]);
  const [loading, setLoading] = useState(true);
  const refreshTimer = useRef<number | null>(null);
  const supervisorCreateRef = useRef<Promise<Session> | null>(null);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const [benchList, inboxList, mgrThreads] = await Promise.all([
        rpc.benches.list().catch(() => [] as Bench[]),
        rpc.inbox.list().catch(() => [] as InboxItem[]),
        me ? rpc.sessions.listManagerThreads(me).catch(() => [] as Session[]) : Promise.resolve([] as Session[])
      ]);
      const itemLists = await Promise.all(
        benchList.map((b) => rpc.items.listForBench(b.id).catch(() => [] as Item[]))
      );
      const allItems = itemLists.flat();
      const itemIds = allItems.map((i) => i.id);
      const sessionRows = itemIds.length
        ? await rpc.sessions.listSummariesForItems(itemIds).catch(() => [] as SessionSummary[])
        : ([] as SessionSummary[]);

      setBenches(benchList);
      setItems(allItems);
      setSummaries(sessionRows);
      setInbox(inboxList);
      setManagerThreads(mgrThreads);
    } finally {
      setLoading(false);
    }
  }, [rpc, me]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const scheduleRefresh = (): void => {
      if (refreshTimer.current !== null) return;
      refreshTimer.current = window.setTimeout(() => {
        refreshTimer.current = null;
        void refresh();
      }, 250);
    };
    const unsubs = [
      subscribe("sessions", scheduleRefresh),
      subscribe("inbox_items", scheduleRefresh),
      subscribe("items", scheduleRefresh),
      subscribe("messages", scheduleRefresh)
    ];
    return () => {
      for (const unsub of unsubs) unsub();
      if (refreshTimer.current !== null) {
        window.clearTimeout(refreshTimer.current);
        refreshTimer.current = null;
      }
    };
  }, [refresh]);

  const benchesById = useMemo(() => new Map(benches.map((b) => [b.id, b])), [benches]);
  const itemsById = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);

  const sessions = useMemo<WorkbenchSessionView[]>(() => {
    return [...summaries]
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .map((s) => {
        const item = itemsById.get(s.item_id) ?? null;
        const bench = item ? (benchesById.get(item.bench_id) ?? null) : null;
        const ref = item ? (bench?.key ? `${bench.key}-${item.number}` : `#${item.number}`) : null;
        return {
          ...s,
          benchSlug: bench?.slug ?? null,
          benchName: bench?.name ?? null,
          benchKey: bench?.key ?? null,
          itemNumber: item?.number ?? null,
          itemTitle: item?.title ?? null,
          itemRef: ref,
          workbenchPath:
            item && bench ? `/b/${bench.slug}/${item.number}/s/${s.id}` : null
        };
      });
  }, [summaries, itemsById, benchesById]);

  const attentionSessions = useMemo(
    () => sessions.filter((s) => s.status === "waiting" || s.status === "error"),
    [sessions]
  );

  const openInbox = useMemo<WorkbenchInboxView[]>(() => {
    return inbox
      .filter((r) => r.status === "open" && (!me || r.user_id === me))
      .map((r) => {
        const item = r.item_id ? (itemsById.get(r.item_id) ?? null) : null;
        const bench = item ? (benchesById.get(item.bench_id) ?? null) : null;
        const ref = item ? (bench?.key ? `${bench.key}-${item.number}` : `#${item.number}`) : null;
        const base = item && bench ? `/b/${bench.slug}/${item.number}` : null;
        const workbenchPath =
          base &&
          `${base}${
            typeof r.body?.event_id === "string"
              ? `?thread=${encodeURIComponent(r.body.event_id)}`
              : r.session_id
                ? `/s/${r.session_id}`
                : ""
          }`;
        return {
          ...r,
          benchName: bench?.name ?? null,
          itemRef: ref,
          itemTitle: item?.title ?? null,
          workbenchPath: workbenchPath ?? base
        };
      });
  }, [inbox, me, itemsById, benchesById]);

  const supervisorThread = useMemo<Session | null>(() => {
    return managerThreads.find((t) => t.agent_role === "supervisor") ?? null;
  }, [managerThreads]);

  const sendSupervisorMessage = useCallback(
    async (text: string, mode: SupervisorMode): Promise<Session> => {
      if (!me) throw new Error("Sign in to message the Supervisor.");
      let thread = supervisorThread;
      if (!thread) {
        let creating = supervisorCreateRef.current;
        if (!creating) {
          creating = rpc.sessions
            .createAndGet({
              scope: "manager",
              item_id: null,
              owner_id: me,
              agent_role: "supervisor",
              title: text.split("\n")[0].slice(0, 60) || "Supervisor"
            })
            .finally(() => {
              if (supervisorCreateRef.current === creating) supervisorCreateRef.current = null;
            });
          supervisorCreateRef.current = creating;
        }
        thread = await creating;
      }
      await rpc.sessions.sendUserMessage(thread.id, me, text, { supervisor_mode: mode });
      await refresh();
      return thread;
    },
    [me, supervisorThread, rpc, refresh]
  );

  const nudgeWorkbenchSession = useCallback(
    async (sessionId: string, text: string): Promise<void> => {
      if (!me) throw new Error("Sign in to message this session.");
      await rpc.sessions.sendUserMessage(sessionId, me, text);
      await refresh();
    },
    [me, rpc, refresh]
  );

  const resolveInboxItem = useCallback(
    async (id: string, choice: string | null): Promise<void> => {
      await rpc.inbox.resolve(id, choice);
      await refresh();
    },
    [rpc, refresh]
  );

  const loadSessionMessages = useCallback(
    async (sessionId: string): Promise<Message[]> => {
      return rpc.sessions.listMessages(sessionId);
    },
    [rpc]
  );

  const interruptSupervisor = useCallback(async (): Promise<void> => {
    if (!supervisorThread) return;
    await stopSession(supervisorThread);
    await refresh();
  }, [supervisorThread, refresh]);

  return {
    me,
    benches,
    itemsById,
    sessions,
    attentionSessions,
    openInbox,
    supervisorThread,
    loading,
    refresh,
    sendSupervisorMessage,
    nudgeWorkbenchSession,
    resolveInboxItem,
    loadSessionMessages,
    interruptSupervisor,
    canInterrupt: Boolean(supervisorThread)
  };
}
