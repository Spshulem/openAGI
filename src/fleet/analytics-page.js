// /fleet/analytics: what OpenAGI worked on and how it ended. The numbers and
// their definitions are analytics.js's; this page only shows them. Everything
// from a record (titles, projects, models) goes in through textContent.
import { navigationLinks, shellStyles } from "../app-shell.js";

export const fleetViews = (active) => `<nav class="fleet-views" aria-label="Supervisor views">${[["overview", "Overview", "/fleet"], ["analytics", "Analytics", "/fleet/analytics"]]
  .map(([id, label, href]) => `<a href="${href}"${id === active ? ' aria-current="page"' : ""}>${label}</a>`).join("")}</nav>`;

export const fleetViewStyles = `
.fleet-views { display:flex; gap:4px; margin:0 0 20px; border-bottom:1px solid var(--line); }
.fleet-views a { padding:9px 14px; color:var(--muted); text-decoration:none; font-size:14px; font-weight:550; border-bottom:2px solid transparent; margin-bottom:-1px; }
.fleet-views a[aria-current] { color:var(--text); border-bottom-color:var(--accent); }`;

const styles = `
${shellStyles}
:root { --bar:#187047; --hatch:#c9cdd8; }
@media (prefers-color-scheme:dark) { :root { --bar:#3fa76f; --hatch:#484b57; } }
body { margin:0; background:var(--bg); color:var(--text); }
.fleet-shell { min-height:100dvh; }
.fleet-shell .app-navigation { position:sticky; top:0; height:100dvh; }
.fleet-workspace { display:block; min-width:0; }
.fleet-workspace>.workspace-header { display:flex; align-items:center; border-bottom:1px solid var(--line); }
.an { max-width:1240px; margin:0 auto; padding:24px 28px 72px; }
.an h2 { font-size:18px; font-weight:650; letter-spacing:-.01em; margin:36px 0 4px; }
.an h3 { font-size:13px; font-weight:600; margin:0; }
.an p { margin:0; }
.an .note { color:var(--muted); font-size:12px; line-height:1.5; }
.an button,.an select { border:1px solid var(--line); border-radius:7px; background:var(--bg); color:var(--text); min-height:36px; padding:6px 12px; font-size:13px; }
.an button { cursor:pointer; }
.an button:hover:not([aria-pressed=true]) { background:var(--panel-2); }
.controls { display:flex; flex-wrap:wrap; gap:10px; align-items:center; }
.controls select { max-width:240px; }
.seg { display:inline-flex; border:1px solid var(--line); border-radius:8px; overflow:hidden; }
.an .seg button { border:0; border-radius:0; }
.an .seg button+button { border-left:1px solid var(--line); }
.an [aria-pressed=true] { background:var(--accent-soft); color:var(--accent); font-weight:600; }
.busy { opacity:.55; }
.tiles { display:grid; grid-template-columns:repeat(6,minmax(0,1fr)); gap:10px; margin-top:20px; }
.an .tile { text-align:left; padding:14px 16px; border-radius:10px; background:var(--panel); display:flex; flex-direction:column; gap:3px; align-items:flex-start; min-width:0; }
.tile strong { font-size:28px; line-height:1.15; font-weight:650; letter-spacing:-.03em; }
.tile strong.none { font-size:17px; letter-spacing:0; color:var(--muted); padding:7px 0; }
.tile span { font-size:12px; line-height:1.45; }
.tile .label { font-weight:600; font-size:13px; }
.gap { display:inline-block; color:var(--warn); font-size:11px; font-weight:600; }
.gaps { margin-top:16px; border:1px solid var(--line); border-left:3px solid var(--warn); border-radius:8px; padding:12px 16px; }
.gaps summary { cursor:pointer; font-size:13px; font-weight:600; }
.gaps ul { margin:10px 0 0; padding-left:18px; font-size:13px; }
.gaps li { margin:5px 0; }
.grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:12px; margin-top:12px; }
.grid.three { grid-template-columns:repeat(3,minmax(0,1fr)); }
.box { border:1px solid var(--line); border-radius:10px; padding:16px; min-width:0; position:relative; }
.rows { list-style:none; margin:10px 0 0; padding:0; }
.an .rows button,.rows .row { display:grid; grid-template-columns:minmax(110px,1.1fr) 2fr 60px; gap:10px; align-items:center; width:100%; border:0; background:none; text-align:left; padding:5px 6px; min-height:32px; font-size:13px; border-radius:6px; }
.rows .row { grid-template-columns:1fr auto; }
.rows .bar { height:8px; background:var(--bar); border-radius:0 4px 4px 0; min-width:2px; }
.rows .bar.zero { visibility:hidden; }
.rows b { text-align:right; font-variant-numeric:tabular-nums; font-weight:600; }
.chart svg { display:block; width:100%; height:auto; margin-top:8px; overflow:visible; }
.chart text { fill:var(--muted); font-size:10px; }
.chart .hit { fill:transparent; cursor:pointer; outline:none; }
.chart .hit:hover+.mark,.chart .hit:focus-visible+.mark { filter:brightness(1.25); }
.chart .hit:focus-visible { stroke:var(--accent); }
.chart details { margin-top:6px; }
.chart summary { cursor:pointer; font-size:12px; color:var(--muted); }
.tip { position:absolute; pointer-events:none; background:var(--text); color:var(--bg); border-radius:6px; padding:6px 9px; font-size:12px; line-height:1.4; z-index:5; max-width:220px; }
.tip b { display:block; font-size:14px; }
.scroll { overflow-x:auto; }
.an table { width:100%; border-collapse:collapse; font-size:13px; margin-top:10px; }
.an th { color:var(--muted); font-size:12px; font-weight:550; text-align:right; padding:7px 8px; border-bottom:1px solid var(--line); white-space:nowrap; }
.an td { text-align:right; padding:7px 8px; border-bottom:1px solid var(--line); font-variant-numeric:tabular-nums; }
.an th:first-child,.an td:first-child { text-align:left; }
.an td button { border:0; background:none; color:var(--accent); padding:2px 0; min-height:0; text-align:left; min-width:88px; overflow-wrap:anywhere; }
.records { list-style:none; margin:12px 0; padding:0; border-top:1px solid var(--line); }
.records li { border-bottom:1px solid var(--line); padding:10px 4px; }
.records summary { cursor:pointer; }
.records .title { font-weight:550; overflow-wrap:anywhere; }
.records .meta { display:block; color:var(--muted); font-size:12px; margin-top:2px; overflow-wrap:anywhere; }
.records dl { display:grid; grid-template-columns:130px 1fr; gap:4px 12px; font-size:13px; margin:10px 0 4px 16px; }
.records dt { color:var(--muted); } .records dd { margin:0; overflow-wrap:anywhere; }
.pill { display:inline-block; border:1px solid var(--line); border-radius:99px; padding:0 8px; font-size:11px; font-weight:600; margin-right:8px; color:var(--muted); white-space:nowrap; }
.pill.good { color:var(--accent); border-color:currentColor; } .pill.bad { color:var(--err); border-color:currentColor; } .pill.wait { color:var(--warn); border-color:currentColor; }
.tabs { display:flex; flex-wrap:wrap; gap:6px; margin-top:12px; }
.failed { margin-top:20px; padding:16px; border:1px solid var(--err); border-radius:10px; }
#details { scroll-margin-top:16px; }
@media(max-width:1100px) { .tiles { grid-template-columns:repeat(3,minmax(0,1fr)); } .grid.three { grid-template-columns:repeat(2,minmax(0,1fr)); } }
@media(max-width:760px) { .fleet-shell .app-navigation { position:fixed; height:auto; } .an { padding:18px 16px 56px; } .tiles { grid-template-columns:repeat(2,minmax(0,1fr)); } .grid,.grid.three { grid-template-columns:minmax(0,1fr); } .records dl { grid-template-columns:1fr; margin-left:4px; } }
${fleetViewStyles}`;

// Serialized into the page: keep it independent of this module's scope.
export function mountAnalytics(root, fetchJson) {
  const params = new URLSearchParams(location.search);
  const view = { days: ["7", "30", "90"].includes(params.get("days")) ? params.get("days") : "7", project: params.get("project") || "", repo: params.get("repo") || "",
    split: "project", agents: "provider", type: "sessions", outcome: "", bucket: "", by: "", label: "" };
  const count = new Intl.NumberFormat();
  const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
  const money = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" });
  const dayName = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
  const moment = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const SVG = "http://www.w3.org/2000/svg";
  const body = root.querySelector("[data-body]");
  let request = 0;
  let data = null;

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(props || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (name === "class") node.className = value;
      else if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
      else node.setAttribute(name, value === true ? "" : value);
    }
    node.append(...children.filter((child) => child !== null && child !== undefined && child !== false));
    return node;
  }
  function svg(tag, props) {
    const node = document.createElementNS(SVG, tag);
    for (const [name, value] of Object.entries(props)) node.setAttribute(name, value);
    return node;
  }
  const note = (text) => el("p", { class: "note" }, text);
  const n = (value) => (value === null || value === undefined ? "Not recorded" : count.format(value));
  const day = (id) => dayName.format(new Date(id));
  const when = (iso) => (iso ? moment.format(new Date(iso)) : "Not recorded");
  const plural = (value, one, many) => count.format(value) + " " + (value === 1 ? one : many || one + "s");

  // The mark every part-recorded number carries.
  function gapText(metric) {
    const c = data.coverage[metric];
    if (c.status === "recorded") return null;
    if (c.status === "unavailable") return "Not recorded yet";
    return (metric === "tokens" ? "Counted since " : "Incomplete before ") + day(c.since);
  }
  const gap = (metric) => { const text = gapText(metric); return text && el("span", { class: "gap" }, "⚠ " + text); };

  function drill(type, filter) {
    Object.assign(view, { type, outcome: "", bucket: "", by: "", label: "" }, filter || {});
    loadRecords();
    root.querySelector("#details").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function tile(label, value, lines, metric, open) {
    return el("button", { type: "button", class: "tile", onclick: open },
      el("span", { class: "label" }, label),
      value === null ? el("strong", { class: "none" }, "Not recorded") : el("strong", null, value),
      ...lines.filter(Boolean).map((line) => el("span", { class: "note" }, line)), gap(metric));
  }

  function headline() {
    const { prs, sessions, cards, goals, tokens, approvals } = data;
    return el("section", { class: "tiles", "aria-label": "Headline numbers" },
      tile("Pull requests", prs && n(prs.total), prs ? [count.format(prs.opened) + " opened", count.format(prs.linked) + " with recorded OpenAGI work"] : [], "prs", () => drill("prs")),
      tile("PRs merged", prs && n(prs.merged), prs ? [count.format(prs.stalled) + " stalled now"] : [], "prs", () => drill("prs", { outcome: "merged", by: "merged", label: "Merged" })),
      tile("Goals verified", goals && n(goals.verified), goals ? [count.format(goals.waiting + goals.blocked) + " stuck now"] : [], "goals", () => drill("goals", goals.verified ? { outcome: "verified", by: "changed", label: "Verified" } : { outcome: "stuck", label: "Stuck" })),
      tile("Decisions asked", cards && n(cards.asked), [cards && count.format(cards.answered) + " answered by you · " + count.format(cards.deferred) + " deferred",
        approvals && count.format(approvals.automatic) + " actions auto-approved"], "cards", () => drill("cards", { by: "asked", label: "Asked" })),
      tile("Agent sessions", sessions && n(sessions.total), sessions ? [count.format(sessions.running) + " running now"] : [], "sessions", () => drill("sessions")),
      tile("Tokens", tokens && compact.format(tokens.total), tokens ? [compact.format(tokens.output) + " output · " + compact.format(tokens.cacheRead) + " cache reads"] : [], "tokens", () => drill("sessions", { by: "tokens", label: "Used tokens" })));
  }

  function gaps() {
    const list = [];
    const c = data.coverage;
    const started = c.prs.since;
    if (c.prs.status === "unavailable") list.push("PRs, decision cards, nudges, handoffs and goals: long-term logging starts with the next Supervisor scan.");
    else if (c.prs.status === "partial") list.push("PRs, decision cards, nudges, handoffs and goals: logged in full since " + when(started) + ". Earlier counts are only what the Supervisor still had then, so they are too low.");
    list.push("PRs: those named by a session, card or goal, plus open PRs listed for the six busiest repositories, up to 40 each. That includes other people's PRs. Open ones count in every window, however long they have been idle.");
    if (c.tokens.status === "unavailable") list.push("Tokens: not counted yet. Counting starts about a minute after the Supervisor starts.");
    else if (c.tokens.status === "missing") list.push("Tokens: counted since " + when(c.tokens.since) + ". Nothing before that was recorded.");
    list.push("Tokens cover Claude and Codex sessions on the fleet computer. Other hosts and other agents are not counted.");
    if (data.tokens && data.tokens.unlinked) list.push(compact.format(data.tokens.unlinked) + " tokens belong to sessions with no known project, so they are left out of this filter.");
    list.push("Cost of coding sessions: not recorded. Subscription sessions report no dollar amount, and none is estimated here.");
    if (!data.approvals) list.push("Action approvals: this server has no approval receipts.");
    if (data.sessions && data.sessions.modelUnknown) list.push("Model: not recorded for " + plural(data.sessions.modelUnknown, "session") + " that ended before models were logged.");
    list.push("Sessions count once, on the day they were last active. Start times are not recorded for sessions OpenAGI did not start.");
    return el("details", { class: "gaps", open: c.prs.status !== "recorded" || c.tokens.status !== "recorded" }, el("summary", null, "What these numbers leave out"),
      el("ul", null, ...list.map((text) => el("li", null, text))));
  }

  function bars(title, about, metric, rows) {
    const top = Math.max(1, ...rows.map((row) => row.value));
    return el("section", { class: "box" }, el("h3", null, title), note(about), gap(metric),
      el("ul", { class: "rows" }, ...rows.map((row) => {
        const bar = el("span", { class: "bar" + (row.value ? "" : " zero") });
        bar.style.width = 100 * row.value / top + "%";
        return el("li", null, el("button", { type: "button", onclick: row.open }, el("span", null, row.label), bar, el("b", null, n(row.value))));
      })));
  }
  function facts(title, about, metric, rows) {
    return el("section", { class: "box" }, el("h3", null, title), about && note(about), metric && gap(metric),
      el("ul", { class: "rows" }, ...rows.filter(Boolean).map(([label, value, open]) => el("li", null, open
        ? el("button", { type: "button", style: "grid-template-columns:1fr auto", onclick: open }, el("span", null, label), el("b", null, value))
        : el("div", { class: "row" }, el("span", null, label), el("b", null, value))))));
  }

  function outcomes() {
    const { prs, goals } = data;
    const parts = [];
    if (prs) {
      const pr = (label, value, outcome, extra) => ({ label, value, open: () => drill("prs", { outcome, label, ...extra }) });
      parts.push(bars("Pull requests: merged or stalled", "Every PR the Supervisor saw. Stalled: open, with no push, update or activity in its own session for 3 days.", "prs", [
        pr("Merged", prs.merged, "merged", { by: "merged" }), pr("Open and moving", prs.open, "open"), pr("Stalled", prs.stalled, "stalled"),
        pr("Closed unmerged", prs.closed, "closed"), pr("Open, activity unknown", prs.activityUnknown, "open-unknown"), pr("State not known", prs.stateUnknown, "unknown")]));
    }
    if (goals) {
      const goal = (label, value, outcome, extra) => ({ label, value, open: () => drill("goals", { outcome, label, ...extra }) });
      parts.push(bars("Goals: verified or stuck", "Verified: the Supervisor or you confirmed the result. Finished turns alone do not count.", "goals", [
        goal("Verified", goals.verified, "verified", { by: "changed" }), goal("Marked done, not verified", goals.unverified, "unverified"), goal("In progress", goals.active, "active"),
        goal("Waiting on you", goals.waiting, "waiting"), goal("Blocked", goals.blocked, "blocked"), goal("Replaced or dropped", goals.dropped, "dropped")]));
    }
    return parts.length ? el("div", { class: "grid" }, ...parts) : note("No outcomes recorded yet.");
  }

  function chart(title, metric, points, open) {
    const W = 360, H = 150, left = 34, bottom = 20, topPad = 14;
    const box = el("section", { class: "box chart" }, el("h3", null, title), gap(metric));
    if (points.every((point) => point.value === null)) { box.append(note("Nothing recorded in this window.")); return box; }
    const max = Math.max(...points.map((point) => point.value || 0));
    const step = max <= 4 ? 1 : [1, 2, 2.5, 5, 10].map((m) => m * 10 ** Math.floor(Math.log10(max / 2))).find((s) => s * 3 >= max && Number.isInteger(s)) || max;
    const ceiling = Math.max(step, Math.ceil(max / step) * step);
    const y = (value) => topPad + (H - topPad - bottom) * (1 - value / ceiling);
    const slot = (W - left) / points.length;
    const wide = Math.min(24, Math.max(2, slot - 2));
    const art = svg("svg", { viewBox: "0 0 " + W + " " + H, role: "group", "aria-label": title });
    const hatch = "hatch-" + metric + "-" + title.replace(/\W+/g, "");
    const defs = svg("defs", {});
    const pattern = svg("pattern", { id: hatch, width: 6, height: 6, patternUnits: "userSpaceOnUse", patternTransform: "rotate(45)" });
    pattern.append(svg("line", { x1: 0, y1: 0, x2: 0, y2: 6, stroke: "var(--hatch)", "stroke-width": 1 }));
    defs.append(pattern);
    art.append(defs);
    const open0 = points.filter((point) => !point.complete).length;
    if (open0) art.append(svg("rect", { x: left, y: topPad, width: slot * open0, height: H - topPad - bottom, fill: "url(#" + hatch + ")" }));
    for (let tick = 0; tick <= ceiling; tick += step) {
      art.append(svg("line", { x1: left, x2: W, y1: y(tick), y2: y(tick), stroke: "var(--line)" }));
      const text = svg("text", { x: left - 5, y: y(tick) + 3, "text-anchor": "end" });
      text.textContent = ceiling >= 10000 ? compact.format(tick) : count.format(tick);
      art.append(text);
    }
    const tip = el("div", { class: "tip", hidden: true });
    points.forEach((point, i) => {
      const middle = left + slot * (i + 0.5);
      const name = (data.group === "week" ? "Week of " : "") + day(point.bucket);
      const value = point.value === null ? "Not recorded" : metric === "tokens" ? compact.format(point.value) : count.format(point.value);
      const state = point.value !== null && !point.complete ? " (incomplete)" : "";
      const hit = svg("rect", { class: "hit", x: left + slot * i, y: topPad, width: slot, height: H - topPad - bottom, tabindex: 0, role: "button", "aria-label": name + ": " + value + state });
      const show = () => {
        tip.replaceChildren(el("b", null, value), name + state);
        tip.hidden = false;
        const at = hit.getBoundingClientRect(), frame = box.getBoundingClientRect();
        tip.style.left = Math.min(frame.width - tip.offsetWidth - 4, Math.max(4, at.left - frame.left + at.width / 2 - tip.offsetWidth / 2)) + "px";
        tip.style.top = at.top - frame.top - tip.offsetHeight + 8 + "px";
      };
      const pick = () => open(point.bucket, name);
      hit.addEventListener("pointerenter", show);
      hit.addEventListener("focus", show);
      hit.addEventListener("pointerleave", () => { tip.hidden = true; });
      hit.addEventListener("blur", () => { tip.hidden = true; });
      hit.addEventListener("click", pick);
      hit.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); pick(); } });
      art.append(hit);
      if (point.value > 0) {
        const x = middle - wide / 2, base = y(0), height = Math.max(1.5, base - y(point.value)), r = Math.min(4, wide / 2, height);
        art.append(svg("path", { class: "mark", "pointer-events": "none", fill: "var(--bar)",
          d: "M" + x + "," + base + "v" + -(height - r) + "q0," + -r + " " + r + "," + -r + "h" + (wide - 2 * r) + "q" + r + ",0 " + r + "," + r + "v" + (height - r) + "z" }));
      }
      const every = Math.ceil(points.length / 6);
      if (i % every === 0) {
        const text = svg("text", { x: middle, y: H - 5, "text-anchor": "middle" });
        text.textContent = day(point.bucket);
        art.append(text);
      }
    });
    const table = el("table", null, el("tbody", null, ...points.map((point) => el("tr", null, el("td", null, day(point.bucket)),
      el("td", null, point.value === null ? "Not recorded" : count.format(point.value) + (point.complete ? "" : " (incomplete)"))))));
    box.append(art, tip, el("details", null, el("summary", null, "Show as table"), table));
    return box;
  }

  function trends() {
    const t = data.trends;
    const to = (type, by, label, outcome) => (bucket, name) => drill(type, { bucket, by, outcome: outcome || "", label: label + ", " + name });
    return el("div", { class: "grid three" },
      chart("PRs merged", "prs", t.merged, to("prs", "merged", "Merged", "merged")),
      chart("PRs opened", "prs", t.opened, to("prs", "opened", "Opened")),
      chart("Sessions, by last active day", "sessions", t.sessions, to("sessions", "at", "Last active")),
      chart("Decision cards asked", "cards", t.cards, to("cards", "asked", "Asked")),
      chart("Nudges sent", "nudges", t.nudges, to("nudges", "at", "Sent", "sent")),
      chart("Tokens", "tokens", t.tokens, to("sessions", "tokens", "Used tokens")));
  }

  function activity() {
    const { cards, approvals, nudges, handoffs, cost, tokens } = data;
    const card = (label, value, outcome) => [label, n(value), () => drill("cards", { outcome, by: outcome === "asked" ? "asked" : outcome === "open" || outcome === "deferred" ? "" : "closed", label, ...(outcome === "asked" ? { outcome: "" } : {}) })];
    return el("div", { class: "grid" },
      cards ? facts("Needs You cards", "Questions put to you, by how each one ended.", "cards", [
        card("Asked", cards.asked, "asked"), card("Answered by you", cards.answered, "answered"), card("Answered by the Supervisor's chat", cards.chat, "chat"), card("Answered by a standing rule", cards.auto, "auto"),
        card("Deferred", cards.deferred, "deferred"), card("Dismissed", cards.dismissed, "dismissed"), card("Expired unanswered", cards.expired, "expired"),
        card("Cleared by the Supervisor", cards.cleared, "cleared"), cards.answeredUnknown ? card("Answered, not known by whom", cards.answeredUnknown, "answered-unknown") : null, card("Still open", cards.open, "open")])
        : facts("Needs You cards", null, "cards", []),
      facts("Action approvals", approvals ? "Tool calls that needed permission, from this server's receipts" + (approvals.oldestReceiptAt ? " (oldest: " + when(approvals.oldestReceiptAt) + ")." : ".") : "No approval receipts on this server.", null, approvals ? [
        ["Auto-approved", n(approvals.automatic)], ["Approved by you", n(approvals.manual)], ["Denied by you", n(approvals.denied)],
        approvals.unknown ? ["Approved, by whom not recorded", n(approvals.unknown)] : null] : []),
      nudges && handoffs ? facts("Nudges and handoffs", "Messages the Supervisor sent to agents, and work moved between them.", "nudges", [
        ["Nudges sent", n(nudges.sent), () => drill("nudges", { outcome: "sent", label: "Sent" })], ["Nudges queued", n(nudges.queued), () => drill("nudges", { outcome: "queued", label: "Queued" })],
        ["Nudges not delivered", n(nudges.blocked + nudges.failed), () => drill("nudges", { outcome: "undelivered", label: "Not delivered" })],
        ["Your messages passed on", n(nudges.ownerMessages)], ["Handoffs", n(handoffs.total), () => drill("handoffs", { outcome: "handoff", by: "at", label: "Handoffs" })],
        ["Handoffs delivered", n(handoffs.delivered), () => drill("handoffs", { outcome: "delivered", by: "delivered", label: "Delivered" })],
        ["Switched to another model or provider", n(handoffs.failovers), () => drill("handoffs", { outcome: "switched", label: "Switched" })]])
        : facts("Nudges and handoffs", null, "nudges", []),
      facts("Tokens and cost", cost && cost.filtered ? "OpenAGI's own calls are not split by project, so that line covers all projects." : "Coding-session tokens, and what OpenAGI's own model calls cost.", "tokens", [
        ["Input", n(tokens && tokens.input)], ["Output", n(tokens && tokens.output)], ["Cache reads", n(tokens && tokens.cacheRead)], ["Cache writes", n(tokens && tokens.cacheWrite)],
        ["Coding sessions, dollars", "Not recorded"], ["OpenAGI's own API calls", cost ? money.format(cost.usd) + " · " + plural(cost.calls, "call") : "Not recorded"],
        cost ? ["Priced by the budget meter since", day(cost.since)] : null]));
  }

  function toggles(options, key, redraw) {
    return el("div", { class: "seg", role: "group" }, ...options.map(([id, label]) => el("button", { type: "button", "aria-pressed": String(view[key] === id), onclick: () => { view[key] = id; redraw(); } }, label)));
  }

  function tableOf(heads, rows) {
    return el("div", { class: "scroll" }, el("table", null, el("thead", null, el("tr", null, ...heads.map((head) => el("th", { scope: "col" }, head)))),
      el("tbody", null, ...rows.map((cells) => el("tr", null, ...cells.map((cell) => el("td", null, cell)))))));
  }

  function breakdowns(host) {
    const redraw = () => breakdowns(host);
    const rows = view.split === "project" ? data.byProject : data.byRepo;
    const tokens = (value) => (value === null ? "–" : compact.format(value));
    const pick = (row) => {
      const real = view.split === "project" ? row.id : row.id.startsWith("(") ? "" : row.id;
      if (!real) return row.name;
      return el("button", { type: "button", onclick: () => { view[view.split] = real; void load(); window.scrollTo({ top: 0, behavior: "smooth" }); } }, row.name);
    };
    const all = host.dataset.all === view.split;
    const shown = all ? rows : rows.slice(0, 12);
    const agents = data.agents[view.agents];
    host.replaceChildren(
      el("h2", null, "By project and repository"), note("Pick a row to filter the whole page to it."),
      el("div", { class: "tabs" }, toggles([["project", "Projects"], ["repo", "Repositories"]], "split", redraw)),
      tableOf([view.split === "project" ? "Project" : "Repository", "Sessions", "PRs", "Merged", "Stalled", "Asked", "Answered", "Nudges", "Verified", "Stuck", "Tokens"],
        shown.map((row) => [pick(row), n(row.sessions), n(row.prs), n(row.merged), n(row.stalled), n(row.asked), n(row.answered), n(row.nudges), n(row.verified), n(row.stuck), tokens(row.tokens)])),
      rows.length > shown.length ? el("button", { type: "button", onclick: () => { host.dataset.all = view.split; redraw(); } }, "Show all " + count.format(rows.length)) : "",
      el("h2", null, "Agents"), note("Sessions active in this window, by the tool, model and computer they ran on."),
      el("div", { class: "tabs" }, toggles([["provider", "Provider"], ["model", "Model"], ["host", "Host"]], "agents", redraw)),
      tableOf([{ provider: "Provider", model: "Model", host: "Host" }[view.agents], "Sessions"].concat(view.agents === "host" ? [] : ["Input", "Output", "Cache reads", "Cache writes"]),
        agents.map((row) => [row.name, n(row.sessions)].concat(view.agents === "host" ? [] : ["input", "output", "cacheRead", "cacheWrite"].map((key) => (row.tokens ? compact.format(row.tokens[key]) : "–"))))));
  }

  const TYPES = [["sessions", "Sessions"], ["prs", "PRs"], ["cards", "Decisions"], ["nudges", "Nudges"], ["handoffs", "Handoffs"], ["goals", "Goals"]];
  const LABEL = { merged: "Merged", closed: "Closed", open: "Open", stalled: "Stalled", "open-unknown": "Activity unknown", unknown: "State unknown", answered: "Answered", auto: "Answered by rule", chat: "Answered by the Supervisor",
    "answered-unknown": "Answered", deferred: "Deferred", dismissed: "Dismissed", expired: "Expired", cleared: "Cleared", verified: "Verified", unverified: "Done, not verified", waiting: "Waiting on you",
    blocked: "Blocked", dropped: "Replaced or dropped", active: "In progress", switched: "Switched", sent: "Sent", queued: "Queued", failed: "Failed", delivered: "Delivered" };
  const GOOD = ["merged", "verified", "answered", "sent", "delivered"], BAD = ["stalled", "blocked", "failed", "expired"], WAIT = ["waiting", "queued", "deferred"];
  const pill = (id) => el("span", { class: "pill" + (GOOD.includes(id) ? " good" : BAD.includes(id) ? " bad" : WAIT.includes(id) ? " wait" : "") }, LABEL[id] || id);
  const prLink = (ref) => (/^[\w.-]+\/[\w.-]+#\d+$/.test(ref || "") ? el("a", { href: "https://github.com/" + ref.replace("#", "/pull/"), target: "_blank", rel: "noopener noreferrer" }, ref) : ref);
  const links = (refs) => el("span", null, ...refs.flatMap((ref, i) => (i ? [", ", prLink(ref)] : [prLink(ref)])));

  function record(type, row) {
    const title = row.title || row.ref || row.threadKey || "Untitled";
    const meta = [row.project, row.repo.startsWith("(") ? null : row.repo];
    const fields = [];
    if (type === "sessions") {
      meta.push(row.agent, row.model === "Not recorded" ? null : row.model, when(row.at));
      const url = row.openChat && /^(?:conductor|codex):\/\/[^\s"'<>]+$/.test(row.openChat.url || "") ? row.openChat.url : null;
      fields.push(["Model", row.model], ["Host", row.host], ["Started by", row.createdBySupervisor ? "The Supervisor" : "Not the Supervisor, or not recorded"],
        ["Pull requests", row.prRefs.length ? links(row.prRefs) : "None recorded"],
        ["Tokens in window", row.tokens ? count.format(row.tokens.total) + " (" + count.format(row.tokens.output) + " output)" : "Not recorded"],
        ["Chat", url ? el("a", { href: url }, "Open chat") : (row.openChat && row.openChat.label) || "No link recorded"], ["Session", row.key]);
    } else if (type === "prs") {
      meta.push(row.ref, row.mergedAt ? "merged " + when(row.mergedAt) : row.lastActivityAt ? "last activity " + when(row.lastActivityAt) : null);
      fields.push(["Pull request", prLink(row.ref)], ["Opened", when(row.openedAt)], ["Merged", row.mergedAt ? when(row.mergedAt) : row.outcome === "merged" ? "Not recorded" : "No"], ["Last activity", when(row.lastActivityAt)],
        ["OpenAGI work", row.linked ? "Named by a session, decision or goal" : "None recorded"],
        ["Sessions", row.sessions.length ? el("span", null, ...row.sessions.map((item) => el("div", null, item.title + " · " + item.agent))) : "None recorded"]);
    } else if (type === "cards") {
      meta.push("asked " + when(row.at));
      fields.push(["Kind", row.kind || "Not recorded"], ["Pull request", row.ref ? prLink(row.ref) : "None"], ["Times deferred", count.format(row.deferred)], ["Session", row.threadKey || "None"]);
      if (row.outcome === "open" || row.outcome === "deferred") fields.push(["Card", el("a", { href: "/fleet?q=" + encodeURIComponent(row.id) }, "Open in Supervisor")]);
    } else if (type === "goals") {
      meta.push(row.source === "session" ? "Session goal" : "Project goal", row.statusAt ? "since " + when(row.statusAt) : null);
      fields.push(["Status since", when(row.statusAt)], ["Pull request", row.ref ? prLink(row.ref) : "None recorded"], ["Session", row.threadKey || "None recorded"]);
    } else {
      meta.push(type === "nudges" ? row.playbook : row.type === "failover" ? (row.from || "unknown") + " → " + (row.to || "unknown") : null, when(row.at));
      fields.push(["Session", row.threadKey || "Not recorded"]);
      if (type === "nudges") fields.push(["Sent through", row.route || "Not recorded"]);
    }
    return el("li", null, el("details", null, el("summary", null, type === "sessions" ? (row.running ? el("span", { class: "pill good" }, "Running") : "") : pill(row.outcome), el("span", { class: "title" }, title),
      el("span", { class: "meta" }, meta.filter(Boolean).join(" · "))), el("dl", null, ...fields.flatMap(([name, value]) => [el("dt", null, name), el("dd", null, value)]))));
  }

  const query = (extra) => new URLSearchParams({ days: view.days, project: view.project, repo: view.repo, ...extra });
  let recordRequest = 0;
  async function loadRecords(offset) {
    const id = ++recordRequest;
    const host = root.querySelector("#details");
    const start = offset || 0;
    const tabs = el("div", { class: "tabs" }, ...TYPES.map(([type, label]) => el("button", { type: "button", "aria-pressed": String(view.type === type), onclick: () => { Object.assign(view, { type, outcome: "", bucket: "", by: "", label: "" }); void loadRecords(); } }, label)));
    const chip = view.label ? el("button", { type: "button", onclick: () => { Object.assign(view, { outcome: "", bucket: "", by: "", label: "" }); void loadRecords(); } }, view.label + "  ×") : "";
    const list = start ? host.querySelector(".records") : el("ul", { class: "records" });
    const foot = el("div", { "data-foot": "" }, note("Loading records…"));
    if (start) host.querySelector("[data-foot]").replaceWith(foot);
    else host.replaceChildren(el("h2", null, "Underlying records"), tabs, el("div", { class: "tabs" }, chip), list, foot);
    try {
      const page = await fetchJson("/fleet/api/analytics?" + query({ view: "items", type: view.type, outcome: view.outcome, bucket: view.bucket, by: view.by, offset: start }));
      if (id !== recordRequest) return;
      list.append(...page.items.map((row) => record(view.type, row)));
      const shown = start + page.items.length;
      foot.replaceChildren(note(page.total ? "Showing " + count.format(shown) + " of " + count.format(page.total) + "." : "No records for this selection."),
        shown < page.total ? el("button", { type: "button", onclick: () => loadRecords(shown) }, "Show more") : "");
    } catch (error) {
      if (id === recordRequest) foot.replaceChildren(note("These records could not be loaded. " + (error.message || "")), el("button", { type: "button", onclick: () => loadRecords(start) }, "Try again"));
    }
  }

  function menu(name, items, all) {
    const select = root.querySelector("[data-" + name + "]");
    const current = view[name];
    select.replaceChildren(new Option(all, ""), ...items.map((item) => new Option(item.name, item.id)));
    if (current && !items.some((item) => item.id === current)) select.append(new Option(current, current));
    select.value = current;
  }

  function render() {
    menu("project", data.options.projects, "All projects");
    menu("repo", data.options.repos.map((id) => ({ id, name: id })), "All repositories");
    const split = el("div", null);
    body.replaceChildren(
      el("p", { class: "note", style: "margin-top:12px" }, day(data.since) + " to today, in UTC days. Updated " + when(data.at) + "."),
      headline(), gaps(),
      el("h2", null, "Outcomes"), outcomes(),
      el("h2", null, "Trends"), note((data.group === "week" ? "By week, starting Monday." : "By day.") + " Hatched: before full logging began. Pick a bar to list what is behind it."), trends(),
      el("h2", null, "Decisions, nudges and cost"), activity(), split, el("section", { id: "details" }));
    breakdowns(split);
    void loadRecords();
  }

  async function load() {
    const id = ++request;
    for (const button of root.querySelectorAll("[data-days]")) button.setAttribute("aria-pressed", String(button.dataset.days === view.days));
    const address = new URLSearchParams();
    for (const key of ["days", "project", "repo"]) if (view[key] && !(key === "days" && view.days === "7")) address.set(key, view[key]);
    history.replaceState(null, "", location.pathname + (address.size ? "?" + address : ""));
    Object.assign(view, { outcome: "", bucket: "", by: "", label: "" });
    body.classList.add("busy");
    body.setAttribute("aria-busy", "true");
    try {
      const next = await fetchJson("/fleet/api/analytics?" + query());
      if (id !== request) return;
      data = next;
      render();
    } catch (error) {
      if (id === request) body.replaceChildren(el("div", { class: "failed", role: "alert" }, el("p", null, "Analytics could not be loaded."), note(error.message || "")));
    } finally {
      if (id === request) { body.classList.remove("busy"); body.setAttribute("aria-busy", "false"); }
    }
  }

  for (const button of root.querySelectorAll("[data-days]")) button.addEventListener("click", () => { view.days = button.dataset.days; void load(); });
  for (const name of ["project", "repo"]) root.querySelector("[data-" + name + "]").addEventListener("change", (event) => { view[name] = event.target.value; void load(); });
  root.querySelector("[data-refresh]").addEventListener("click", () => { void load(); });
  return load();
}

export function renderAnalyticsPage(enabledPlugins = []) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Analytics - Supervisor - OpenAGI</title>
<style>${styles}</style></head>
<body><div class="app fleet-shell">
${navigationLinks("supervisor", enabledPlugins)}
<div class="workspace fleet-workspace">
<header class="workspace-header"><button type="button" id="menuToggle" aria-label="Toggle navigation" aria-controls="appNavigation" aria-expanded="false">☰</button><h1>Supervisor</h1></header>
<main class="an" id="analytics">
  ${fleetViews("analytics")}
  <div class="controls" role="group" aria-label="Filters">
    <div class="seg" role="group" aria-label="Reporting window">${[7, 30, 90].map((days) => `<button type="button" data-days="${days}" aria-pressed="false">${days} days</button>`).join("")}</div>
    <select data-project aria-label="Project"><option value="">All projects</option></select>
    <select data-repo aria-label="Repository"><option value="">All repositories</option></select>
    <button type="button" data-refresh>Refresh</button>
  </div>
  <div data-body aria-busy="true"><p class="note" style="margin-top:20px">Loading analytics…</p></div>
</main></div></div>
<script>
${mountAnalytics.toString()}
(function () {
  var menu = document.getElementById("menuToggle"), nav = document.getElementById("appNavigation");
  menu.addEventListener("click", function () { menu.setAttribute("aria-expanded", String(nav.classList.toggle("open"))); });
  document.addEventListener("keydown", function (event) { if (event.key === "Escape") { nav.classList.remove("open"); menu.setAttribute("aria-expanded", "false"); } });
  mountAnalytics(document.getElementById("analytics"), async function (path) {
    var response = await fetch(path, { headers: { accept: "application/json" } });
    var body = await response.json().catch(function () { return {}; });
    if (!response.ok) throw new Error(body.error || "The server answered " + response.status + ".");
    return body;
  });
})();
</script></body></html>`;
}
