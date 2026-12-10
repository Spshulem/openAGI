import path from "node:path";
import { ensureDir, writeJsonAtomic, readJsonFile } from "./file-utils.js";
import { createId, nowIso } from "./utils.js";
import { resolveDataDir } from "./data-dir.js";

// Where the agent's draft-only work lands for human review — the surface
// that makes "a drafted email is waiting for you" real instead of buried
// in a session transcript.
//
// The agent, working a draft-only plan-action task, calls save_draft
// instead of sending anything. The draft sits here pending until the user
// approves / edits / discards it. Approving NEVER sends on its own —
// sending stays a separate, explicit, approval-gated action. Approve just
// means "this is good"; the user (or a later explicit step) does the send.
//
// Schema for a draft:
//   { id, taskId?, kind, title, body, recipient?, status, createdAt,
//     reviewedAt?, editedAt?, sourceMeta }
//   status: "pending" | "approved" | "discarded"
//
// Snapshot-on-write persistence (same posture as ClarificationStore).

export const DRAFT_KINDS = ["email", "message", "doc", "outline", "reply", "other"];

export class DraftStore {
  constructor({ dir, runtime } = {}) {
    this.dir = dir ?? path.join(resolveDataDir(), "drafts");
    this.runtime = runtime ?? null;
    ensureDir(this.dir);
    this.items = new Map();
    this._load();
  }

  bindRuntime(runtime) {
    this.runtime = runtime;
  }

  list({ status = "pending" } = {}) {
    const all = [...this.items.values()];
    const filtered = status ? all.filter((d) => d.status === status) : all;
    return filtered.sort((a, b) => (b.createdAt > a.createdAt ? 1 : -1));
  }

  get(id) {
    return this.items.get(id) ?? null;
  }

  /// Save a draft for review. `kind` is normalized to a known type so the
  /// UI can pick an icon; unknown kinds collapse to "other".
  add({ taskId, kind, title, body, recipient, sourceMeta } = {}) {
    const normalizedKind = DRAFT_KINDS.includes(kind) ? kind : "other";
    const normalizedTitle = String(title ?? "").trim() || "(untitled draft)";
    const normalizedBody = String(body ?? "");
    // Repeated agent execution for the same task must not create an exact
    // stack of indistinguishable drafts. Never coalesce free-standing drafts,
    // user-edited drafts, or merely similar content.
    if (taskId && normalizedBody.trim()) {
      const existing = [...this.items.values()].find((draft) =>
        draft.status === "pending" &&
        draft.taskId === taskId &&
        !draft.editedAt &&
        draft.kind === normalizedKind &&
        draft.title === normalizedTitle &&
        draft.body === normalizedBody &&
        (draft.recipient ?? null) === (recipient ?? null)
      );
      if (existing) {
        existing.sourceMeta = {
          ...(existing.sourceMeta ?? {}),
          duplicateCount: Math.max(1, Number(existing.sourceMeta?.duplicateCount) || 1) + 1,
          duplicateLastSeenAt: nowIso()
        };
        this.snapshot();
        return existing;
      }
    }
    const draft = {
      id: createId("draft"),
      taskId: taskId ?? null,
      kind: normalizedKind,
      title: normalizedTitle,
      body: normalizedBody,
      bodyRevision: 0,
      recipient: recipient ?? null,
      status: "pending",
      createdAt: nowIso(),
      reviewedAt: null,
      editedAt: null,
      sourceMeta: sourceMeta ?? {}
    };
    if (!draft.body.trim()) throw new Error("draft requires a body");
    this.items.set(draft.id, draft);
    this.snapshot();
    this.runtime?.events?.emit?.("draft-created", draft);
    return draft;
  }

  /// Edit a pending draft's body/title/recipient in place (user tweaks
  /// before approving). No-op fields are left unchanged.
  edit(id, patch = {}) {
    const d = this.items.get(id);
    if (!d || d.status !== "pending") return null;
    const nextTitle = patch.title === undefined ? d.title : String(patch.title).trim() || d.title;
    const nextBody = patch.body === undefined ? d.body : String(patch.body);
    const nextRecipient = patch.recipient === undefined ? d.recipient : patch.recipient;
    const titleChanged = nextTitle !== d.title;
    const bodyChanged = nextBody !== d.body;
    const recipientChanged = (nextRecipient ?? null) !== (d.recipient ?? null);
    // Reviewers may save the displayed value unchanged. Preserve the edit
    // history and avoid a write or event in that case.
    if (!titleChanged && !bodyChanged && !recipientChanged) return d;
    if (d.originalBody === undefined) d.originalBody = d.body;
    if (bodyChanged) d.bodyRevision += 1;
    d.title = nextTitle;
    d.body = nextBody;
    d.recipient = nextRecipient;
    d.editedAt = nowIso();
    this.snapshot();
    this.runtime?.events?.emit?.("draft-updated", d);
    return d;
  }

  approve(id) {
    return this._resolve(id, "approved");
  }

  discard(id) {
    return this._resolve(id, "discarded");
  }

  /// Mark a draft as actually sent, recording how. Only the send endpoint
  /// calls this, AFTER a real transport confirmed delivery. Accepts a
  /// pending OR approved draft (you can send straight from review).
  markSent(id, { channel, target, result } = {}) {
    const d = this.items.get(id);
    if (!d || (d.status !== "pending" && d.status !== "approved")) return null;
    d.status = "sent";
    d.reviewedAt = d.reviewedAt ?? nowIso();
    d.sentAt = nowIso();
    d.sentVia = { channel: channel ?? null, target: target ?? null };
    if (result !== undefined) d.sendResult = result;
    this.snapshot();
    this.runtime?.events?.emit?.("draft-resolved", { draft: d, status: "sent" });
    this.runtime?.grounded?.onDraftResolved?.(d, "sent");
    return d;
  }

  _resolve(id, status) {
    const d = this.items.get(id);
    if (!d || d.status !== "pending") return null;
    d.status = status;
    d.reviewedAt = nowIso();
    this.snapshot();
    this.runtime?.events?.emit?.("draft-resolved", { draft: d, status });
    this.runtime?.grounded?.onDraftResolved?.(d, status);
    return d;
  }

  snapshot() {
    writeJsonAtomic(path.join(this.dir, "snapshot.json"), {
      version: 1,
      writtenAt: nowIso(),
      items: [...this.items.values()]
    });
  }

  _load() {
    const snap = readJsonFile(path.join(this.dir, "snapshot.json"), null);
    if (!snap) return;
    for (const d of snap.items ?? []) {
      // Older drafts start a version counter at upgrade. This is a compare-
      // and-save token, not a claim about their history before the upgrade.
      d.bodyRevision ??= 0;
      this.items.set(d.id, d);
    }
  }
}
