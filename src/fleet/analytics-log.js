// The Supervisor's long-term record for the Analytics page.
//
// Everything else the Supervisor keeps is trimmed: the action journal by
// size, closed cards past 200, finished handoffs past 50, PR outcomes after
// 30 days. This log keeps one compact row per card, nudge, handoff, goal, PR
// and session for as long as the longest reporting window needs.
//
// It is written at the end of a scan (never from a report), as appended
// lines: one per row that changed. A later line for the same row replaces the
// earlier one. The first scan also records what the other stores still held,
// under those records' own times; `startedAt` is when logging began, and the
// report marks everything before it as incomplete.
//
// Titles, keys, states and times only. No message, answer or prompt text.
import fs from "node:fs";
import path from "node:path";
import { ensureDir, FILE_MODE, writeTextAtomic } from "../file-utils.js";
import { clampText, redactSecrets } from "./contracts.js";
import { terminalKey } from "./terminal-prs.js";

export const ANALYTICS_LOG_FILE = "analytics-log.jsonl";
// Ten days past the longest window (90), so its first day is always whole.
export const ANALYTICS_RETENTION_MS = 100 * 86_400_000;
const COMPACT_BYTES = 8 * 1024 * 1024;
const LATEST = new Set(["updatedAt", "readAt"]);
const TYPES = ["session", "pr", "card", "nudge", "handoff", "failover", "goal"];

const ms = (value) => {
  const parsed = typeof value === "number" ? value : Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : null;
};
const iso = (value) => (ms(value) === null ? null : new Date(ms(value)).toISOString());
const title = (value) => clampText(redactSecrets(String(value ?? "").replace(/\s+/g, " ").trim()), 140) || null;
const word = (value, max = 80) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);

export class AnalyticsLog {
  constructor({ dir, now = () => Date.now(), compactBytes = COMPACT_BYTES } = {}) {
    this.file = path.join(dir, ANALYTICS_LOG_FILE);
    this.dir = dir;
    this.now = now;
    this.compactBytes = compactBytes;
    this.startedAt = null;
    this.lastError = null;
    this.rows = Object.fromEntries(TYPES.map((type) => [type, new Map()]));
    this._pending = [];
    this._torn = false;
    this._compactedAt = now();
    this._load();
  }

  _load() {
    let raw = "";
    try { raw = fs.readFileSync(this.file, "utf8"); } catch (error) {
      if (error.code !== "ENOENT") this.lastError = error.message;
      return;
    }
    this._torn = raw !== "" && !raw.endsWith("\n");
    for (const line of raw.split("\n")) {
      if (!line) continue;
      let row;
      // A line cut short by a crash loses that line only.
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.type === "start") this.startedAt ??= iso(row.at);
      else if (this.rows[row?.type] && row.id) this.rows[row.type].set(row.id, row);
    }
  }

  // One row as it is now. `at` is when this change was seen, not when the
  // thing happened: rows carry their own event times.
  put(type, id, fields) {
    if (!id) return;
    const prev = this.rows[type].get(id);
    if (prev) {
      const { type: _t, id: _i, at: _a, ...before } = prev;
      if (JSON.stringify(before) === JSON.stringify(fields)) return;
    }
    const row = { type, id, at: iso(this.now()), ...fields };
    this.rows[type].set(id, row);
    this._pending.push(row);
  }

  prior(type, id) {
    return this.rows[type].get(id) ?? null;
  }

  // The state one finished scan left behind. Never throws: a report's record
  // must not break a scan.
  observe({ state = {}, prs = [], threads = [], contracts = [], items = [], handoffs = [] } = {}) {
    try {
      const starting = !this.startedAt;
      if (starting) {
        this.startedAt = iso(this.now());
        this._pending.push({ type: "start", at: this.startedAt });
      }
      this._prs(state, threads, prs);
      for (const thread of threads) this._session(thread, state.createdSessions?.[thread?.key]);
      for (const question of state.questions ?? []) this._card(question);
      for (const [threadKey, entry] of Object.entries(state.ledger ?? {})) {
        for (const nudge of entry?.nudges ?? []) this._nudge(threadKey, nudge);
      }
      for (const entry of handoffs) this._handoff(entry);
      for (const [oldKey, entry] of Object.entries(state.providerFailovers ?? {})) this._failover(oldKey, entry);
      const current = new Set();
      for (const contract of contracts) current.add(this._sessionGoal(contract, starting));
      for (const item of items) current.add(this._projectGoal(item, starting));
      this._dropGoals(current);
      this.flush();
    } catch (error) {
      this.lastError = error?.message ?? String(error);
    }
  }

  _session(thread, created) {
    if (!thread?.key) return;
    const prior = this.prior("session", thread.key);
    this.put("session", thread.key, {
      kind: word(thread.kind, 40),
      provider: word(thread.meta?.provider ?? thread.provider) ?? prior?.provider ?? null,
      model: word(thread.meta?.model ?? thread.model, 100) ?? prior?.model ?? null,
      host: word(thread.meta?.serverId),
      localHost: thread.kind !== "paseo" || thread.meta?.isLocalHost === true,
      project: word(thread.project) ?? prior?.project ?? null,
      createdBySupervisor: Boolean(created) || prior?.createdBySupervisor === true,
      createdAt: iso(created?.createdAt) ?? prior?.createdAt ?? null
    });
  }

  // `prs`: every PR this scan read or listed, whoever opened it. The stored
  // reads alone are only the latest 400.
  _prs(state, threads, prs) {
    const seen = new Map();
    const merge = (ref, pr) => {
      const id = terminalKey(ref);
      if (!id || !pr) return;
      const known = seen.get(id) ?? {};
      for (const [key, value] of Object.entries(pr)) if (value !== null && value !== undefined && !(LATEST.has(key) && ms(known[key]) >= ms(value))) known[key] = value;
      seen.set(id, known);
    };
    for (const [ref, pr] of Object.entries(state.lastPrReads ?? {})) merge(ref, pr);
    for (const pr of prs) merge(pr?.ref, pr);
    for (const thread of threads) if (thread?.pr?.ref) merge(thread.pr.ref, thread.pr);
    // Verified outcomes last: a cached OPEN read never undoes a merge.
    for (const [ref, outcome] of Object.entries(state.terminalPrs ?? {})) {
      merge(ref, { ...outcome, mergedAtInferred: outcome?.mergedAtInferred === true });
    }
    for (const [id, pr] of seen) {
      const prior = this.prior("pr", id);
      const head = word(pr.headOid, 40) ?? prior?.head ?? null;
      const settled = prior?.state === "MERGED";
      this.put("pr", id, {
        title: title(pr.title) ?? prior?.title ?? null,
        state: settled ? "MERGED" : (word(pr.state, 20) ?? prior?.state ?? null),
        isDraft: pr.isDraft === true,
        createdAt: iso(pr.createdAt) ?? prior?.createdAt ?? null,
        mergedAt: pr.mergedAtInferred === true ? (prior?.mergedAt ?? null) : (iso(pr.mergedAt) ?? prior?.mergedAt ?? null),
        closedAt: iso(pr.closedAt) ?? prior?.closedAt ?? null,
        head,
        updatedAt: ms(pr.updatedAt) > (ms(prior?.updatedAt) ?? 0) ? iso(pr.updatedAt) : (prior?.updatedAt ?? null),
        // The day GitHub last answered for it: a PR that left every list is
        // not still open just because nothing said otherwise.
        readOn: [iso(pr.readAt)?.slice(0, 10), prior?.readOn].filter(Boolean).sort().at(-1) ?? null,
        // Only a change this log watched happen is a push with a known time.
        pushSeenAt: prior?.head && head !== prior.head ? iso(this.now()) : (prior?.pushSeenAt ?? null)
      });
    }
  }

  _card(question) {
    if (!question?.id) return;
    const prior = this.prior("card", question.id);
    const deferred = new Set(prior?.deferredAt ?? []);
    if (iso(question.snoozedAt)) deferred.add(iso(question.snoozedAt));
    const open = question.status === "open";
    this.put("card", question.id, {
      kind: word(question.kind, 40),
      title: title(question.title),
      threadKey: word(question.threadKey, 160) ?? word(question.threadKeys?.[0], 160),
      prRef: terminalKey(question.prRef),
      project: word(question.project),
      status: word(question.status, 20),
      askedAt: iso(question.createdAt),
      closedAt: open ? null : (iso(question.answeredAt) ?? iso(question.expiredAt) ?? iso(question.updatedAt)),
      by: open ? null : word(question.answeredBy, 40),
      deferredAt: [...deferred].slice(-20)
    });
  }

  _nudge(threadKey, nudge) {
    const at = iso(nudge?.at);
    if (!at) return;
    this.put("nudge", `${threadKey}|${at}|${nudge.playbook ?? ""}`, {
      threadKey, sentAt: at, playbook: word(nudge.playbook), route: word(nudge.route, 40), status: word(nudge.status, 40)
    });
  }

  _handoff(entry) {
    if (!entry?.key) return;
    this.put("handoff", entry.key, {
      threadKey: word(entry.threadKey, 160), status: word(entry.status, 40),
      createdAt: iso(entry.createdAt), deliveredAt: iso(entry.deliveredAt)
    });
  }

  _failover(oldKey, entry) {
    const at = iso(entry?.at);
    if (!at) return;
    this.put("failover", `${oldKey}|${at}`, {
      threadKey: oldKey, newKey: word(entry.newKey, 160), createdAt: at,
      from: word(entry.fromModel) ?? word(entry.fromProvider), to: word(entry.toModel) ?? word(entry.toProvider)
    });
  }

  // When a goal took its present status: the change this log saw, else (for
  // one already settled when logging began) the time its own record gives.
  _statusAt(id, status, recorded, starting) {
    const prior = this.prior("goal", id);
    if (prior) return prior.status === status ? prior.statusAt : iso(this.now());
    return iso(recorded) ?? (starting ? null : iso(this.now()));
  }

  _sessionGoal(contract, starting) {
    if (!contract?.threadKey) return;
    const id = `session:${contract.threadKey}:${contract.goalDigest ?? ""}`;
    const status = { verified_done: "verified", blocked_on_owner: "waiting", awaiting_owner_gate: "waiting", active: "active" }[contract.status] ?? word(contract.status, 40);
    this.put("goal", id, {
      source: "session", threadKey: contract.threadKey, title: title(contract.title ?? contract.goal),
      repo: word(contract.repo, 120), prRef: terminalKey(contract.prRef), project: null, status,
      createdAt: iso(contract.createdAt),
      statusAt: this._statusAt(id, status, status === "verified" ? contract.updatedAt : null, starting)
    });
    return id;
  }

  _projectGoal(item, starting) {
    if (!item?.id) return;
    const id = `project:${item.id}`;
    const status = item.outcomeVerified === true ? "verified"
      : item.state === "done" ? "unverified" : item.state === "blocked" ? "blocked" : word(item.state, 40);
    this.put("goal", id, {
      source: "project", threadKey: word(item.owner?.threadKey, 160), title: title(item.goal),
      repo: word(item.repo, 120), prRef: terminalKey(item.prRef), project: word(item.project), status,
      createdAt: iso(item.createdAt),
      statusAt: this._statusAt(id, status, status === "verified" ? item.verifiedAt : null, starting)
    });
    return id;
  }

  // A goal replaced by the session's next one, or whose record is gone, is
  // not still active or waiting. A verified one keeps its outcome.
  _dropGoals(current) {
    for (const [id, row] of this.rows.goal) {
      if (current.has(id) || ["verified", "unverified", "dropped"].includes(row.status)) continue;
      const { type: _t, id: _i, at: _a, ...fields } = row;
      this.put("goal", id, { ...fields, status: "dropped", statusAt: iso(this.now()) });
    }
  }

  flush() {
    if (!this._pending.length) return;
    ensureDir(this.dir);
    // One write for the scan: the first one alone can be thousands of rows.
    // After a write cut short, start on a new line: joined to the fragment,
    // the first new row would be unreadable too.
    const lead = this._torn ? "\n" : "";
    this._torn = true;
    fs.appendFileSync(this.file, lead + this._pending.map((row) => JSON.stringify(row) + "\n").join(""), { mode: FILE_MODE });
    this._torn = false;
    this._pending = [];
    this.lastError = null;
    // By size, and daily, so rows past retention leave the disk too.
    if (fs.statSync(this.file).size > this.compactBytes || this.now() - this._compactedAt >= 86_400_000) this._compact();
  }

  // One line per row, without the rows no window can reach any more.
  _compact() {
    const cutoff = this.now() - ANALYTICS_RETENTION_MS;
    const lines = [JSON.stringify({ type: "start", at: this.startedAt })];
    for (const rows of Object.values(this.rows)) {
      for (const [id, row] of rows) {
        if (ms(row.at) < cutoff) rows.delete(id);
        else lines.push(JSON.stringify(row));
      }
    }
    writeTextAtomic(this.file, lines.join("\n") + "\n");
    this._compactedAt = this.now();
    // A log whose live rows alone pass the limit is not rewritten per scan.
    this.compactBytes = Math.max(this.compactBytes, fs.statSync(this.file).size * 2);
  }

  list(type) {
    return [...this.rows[type].values()];
  }
}
