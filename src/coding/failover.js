// Provider failover preserving canonical OpenAGI chatId.
// Parks the old writer under a fencing lease, appends a failover_handoff
// divider with a bounded redacted context brief, and atomically updates
// executionBinding + provenance[] on the SAME chatId.

import { nowIso } from "../utils.js";
import { redactCodingText } from "./redact.js";

export function buildRedactedHandoffBrief(store, chatId, { maxTurns = 6, maxChars = 2400 } = {}) {
  const { events } = store.readEvents(chatId, { limit: 40 });
  const recent = events
    .filter((e) => e.type === "message" && (e.role === "user" || e.role === "assistant") && e.text)
    .slice(-maxTurns);
  const lines = recent.map((e) => `${e.role.toUpperCase()}: ${redactCodingText(e.text).text.slice(0, 350)}`);
  return lines.join("\n").slice(0, maxChars);
}

export async function failoverCodingChat({
  store,
  leaseManager,
  chatId,
  targetRunner,
  targetProvider,
  targetModel = null,
  targetHostNodeId = null,
  reason = "provider_usage_limit",
  parkOldWriter = async () => {},
  createSuccessor = null
} = {}) {
  const chat = store.getChat(chatId);
  if (!chat) throw new Error(`Unknown chatId: ${chatId}`);

  const oldBinding = chat.executionBinding ?? null;
  const hostNodeId = targetHostNodeId ?? oldBinding?.hostNodeId ?? chat.hostNodeId ?? "local";
  const requestId = `failover_${Date.now()}`;

  const lease = leaseManager.acquire({
    chatId,
    holderKind: "failover",
    hostNodeId,
    requestId
  });

  try {
    // 1. Park/stop the old writer cleanly so two writers can NEVER run at once.
    await parkOldWriter({ chat, oldBinding });

    // 2. Build bounded redacted context brief for the successor provider.
    const brief = buildRedactedHandoffBrief(store, chatId);

    // 3. Provision successor external handle if needed.
    let successorRef = null;
    let successorMode = targetRunner === "direct" ? "direct_owned" : "linked_live";
    if (typeof createSuccessor === "function") {
      const created = await createSuccessor({
        chat,
        targetRunner,
        targetProvider,
        targetModel,
        hostNodeId,
        brief
      });
      successorRef = created?.externalRef ?? null;
      if (created?.mode) successorMode = created.mode;
    }

    // 4. Write canonical failover_handoff divider on the SAME chatId.
    const fromLabel = oldBinding?.runner ? `${oldBinding.runner}/${chat.provider ?? "unknown"}` : (chat.provider ?? "unknown");
    const toLabel = `${targetRunner}/${targetProvider}${targetModel ? ` (${targetModel})` : ""}`;
    await store.appendEvent(chatId, {
      type: "failover_handoff",
      role: "system",
      text: `Failover from ${fromLabel} to ${toLabel} (${reason}).`,
      executedBy: "openagi:failover",
      sourceEventKey: `openagi:${chatId}:${requestId}:failover`,
      ts: nowIso()
    }, { dedupe: true });

    // 5. Atomically switch executionBinding while preserving chatId & full provenance.
    const nextBinding = {
      mode: successorMode,
      runner: targetRunner,
      hostNodeId,
      externalRef: successorRef
    };

    const updated = store.updateChat(chatId, {
      executionState: successorMode,
      historyOnlyReason: null,
      executionBinding: nextBinding,
      provider: targetProvider,
      model: targetModel ?? chat.model,
      hostNodeId
    });

    if (successorRef) {
      store.linkProvenance(chatId, {
        sourceKind: targetRunner,
        hostNodeId,
        externalId: successorRef,
        role: "failover_successor"
      });
    }

    return {
      ok: true,
      chatId,
      previousBinding: oldBinding,
      executionBinding: nextBinding,
      brief,
      chat: store.getChat(chatId) ?? updated
    };
  } finally {
    leaseManager.release({ chatId, leaseId: lease.leaseId });
  }
}
