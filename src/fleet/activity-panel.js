export const supervisorActivityMarkup = `
  <section id="supervisorActivity" class="supervisor-activity" aria-labelledby="supervisorActivityHeading">
    <div class="supervisor-activity-top">
      <div>
        <h3 id="supervisorActivityHeading">Supervisor activity</h3>
        <p>Approval decisions, waiting work, coding sessions, and GitHub merges.</p>
      </div>
      <a href="/fleet/analytics">Full analytics</a>
      <a href="#historyHeading">Jump to computer history</a>
    </div>
    <div class="supervisor-activity-controls">
      <div class="supervisor-activity-field">
        <label for="supervisorActivityDays">Reporting window</label>
        <select class="ui-select" id="supervisorActivityDays" data-activity-days>
          <option value="7">Last 7 days</option>
          <option value="30">Last 30 days</option>
        </select>
      </div>
      <div class="supervisor-activity-field">
        <label for="supervisorActivityProject">Project</label>
        <select class="ui-select" id="supervisorActivityProject" data-activity-project><option value="">All projects</option></select>
      </div>
      <div class="supervisor-activity-field">
        <label for="supervisorActivityGroup">Group merges</label>
        <select class="ui-select" id="supervisorActivityGroup" data-activity-group>
          <option value="day">By day</option>
          <option value="week">By week</option>
        </select>
      </div>
      <button class="ui-btn ui-btn-secondary" type="button" data-activity-refresh>Refresh summary</button>
    </div>
    <div data-activity-summary aria-live="polite" aria-busy="true">
      <p>Loading Supervisor summary…</p>
    </div>
  </section>`;

export const supervisorActivityStyles = `
    .supervisor-activity { margin-top: 28px; color: var(--foreground); }
    .supervisor-activity h3 { margin: 0; color: var(--foreground); font-size: 20px; text-transform: none; letter-spacing: -.015em; }
    .supervisor-activity h4 { margin: 0; font-size: var(--font-size-sm); font-weight: 650; }
    .supervisor-activity p { margin: 5px 0 0; color: var(--muted-foreground); font-size: var(--font-size-sm); }
    .supervisor-activity-top { display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 8px 16px; }
    .supervisor-activity a { font-size: var(--font-size-sm); overflow-wrap: anywhere; }
    .supervisor-activity-controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: end; margin: 14px 0; }
    .supervisor-activity-field { display: grid; gap: 3px; min-width: 0; max-width: 100%; font-size: var(--font-size-xs); color: var(--muted-foreground); }
    .supervisor-activity-controls select { max-width: 100%; }
    .supervisor-activity-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; margin: 8px 0 10px; }
    .supervisor-activity-card { min-width: 0; padding: 14px 16px; background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-lg); overflow-wrap: anywhere; }
    .supervisor-activity-stat { display: block; margin: 4px 0; font-size: 26px; line-height: 1.2; font-weight: 660; letter-spacing: -.03em; font-variant-numeric: tabular-nums; }
    .supervisor-activity .supervisor-activity-note { color: var(--muted-foreground); font-size: var(--font-size-xs); }
    .supervisor-activity-list { list-style: none; padding: 0; margin: 7px 0 0; font-size: var(--font-size-sm); }
    .supervisor-activity-list li { padding: 5px 0; }
    .supervisor-activity-list li + li { border-top: 1px solid var(--border); }
    .supervisor-activity-pair { display: flex; justify-content: space-between; gap: 8px; }
    .supervisor-activity-split { margin-top: 9px; padding-top: 8px; border-top: 1px solid var(--border); }
    .supervisor-activity summary { cursor: pointer; font-size: var(--font-size-sm); padding: 5px 0; }
    .supervisor-activity summary > strong { margin-left: 5px; }
    .supervisor-activity details > ul { padding-left: 20px; margin: 5px 0 10px; overflow-wrap: anywhere; }
    .supervisor-activity-coverage { margin: 8px 0 0; }
    .supervisor-activity-coverage p:last-child { margin-bottom: 8px; }
    @media (max-width: 620px) {
      .supervisor-activity-grid { grid-template-columns: minmax(0, 1fr); }
    }`;

// Serialized into the hosted dashboard script. Keep this function independent
// of the server module scope. All evidence labels go through textContent.
export function mountSupervisorActivity(panel, fetchJson, settings) {
  if (!panel) return;
  const days = panel.querySelector("[data-activity-days]");
  const project = panel.querySelector("[data-activity-project]");
  const group = panel.querySelector("[data-activity-group]");
  const refresh = panel.querySelector("[data-activity-refresh]");
  const body = panel.querySelector("[data-activity-summary]");
  days.value = settings.days ?? "7";
  group.value = settings.group ?? "day";
  let request = 0;

  const dateTime = new Intl.DateTimeFormat(undefined, {
    month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit",
    timeZone: "UTC", timeZoneName: "short"
  });
  const number = new Intl.NumberFormat();
  const percent = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
  const categoryLabels = { active_work: "Active work", card_triage: "Card triage",
    session_messaging: "Session messaging", session_launch: "Session launch", other: "Other actions" };

  function el(tag, content, css) {
    const node = document.createElement(tag);
    if (content != null) node.textContent = content;
    if (css) node.className = css;
    return node;
  }
  const note = (value) => el("p", value, "supervisor-activity-note");
  const stat = (value) => el("strong", value, "supervisor-activity-stat");
  const card = (label) => {
    const node = el("section", null, "supervisor-activity-card");
    node.append(el("h4", label));
    return node;
  };
  const link = (label, url) => {
    const node = el("a", label);
    node.href = url;
    return node;
  };
  const stamp = (value) => {
    if (!value) return document.createTextNode("unavailable");
    const node = el("time", dateTime.format(new Date(value)));
    node.dateTime = value;
    return node;
  };
  const stamped = (prefix, value) => {
    const node = note(prefix);
    node.append(stamp(value));
    return node;
  };
  const duration = (ms) => {
    if (ms === null) return "—";
    const m = Math.floor(ms / 60_000);
    if (!m) return Math.floor(ms / 1000) + "s";
    if (m < 60) return m + "m";
    if (m < 1440) return Math.floor(m / 60) + "h " + m % 60 + "m";
    return Math.floor(m / 1440) + "d " + Math.floor(m % 1440 / 60) + "h";
  };
  const pair = (label, count) => {
    const row = el("li", null, "supervisor-activity-pair");
    row.append(el("span", label), el("strong", number.format(count)));
    return row;
  };

  function render(data) {
    const { approvals, wait, agents, merges } = data;
    const m = approvals.messages;
    const grid = el("div", null, "supervisor-activity-grid");
    const messages = card("Message auto-approval");
    if (m.status === "unavailable") messages.append(note("Approval receipts are unavailable on this server."));
    else if (!m.resolved) messages.append(note("No resolved message approvals recorded in this selection."));
    else {
      const pct = m.rate == null ? "Rate unavailable" : (m.lowerBound ? "≥" : "") +
        percent.format(m.lowerBound ? Math.floor(m.rate * 10) / 10 : m.rate) + "%";
      messages.append(stat(number.format(m.automatic) + " / " + number.format(m.resolved) + " · " + pct),
        note("Recorded auto-approvals / resolved coding message decisions"),
        el("p", number.format(m.manual) + " owner approved · " + number.format(m.denied) +
          " owner denied" + (m.unknown ? " · " + number.format(m.unknown) + " unknown approval source" : "")));
      if (m.resolved > m.denied) messages.append(note("Delivery at approval: " + number.format(m.delivery.confirmed) +
        " confirmed · " + number.format(m.delivery.queued) + " queued · " + number.format(m.delivery.unconfirmed) + " unconfirmed"));
    }
    if (m.status === "partial") messages.append(note("Partial coverage. See sources below."));
    grid.append(messages);

    const categories = card("Auto-approved action categories");
    if (approvals.categories.length) {
      const list = el("ol", null, "supervisor-activity-list");
      for (const row of approvals.categories) list.append(pair(categoryLabels[row.category] ?? "Other actions", row.count));
      categories.append(list);
    } else categories.append(note(m.status === "unavailable" ? "Approval receipts unavailable." : "No verified auto-approvals in this selection."));
    if (approvals.unknownCategories) categories.append(note(number.format(approvals.unknownCategories) +
      " approval receipts lack enough evidence to classify as automatic or manual."));
    grid.append(categories);

    const waiting = card("Longest wait now");
    if (wait.item) {
      waiting.append(stat(duration(wait.item.ageMs)), el("p", wait.item.title),
        stamped((wait.item.project ? wait.item.project + " · " : "") + "Waiting since ", wait.item.since));
      const id = encodeURIComponent(wait.item.id);
      waiting.append(link(wait.item.kind === "question" ? "Open Supervisor decision" : "Open approval",
        wait.item.kind === "question" ? "/fleet?q=" + id : "/?tab=suggestions&pending=" + id));
    } else waiting.append(note(wait.status === "current" ? "Nothing is waiting for a decision." : "No current waiting item could be verified."));
    if (wait.status === "partial") waiting.append(note("Longest among available records. Some waiting items could not be checked."));
    const past = el("div", null, "supervisor-activity-split");
    past.append(el("h4", "Past approval wait"));
    if (approvals.latency.samples) {
      past.append(el("p", duration(approvals.latency.medianMs) + " median · " + duration(approvals.latency.p95Ms) + " p95"),
        note(number.format(approvals.latency.samples) + " timed owner decisions, from request to approval or denial."));
    } else past.append(note("No timed owner decisions in this window."));
    waiting.append(past);
    grid.append(waiting);

    const coding = card("Coding sessions now");
    if (agents.counts) {
      coding.append(stat(number.format(agents.counts.running) + " running"),
        el("p", number.format(agents.counts.blocked) + " blocked · " + number.format(agents.counts.idle) + " idle" +
          (agents.counts.other ? " · " + number.format(agents.counts.other) + " other" : "")));
    } else coding.append(note(agents.status === "stale" ? "Last scan is stale. Live counts unavailable." : "No current session counts available."));
    if (agents.asOf) coding.append(stamped("Fleet snapshot: ", agents.asOf));
    if (agents.status === "partial") coding.append(note("Partial snapshot. Some sources or sessions were outside the latest scan."));
    grid.append(coding);

    const github = card("Verified PR merges");
    const grouping = data.group === "week" ? "UTC weeks · Monday start" : "UTC days";
    if (merges.total > 0) {
      github.append(stat(number.format(merges.total) + (merges.total === 1 ? " PR merged" : " PRs merged")),
        note("By project · " + grouping));
      const projects = el("details");
      projects.append(el("summary", "Project totals"));
      const totals = el("ul", null, "supervisor-activity-list");
      for (const row of merges.projects) totals.append(pair(row.name, row.count));
      projects.append(totals);
      github.append(projects);
      for (const bucket of merges.buckets) {
        const details = el("details", null, "supervisor-activity-split");
        const summary = el("summary", (data.group === "week" ? "Week of " : "") + bucket.period);
        summary.append(el("strong", "· " + number.format(bucket.count) + (bucket.count === 1 ? " merge" : " merges")));
        details.append(summary);
        for (const row of bucket.projects) {
          details.append(note(row.name + " · " + number.format(row.items.length)));
          const list = el("ul");
          for (const pr of row.items) {
            const item = el("li");
            item.append(link(pr.ref, pr.href), document.createTextNode(" · "), stamp(pr.mergedAt));
            list.append(item);
          }
          details.append(list);
        }
        github.append(details);
      }
    } else github.append(note(merges.total === 0 ? "No verified merges in the retained PR cache for this selection." :
      "No verified merge count available for this selection."));
    if (merges.status === "partial") github.append(note("Partial GitHub coverage. Counts reflect merges observed by Supervisor."));
    if (merges.missingTime) github.append(note(number.format(merges.missingTime) +
      " cached merged PRs omitted because GitHub’s merge timestamp is missing."));
    if (merges.asOf) github.append(stamped("Last successful GitHub check: ", merges.asOf));

    const coverage = el("details", null, "supervisor-activity-coverage");
    coverage.append(el("summary", "Sources and coverage"),
      note("Approvals use this server’s retained receipts for tool calls. The message rate covers direct sends and replies to coding sessions. Delivery receipts describe what was known when approval ran."),
      stamped("Oldest retained approval receipt: ", approvals.oldestReceiptAt),
      note("Waiting and coding sessions reflect current available evidence, independent of the reporting window. Session counts cover the fleet’s scan scope."),
      note("PR totals use GitHub’s mergedAt for PRs Supervisor observed. The cache retains up to " + merges.retentionLimit +
        " entries for " + merges.retentionDays + " days after verification" + (merges.remote ? "; this server receives a limited mirror." : ".") +
        " Deployment activity is outside this measure."));
    if (approvals.undated) coverage.append(note(number.format(approvals.undated) + " receipts have no usable decision timestamp."));
    if (approvals.unattributed) coverage.append(note(number.format(approvals.unattributed) +
      " approval records in scope have no project and only appear under All projects."));
    const window = stamped("Window starts ", data.since);
    window.append(document.createTextNode(" · Summary as of "), stamp(data.at));
    body.replaceChildren(window, grid, github, coverage);
  }

  async function load() {
    const id = ++request;
    const query = new URLSearchParams({ days: days.value, group: group.value, project: settings.project ?? "" });
    body.setAttribute("aria-busy", "true");
    body.replaceChildren(note("Loading Supervisor summary…"));
    refresh.disabled = true;
    try {
      const data = await fetchJson("/fleet/api/activity-summary?" + query);
      if (request !== id || !panel.isConnected) return;
      const selected = settings.project ?? "";
      const oldLabel = project.value === selected ? project.selectedOptions[0]?.textContent : null;
      project.replaceChildren(new Option("All projects", ""));
      for (const option of data.projects) project.append(new Option(option.name, option.id));
      if (selected && !data.projects.some((option) => option.id === selected)) project.append(new Option(oldLabel || selected, selected));
      project.value = selected;
      render(data);
    } catch {
      if (request === id && panel.isConnected) body.replaceChildren(note("Supervisor summary unavailable. Use Refresh summary to try again."));
    } finally {
      if (request === id && panel.isConnected) {
        refresh.disabled = false;
        body.setAttribute("aria-busy", "false");
      }
    }
  }

  days.addEventListener("change", () => {
    settings.days = days.value;
    settings.group = group.value = days.value === "30" ? "week" : "day";
    void load();
  });
  project.addEventListener("change", () => { settings.project = project.value; void load(); });
  group.addEventListener("change", () => { settings.group = group.value; void load(); });
  refresh.addEventListener("click", load);
  void load();
}
