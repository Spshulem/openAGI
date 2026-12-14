// Unified idempotent Approval & Question Card store across Paseo
// pendingPermissions, Direct runner canUseTool callbacks, and OpenAGI actions.
// Guarantees concurrent Mac + iPhone taps invoke the underlying RPC callback
// AT MOST ONCE and return { ok: true, alreadyResolved: true } on races.

import path from "node:path";
import { ensureDir, readJsonFile, writeJsonAtomic } from "../file-utils.js";
import { createCanonicalId } from "./store.js";
import { redactCodingText, stripSecretFields } from "./redact.js";

function isCodexCommand(card) {
  return card?.sourceKind === "direct:codex" && card.kind === "command" && !card.readOnlyExternal;
}

function commandCallbackRows(cards, callbackState) {
  const rows = [];
  for (const card of cards) {
    if (!isCodexCommand(card) || !["pending", "expired"].includes(card.status)) continue;
    rows.push({
      approvalId: card.approvalId,
      chatId: card.chatId,
      revision: card.revision,
      createdAt: card.createdAt,
      storedStatus: card.status,
      state: callbackState(card),
      source: "approval_store"
    });
  }
  return rows;
}

// A cold probe must not construct a coding store, quarantine a file or start a queue.
export function readStoredCodexCommandCallbacks(dir) {
  const saved = readJsonFile(path.join(dir, "approvals.json"), { cards: [] }, { quarantine: false });
  if (!Array.isArray(saved?.cards)) throw new Error("Invalid coding approval inventory");
  return commandCallbackRows(saved.cards, () => "expired");
}

export class CodingApprovalStore {
  constructor({ dir, now = () => Date.now(), onEvent = () => {} } = {}) {
    if (!dir) throw new Error("CodingApprovalStore requires dir.");
    this.dir = dir;
    ensureDir(dir);
    this.filePath = path.join(dir, "approvals.json");
    this.now = now;
    this.onEvent = onEvent;
    this.cards = new Map();
    this.handlers = new Map();
    this.inFlight = new Map();

    const saved = readJsonFile(this.filePath, { version: 1, cards: [] });
    for (const card of saved?.cards ?? []) {
      if (card?.approvalId) this.cards.set(card.approvalId, card);
    }
  }

  _save() {
    writeJsonAtomic(this.filePath, {
      version: 1,
      updatedAt: new Date(this.now()).toISOString(),
      cards: [...this.cards.values()]
    }, 0o600);
  }

  raise({
    approvalId = null,
    chatId,
    sourceKind = "paseo",
    kind = "tool",
    title,
    command = null,
    filePath = null,
    diffPreview = null,
    options = [],
    questions = null,
    readOnlyExternal = false,
    externalGuidance = null,
    onResolve = null,
    isCallbackLive = null,
    forwarded = false
  } = {}) {
    const id = approvalId ?? createCanonicalId("apr");
    const existing = this.cards.get(id);
    const handler = typeof onResolve === "function" ? { onResolve, isCallbackLive, forwarded } : null;
    if (existing) {
      // A Codex command belongs to one native request. Old IDs cannot be
      // rebound after restart or replaced while the original callback is live.
      if (existing.status === "pending" && handler && !isCodexCommand(existing)) {
        this.handlers.set(id, handler);
      }
      return { ...existing };
    }

    const isAgyStandalone = sourceKind === "antigravity" && readOnlyExternal;
    const card = {
      approvalId: id,
      chatId,
      sourceKind,
      kind,
      title: redactCodingText(title || "Approval required").text.slice(0, 160),
      command: command ? redactCodingText(command).text.slice(0, 1000) : null,
      filePath: filePath ? redactCodingText(filePath).text.slice(0, 300) : null,
      diffPreview: diffPreview ? redactCodingText(diffPreview).text.slice(0, 4000) : null,
      options: Array.isArray(options) ? options.slice(0, 6).map((o) => redactCodingText(String(o)).text.slice(0, 120)) : [],
      ...(Array.isArray(questions) && questions.length > 0 ? { questions: stripSecretFields(questions).value } : {}),
      readOnlyExternal: Boolean(readOnlyExternal),
      externalGuidance: externalGuidance ?? (isAgyStandalone ? "Approve in Antigravity app" : null),
      status: "pending",
      revision: 1,
      decision: null,
      answer: null,
      decidedBy: null,
      createdAt: new Date(this.now()).toISOString(),
      resolvedAt: null
    };

    this.cards.set(id, card);
    if (handler) this.handlers.set(id, handler);
    this._save();
    this.onEvent("coding-approval", { op: "raised", card: { ...card } });
    return { ...card };
  }

  liveCodexCommands() {
    // Saved pending records survive restart; their callbacks do not.
    return [...this.handlers.keys()].flatMap(id => {
      const c = this.cards.get(id);
      const state = this._commandCallbackState(c);
      return state === "live" || state === "forwarded" ? [{ ...c }] : [];
    });
  }

  _commandCallbackState(card) {
    if (!isCodexCommand(card)) return null;
    if (card.status === "expired") return "expired";
    if (card.status !== "pending") return null;
    if (this.inFlight.has(card.approvalId)) return "resolving";
    const handler = this.handlers.get(card.approvalId);
    if (!handler || handler.isCallbackLive?.() === false) return "expired";
    return handler.forwarded ? "forwarded" : "live";
  }

  commandCallbacks() {
    return commandCallbackRows(this.cards.values(), card => this._commandCallbackState(card));
  }

  list({ chatId = null, status = null, requireDirectHandler = false, projectCommandCallbacks = false } = {}) {
    return [...this.cards.values()]
      .filter(c => !chatId || c.chatId === chatId)
      .filter(c => !requireDirectHandler || !c.sourceKind?.startsWith("direct:") || c.readOnlyExternal
        || this.inFlight.has(c.approvalId)
        || (this.handlers.has(c.approvalId) && this._commandCallbackState(c) !== "expired"))
      .map(c => {
        const state = projectCommandCallbacks ? this._commandCallbackState(c) : null;
        return state ? { ...c, status: state === "expired" ? "expired" : c.status, callbackState: state } : { ...c };
      })
      .filter(c => !status || c.status === status)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  get(approvalId) {
    const c = this.cards.get(approvalId);
    return c ? { ...c } : null;
  }

  invalidateByIds(approvalIds, { reason = "execution_binding_retired" } = {}) {
    const idSet = approvalIds instanceof Set
      ? approvalIds
      : new Set(Array.isArray(approvalIds) ? approvalIds : []);
    if (idSet.size === 0) return [];
    const invalidated = [];
    const nowIso = new Date(this.now()).toISOString();
    for (const id of idSet) {
      const card = this.cards.get(id);
      if (!card || card.status !== "pending") continue;
      this.handlers.delete(card.approvalId);
      card.status = "expired";
      card.decision = null;
      card.answer = null;
      card.decidedBy = reason;
      card.revision += 1;
      card.resolvedAt = nowIso;
      invalidated.push({ ...card });
      this.onEvent("coding-approval", { op: "expired", card: { ...card } });
    }
    if (invalidated.length > 0) this._save();
    return invalidated;
  }

  invalidateForChat(chatId, { reason = "execution_binding_retired" } = {}) {
    if (!chatId) return [];
    const invalidated = [];
    const nowIso = new Date(this.now()).toISOString();
    for (const card of this.cards.values()) {
      if (card.chatId !== chatId || card.status !== "pending") continue;
      this.handlers.delete(card.approvalId);
      card.status = "expired";
      card.decision = null;
      card.answer = null;
      card.decidedBy = reason;
      card.revision += 1;
      card.resolvedAt = nowIso;
      invalidated.push({ ...card });
      this.onEvent("coding-approval", { op: "expired", card: { ...card } });
    }
    if (invalidated.length > 0) this._save();
    return invalidated;
  }

  async resolve(approvalId, { decision, answer = null, decidedBy = "owner", expectedRevision = null } = {}) {
    const card = this.cards.get(approvalId);
    if (!card) return { ok: false, status: 404, error: "approval_not_found" };
    if (card.readOnlyExternal) {
      return {
        ok: false,
        status: 409,
        error: "external_approval_only",
        guidance: card.externalGuidance ?? "Approve in external app"
      };
    }
    if (card.status !== "pending") {
      return { ok: true, alreadyResolved: true, card: { ...card } };
    }
    if (expectedRevision != null && card.revision !== expectedRevision) {
      return { ok: false, status: 409, error: "revision_conflict", currentRevision: card.revision };
    }

    // Coalesce concurrent Mac + iPhone taps so the downstream RPC executes ONCE!
    if (this.inFlight.has(approvalId)) {
      const shared = await this.inFlight.get(approvalId);
      if (!shared?.ok) return { ...shared };
      return { ok: true, alreadyResolved: true, card: { ...this.cards.get(approvalId) } };
    }

    const work = (async () => {
      const handler = this.handlers.get(approvalId);
      if (!handler || (isCodexCommand(card) && handler.isCallbackLive?.() === false)) {
        return {
          ok: false,
          status: 503,
          error: "approval_handler_unavailable",
          detail: isCodexCommand(card)
            ? "This Codex command callback has expired. Review a new request in the owning chat."
            : "No live downstream provider handler is attached for this approval (provider must reconnect and re-emit)."
        };
      }
      const handlerRes = await handler.onResolve({ approvalId, decision, answer, decidedBy });
      this.handlers.delete(approvalId);
      const safeAnswer = answer == null
        ? null
        : (typeof answer === "string"
            ? redactCodingText(answer).text
            : stripSecretFields(answer).value);
      const safeDecision = typeof decision === "string"
        ? redactCodingText(decision).text
        : (decision && typeof decision === "object" ? stripSecretFields(decision).value : decision);
      const isDenied = handlerRes?.behavior === "deny"
        || /^(?:deny|denied|decline|declined|reject|rejected|cancel|cancelled|no)$/i.test(String(decision ?? "").trim());
      card.status = isDenied ? "denied" : "approved";
      card.decision = safeDecision;
      card.answer = safeAnswer;
      card.decidedBy = decidedBy;
      card.revision += 1;
      card.resolvedAt = new Date(this.now()).toISOString();
      this._save();
      this.onEvent("coding-approval", { op: "resolved", card: { ...card } });
      return { ok: true, alreadyResolved: false, card: { ...card } };
    })();

    this.inFlight.set(approvalId, work);
    try {
      return await work;
    } finally {
      this.inFlight.delete(approvalId);
    }
  }
}
