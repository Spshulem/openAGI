import path from "node:path";
import { createHash } from "node:crypto";
import { readJsonFile, writeJsonAtomic } from "./file-utils.js";
import { decodePushKey } from "./mobile-push-envelope.js";

// One push registration per paired phone, in <dataDir>/nodes/push.json
// (0600, beside the node registry it hangs off). A record holds the relay
// pass (opaque to us, sealed by the relay), the phone's envelope key, and
// the APNs environment. The key is what keeps the relay blind, so this file
// is as private as the node credentials next to it.
//
// `notified` is the question ids already alerted to this phone. It lives here,
// not in memory, so a daemon restart does not ping the owner a second time.
// `activity` ({ startedAt } or null) is the Live Activity this daemon started
// on the phone, persisted for the same reason: after a restart the next change
// updates it instead of starting a second one. `activities: false` means the
// phone takes alerts only (no Live Activity token, or the relay said so);
// `alerts: false` that its notification permission is off; `questions: false`
// that Needs You alerts are muted while approvals/outcomes can remain on.
// `renew: true`
// means the relay refused the pass itself, so nothing is sent with it until
// the phone posts a new one (POST /mobile/push answers it renew: true).
// `approvals: true` means the phone's app can show and act on an approval
// alert (an older build would only show the relay's generic text), and
// `approvalsNotified` is the pending-action ids already alerted to it, kept
// here for the same reason as `notified`. `outcomes: true` means its app can
// show a verified-outcome alert; `outcomesSince` is when that started (only
// outcomes verified after it alert, so opting in never replays the past) and
// `outcomesNotified` the Active Work ids already alerted.
export const PUSH_PASS_MAX = 2000;
export const PUSH_ENVS = Object.freeze(["sandbox", "production"]);
export const PUSH_ACTIVITY_MODES = Object.freeze(["broadcast", "direct"]);

const FILE_VERSION = 1;

/// Check a phone's POST /mobile/push body. Returns { ok: true, value } or
/// { ok: false, error }, never throws.
export function validatePushRegistration(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "body must be an object" };
  const { pass, key, env, activities, activityMode, alerts, questions, messages, approvals, outcomes, previews } = body;
  if (typeof pass !== "string" || !pass.startsWith("p1.") || pass.length > PUSH_PASS_MAX) {
    return { ok: false, error: `pass must start with "p1." and be at most ${PUSH_PASS_MAX} chars` };
  }
  if (!decodePushKey(key)) return { ok: false, error: "key must be base64url of exactly 32 bytes" };
  if (!PUSH_ENVS.includes(env)) return { ok: false, error: `env must be one of ${PUSH_ENVS.join(", ")}` };
  if (activities !== undefined && typeof activities !== "boolean") return { ok: false, error: "activities must be a boolean" };
  if (activityMode !== undefined && activityMode !== null && !PUSH_ACTIVITY_MODES.includes(activityMode)) {
    return { ok: false, error: `activityMode must be one of ${PUSH_ACTIVITY_MODES.join(", ")}` };
  }
  if (alerts !== undefined && typeof alerts !== "boolean") return { ok: false, error: "alerts must be a boolean" };
  if (questions !== undefined && typeof questions !== "boolean") return { ok: false, error: "questions must be a boolean" };
  if (messages !== undefined && typeof messages !== "boolean") return { ok: false, error: "messages must be a boolean" };
  if (approvals !== undefined && typeof approvals !== "boolean") return { ok: false, error: "approvals must be a boolean" };
  if (outcomes !== undefined && typeof outcomes !== "boolean") return { ok: false, error: "outcomes must be a boolean" };
  if (previews !== undefined && !["private", "full"].includes(previews)) return { ok: false, error: 'previews must be "private" or "full"' };
  // Default to full E2EE previews so unlocked devices and Notification Center
  // show actionable context while iOS handles Lock Screen redaction natively.
  return {
    ok: true,
    value: {
      pass,
      key,
      env,
      activities: activities !== false,
      ...(PUSH_ACTIVITY_MODES.includes(activityMode) ? { activityMode } : {}),
      alerts: alerts !== false,
      questions: questions !== false,
      messages: messages === true,
      approvals: approvals === true,
      outcomes: outcomes === true,
      previews: previews === "private" ? "private" : "full"
    }
  };
}

const copy = (record) => ({
  ...record,
  notified: [...record.notified],
  approvalsNotified: [...record.approvalsNotified],
  outcomesNotified: [...record.outcomesNotified],
  activity: record.activity ? { ...record.activity } : null,
  delivery: copyDelivery(record.delivery)
});

export class MobilePushStore {
  constructor({ dir, now = () => new Date() } = {}) {
    this.file = path.join(dir, "push.json");
    this.now = now;
    const saved = readJsonFile(this.file, null);
    this.records = new Map();
    this.rejections = new Map(Object.entries(saved?.rejections ?? {}));
    for (const record of Array.isArray(saved?.registrations) ? saved.registrations : []) {
      if (typeof record?.nodeId !== "string" || !record.nodeId) continue;
      if (!validatePushRegistration(record).ok) continue;
      this.records.set(record.nodeId, {
        nodeId: record.nodeId,
        pass: record.pass,
        key: record.key,
        env: record.env,
        updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
        notified: Array.isArray(record.notified) ? record.notified.filter((id) => typeof id === "string") : [],
        activities: record.activities !== false,
        activityMode: PUSH_ACTIVITY_MODES.includes(record.activityMode) ? record.activityMode : null,
        alerts: record.alerts !== false,
        questions: record.questions !== false,
        messages: record.messages === true,
        pendingMessage: record.messages && record.alerts && typeof record.pendingMessage === "string" ? record.pendingMessage : null,
        lastMessage: typeof record.lastMessage === "string" ? record.lastMessage : null,
        approvals: record.approvals === true,
        previews: record.previews === "private" ? "private" : "full",
        approvalsNotified: Array.isArray(record.approvalsNotified) ? record.approvalsNotified.filter((id) => typeof id === "string") : [],
        outcomes: record.outcomes === true,
        outcomesSince: Number.isFinite(Date.parse(record.outcomesSince ?? "")) ? record.outcomesSince : null,
        outcomesNotified: Array.isArray(record.outcomesNotified) ? record.outcomesNotified.filter((id) => typeof id === "string") : [],
        outcomesThrough: Number.isFinite(Date.parse(record.outcomesThrough ?? "")) ? record.outcomesThrough : null,
        outcomesThroughId: Number.isFinite(Date.parse(record.outcomesThrough ?? "")) && typeof record.outcomesThroughId === "string" ? record.outcomesThroughId : "",
        delivery: copyDelivery(record.delivery),
        renew: record.renew === true,
        noLiveActivity: record.noLiveActivity === true,
        activity: Number.isFinite(Date.parse(record.activity?.startedAt ?? "")) ? { startedAt: record.activity.startedAt } : null
      });
    }
  }

  list() {
    return [...this.records.values()].map(copy);
  }

  get(nodeId) {
    const record = this.records.get(nodeId);
    return record ? copy(record) : null;
  }

  // Safe readback for the paired phone. Never expose the relay pass or the
  // envelope key: this endpoint only explains whether delivery is wired.
  status(nodeId) {
    const record = this.records.get(nodeId);
    if (!record) return this.rejections.has(nodeId)
      ? { registered: false, delivery: copyDelivery(this.rejections.get(nodeId)) }
      : { registered: false };
    return {
      registered: true,
      updatedAt: record.updatedAt,
      environment: record.env,
      alerts: record.alerts !== false,
      questions: record.questions !== false,
      messages: record.messages === true,
      approvals: record.approvals === true,
      outcomes: record.outcomes === true,
      activities: record.activities !== false,
      ...(record.activityMode ? { activityMode: record.activityMode } : {}),
      previews: record.previews === "full" ? "full" : "private",
      renew: record.renew === true,
      noLiveActivity: record.noLiveActivity === true,
      activityRunning: Boolean(record.activity?.startedAt),
      ...(record.delivery?.attemptedAt ? { delivery: copyDelivery(record.delivery) } : {})
    };
  }

  /// Replace this node's registration. The phone re-POSTs on every refresh:
  /// the same pass keeps its activity state, a new pass is a new push-to-start
  /// token whose activity is not ours to update. The notified ids carry over
  /// either way: it is the same phone, which already saw those alerts.
  put(nodeId, { pass, key, env, activities = true, activityMode = null, alerts = true, questions = true, messages = false, approvals = false, outcomes = false, previews = "full" }) {
    const prior = this.records.get(nodeId);
    const rejection = this.rejections.get(nodeId);
    if (rejection?.passDigest === passDigest(pass)) return { renew: true };
    this.rejections.delete(nodeId);
    const samePass = prior?.pass === pass;
    const record = {
      nodeId, pass, key, env,
      updatedAt: this.now().toISOString(),
      notified: prior?.notified ?? [],
      approvalsNotified: prior?.approvalsNotified ?? [],
      outcomes: outcomes === true,
      // Set when the phone first opts in; kept while it stays opted in.
      outcomesSince: outcomes === true ? (prior?.outcomes === true && prior?.outcomesSince ? prior.outcomesSince : this.now().toISOString()) : null,
      outcomesNotified: outcomes === true ? (prior?.outcomesNotified ?? []) : [],
      outcomesThrough: outcomes === true ? (prior?.outcomesThrough ?? null) : null,
      outcomesThroughId: outcomes === true ? (prior?.outcomesThroughId ?? "") : "",
      delivery: samePass && prior?.delivery ? copyDelivery(prior.delivery) : emptyDelivery(),
      activities: activities !== false,
      activityMode: PUSH_ACTIVITY_MODES.includes(activityMode) ? activityMode : (samePass ? prior?.activityMode ?? null : null),
      alerts: alerts !== false,
      questions: questions !== false,
      messages: messages === true,
      pendingMessage: messages && alerts ? prior?.pendingMessage ?? null : null,
      lastMessage: prior?.lastMessage ?? null,
      approvals: approvals === true,
      previews: previews === "private" ? "private" : "full",
      // The relay's verdicts belong to the pass, not the request.
      renew: samePass ? prior.renew === true : false,
      noLiveActivity: samePass ? prior.noLiveActivity === true : false,
      activity: samePass && activities !== false ? prior.activity ?? null : null
    };
    this.records.set(nodeId, record);
    this.save();
    return copy(record);
  }

  // Collapse a burst to the latest waiting reply per phone. Retain only
  // the route and digest, never the contents of the conversation.
  queueMessage(id) {
    let changed = false;
    for (const record of this.records.values()) {
      if (!record.messages || !record.alerts || record.lastMessage === id || record.pendingMessage === id) continue;
      record.pendingMessage = id;
      changed = true;
    }
    if (changed) this.save();
    return changed;
  }

  sentMessage(nodeId, id) {
    const record = this.records.get(nodeId);
    if (!record) return;
    if (record.pendingMessage === id) record.pendingMessage = null;
    record.lastMessage = id;
    this.save();
  }

  // Keep the last relay/APNs receipt on the hub without retaining payloads,
  // tokens, or sealed content. This is what lets the phone status screen tell
  // "never attempted" from a concrete APNs rejection such as BadDeviceToken.
  recordDelivery(nodeId, pass, { type, collapseId = null, result, error = null, apnsId = null } = {}) {
    const record = this.records.get(nodeId);
    if (!record || record.pass !== pass) return;
    const next = {
      attemptedAt: this.now().toISOString(),
      type: typeof type === "string" ? type : null,
      collapseId: typeof collapseId === "string" ? collapseId.slice(0, 64) : null,
      result: typeof result === "string" ? result : "error",
      error: typeof error === "string" && /^(?:[a-zA-Z0-9_]{1,50}|HTTP [0-9]{3})$/.test(error) ? error : null,
      apnsId: typeof apnsId === "string" && /^[A-Za-z0-9-]{1,40}$/.test(apnsId) ? apnsId : null
    };
    if (type !== "alert" && record.delivery?.type === "alert") return;
    record.delivery = next;
    this.save();
  }

  /// Written only while the record still holds `pass`: a relay reply for an
  /// old pass must not attach its activity to the phone's new registration.
  setActivity(nodeId, pass, activity) {
    const record = this.records.get(nodeId);
    if (!record || record.pass !== pass) return;
    if ((record.activity?.startedAt ?? null) === (activity?.startedAt ?? null)) return;
    record.activity = activity ? { startedAt: activity.startedAt } : null;
    this.save();
  }

  /// The relay has no (or no longer a) Live Activity channel for this pass:
  /// alerts only, until the phone registers a new pass.
  markNoLiveActivity(nodeId, pass) {
    const record = this.records.get(nodeId);
    if (!record || record.pass !== pass || (record.noLiveActivity && !record.activity)) return;
    record.noLiveActivity = true;
    record.activity = null;
    this.save();
  }

  /// A gone verdict is for the pass that was sent, not whatever is stored now.
  removeIfPass(nodeId, pass) {
    const current = this.records.get(nodeId);
    if (!current || current.pass !== pass) return false;
    if (current.delivery?.result === "gone") this.rejections.set(nodeId, { ...current.delivery, passDigest: passDigest(pass) });
    this.records.delete(nodeId);
    this.save();
    return true;
  }

  /// The relay refused the pass itself (bad, expired, revoked).
  markRenew(nodeId, pass) {
    const record = this.records.get(nodeId);
    if (!record || record.pass !== pass || record.renew) return;
    record.renew = true;
    record.activity = null;
    this.save();
  }

  remove(nodeId) {
    const cleared = this.rejections.delete(nodeId);
    if (!this.records.delete(nodeId) && !cleared) return false;
    this.save();
    return true;
  }

  /// `ids` are the still-open questions already alerted. All are kept: dropping
  /// one would alert it again. The caller prunes closed ones, which bounds it.
  setNotified(nodeId, ids) {
    const record = this.records.get(nodeId);
    if (!record) return;
    const next = [...new Set(ids)];
    if (next.length === record.notified.length && next.every((id, i) => id === record.notified[i])) return;
    record.notified = next;
    this.save();
  }

  /// The same rule for pending-action ids: the caller prunes decided ones.
  setApprovalsNotified(nodeId, ids) {
    const record = this.records.get(nodeId);
    if (!record) return;
    const next = [...new Set(ids)];
    if (next.length === record.approvalsNotified.length && next.every((id, i) => id === record.approvalsNotified[i])) return;
    record.approvalsNotified = next;
    this.save();
  }

  /// Active Work ids already alerted as verified outcomes, newest kept, and
  /// `through`: the verification time of the last one (alerts go oldest
  /// first, so it only moves forward).
  /// `through` / `throughId`: the last outcome alerted (its verification
  /// time and id). The read position moves only forward, by time then id.
  setOutcomesNotified(nodeId, ids, through = null, throughId = "") {
    const record = this.records.get(nodeId);
    if (!record) return;
    const next = [...new Set(ids)].slice(-200);
    const id = typeof throughId === "string" ? throughId : "";
    const priorMs = Date.parse(record.outcomesThrough ?? "");
    const throughMs = typeof through === "string" ? Date.parse(through) : NaN;
    const moved = Number.isFinite(throughMs)
      && (!Number.isFinite(priorMs) || throughMs > priorMs || (throughMs === priorMs && id > (record.outcomesThroughId ?? "")));
    if (!moved && next.length === record.outcomesNotified.length && next.every((v, i) => v === record.outcomesNotified[i])) return;
    record.outcomesNotified = next;
    if (moved) {
      record.outcomesThrough = through;
      record.outcomesThroughId = id;
    }
    this.save();
  }

  save() {
    writeJsonAtomic(this.file, { version: FILE_VERSION, rejections: Object.fromEntries(this.rejections), registrations: [...this.records.values()] });
  }
}

const passDigest = pass => createHash("sha256").update(pass).digest("hex");
const emptyDelivery = () => ({ attemptedAt: null, type: null, collapseId: null, result: null, error: null, apnsId: null });
const copyDelivery = (delivery) => Object.fromEntries(Object.keys(emptyDelivery())
  .map(key => [key, typeof delivery?.[key] === "string" ? delivery[key] : null]));
