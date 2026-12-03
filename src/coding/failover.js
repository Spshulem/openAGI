// Provider failover preserving canonical OpenAGI chatId.
// Parks the old writer under a fencing lease, appends a failover_handoff
// divider with a bounded redacted context brief, and atomically updates
// executionBinding + provenance[] on the SAME chatId.

import crypto from "node:crypto";
import { nowIso } from "../utils.js";
import { redactCodingText } from "./redact.js";
import { provenanceKey } from "./store.js";

export class FailoverError extends Error {
  constructor(code, status, message, extra = {}) {
    super(message);
    this.name = "FailoverError";
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

export function buildRedactedHandoffBrief(store, chatId, { maxTurns = 6, maxChars = 2400, maxPages = 50 } = {}) {
  const collected = [];
  let beforeSeq = null;
  for (let page = 0; page < maxPages && collected.length < maxTurns; page += 1) {
    const { events, hasMore } = store.readEvents(chatId, { beforeSeq, limit: 100 });
    if (!events || events.length === 0) break;
    const msgs = events.filter((e) => e.type === "message" && (e.role === "user" || e.role === "assistant") && e.text);
    if (msgs.length > 0) {
      collected.unshift(...msgs);
    }
    if (!hasMore) break;
    const nextBefore = events[0]?.seq;
    if (!Number.isInteger(nextBefore) || (beforeSeq !== null && nextBefore >= beforeSeq)) break;
    beforeSeq = nextBefore;
  }
  const recent = collected.slice(-maxTurns);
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
  validateTarget = null,
  parkOldWriter = null,
  createSuccessor = null,
  commitSuccessor = null,
  cleanupSuccessor = null,
  approvalStore = null
} = {}) {
  const chat = store.getChat(chatId);
  if (!chat) throw new FailoverError("chat_not_found", 404, `Unknown chatId: ${chatId}`);

  if (typeof parkOldWriter !== "function" || typeof createSuccessor !== "function") {
    throw new FailoverError(
      "failover_unavailable",
      503,
      "Failover requires configured writer park and successor provisioning callbacks; original session was left unchanged."
    );
  }

  const oldBinding = chat.executionBinding ?? null;
  const hostNodeId = targetHostNodeId ?? oldBinding?.hostNodeId ?? chat.hostNodeId ?? "local";
  const requestId = `failover_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;

  const lease = leaseManager.acquire({
    chatId,
    holderKind: "failover",
    hostNodeId,
    requestId
  });

  let leaseLostError = null;
  const ttlMs = Math.max(1000, Number(leaseManager.defaultTtlMs) || 600_000);
  const renewEveryMs = Math.max(25, Math.floor(ttlMs / 3));
  const renewTimer = setInterval(() => {
    try {
      leaseManager.renew({ chatId, leaseId: lease.leaseId, ttlMs });
    } catch (err) {
      leaseLostError = err;
      clearInterval(renewTimer);
    }
  }, renewEveryMs);
  renewTimer.unref?.();

  const assertStillAuthorized = () => {
    if (leaseLostError) throw leaseLostError;
    leaseManager.assertValid({
      chatId,
      fencingToken: lease.fencingToken
    });
  };

  try {
    // 0. Validate target host/runner BEFORE parking the active writer!
    if (typeof validateTarget === "function") {
      await validateTarget({ chat, oldBinding, targetRunner, targetProvider, targetModel, hostNodeId });
    }
    assertStillAuthorized();

    // 1. Park/stop the old writer cleanly so two writers can NEVER run at once.
    await parkOldWriter({ chat, oldBinding });
    assertStillAuthorized();

    // 2. Build bounded redacted context brief for the successor provider.
    const brief = buildRedactedHandoffBrief(store, chatId);

    // 3. Provision successor external handle and fail closed if none is returned.
    const created = await createSuccessor({
      chat,
      targetRunner,
      targetProvider,
      targetModel,
      hostNodeId,
      brief
    });
    const successorRef = typeof created?.externalRef === "string" && created.externalRef.trim()
      ? created.externalRef.trim()
      : null;
    if (!successorRef) {
      throw new FailoverError(
        "failover_successor_failed",
        503,
        "Successor runner did not return a valid session handle; original chat binding was preserved."
      );
    }
    const successorMode = created?.mode || (targetRunner === "direct" ? "direct_owned" : "linked_live");

    // Re-validate lease authority AFTER slow provisioning; if lost, clean up the
    // orphaned successor and refuse committing over a newer binding.
    try {
      assertStillAuthorized();
    } catch (authErr) {
      const orphanBinding = { mode: successorMode, runner: targetRunner, hostNodeId, externalRef: successorRef };
      try {
        if (typeof cleanupSuccessor === "function") {
          await cleanupSuccessor({ chat, successorBinding: orphanBinding });
        } else {
          await parkOldWriter({ chat, oldBinding: orphanBinding });
        }
      } catch { /* best-effort orphan cleanup */ }
      throw authErr;
    }

    // 4 & 5. Write canonical failover_handoff divider and recheck fencing authority
    // immediately before the synchronous binding switch. Clean up the provisioned
    // successor on EITHER handoff persistence failure or lease loss.
    const fromLabel = oldBinding?.runner ? `${oldBinding.runner}/${chat.provider ?? "unknown"}` : (chat.provider ?? "unknown");
    // 6. Atomically switch executionBinding while preserving chatId & full provenance,
    //    cleaning up the newly provisioned successor if any pre-commit persistence or
    //    fencing step fails.
    const nextBinding = {
      mode: successorMode,
      runner: targetRunner,
      hostNodeId,
      externalRef: successorRef
    };

    const priorRetired = Array.isArray(chat.metadata?.failoverRetiredRefs) ? chat.metadata.failoverRetiredRefs : [];
    const oldProvKey = oldBinding?.runner && oldBinding?.externalRef
      ? provenanceKey(oldBinding.runner, oldBinding.hostNodeId ?? chat.hostNodeId ?? "local", oldBinding.externalRef)
      : null;
    const retiredRefs = oldProvKey && !priorRetired.includes(oldProvKey)
      ? [...priorRetired, oldProvKey]
      : priorRetired;

    const toLabel = `${targetRunner}/${targetProvider}${targetModel ? ` (${targetModel})` : ""}`;
    let updated;
    try {
      await store.appendEvent(chatId, {
        type: "failover_handoff",
        role: "system",
        text: `Failover from ${fromLabel} to ${toLabel} (${reason}).`,
        executedBy: "openagi:failover",
        sourceEventKey: `openagi:${chatId}:${requestId}:failover`,
        ts: nowIso()
      }, { dedupe: true });
      assertStillAuthorized();
      updated = store.updateChat(chatId, {
        executionState: successorMode,
        historyOnlyReason: null,
        executionBinding: nextBinding,
        provider: targetProvider,
        model: targetModel ?? chat.model,
        hostNodeId,
        metadata: {
          ...(chat.metadata ?? {}),
          failoverSuccessorRef: successorRef,
          failoverRetiredRefs: retiredRefs
        }
      });
    } catch (preCommitErr) {
      const orphanBinding = { mode: successorMode, runner: targetRunner, hostNodeId, externalRef: successorRef };
      try {
        if (typeof cleanupSuccessor === "function") {
          await cleanupSuccessor({ chat, successorBinding: orphanBinding });
        } else {
          await parkOldWriter({ chat, oldBinding: orphanBinding });
        }
      } catch { /* best-effort orphan cleanup */ }
      throw preCommitErr;
    }

    if (approvalStore && typeof approvalStore.invalidateForChat === "function") {
      approvalStore.invalidateForChat(chatId, { reason: "failover_binding_retired" });
    }

    if (successorRef) {
      store.linkProvenance(chatId, {
        sourceKind: targetRunner,
        hostNodeId,
        externalId: successorRef,
        role: "failover_successor"
      });
    }

    if (typeof commitSuccessor === "function") {
      await commitSuccessor({
        chat: store.getChat(chatId) ?? updated,
        successorBinding: nextBinding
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
    clearInterval(renewTimer);
    leaseManager.release({ chatId, leaseId: lease.leaseId });
  }
}
