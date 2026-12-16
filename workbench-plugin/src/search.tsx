import { useEffect, useMemo } from "react";
import type { PluginSearchHit, PluginSearchMode } from "@workbench/plugin";
import { OpenAGIClient } from "./client";
import { useOpenAGIConnection } from "./connection";

export function SupervisorSearchProvider({
  query,
  mode,
  onResults
}: {
  query: string;
  mode: PluginSearchMode;
  onResults: (state: { hits: PluginSearchHit[]; loading: boolean; error?: string | null }) => void;
}): null {
  const { connection } = useOpenAGIConnection();

  const client = useMemo(() => {
    if (!connection.enabled) return null;
    try {
      return new OpenAGIClient(connection);
    } catch {
      return null;
    }
  }, [connection.enabled, connection.url, connection.token]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed || !client) {
      onResults({ hits: [], loading: false, error: null });
      return;
    }

    const controller = new AbortController();
    onResults({ hits: [], loading: true, error: null });

    client
      .search(trimmed, mode, 15, controller.signal)
      .then((hits) => {
        if (controller.signal.aborted) return;
        onResults({ hits, loading: false, error: null });
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        const msg = err instanceof Error ? err.message : "OpenAGI search unavailable";
        onResults({ hits: [], loading: false, error: msg });
      });

    return () => controller.abort();
  }, [client, query, mode, onResults]);

  return null;
}
