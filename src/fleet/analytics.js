// The Analytics report: what OpenAGI worked on over a window, and how it
// ended. A read of records other parts keep (the session index, the analytics
// log, transcript token counts, approval receipts, the budget meter). It
// starts no scan, asks no model or API, and changes nothing.
//
// Rules the numbers follow:
// - A number is counted from records, or it is null. Never estimated.
// - Every metric says since when it is recorded (`coverage`). Buckets before
//   that are marked, so an unrecorded day never reads as a zero.
// - Totals, trends, breakdowns and drill-down lists come from the same rows,
//   under the same filters.
import { approvalSummary, periodStart, projectIndex } from "./activity-summary.js";
import { clampText, parsePrRef, redactSecrets } from "./contracts.js";
import { terminalKey } from "./terminal-prs.js";

const DAY = 86_400_000;
export const ANALYTICS_DAYS = Object.freeze([7, 30, 90]);
export const ANALYTICS_ITEM_TYPES = Object.freeze(["sessions", "prs", "cards", "nudges", "handoffs", "goals"]);
export const ANALYTICS_PAGE = 50;
// An open PR with no push, GitHub update or session activity for this long.
export const STALLED_AFTER_MS = 3 * DAY;
// "Open" is believed this long after GitHub last said so (the log keeps the
// day, so up to one day more).
const READ_WITHIN_MS = 4 * DAY;
const UNASSIGNED = "(no project)";
const NO_REPO = "(no repository)";
const TOKEN_FIELDS = ["input", "output", "cacheRead", "cacheWrite"];

const ms = (value) => {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
const iso = (value) => (value === null || value === undefined ? null : new Date(value).toISOString());
const clean = (value, max = 140) => clampText(redactSecrets(String(value ?? "")), max);
const latest = (...values) => values.reduce((best, value) => (value !== null && value !== undefined && (best === null || value > best) ? value : best), null);
const zeroTokens = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
function addTokens(into, row) {
  for (const field of TOKEN_FIELDS) { into[field] += row[field] ?? 0; into.total += row[field] ?? 0; }
  return into;
}

// The tool a session ran in. Codex records which gateway served it ("openai",
// a load balancer) as its provider; that is not a different agent.
export function agentName(provider, kind) {
  const raw = String(["codex", "claude", "antigravity"].includes(kind) ? kind : provider || kind || "").toLowerCase();
  if (/codex|^openai$/.test(raw)) return "Codex";
  if (/claude|anthropic/.test(raw)) return "Claude";
  if (raw === "antigravity") return "Antigravity";
  return raw ? raw[0].toUpperCase() + raw.slice(1) : "Not recorded";
}

// UTC calendar days, today included. 90 days are grouped by week.
export function analyticsWindow(days, now) {
  const start = Date.parse(new Date(now).toISOString().slice(0, 10)) - (days - 1) * DAY;
  const group = days > 30 ? "week" : "day";
  const buckets = [];
  for (let at = start; at <= now; at += DAY) {
    const id = periodStart(at, group);
    if (buckets.at(-1) !== id) buckets.push(id);
  }
  return { days, group, since: start, until: now, buckets };
}

// One chat can be listed twice: by the app that hosts it and by the CLI it
// runs on. Aliases tie the listings together; the hosting app's row stands
// for both.
function mergeSessions(rows, log) {
  const parent = new Map();
  const find = (key) => {
    let at = key;
    while (parent.has(at) && parent.get(at) !== at) at = parent.get(at);
    return at;
  };
  for (const row of rows) {
    if (!parent.has(row.key)) parent.set(row.key, row.key);
    for (const alias of Array.isArray(row.meta.aliases) ? row.meta.aliases : []) {
      if (!parent.has(alias)) parent.set(alias, alias);
      parent.set(find(alias), find(row.key));
    }
  }
  const rank = (row) => ({ coding: 3, paseo: 2 }[row.kind] ?? 1);
  const groups = new Map();
  for (const row of rows) {
    const root = find(row.key);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(row);
  }
  const byKey = new Map();
  const sessions = [];
  for (const group of groups.values()) {
    group.sort((a, b) => rank(b) - rank(a) || String(b.lastActivityAt).localeCompare(String(a.lastActivityAt)));
    const main = group[0];
    const logged = group.map((row) => log?.prior("session", row.key)).filter(Boolean);
    const own = log?.prior("session", main.key) ?? null;
    const first = (pick) => { for (const row of group) { const value = pick(row); if (value) return value; } return null; };
    const session = {
      key: main.key, kind: main.kind, title: clean(main.title), status: main.status,
      repo: first((row) => row.repo), workspace: first((row) => row.workspace), project: first((row) => row.meta.project) ?? own?.project ?? null,
      // Its own PR, and every PR it names (which may only be a mention).
      mainRefs: [...new Set(group.map((row) => terminalKey(row.meta.prRef)).filter(Boolean))],
      prRefs: [...new Set([...group.map((row) => row.meta.prRef), ...group.flatMap((row) => row.prRefs ?? [])].map((ref) => terminalKey(ref)).filter(Boolean))],
      agent: agentName(own?.provider ?? main.provider, main.kind),
      model: logged.find((row) => row.model)?.model ?? null,
      serverId: main.meta.serverId ?? null,
      localHost: own ? own.localHost : main.kind !== "paseo" ? true : null,
      createdBySupervisor: group.some((row) => row.meta.createdBySupervisor === true) || logged.some((row) => row.createdBySupervisor),
      last: latest(...group.map((row) => ms(row.lastActivityAt))),
      openChat: main.openChat && typeof main.openChat === "object" ? { url: main.openChat.url ?? null, label: clean(main.openChat.label), note: main.openChat.note ? clean(main.openChat.note, 200) : null } : null,
      tokens: null
    };
    sessions.push(session);
    byKey.set(main.key, session);
    for (const row of group) byKey.set(row.key, session);
  }
  for (const key of parent.keys()) if (!byKey.has(key)) { const row = byKey.get(find(key)); if (row) byKey.set(key, row); }
  return { sessions, byKey };
}

// "openAGI", "spshulem/openagi" and "Spshulem/openAGI" are one repository: a
// bare name takes the owner when exactly one recorded repository has it.
function repoIndex(names) {
  const full = new Set();
  for (const name of names) if (/^[\w.-]+\/[\w.-]+$/.test(name ?? "")) full.add(name.toLowerCase());
  const byShort = new Map();
  for (const name of full) {
    const short = name.split("/")[1];
    byShort.set(short, byShort.has(short) ? null : name);
  }
  return (name) => {
    const low = String(name ?? "").trim().toLowerCase();
    if (!low) return null;
    return full.has(low) ? low : (byShort.get(low) ?? low);
  };
}

function build({ log = null, sessionRows = [], usage = null, evidence = {}, running: runningKeys = [], days = 7, project = "", repo = "", now = Date.now() }) {
  const window = analyticsWindow(days, now);
  const inside = (at) => at !== null && at >= window.since && at <= now;
  const rows = (type) => log?.list(type) ?? [];
  const projects = projectIndex(evidence.snapshot, evidence.organization);
  const { sessions, byKey } = mergeSessions(sessionRows, log);
  const repoOf = repoIndex([
    ...sessionRows.map((row) => row.repo), ...rows("pr").map((row) => parsePrRef(row.id)?.repo),
    ...sessions.flatMap((row) => row.prRefs.map((ref) => parsePrRef(ref)?.repo))
  ]);
  const placed = new Map();
  const place = (facts) => {
    const id = JSON.stringify([facts.key, facts.ref, facts.repo, facts.project]);
    if (!placed.has(id)) placed.set(id, placeOf(facts));
    return placed.get(id);
  };
  const placeOf = ({ key = null, ref = null, repo: named = null, project: label = null, workspace = null }) => {
    const session = byKey.get(key) ?? null;
    const at = repoOf(parsePrRef(ref)?.repo ?? named ?? session?.repo ?? (session?.mainRefs.length === 1 ? parsePrRef(session.mainRefs[0])?.repo : null));
    const id = projects.resolve({ key: session?.key ?? key, ref: ref ?? session?.mainRefs[0] ?? null, repo: at,
      project: label ?? session?.project ?? null, workspace: workspace ?? session?.workspace ?? null });
    return { projectId: id ?? "", project: projects.names.get(id) ?? UNASSIGNED, repo: at ?? NO_REPO };
  };
  const wanted = (row) => (!project || row.projectId === project) && (!repo || row.repo === repo);

  const running = new Set();
  for (const row of evidence.snapshot?.threads ?? []) if (row?.agentStatus === "running") running.add(byKey.get(row.key)?.key ?? row.key);
  for (const key of runningKeys) running.add(byKey.get(key)?.key ?? key);

  for (const session of sessions) Object.assign(session, place({ key: session.key }));
  const localTokens = [];
  const spenders = new Map();
  let unlinkedTokens = 0;
  for (const row of usage?.rows ?? []) {
    const at = ms(row.day);
    if (at === null || at < window.since || at > now) continue;
    const session = byKey.get(row.session) ?? null;
    const owner = session ?? { projectId: "", project: UNASSIGNED, repo: NO_REPO };
    if (!wanted(owner)) { if (!session) unlinkedTokens += TOKEN_FIELDS.reduce((sum, field) => sum + row[field], 0); continue; }
    if (session) addTokens(session.tokens ??= zeroTokens(), row);
    // Tokens of a session no list holds any more still have a record.
    const spender = session ?? (spenders.get(row.session) ?? { key: row.session, title: null, ...owner, agent: row.session.startsWith("codex:") ? "Codex" : "Claude",
      model: row.model, prRefs: [], openChat: null, createdBySupervisor: false, localHost: true, last: null, tokens: zeroTokens(), days: new Set() });
    if (!session) addTokens(spender.tokens, row);
    (spender.days ??= new Set()).add(at);
    spenders.set(spender.key, spender);
    localTokens.push({ ...row, at, model: row.model ?? session?.model ?? null, agent: session?.agent ?? (row.session.startsWith("codex:") ? "Codex" : "Claude"), project: owner.project, projectId: owner.projectId, repo: owner.repo });
  }

  const linked = new Map();
  for (const session of sessions) for (const ref of session.prRefs) {
    if (!linked.has(ref)) linked.set(ref, []);
    linked.get(ref).push(session);
  }
  const hostName = (session) => session.localHost === true ? "Fleet computer"
    : session.serverId ? `Paseo ${session.serverId}` : "Not recorded";

  const lists = {};
  const listed = ({ mainRefs, ...row }) => ({ ...row, at: row.last, host: hostName(row), model: row.model ?? "Not recorded", running: running.has(row.key) });
  lists.sessions = sessions.filter((row) => inside(row.last) && wanted(row)).map(listed);
  // By the day the tokens were used, which need not be the last active one.
  const spent = [...spenders.values()].map(listed).sort((a, b) => b.tokens.total - a.tokens.total);

  const prRows = new Map(rows("pr").map((row) => [row.id, row]));
  // A PR a session names that the Supervisor never read: known, state unknown.
  for (const ref of linked.keys()) if (!prRows.has(ref)) prRows.set(ref, { id: ref, state: null, title: null });
  // Every PR the Supervisor saw counts, whoever opened it. `linked` says a
  // session, card or goal here names it, so the rest are never credited.
  const ours = new Set([...linked.keys(), ...rows("card").map((row) => row.prRef), ...rows("goal").map((row) => row.prRef)]);
  // The project the goals and cards about a PR name, when they agree.
  const named = new Map();
  for (const row of [...rows("goal"), ...rows("card")]) if (row.prRef && row.project) {
    if (!named.has(row.prRef)) named.set(row.prRef, new Map());
    named.get(row.prRef).set(row.project.toLowerCase(), row.project);
  }
  const projectOf = (ref) => (named.get(ref)?.size === 1 ? [...named.get(ref).values()][0] : null);
  lists.prs = [];
  for (const row of prRows.values()) {
    const work = (linked.get(row.id) ?? []);
    const opened = ms(row.createdAt);
    const merged = row.state === "MERGED" ? ms(row.mergedAt) : null;
    const closed = row.state === "CLOSED" ? ms(row.closedAt) : null;
    // A session's activity is this PR's only when it is the session's own: an
    // agent that lists ten PRs has not moved them.
    const own = work.filter((session) => session.mainRefs.includes(row.id));
    const worked = latest(...own.map((session) => session.last));
    const activity = latest(worked, ms(row.pushSeenAt), ms(row.updatedAt));
    // Open now counts in every window: the longest-idle PR is the one to see.
    const read = ms(row.readOn);
    const openNow = row.state === "OPEN" && read !== null && now - read <= READ_WITHIN_MS;
    if (!openNow && ![opened, merged, closed, activity].some(inside)) continue;
    const session = (own.length ? own : work).toSorted((a, b) => b.last - a.last)[0] ?? null;
    const where = place({ key: session?.key, ref: row.id, project: session?.project ? null : projectOf(row.id) });
    if (!wanted(where)) continue;
    let outcome = { MERGED: "merged", CLOSED: "closed" }[row.state] ?? (row.state === "OPEN" ? "open" : "unknown");
    if (outcome === "open") {
      if (!openNow) outcome = "unknown";
      else if (activity === null) outcome = "open-unknown";
      else if (now - activity > STALLED_AFTER_MS && !own.some((item) => running.has(item.key))) outcome = "stalled";
    }
    lists.prs.push({
      ref: row.id, title: row.title, ...where, outcome, isDraft: row.isDraft === true, linked: ours.has(row.id),
      openedAt: iso(opened), mergedAt: iso(merged), closedAt: iso(closed), lastActivityAt: iso(activity),
      opened, merged, at: merged ?? closed ?? latest(activity, opened),
      sessions: work.map((item) => ({ key: item.key, title: item.title, agent: item.agent }))
    });
  }

  lists.cards = rows("card").map((row) => {
    const deferred = (row.deferredAt ?? []).map(ms).filter(inside);
    return { id: row.id, title: row.title, kind: row.kind, threadKey: row.threadKey, ref: row.prRef, ...place({ key: row.threadKey, ref: row.prRef, project: row.project }),
      asked: ms(row.askedAt), closed: ms(row.closedAt), deferred: deferred.length,
      at: ms(row.askedAt),
      outcome: row.status === "open" ? (deferred.length ? "deferred" : "open")
        : row.status === "answered" ? ({ owner: "answered", "supervisor-chat": "chat", "supervisor-rule": "auto" }[row.by] ?? "answered-unknown")
        : row.status === "resolved" ? "cleared" : row.status };
  }).filter((row) => (inside(row.asked) || inside(row.closed) || row.deferred > 0) && wanted(row));

  const delivery = (status) => ["sent", "owner-answer", "context-request", "done"].includes(status) ? "sent"
    : status === "queued" ? "queued" : ["blocked", "failed"].includes(status) ? status : (status ?? "unknown");
  lists.nudges = rows("nudge").map((row) => ({
    id: row.id, threadKey: row.threadKey, title: byKey.get(row.threadKey)?.title ?? null, playbook: row.playbook, route: row.route,
    outcome: delivery(row.status), at: ms(row.sentAt), ...place({ key: row.threadKey }),
    // Words the owner sent or answered, passed on, are not nudges.
    owner: ["owner-answer", "owner-message"].includes(row.playbook)
  })).filter((row) => inside(row.at) && wanted(row));

  lists.handoffs = [
    ...rows("handoff").map((row) => ({ ...row, type: "handoff", outcome: row.status ?? "unknown" })),
    ...rows("failover").map((row) => ({ ...row, type: "failover", outcome: "switched" }))
  ].map((row) => ({
    id: row.id, type: row.type, threadKey: row.threadKey, title: byKey.get(row.threadKey)?.title ?? null, outcome: row.outcome,
    from: row.from ?? null, to: row.to ?? null, at: ms(row.createdAt), delivered: row.outcome === "delivered" ? ms(row.deliveredAt) : null, ...place({ key: row.threadKey })
  })).filter((row) => (inside(row.at) || inside(row.delivered)) && wanted(row));

  // A goal counts in the window when it was set, or changed status, in it, or
  // its session was active in it.
  lists.goals = rows("goal").map((row) => {
    const session = byKey.get(row.threadKey) ?? null;
    const changed = ms(row.statusAt);
    return { id: row.id, source: row.source, title: row.title, threadKey: row.threadKey, ref: row.prRef,
      ...place({ key: row.threadKey, ref: row.prRef, repo: row.repo, project: row.project }),
      outcome: row.status, created: ms(row.createdAt), statusAt: iso(changed), changed,
      at: latest(ms(row.createdAt), changed, row.status === "dropped" ? null : session?.last ?? null) };
  }).filter((row) => [row.created, row.changed, row.at].some(inside) && wanted(row));

  for (const list of Object.values(lists)) list.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  return { window, inside, lists, spent, tokens: localTokens, unlinkedTokens, log, usage };
}

function countBy(rows, key) {
  const counts = {};
  for (const row of rows) counts[row[key]] = (counts[row[key]] ?? 0) + 1;
  return counts;
}

function coverageOf(data, sessionRows) {
  const { window } = data;
  const from = (at, missing) => {
    const start = ms(at);
    return { since: iso(start), status: start === null ? "unavailable" : start <= window.since ? "recorded" : missing };
  };
  const started = data.log?.startedAt ?? null;
  const oldest = sessionRows.reduce((min, row) => (!min || row.lastActivityAt < min ? row.lastActivityAt : min), null);
  return {
    sessions: { since: oldest, status: sessionRows.length ? "recorded" : "unavailable" },
    prs: from(started, "partial"), cards: from(started, "partial"), nudges: from(started, "partial"),
    handoffs: from(started, "partial"), goals: from(started, "partial"),
    // Nothing was kept before this meter ran, so earlier days are empty, not partial.
    tokens: { ...from(data.usage?.startedAt, "missing"), lastPassAt: data.usage?.lastPassAt ?? null }
  };
}

function trend(data, coverage, pick, metric) {
  const { window } = data;
  const known = ms(coverage[metric].since);
  const totals = new Map(window.buckets.map((id) => [id, 0]));
  for (const { at, value = 1 } of pick) {
    const id = periodStart(at, window.group);
    if (totals.has(id)) totals.set(id, totals.get(id) + value);
  }
  return window.buckets.map((id) => {
    const start = Date.parse(id);
    // The day logging began is itself only part-recorded.
    const whole = metric === "sessions" ? coverage.sessions.status === "recorded" : known !== null && Math.max(start, window.since) >= known;
    const value = totals.get(id);
    return { bucket: id, value: whole || value > 0 ? value : null, complete: whole };
  });
}

function breakdown(data, field) {
  const rows = new Map();
  const at = (item) => {
    const id = field === "project" ? item.projectId : item.repo;
    if (!rows.has(id)) rows.set(id, { id, name: field === "project" ? item.project : item.repo, sessions: 0, prs: 0, merged: 0, stalled: 0, asked: 0, answered: 0, nudges: 0, verified: 0, stuck: 0, tokens: null });
    return rows.get(id);
  };
  const { lists, inside } = data;
  for (const row of lists.sessions) at(row).sessions += 1;
  for (const row of lists.prs) {
    const into = at(row);
    into.prs += 1;
    if (inside(row.merged)) into.merged += 1;
    if (row.outcome === "stalled") into.stalled += 1;
  }
  for (const row of lists.cards) {
    if (inside(row.asked)) at(row).asked += 1;
    if (row.outcome === "answered" && inside(row.closed)) at(row).answered += 1;
  }
  for (const row of lists.nudges) if (!row.owner && row.outcome === "sent") at(row).nudges += 1;
  for (const row of lists.goals) {
    if (row.outcome === "verified" && inside(row.changed)) at(row).verified += 1;
    if (row.outcome === "waiting" || row.outcome === "blocked") at(row).stuck += 1;
  }
  for (const row of data.tokens) { const into = at(row); into.tokens = (into.tokens ?? 0) + TOKEN_FIELDS.reduce((sum, key) => sum + row[key], 0); }
  return [...rows.values()].sort((a, b) => b.sessions - a.sessions || b.prs - a.prs || a.name.localeCompare(b.name));
}

function agentTable(data, field) {
  const rows = new Map();
  const at = (name) => {
    if (!rows.has(name)) rows.set(name, { name, sessions: 0, tokens: null });
    return rows.get(name);
  };
  for (const row of data.lists.sessions) at(row[field]).sessions += 1;
  if (field !== "host") for (const row of data.tokens) addTokens(at(row[field] ?? "Not recorded").tokens ??= zeroTokens(), row);
  return [...rows.values()].sort((a, b) => b.sessions - a.sessions || (b.tokens?.total ?? 0) - (a.tokens?.total ?? 0) || a.name.localeCompare(b.name));
}

export function summarizeAnalytics(input) {
  const data = build(input);
  const { lists, inside, window } = data;
  const coverage = coverageOf(data, input.sessionRows ?? []);
  const when = (rows, field) => rows.filter((row) => inside(row[field])).map((row) => ({ at: row[field] }));
  const closedIn = lists.cards.filter((row) => inside(row.closed));
  const nudges = lists.nudges.filter((row) => !row.owner);
  const goals = countBy(lists.goals, "outcome");
  const prs = countBy(lists.prs, "outcome");
  const tokens = data.usage?.startedAt ? data.tokens.reduce(addTokens, zeroTokens()) : null;
  const has = (metric, value) => (coverage[metric].status === "unavailable" ? null : value);
  return {
    at: iso(input.now ?? Date.now()), days: window.days, group: window.group, since: iso(window.since),
    project: input.project ?? "", repo: input.repo ?? "", coverage,
    options: optionsFor(input.project || input.repo ? build({ ...input, project: "", repo: "" }) : data),
    prs: has("prs", { total: lists.prs.length, linked: lists.prs.filter((row) => row.linked).length, opened: when(lists.prs, "opened").length, merged: when(lists.prs, "merged").length,
      closed: prs.closed ?? 0, stalled: prs.stalled ?? 0, open: prs.open ?? 0, activityUnknown: prs["open-unknown"] ?? 0, stateUnknown: prs.unknown ?? 0 }),
    sessions: has("sessions", { total: lists.sessions.length, running: lists.sessions.filter((row) => row.running).length,
      createdBySupervisor: lists.sessions.filter((row) => row.createdBySupervisor).length,
      modelUnknown: lists.sessions.filter((row) => row.model === "Not recorded").length }),
    cards: has("cards", { asked: when(lists.cards, "asked").length, answered: closedIn.filter((row) => row.outcome === "answered").length,
      chat: closedIn.filter((row) => row.outcome === "chat").length, auto: closedIn.filter((row) => row.outcome === "auto").length, answeredUnknown: closedIn.filter((row) => row.outcome === "answered-unknown").length,
      dismissed: closedIn.filter((row) => row.outcome === "dismissed").length, expired: closedIn.filter((row) => row.outcome === "expired").length,
      cleared: closedIn.filter((row) => row.outcome === "cleared").length, deferred: lists.cards.filter((row) => row.deferred > 0).length,
      open: lists.cards.filter((row) => row.outcome === "open" || row.outcome === "deferred").length }),
    nudges: has("nudges", { sent: 0, queued: 0, blocked: 0, failed: 0, ...countBy(nudges, "outcome"), ownerMessages: lists.nudges.filter((row) => row.owner && row.outcome === "sent").length }),
    handoffs: has("handoffs", { total: when(lists.handoffs.filter((row) => row.type === "handoff"), "at").length,
      delivered: when(lists.handoffs, "delivered").length, failovers: lists.handoffs.filter((row) => row.type === "failover").length }),
    goals: has("goals", { total: lists.goals.length, set: when(lists.goals, "created").length, active: goals.active ?? 0,
      verified: lists.goals.filter((row) => row.outcome === "verified" && inside(row.changed)).length,
      unverified: goals.unverified ?? 0, waiting: goals.waiting ?? 0, blocked: goals.blocked ?? 0, dropped: goals.dropped ?? 0 }),
    tokens: tokens && { ...tokens, unlinked: data.unlinkedTokens },
    trends: {
      sessions: trend(data, coverage, lists.sessions, "sessions"),
      opened: trend(data, coverage, when(lists.prs, "opened"), "prs"),
      merged: trend(data, coverage, when(lists.prs, "merged"), "prs"),
      cards: trend(data, coverage, when(lists.cards, "asked"), "cards"),
      nudges: trend(data, coverage, nudges.filter((row) => row.outcome === "sent"), "nudges"),
      tokens: trend(data, coverage, data.tokens.map((row) => ({ at: row.at, value: TOKEN_FIELDS.reduce((sum, key) => sum + row[key], 0) })), "tokens")
    },
    byProject: breakdown(data, "project"), byRepo: breakdown(data, "repo"),
    agents: { provider: agentTable(data, "agent"), model: agentTable(data, "model"), host: agentTable(data, "host") }
  };
}

// What the project and repository menus offer: everything in the window,
// whichever filter is on.
function optionsFor(data) {
  const projects = new Map();
  const repos = new Set();
  for (const list of [data.lists.sessions, data.lists.prs, data.lists.goals]) for (const row of list) {
    if (row.projectId) projects.set(row.projectId, row.project);
    if (row.repo !== NO_REPO) repos.add(row.repo);
  }
  return { projects: [...projects].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)), repos: [...repos].sort() };
}

// Which rows of a list a tile, bar or status names. The field a trend counts
// by differs per chart, so a bar passes it (`by`).
const BY = { sessions: ["at", "tokens"], prs: ["opened", "merged"], cards: ["asked", "closed"], nudges: ["at"], handoffs: ["at", "delivered"], goals: ["changed", "created"] };

export function analyticsItems(input, { type = "sessions", outcome = "", bucket = "", by = "", offset = 0, limit = ANALYTICS_PAGE } = {}) {
  const data = build(input);
  const field = BY[type].includes(by) ? by : null;
  const usage = field === "tokens";
  const rows = (usage ? data.spent : data.lists[type]).filter((row) => {
    if (usage) return !bucket || [...row.days].some((at) => periodStart(at, data.window.group) === bucket);
    if (field && !data.inside(row[field])) return false;
    if (bucket && periodStart(row[field ?? "at"], data.window.group) !== bucket) return false;
    if (type === "cards" && outcome === "deferred") return row.deferred > 0;
    if (type === "cards" && outcome === "open") return row.outcome === "open" || row.outcome === "deferred";
    if (type === "handoffs" && outcome === "handoff") return row.type === "handoff";
    if (type === "nudges" && !outcome) return true;
    if (type === "nudges" && outcome === "undelivered") return !row.owner && (row.outcome === "blocked" || row.outcome === "failed");
    if (type === "nudges") return !row.owner && row.outcome === outcome;
    if (type === "goals" && outcome === "stuck") return row.outcome === "waiting" || row.outcome === "blocked";
    return !outcome || row.outcome === outcome || (type === "sessions" && outcome === "running" && row.running);
  });
  return {
    type, total: rows.length, offset,
    items: rows.slice(offset, offset + limit).map(({ last, days, delivered, opened, merged, asked, closed, created, changed, workspace, serverId, localHost, at, ...row }) => ({ ...row, at: iso(at) }))
  };
}

// Approval receipts and the budget meter live on the server that answers the
// page, which may not be the fleet computer the rest comes from.
export function localAnalytics({ receipts = null, budgetDays = null, evidence = {}, days = 7, project = "", repo = "", now = Date.now() }) {
  const window = analyticsWindow(days, now);
  const projects = projectIndex(evidence.snapshot, evidence.organization);
  const threads = new Map((evidence.snapshot?.threads ?? []).filter((row) => row?.key).map((row) => [row.key, row]));
  const inRepo = (receipt) => {
    const args = receipt?.args ?? {};
    const thread = threads.get(args.key ?? args.threadKey ?? args.targetKey);
    const named = String(parsePrRef(args.prRef ?? thread?.pr?.ref)?.repo ?? args.repo ?? thread?.repo ?? "").toLowerCase();
    return named === repo || (!named.includes("/") && named !== "" && repo.endsWith("/" + named));
  };
  const scoped = receipts === null ? null : repo ? [...receipts].filter(inRepo) : receipts;
  const { totals, oldestReceiptAt, unattributed } = approvalSummary(scoped, { since: window.since, now, project, projects });
  const first = new Date(window.since).toISOString().slice(0, 10);
  const metered = Object.entries(budgetDays ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const spent = metered.filter(([day]) => day >= first);
  return {
    approvals: receipts === null ? null : { ...totals, oldestReceiptAt, unattributed: project ? unattributed : 0 },
    // Not split by project: the meter's day totals do not say which it was for.
    cost: metered.length ? { usd: Number(spent.reduce((sum, [, day]) => sum + (Number(day.usd) || 0), 0).toFixed(4)),
      calls: spent.reduce((sum, [, day]) => sum + (Number(day.calls) || 0), 0), since: metered[0][0], filtered: Boolean(project || repo) } : null
  };
}
