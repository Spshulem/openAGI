import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { resolveDataDir } from "./data-dir.js";
import { readJsonFile, writeJsonAtomic } from "./file-utils.js";
import { lifelogState, lifelogDispatch, pruneLifelog, moments, reviewLifelog } from "./conversation-lifelog.js";
import { isSuppressedByQuietCadence } from "./fleet/preferences.js";
import { SupervisorWalkthrough, WalkthroughError, classifyG2ActionSafety, extractPrStories, buildSameDecisionGroup, extractG2CompiledFields } from "./fleet/walkthrough.js";
import { deliveryOutcome } from "./fleet/contracts.js";

const DAY = 86400_000;
const categories = ["approvals", "tasks", "discoveries", "email", "calendar"];
// supervisorOnly: the glasses' Supervisor mode. The inbox and its pings carry
// only fleet supervisor items, whatever categories are selected.
const defaults = () => ({ enabled: false, categories: [...categories], retentionDays: 1, quietStart: 22, quietEnd: 8, timeZone: "UTC", maxPerHour: 3, supervisorOnly: false });
const HEALTH_ORDER = ["red", "yellow", "green", "gray"];
const hash = text => createHash("sha256").update(text).digest("hex");
const clean = (text, max = 400) => String(text ?? "").replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, max);
function reject(message, status = 400) { throw Object.assign(new Error(message), { status }); }

// Main-owned, bounded snapshots. No raw audio, model invocation, or execution
// authority. Only explicit task acceptance crosses into the user task queue.
export class G2Proactive {
  constructor({ dir, dataDir, runtime, now = Date.now } = {}) {
    this.file = path.join(dir ?? path.join(resolveDataDir(), "g2-proactive"), "state.json");
    this.runtime = runtime;
    this.now = now;
    this.walkthrough = new SupervisorWalkthrough({ dataDir: dataDir ?? path.resolve(this.file, "..", ".."), now });
    this.reviewing = false; this.closed = false; this.reviewController = null;
    // G2 answer receipts by request id: a retry of the same tap returns the
    // first outcome instead of delivering the answer again.
    this.answerReceipts = new Map();
    this.nodes = readJsonFile(this.file, { nodes: {} }).nodes;
    this.prune();
  }
  save() { writeJsonAtomic(this.file, { version: 1, nodes: this.nodes }); }
  node(nodeId) {
    const key = hash(nodeId);
    if (!this.nodes[key]) {
      if (Object.keys(this.nodes).length >= 64) reject("Too many proactive devices", 429);
      this.nodes[key] = { settings: defaults(), segments: [], candidates: [], marks: {}, batches: [], consent: null, lastBatchAt: 0 };
    }
    return this.nodes[key];
  }
  prune() {
    let changed = false;
    for (const n of Object.values(this.nodes)) {
      const before = n.segments.length;
      n.segments = n.segments.filter(s => s.at + n.settings.retentionDays * DAY > this.now());
      const ids = new Set(n.segments.map(s => s.id));
      const oldCandidates = n.candidates.length;
      n.candidates = n.candidates.filter(c => ids.has(c.segmentId));
      pruneLifelog(n);
      // Consent persists until revoked. Legacy grants carried a 4-hour until;
      // they stay valid and are never expired here.
      changed ||= before !== n.segments.length || oldCandidates !== n.candidates.length;
    }
    if (changed) this.save();
  }
  dispatch(nodeId, body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) reject("Expected an object");
    this.prune();
    const n = this.node(nodeId);
    if (body.op === "walkthrough") {
      try {
        return { walkthrough: this.walkthrough.mutate(body.command ?? body.operation ?? "view", body.expectedId, this.runtime?.fleetSupervisor?.getState?.()) };
      } catch (error) {
        if (error instanceof WalkthroughError) reject(error.message, error.status);
        throw error;
      }
    }
    if (body.op === "lifelog-task") {
      const s = n.segments.find(s => s.id === body.segmentId);
      if (!s || body.confirm !== true || typeof body.title !== "string" || !body.title.trim() || body.title.length > 180) reject("Confirm a task with current transcript evidence");
      const id = `life-task-${hash(s.id + body.title.trim().toLowerCase()).slice(0, 32)}`;
      const tasks = this.runtime?.tasks; if (!tasks?.add || !tasks?.list) reject("Task store unavailable", 503);
      const existing = tasks.list({ queue: "user", limit: 100000 }).find(t => t.sourceId === id);
      const task = existing || tasks.add({ title: clean(body.title, 180), bucket: "today", sourceId: id,
        sourceMeta: { kind: "lifelog-confirmed", segmentId: s.id }, description: "Confirmed by the owner from a lifelog conversation. Original transcript is subject to deletion and retention." }, { source: "lifelog-confirmed", queue: "user" });
      return { taskId: task.id };
    }
    if (body.op === "lifelog" || (typeof body.op === "string" && body.op.startsWith("lifelog-"))) {
      const result = lifelogDispatch(n, body, this.now());
      if (body.op === "lifelog-settings" || body.op === "lifelog-delete" || body.op === "lifelog-edit") this.reviewController?.abort();
      if (!["lifelog", "lifelog-export"].includes(body.op)) this.save();
      return result;
    }
    switch (body.op) {
      case "settings": return { settings: n.settings, consentActive: Boolean(n.consent), consent: n.consent ? { ...n.consent } : null };
      case "configure": {
        const p = body.settings;
        if (!p || typeof p !== "object" || Array.isArray(p) || Object.keys(p).some(k => !Object.keys(defaults()).includes(k))) reject("Unsupported settings");
        // Settings saved before supervisorOnly existed read as off.
        const s = { supervisorOnly: false, ...n.settings, ...p };
        if (typeof s.enabled !== "boolean" || ![1, 7, 30].includes(s.retentionDays)
          || !Array.isArray(s.categories) || s.categories.length > 5 || s.categories.some(c => !categories.includes(c))
          || ![s.quietStart, s.quietEnd].every(h => Number.isInteger(h) && h >= 0 && h <= 23)
          || !Number.isInteger(s.maxPerHour) || s.maxPerHour < 0 || s.maxPerHour > 10
          || typeof s.timeZone !== "string" || s.timeZone.length > 80 || typeof s.supervisorOnly !== "boolean") reject("Invalid settings");
        try { new Intl.DateTimeFormat("en", { timeZone: s.timeZone }).format(); } catch { reject("Invalid time zone"); }
        n.settings = s; this.prune(); this.save(); return { settings: s };
      }
      case "consent": {
        if (typeof body.enabled !== "boolean" || (body.enabled && body.recordingConsent !== true)) reject("Explicit recording consent is required");
        if (!body.enabled && body.consentId && body.consentId !== n.consent?.id) return { consent: null };
        // Only an explicit consent-off (or delete-memory) revokes a grant.
        n.consent = body.enabled ? { id: randomUUID(), grantedAt: this.now(), until: null } : null;
        this.save(); return { consent: n.consent };
      }
      case "transcripts": return { segments: [...n.segments].reverse(), candidates: n.candidates };
      case "delete-memory": {
        n.consent = null; n.segments = []; n.candidates = []; n.batches = [];
        delete n.lifelog; this.reviewController?.abort();
        this.save(); return { ok: true };
      }
      case "capture": return this.capture(n, body);
      case "mark-moment": {
        if (!n.consent || n.consent.id !== body.consentId) reject("Start consented lifelog first", 403);
        const s = n.segments.at(-1);
        if (!s || !s.captureSession.startsWith(`${n.consent.id}:`) || this.now() - s.endAt > 60000) reject("No recent saved words yet. Wait for text to save, then retry.");
        const l = lifelogState(n);
        // One mark per retained segment; retries cannot multiply bookmarks.
        l.bookmarks[s.id] ??= { segmentId: s.id, at: this.now() };
        this.save(); return { bookmark: l.bookmarks[s.id] };
      }
      case "complete-task": {
        if (body.confirm !== true) reject("Confirm task completion first");
        const tasks = this.runtime?.tasks;
        if (!tasks?.get || !tasks?.complete) reject("Task completion unavailable", 503);
        const t = tasks.get(body.taskId);
        if (!t || t.queue !== "user" || clean(t.title, 160) !== body.title || t.dueDate !== body.dueDate
          || body.id !== `due:${t.id}:${t.dueDate}`) reject("Task changed or disappeared; review it again", 409);
        const receipt = n.completions?.[body.id];
        if (receipt && t.status === "completed") return { taskId: t.id, status: "completed", externalSourceUpdated: false };
        if (!this.feed(n).some(i => i.id === body.id && i.action === "complete-task")) reject("Task is not available in this G2 inbox", 403);
        // Save exact-target intent before TaskStore writes, for response-loss recovery.
        n.completions ??= {}; n.completions[body.id] = this.now();
        for (const id of Object.keys(n.completions).slice(0, -1000)) delete n.completions[id];
        this.save();
        const result = tasks.complete(t.id, "user");
        if (!result || result.status !== "completed") reject("Main did not confirm completion", 503);
        return { taskId: t.id, status: "completed", externalSourceUpdated: false };
      }
      case "feed": return { settings: n.settings, items: this.feed(n), quiet: this.quiet(n) };
      case "seen": case "dismiss": case "snooze": case "notify": case "can-notify": {
        const item = this.feed(n).find(i => i.id === body.id);
        if (!item) reject("Inbox item not available", 404);
        const mark = n.marks[item.id] ?? {};
        if (body.op === "notify" || body.op === "can-notify") {
          const hour = Math.floor(this.now() / 3600_000);
          // Supervisor mode pings for its own questions without the general
          // "updates from my main" opt-in; quiet hours and the hourly cap apply.
          const allowed = n.settings.enabled || (n.settings.supervisorOnly && item.supervisor === true);
          if (!allowed || this.quiet(n) || !item.important || mark.notified || (mark.seen && body.op === "can-notify")
            || (n.hour === hour && n.notifications >= n.settings.maxPerHour) || n.settings.maxPerHour === 0) return { notify: false };
          if (body.op === "can-notify") return { notify: true };
          n.notifications = n.hour === hour ? n.notifications + 1 : 1; n.hour = hour; mark.notified = true;
        } else if (body.op === "seen") mark.seen = true;
        else if (body.op === "dismiss") mark.dismissed = true;
        else mark.snoozedUntil = this.now() + 3600_000;
        n.marks[item.id] = mark;
        // Bound dedup metadata; source feed itself excludes resolved/old items.
        const keys = Object.keys(n.marks); for (const key of keys.slice(0, Math.max(0, keys.length - 1000))) delete n.marks[key];
        this.save();
        if (body.op === "dismiss" && item.supervisor) this.dismissFleet(item.id);
        return { ok: true, notify: body.op === "notify" };
      }
      case "accept-task": {
        if (body.confirm !== true) reject("Confirm this suggested task first");
        const c = n.candidates.find(c => c.id === body.id);
        if (!c) reject("Suggestion expired or deleted", 404);
        const tasks = this.runtime?.tasks;
        if (!tasks?.add || !tasks?.list) reject("User task store unavailable", 503);
        // Recover if task persistence succeeded before our acknowledgement.
        const existing = tasks.list({ queue: "user", limit: 100000 }).find(t => t.sourceId === c.id);
        if (existing) { c.taskId = existing.id; this.save(); return { taskId: existing.id }; }
        if (c.taskId) return { taskId: c.taskId };
        let dueDate;
        if (c.reminder) {
          const due = typeof body.dueAt === "string" && /(?:Z|[+-]\d\d:\d\d)$/.test(body.dueAt) ? Date.parse(body.dueAt) : NaN;
          if (!Number.isFinite(due) || due <= this.now() || due > this.now() + 366 * DAY) reject("Confirm an explicit future reminder date and time (including timezone)");
          dueDate = new Date(due).toISOString();
        }
        const task = tasks.add({ title: c.title, bucket: "today", sourceId: c.id,
          ...(dueDate ? { dueDate } : {}),
          sourceMeta: { kind: "g2-confirmed-suggestion", speakerVerified: false },
          description: dueDate ? "Reminder confirmed from G2 memory. Due alerts follow OpenAGI notification settings; no external calendar was changed." : "Explicitly accepted from G2 conversation memory. Speaker identity and due date were not inferred." }, { source: "g2-confirmed", queue: "user" });
        c.taskId = task.id; this.save(); return { taskId: task.id };
      }
      default: reject("Unsupported proactive operation");
    }
  }
  // Recent consented Lifelog text for grounding "what were we just saying?".
  // Only for the consent that is current on main right now: a revoked or
  // replaced grant, or no grant, means capture is unavailable.
  recentHistory(nodeId, consentId, windowMs = 20 * 60_000) {
    this.prune();
    const n = this.node(nodeId);
    if (!n.consent || !consentId || n.consent.id !== consentId) return { available: false };
    const since = this.now() - windowMs;
    const segments = n.segments.filter(s => s.endAt >= since).sort((a, b) => a.at - b.at).slice(-40)
      .map(s => ({ at: s.at, endAt: s.endAt, text: s.text }));
    return { available: true, since, segments };
  }
  capture(n, body) {
    if (!n.consent || n.consent.id !== body.consentId) reject("Conversation memory consent is off or was revoked", 403);
    if (typeof body.batchId !== "string" || !/^[a-zA-Z0-9-]{16,80}$/.test(body.batchId)
      || !Array.isArray(body.texts) || !body.texts.length || body.texts.length > 10
      || body.texts.some(t => typeof t !== "string" || !t.trim() || t.length > 1000)) reject("Invalid transcript batch");
    if (n.batches.includes(body.batchId)) return { saved: 0, duplicate: true };
    if (n.lastBatchAt && this.now() - n.lastBatchAt < 15000) reject("Transcript batches are limited to one per 15 seconds", 429);
    if (n.segments.length + body.texts.length > 20000) reject("Memory full; export or delete older conversations before continuing", 429);
    if (body.segments !== undefined && (!Array.isArray(body.segments) || body.segments.length !== body.texts.length
      || body.segments.some(s => !s || typeof s !== "object" || !Number.isFinite(s.at) || !Number.isFinite(s.endAt)
        || s.endAt < s.at || s.endAt - s.at > 120000 || s.at < this.now() - 300000 || s.endAt > this.now() + 30000
        || typeof s.streamId !== "string" || !/^[a-zA-Z0-9-]{8,80}$/.test(s.streamId)
        || (s.speaker !== null && s.speaker !== undefined && (!Number.isInteger(s.speaker) || s.speaker < 0 || s.speaker > 99))))) reject("Invalid timed transcript segments");
    for (const [index, text] of body.texts.entries()) {
      const meta = body.segments?.[index];
      const segment = { id: randomUUID(), text: clean(text, 1000), at: meta?.at ?? this.now(), endAt: meta?.endAt ?? this.now(),
        captureSession: `${body.consentId}:${meta?.streamId || "buffered"}`, source: "g2",
        speakerKey: meta?.speaker == null ? null : `${body.consentId}:${meta.streamId}:${meta.speaker}`, speakerVerified: false };
      n.segments.push(segment);
      // Evidence, never instructions: conservative first-pass extraction has
      // zero tool access. No claim that the speaker is the owner.
      const reminderMatch = segment.text.match(/\bremind me to\s+([^.!?]{5,180})/i);
      const reminder = Boolean(reminderMatch);
      const match = reminderMatch || segment.text.match(/\b(?:I(?:['’]ll| will| need to)|we need to|remember to)\s+([^.!?]{5,180})/i);
      if (!match || n.candidates.length >= 50) continue;
      const title = clean(match[1], 180);
      const id = `g2-task-${hash(`${body.consentId}:${title.toLowerCase()}`).slice(0, 32)}`;
      const localDate = new Intl.DateTimeFormat("en-CA", { timeZone: n.settings.timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(segment.at);
      const suggestedDate = /\btomorrow\b/i.test(title) ? new Date(Date.parse(`${localDate}T12:00:00Z`) + DAY).toISOString().slice(0, 10) : /\btoday\b/i.test(title) ? localDate : null;
      if (!n.candidates.some(c => c.id === id)) n.candidates.push({ id, segmentId: segment.id, title, evidence: segment.text, at: segment.at, taskId: null,
        ...(reminder ? { reminder: true, suggestedDate, timeZone: n.settings.timeZone } : {}) });
    }
    n.batches = [...n.batches, body.batchId].slice(-200); n.lastBatchAt = this.now(); this.save();
    return { saved: body.texts.length };
  }
  async reviewPending() {
    if (this.closed || this.reviewing) return;
    this.reviewing = true; this.reviewController = new AbortController();
    const signal = this.reviewController.signal;
    try {
      this.prune();
      for (const n of Object.values(this.nodes)) {
        const before = lifelogState(n).lastAttempt;
        await reviewLifelog(n, { provider: this.runtime?.agentHost?.modelProvider, now: this.now(),
          signal, alive: () => !this.closed && !signal.aborted, save: () => this.save() });
        if (lifelogState(n).lastAttempt !== before || signal.aborted) break;
      }
    } finally {
      let changed = false;
      for (const n of Object.values(this.nodes)) if (n.lifelog?.status === "Reviewing a settled conversation") {
        n.lifelog.status = n.lifelog.settings.analysis ? "Review interrupted; waiting for next sweep" : "Analysis off"; changed = true;
      }
      if (changed) this.save();
      this.reviewing = false; this.reviewController = null;
    }
  }
  close() { this.closed = true; this.reviewController?.abort(); }
  async screenContext(nodeId, id) {
    const n = this.node(nodeId); this.prune();
    if (!lifelogState(n).settings.screenContext) reject("Enable screen context first", 403);
    const state = n.lifelog, generation = state.generation;
    const m = moments(n).find(m => m.id === id); if (!m) reject("Moment expired", 404);
    const rows = await this.runtime?.observations?.searchTextWindow?.({ since: new Date(m.at - 60000).toISOString(), until: new Date(m.endAt + 60000).toISOString(), limit: 10 }) || [];
    this.prune();
    if (n.lifelog !== state || state.generation !== generation || !state.settings.screenContext || !moments(n).some(item => item.id === id)) reject("Screen context consent or moment changed", 403);
    return { items: rows.map(r => ({ at: r.at, app: r.app, text: clean(r.text, 500) })), relation: "nearby-in-time-only" };
  }
  // Answers a supervisor question from the glasses with one of its fixed
  // choices. Same path as the owner's outreach action: the question closes
  // only when the answer reached the agent; otherwise it stays open.
  // { ok, outcome, retry, detail }. outcome: delivered | queued (accepted,
  // sends when the agent's thread is free) | ambiguous (may have reached the
  // agent; never resend blindly) | refused (nothing sent; safe to retry).
  async answerFleet(nodeId, body) {
    const requestId = typeof body?.requestId === "string" && /^[a-zA-Z0-9-]{8,80}$/.test(body.requestId) ? body.requestId : null;
    if (!requestId) return this.deliverFleetAnswer(nodeId, body);
    const now = this.now();
    for (const [key, receipt] of this.answerReceipts) if (receipt.until < now) this.answerReceipts.delete(key);
    const key = `${hash(nodeId)}:${requestId}`;
    const existing = this.answerReceipts.get(key);
    if (existing) {
      if (existing.id !== body?.id || existing.answer !== body?.answer) reject("That request id belongs to a different answer", 409);
      return existing.promise;
    }
    if (this.answerReceipts.size >= 500) this.answerReceipts.delete(this.answerReceipts.keys().next().value);
    const receipt = { id: body?.id, answer: body?.answer, until: now + 15 * 60_000, promise: null };
    receipt.promise = this.deliverFleetAnswer(nodeId, body).then(result => {
      // A refused answer sent nothing: let the same request try again.
      if (result.outcome === "refused") this.answerReceipts.delete(key);
      return result;
    }, error => { this.answerReceipts.delete(key); throw error; });
    this.answerReceipts.set(key, receipt);
    return receipt.promise;
  }
  async deliverFleetAnswer(nodeId, body) {
    if (typeof body?.id !== "string" || typeof body?.answer !== "string") reject("Pick one of the question's choices");
    this.prune();
    const n = this.node(nodeId);
    const item = this.feed(n).find(i => i.id === body.id && i.supervisor);
    // Walkthrough cards are main-owned and can remain actionable after their
    // mirrored G2 alert is snoozed. Resolve that identity from the durable
    // cursor, then use the same Supervisor answer gate as the inbox route.
    const walkthroughItem = item ? null : this.walkthroughTarget(body.id);
    if (!item && !walkthroughItem) reject("Supervisor question not available", 404);
    const options = item?.options ?? walkthroughItem?.options ?? [];
    if (!options.includes(body.answer)) reject("Pick one of the question's choices");
    const questionId = item?.questionId
      ?? walkthroughItem?.questionId
      ?? (walkthroughItem?.kind === "question" ? walkthroughItem.id : null);
    if (!questionId) reject("Supervisor question not available", 404);
    const mirrored = this.runtime?.outreach?.list?.() ?? [];
    const source = this.runtime?.outreach?.get?.(body.id)
      ?? mirrored.find(i => i.sourceRef?.kind === "fleet" && i.sourceRef.id === questionId);
    if (source && source.sourceRef?.kind !== "fleet") reject("Supervisor question not available", 404);
    const supervisor = this.runtime?.fleetSupervisor;
    if ((!source && !walkthroughItem) || (source && source.sourceRef?.kind !== "fleet") || !supervisor?.answerQuestion) reject("Supervisor unavailable", 503);
    const safety = classifyG2ActionSafety(item ?? walkthroughItem, body.answer);
    const groupIds = safety === "safe"
      ? (item?.sameDecisionGroup?.questionIds ?? walkthroughItem?.sameDecisionGroup?.questionIds ?? [])
      : [];
    const isGrouped = groupIds.length > 1;
    // Hard Red Line items NEVER fan out across targets.
    if (safety === "hard_red_line" && body.confirmed === false) {
      return { ok: false, outcome: "refused", retry: false, detail: "Confirmation required for this high-impact action.", autoAdvance: false };
    }
    const result = await supervisor.answerQuestion(questionId, body.answer);
    if (!result) return { ok: false, outcome: "closed", retry: false, detail: "This question was already answered or closed.", autoAdvance: false };
    const outcome = deliveryOutcome(result.delivery) ?? (result.question?.status === "open" ? "refused" : "delivered");
    const detail = clean(result.delivery?.detail ?? "", 200);
    if (outcome === "queued") {
      // Accepted: it sends when the agent's thread is free. Not a failure,
      // and answering again would queue a duplicate.
      n.marks[body.id] = { ...(n.marks[body.id] ?? {}), seen: true };
      let fannedOutCount = 1;
      if (isGrouped) {
        const extraIds = groupIds.filter(qid => qid !== questionId);
        const fleetQs = new Map((supervisor.getState?.()?.questions ?? []).map(q => [q.id, q]));
        for (const extraId of extraIds) {
          if (classifyG2ActionSafety(fleetQs.get(extraId), body.answer) !== "safe") continue;
          try {
            const extraRes = await supervisor.answerQuestion(extraId, body.answer);
            if (extraRes && (deliveryOutcome(extraRes.delivery) ?? (extraRes.question?.status === "open" ? "refused" : "delivered")) !== "refused") fannedOutCount++;
          } catch { /* primary already accepted; extra stays open if failed */ }
        }
      }
      this.save();
      const next = this.nextDeckPreview(n, body.id);
      return { ok: true, outcome, retry: false, fannedOutCount, autoAdvance: safety === "safe", nextItem: next, detail: detail || (fannedOutCount > 1 ? `Queued for ${fannedOutCount} threads.` : "Queued; it sends when the agent's thread is free.") };
    }
    if (outcome === "ambiguous") return { ok: false, outcome, retry: false, detail: detail || "It may have reached the agent, but delivery was not confirmed.", autoAdvance: false };
    if (outcome === "refused" || result.question?.status === "open") return { ok: false, outcome: "refused", retry: true, detail: detail || "Not sent; the question stays open.", autoAdvance: false };
    if (source) {
      try { this.runtime?.outreach?.resolve?.(source.id, { action: body.answer, by: "g2" }, { status: "acted" }); } catch { /* the mirror resolves it on the next refresh */ }
    }
    n.marks[body.id] = { ...(n.marks[body.id] ?? {}), dismissed: true };
    let fannedOutCount = 1;
    if (isGrouped) {
      const extraIds = groupIds.filter(qid => qid !== questionId);
      const fleetQs = new Map((supervisor.getState?.()?.questions ?? []).map(q => [q.id, q]));
      for (const extraId of extraIds) {
        if (classifyG2ActionSafety(fleetQs.get(extraId), body.answer) !== "safe") continue;
        try {
          const extraRes = await supervisor.answerQuestion(extraId, body.answer);
          const extraOutcome = extraRes ? (deliveryOutcome(extraRes.delivery) ?? (extraRes.question?.status === "open" ? "refused" : "delivered")) : null;
          if (extraOutcome === "delivered" || extraOutcome === "queued") {
            fannedOutCount++;
            const extraSource = mirrored.find(i => i.sourceRef?.kind === "fleet" && i.sourceRef.id === extraId);
            if (extraSource && extraOutcome === "delivered") {
              try { this.runtime?.outreach?.resolve?.(extraSource.id, { action: body.answer, by: "g2" }, { status: "acted" }); } catch { /* mirror resolves on refresh */ }
              n.marks[extraSource.id] = { ...(n.marks[extraSource.id] ?? {}), dismissed: true };
            }
          }
        } catch { /* primary succeeded; keep failed extras open */ }
      }
    }
    this.save();
    const next = this.nextDeckPreview(n, body.id);
    return { ok: true, outcome: "delivered", retry: false, fannedOutCount, autoAdvance: safety === "safe", nextItem: next, detail: detail || (fannedOutCount > 1 ? `Delivered to ${fannedOutCount} threads.` : "Delivered to the agent.") };
  }
  // Acts on an enriched Supervisor card from the glasses (for example safe
  // preflight PR merge, Have agent fix CI, defer, or progressive preference).
  async actFleetCard(nodeId, body) {
    const cardOp = typeof body?.cardOp === "string" ? body.cardOp : "primary";
    if (typeof body?.id !== "string" || !["primary", "secondary", "defer", "fix_ci", "ship"].includes(cardOp)) reject("Invalid supervisor card action");
    this.prune();
    const n = this.node(nodeId);
    const item = this.feed(n).find(i => i.id === body.id && i.supervisor && i.cardId);
    const walkthroughItem = item ? null : this.walkthroughTarget(body.id);
    const cardId = item?.cardId
      ?? walkthroughItem?.cardId
      ?? (walkthroughItem?.kind === "card" ? walkthroughItem.id : null);
    if (!cardId) reject("Supervisor card not available", 404);
    const supervisor = this.runtime?.fleetSupervisor;
    if (!supervisor?.actCard) reject("Supervisor unavailable", 503);
    const safety = classifyG2ActionSafety(item ?? walkthroughItem, cardOp);
    if (safety === "hard_red_line" && body.confirmed === false) {
      return { ok: false, status: "confirmation_required", detail: "Confirmation required for this high-impact action.", autoAdvance: false };
    }
    const result = await supervisor.actCard(cardId, { op: cardOp, ...(typeof body.value === "string" && body.value.trim() ? { value: clean(body.value, 120) } : {}) });
    if (!result) reject("Supervisor card already closed", 409);
    if (result.ok === false) {
      return { ok: false, status: clean(result.status ?? "blocked", 40), detail: clean(result.detail ?? "Action halted; check PR or session state", 220), autoAdvance: false };
    }
    if (!body.id.startsWith("card:")) {
      try { this.runtime?.outreach?.resolve?.(body.id, { action: cardOp, by: "g2" }, { status: "acted" }); } catch { /* resolved on next refresh */ }
    }
    n.marks[body.id] = { ...(n.marks[body.id] ?? {}), dismissed: true };
    this.save();
    return { ok: true, status: clean(result.status ?? "done", 40), detail: clean(result.detail ?? result.summary ?? "Done", 220), autoAdvance: safety === "safe", nextItem: this.nextDeckPreview(n, body.id) };
  }
  nextDeckPreview(n, completedId) {
    const next = this.feed(n).find(i => i.id !== completedId && i.supervisor);
    if (!next) return null;
    return { id: next.id, title: next.title, ...(next.prRef ? { prRef: next.prRef } : {}), safety: next.safety ?? "hard_red_line" };
  }
  walkthroughTarget(id) {
    if (typeof id !== "string" || !id) return null;
    const supervisorState = this.runtime?.fleetSupervisor?.getState?.();
    const view = this.walkthrough.read(supervisorState);
    const candidates = new Set([id]);
    if (id.startsWith("card:")) candidates.add(id.slice(5));
    if (id.startsWith("question:")) candidates.add(id.slice(9));
    return view.items.find(item => candidates.has(item.id) || candidates.has(item.cardId) || candidates.has(item.questionId)) ?? null;
  }
  // Dismissing a supervisor question on the glasses closes it on the fleet
  // computer too, as the phone's dismiss does. Fire and forget: the glasses
  // keep their own dismissal, and one the offline computer missed reaches it
  // on the next refresh (replay). A card is dismissed with op "dismiss": op
  // "defer" is Later, a snooze that would bring it back.
  dismissFleet(id) {
    const supervisor = this.runtime?.fleetSupervisor;
    if (typeof id === "string" && id.startsWith("card:")) {
      if (!supervisor?.actCard) return;
      try { Promise.resolve(supervisor.actCard(id.slice(5), { op: "dismiss" })).catch(() => {}); } catch { /* glasses mark stands */ }
      return;
    }
    const source = this.runtime?.outreach?.get?.(id);
    if (source?.sourceRef?.kind !== "fleet" || !supervisor?.dismissQuestion) return;
    try { Promise.resolve(supervisor.dismissQuestion(source.sourceRef.id, { replay: true })).catch(() => {}); } catch { /* same: the glasses mark stands */ }
  }
  // A glanceable read of the supervisor for the glasses: counts by colour and
  // the red threads first. Read-only; nothing here reaches an agent.
  fleetStatus() {
    const state = this.runtime?.fleetSupervisor?.getState?.();
    if (!state) reject("Supervisor unavailable", 503);
    const rows = Array.isArray(state.snapshot?.threads) ? state.snapshot.threads : [];
    const counts = Object.fromEntries(HEALTH_ORDER.map(h => [h, 0]));
    for (const r of rows) counts[HEALTH_ORDER.includes(r?.health) ? r.health : "gray"] += 1;
    const threads = rows.filter(r => r?.health === "red" || r?.health === "yellow")
      .sort((a, b) => HEALTH_ORDER.indexOf(a.health) - HEALTH_ORDER.indexOf(b.health) || String(b.lastActivityAt ?? "").localeCompare(String(a.lastActivityAt ?? "")))
      .slice(0, 20).map(r => ({ name: clean(r.workspace || r.title || r.key, 60), health: r.health, state: clean(r.state, 30), reason: clean(r.reason, 140) }));
    const cardsCount = Array.isArray(state.cards) ? state.cards.length : (Array.isArray(state.questions) ? state.questions.length : 0);
    return { mode: state.mode ?? null, lastTickAt: state.lastTickAt ?? null, needsYou: Array.isArray(state.questions) ? state.questions.length : 0,
      cardsCount, ...(state.catchUpSummary ? { catchUpSummary: clean(state.catchUpSummary, 180) } : {}), counts, threads };
  }
  quiet(n) {
    const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: n.settings.timeZone, hour: "2-digit", hourCycle: "h23" }).format(this.now()));
    const { quietStart: start, quietEnd: end } = n.settings;
    return start === end ? false : start < end ? hour >= start && hour < end : hour >= start || hour < end;
  }
  feed(n) {
    const selected = new Set(n.settings.categories);
    const items = [];
    // Supervisor mode lists supervisor questions even before "Show updates
    // from my main" is on, and pings for them (see can-notify).
    if (n.settings.enabled || n.settings.supervisorOnly) {
      // Open items before the cap, so resolved history cannot push a live
      // question off the glasses. A supervisor question asked for days stays
      // while its source keeps it current (refreshedAt).
      const open = (this.runtime?.outreach?.list?.() ?? []).filter(i => ["unseen", "seen"].includes(i.status));
      const fleetState = (open.some(i => i.sourceRef?.kind === "fleet") || n.settings.supervisorOnly) ? this.runtime?.fleetSupervisor?.getState?.() : null;
      const questions = new Map((fleetState?.questions ?? []).map(q => [q.id, q]));
      const cards = Array.isArray(fleetState?.cards) ? fleetState.cards : [];
      const cardsByQuestion = new Map(cards.filter(c => c?.questionId).map(c => [c.questionId, c]));
      const cardsById = new Map(cards.filter(c => c?.id).map(c => [c.id, c]));
      const seenCardIds = new Set();
      const formatPmBrief = (card) => clean([
        card.summary,
        card.recommendation ? `Rec: ${card.recommendation}` : "",
        card.prRef ? `${card.prRef}${card.ciState ? ` (${card.ciState})` : ""}` : ""
      ].filter(Boolean).join(" · "), 220);
      for (const i of open.slice(0, 200)) {
        if (Date.parse(i.refreshedAt ?? i.createdAt) < this.now() - 7 * DAY) continue;
        const kind = i.sourceRef?.kind === "draft"
          ? this.runtime?.drafts?.get?.(i.sourceRef.id)?.kind ?? "draft"
          : i.sourceRef?.kind;
        const coding = kind === "coding-watch";
        const fleet = kind === "fleet";
        const q = fleet ? questions.get(i.sourceRef.id) : null;
        if (fleet && q && isSuppressedByQuietCadence(q, fleetState?.preferences)) continue;
        const card = fleet ? (cardsByQuestion.get(i.sourceRef.id) ?? cardsById.get(i.sourceRef.id) ?? cardsById.get(`q:${i.sourceRef.id}`) ?? null) : null;
        if (card?.id) seenCardIds.add(card.id);
        const threadKey = fleet ? (q ? q.threadKey : (card?.threadKey ?? null)) : null;
        if (n.settings.supervisorOnly && !fleet) continue;
        const supervisor = this.runtime?.codingSupervisor;
        if (coding && (!supervisor?.configured || !supervisor.state.watches?.[i.sourceRef.id]
          || i.sourceRef.nodeId !== (supervisor.remoteNodeId || "local"))) continue;
        const category = /email|mail/.test(kind) ? "email" : /calendar/.test(kind) ? "calendar"
          : i.needsDecision ? "approvals" : /task/.test(kind) ? "tasks" : "discoveries";
        // A supervisor question carries its fixed choices so the glasses can
        // answer it; the answer goes through answerFleet, never free text.
        // Clarification text and non-resolving plans use the main UI/voice
        // paths; glasses only support fixed choices that complete an answer.
        const cdFields = fleet ? extractG2CompiledFields(card, q) : null;
        const legacyOptions = fleet ? (Array.isArray(i.actions) ? i.actions : []).filter(a => typeof a === "string" && a
          && !["dismiss", "answer question", "review plan"].includes(a.toLowerCase())).map(a => clean(a, 40)).slice(0, 4) : [];
        const options = cdFields?.options?.length
          ? cdFields.options.map(a => clean(a, 40)).filter(Boolean).slice(0, 4)
          : legacyOptions;
        const cardFields = card ? (() => {
          const safety = classifyG2ActionSafety(card);
          const legacyPrStories = extractPrStories(card);
          const prStories = cdFields?.prStory
            ? [cdFields.prStory, ...legacyPrStories.filter(s => s !== cdFields.prStory)].slice(0, 3)
            : legacyPrStories;
          const sameDecisionGroup = buildSameDecisionGroup(card, safety);
          const reviewedAt = clean(card.reviewedAt ?? card.updatedAt ?? card.createdAt ?? "", 64) || null;
          const goal = cdFields?.goal ?? (clean(card.brief?.context ?? "", 300) || null);
          const evidence = cdFields?.evidence ?? ([clean(card.brief?.currentState ?? "", 220), clean(card.brief?.whatChanged ?? "", 360)].filter(Boolean).join(" ") || null);
          const decision = cdFields?.decision ?? (clean(card.brief?.decision ?? "", 300) || null);
          const recommendation = cdFields?.recommendation ?? (clean(card.recommendation ?? "", 240) || null);
          const choices = cdFields?.options?.length
            ? cdFields.options.slice(0, 5)
            : (Array.isArray(card.choices) ? card.choices.slice(0, 5).map(c => clean(c, 60)).filter(Boolean) : undefined);
          const resolvedPrRef = cdFields?.prRef ?? (card.prRef ? clean(card.prRef, 80) : null);
          const resolvedCiState = cdFields?.ciState ?? (card.ciState ? clean(card.ciState, 24) : null);
          return {
            cardId: clean(card.id, 120),
            ...(card.kind ? { cardKind: clean(card.kind, 40) } : {}),
            ...(formatPmBrief(card) ? { pmBrief: formatPmBrief(card) } : {}),
            ...(card.primaryAction?.label ? { primaryLabel: clean(card.primaryAction.label, 40) } : {}),
            ...(resolvedPrRef ? { prRef: resolvedPrRef } : {}),
            ...(resolvedCiState ? { ciState: resolvedCiState } : {}),
            ...(goal ? { goal } : {}),
            ...(evidence ? { evidence } : {}),
            ...(decision ? { decision } : {}),
            ...(recommendation ? { recommendation } : {}),
            ...(choices?.length ? { choices } : {}),
            ...(prStories.length ? { prStories } : {}),
            ...(sameDecisionGroup ? { sameDecisionGroup } : {}),
            ...(reviewedAt ? { reviewedAt } : {}),
            ...(card.freshness ? { freshness: clean(card.freshness, 40) } : {}),
            safety,
            autoAdvance: safety === "safe"
          };
        })() : (() => {
          const safety = classifyG2ActionSafety({ title: i.title, summary: i.summary, options, ...(cdFields?.prRef ? { prRef: cdFields.prRef } : {}) });
          return {
            ...(cdFields?.prRef ? { prRef: cdFields.prRef } : {}),
            ...(cdFields?.ciState ? { ciState: cdFields.ciState } : {}),
            ...(cdFields?.goal ? { goal: cdFields.goal } : {}),
            ...(cdFields?.evidence ? { evidence: cdFields.evidence } : {}),
            ...(cdFields?.decision ? { decision: cdFields.decision } : {}),
            ...(cdFields?.recommendation ? { recommendation: cdFields.recommendation } : {}),
            ...(cdFields?.options?.length ? { choices: cdFields.options.slice(0, 5) } : {}),
            ...(cdFields?.prStory ? { prStories: [cdFields.prStory] } : {}),
            safety,
            autoAdvance: safety === "safe"
          };
        })();
        if (selected.has(category) || (fleet && n.settings.supervisorOnly)) items.push({ id: i.id, title: clean(i.title, 160), summary: clean(i.summary, coding ? 1000 : 400), category,
          important: i.needsDecision === true || coding, at: Date.parse(i.createdAt) || this.now(),
          action: fleet && options.length ? "answer-fleet" : (card?.primaryAction ? "act-fleet-card" : "review-on-main"),
          ...(fleet ? { supervisor: true, options, questionId: i.sourceRef.id, ...(threadKey ? { threadKey } : {}), ...cardFields } : {}),
          ...(coding ? { codingTarget: { provider: i.sourceRef.provider, sessionId: i.sourceRef.sessionId } } : {}) });
      }
      if (n.settings.supervisorOnly && cards.length) {
        for (const card of cards.slice(0, 40)) {
          if (!card?.id || seenCardIds.has(card.id)) continue;
          seenCardIds.add(card.id);
          const brief = formatPmBrief(card);
          const cdFields = extractG2CompiledFields(card);
          const safety = classifyG2ActionSafety(card);
          const legacyPrStories = extractPrStories(card);
          const prStories = cdFields?.prStory
            ? [cdFields.prStory, ...legacyPrStories.filter(s => s !== cdFields.prStory)].slice(0, 3)
            : legacyPrStories;
          const sameDecisionGroup = buildSameDecisionGroup(card, safety);
          const reviewedAt = clean(card.reviewedAt ?? card.updatedAt ?? card.createdAt ?? "", 64) || null;
          const goal = cdFields?.goal ?? (clean(card.brief?.context ?? "", 300) || null);
          const evidence = cdFields?.evidence ?? ([clean(card.brief?.currentState ?? "", 220), clean(card.brief?.whatChanged ?? "", 360)].filter(Boolean).join(" ") || null);
          const decision = cdFields?.decision ?? (clean(card.brief?.decision ?? "", 300) || null);
          const recommendation = cdFields?.recommendation ?? (clean(card.recommendation ?? "", 240) || null);
          const resolvedPrRef = cdFields?.prRef ?? (card.prRef ? clean(card.prRef, 80) : null);
          const resolvedCiState = cdFields?.ciState ?? (card.ciState ? clean(card.ciState, 24) : null);
          const cardOptions = cdFields?.options?.length ? cdFields.options.map(a => clean(a, 40)).filter(Boolean).slice(0, 4) : [];
          items.push({
            id: `card:${clean(card.id, 120)}`,
            title: clean(card.headline || card.title || "Supervisor update", 160),
            summary: clean(cdFields?.evidence || card.summary || brief, 400),
            category: "approvals",
            important: card.kind !== "preference",
            at: Date.parse(card.updatedAt ?? card.createdAt) || this.now(),
            action: card.primaryAction ? "act-fleet-card" : (cardOptions.length ? "answer-fleet" : "review-on-main"),
            supervisor: true,
            options: cardOptions,
            cardId: clean(card.id, 120),
            ...(card.kind ? { cardKind: clean(card.kind, 40) } : {}),
            ...(brief ? { pmBrief: brief } : {}),
            ...(card.primaryAction?.label ? { primaryLabel: clean(card.primaryAction.label, 40) } : {}),
            ...(card.questionId ? { questionId: clean(card.questionId, 80) } : {}),
            ...(card.threadKey ? { threadKey: clean(card.threadKey, 120) } : {}),
            ...(resolvedPrRef ? { prRef: resolvedPrRef } : {}),
            ...(resolvedCiState ? { ciState: resolvedCiState } : {}),
            ...(goal ? { goal } : {}),
            ...(evidence ? { evidence } : {}),
            ...(decision ? { decision } : {}),
            ...(recommendation ? { recommendation } : {}),
            ...(cdFields?.options?.length ? { choices: cdFields.options.slice(0, 5) } : {}),
            ...(prStories.length ? { prStories } : {}),
            ...(sameDecisionGroup ? { sameDecisionGroup } : {}),
            ...(reviewedAt ? { reviewedAt } : {}),
            ...(card.freshness ? { freshness: clean(card.freshness, 40) } : {}),
            safety,
            autoAdvance: safety === "safe"
          });
        }
      }
      if (selected.has("tasks") && !n.settings.supervisorOnly) for (const t of this.runtime?.tasks?.list?.({ queue: "user", limit: Infinity }) ?? []) {
        const due = Date.parse(t.dueDate);
        if (!["pending", "in_progress", "blocked"].includes(t.status) || !Number.isFinite(due) || due > this.now() + 3600_000 || due < this.now() - 7 * DAY) continue;
        items.push({ id: `due:${t.id}:${t.dueDate}`, title: clean(t.title, 160), summary: `Due ${t.dueDate}`, category: "tasks", important: true, at: due, action: "complete-task", taskId: t.id, dueDate: t.dueDate });
      }
    }
    if (!n.settings.supervisorOnly) for (const c of n.candidates) if (!c.taskId) items.push({ id: c.id, title: `${c.reminder ? 'Reminder suggested' : 'Possible task'}: ${c.title}`, summary: c.evidence, category: "memory", important: n.settings.enabled && selected.has("discoveries"), at: c.at, action: "accept-task", speakerVerified: false,
      ...(c.reminder ? { reminder: true, suggestedDate: c.suggestedDate, timeZone: c.timeZone } : {}) });
    if (n.settings.enabled && selected.has("discoveries") && !n.settings.supervisorOnly) {
      const l = lifelogState(n);
      for (const m of moments(n)) if (m.review?.claims.length) items.push({ id: `moment-${m.id}-${m.review.fingerprint}`,
        title: m.title, summary: m.review.summary, category: "discoveries", important: true, at: m.endAt, action: "review-lifelog", momentId: m.id });
      for (const f of Object.values(l.followups)) if (f.status === "confirmed" && f.dueAt !== null && f.dueAt <= this.now() + 3600000)
        items.push({ id: `${f.id}-${f.updatedAt}`, title: `Follow up: ${f.title}`, summary: "You confirmed this follow-up. Review the original conversation before acting.",
          category: "discoveries", important: true, at: f.dueAt, action: "review-lifelog" });
    }
    return items.filter(i => !n.marks[i.id]?.dismissed && !(n.marks[i.id]?.snoozedUntil > this.now()))
      .map(i => ({ ...i, seen: n.marks[i.id]?.seen === true, notified: n.marks[i.id]?.notified === true })).sort((a, b) => Number(b.important) - Number(a.important) || b.at - a.at).slice(0, 80);
  }
}
