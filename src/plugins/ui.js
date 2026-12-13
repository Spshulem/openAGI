export const dashboardPluginStyles = `
.plugin-page { width: 100%; max-width: 960px; margin: 0 auto; padding: 24px clamp(14px, 4vw, 34px) 42px; }
.plugin-page h2 { margin: 0 0 6px; font-size: 23px; }
.plugin-page h3 { margin: 0; font-size: 17px; }
.plugin-page p { margin: 6px 0; overflow-wrap: anywhere; }
.plugin-page .plugin-hint { color: var(--muted); }
.plugin-bar { display: flex; align-items: center; flex-wrap: wrap; justify-content: space-between; gap: 8px 16px; margin-bottom: 14px; }
.plugin-bar label { min-width: 0; max-width: 100%; }
.plugin-bar > div { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.plugin-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr)); gap: 12px; }
.plugin-card { min-width: 0; padding: 16px; border: 1px solid var(--line); border-radius: var(--radius-lg); background: var(--panel); margin-bottom: 10px; overflow-wrap: anywhere; }
.plugin-card .plugin-bar { margin-bottom: 0; }
.plugin-button { display: inline-flex; align-items: center; justify-content: center; min-height: 36px; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--bg); padding: 5px 12px; color: var(--text); font-weight: 600; cursor: pointer; }
.plugin-button:disabled { opacity: .6; cursor: default; }
.plugin-toggle[aria-pressed="true"] { background: var(--accent-soft); color: var(--accent); }
.plugin-input { min-height: 36px; max-width: 100%; padding: 6px 10px; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--bg); color: var(--text); }
.plugin-page textarea { display: block; width: 100%; margin: 6px 0 10px; resize: vertical; }
.plugin-page [role="status"]:empty { display: none; }
`;

function pluginElement(parent, tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  parent.append(node);
  return node;
}

function pluginButton(parent, label, onClick) {
  const button = pluginElement(parent, "button", label, "plugin-button");
  button.type = "button";
  button.addEventListener("click", onClick);
  return button;
}

function pluginLink(parent, label, href) {
  const link = pluginElement(parent, "a", label);
  link.href = href;
  return link;
}

function pluginTabLink(parent, label, tab) {
  const link = pluginLink(parent, label, "/?tab=" + encodeURIComponent(tab));
  link.addEventListener("click", (event) => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    switchTab(tab);
  });
  return link;
}

function syncDashboardPluginNav(plugins) {
  const enabled = new Set(plugins.filter(plugin => plugin.enabled).map(plugin => plugin.id));
  document.querySelectorAll("nav button[data-plugin]").forEach(button => {
    button.hidden = !enabled.has(button.dataset.plugin);
  });
}

function updatePluginTile(tile, plugin) {
  tile.toggle.textContent = plugin.enabled ? "On" : "Off";
  tile.toggle.setAttribute("aria-pressed", String(plugin.enabled));
  tile.open.hidden = !plugin.enabled;
}

function renderPluginCatalog(parent, plugins, status, refresh) {
  syncDashboardPluginNav(plugins);
  const grid = pluginElement(parent, "div", null, "plugin-grid");
  const tiles = new Map();
  let saving = false;
  for (const plugin of plugins) {
    const card = pluginElement(grid, "article", null, "plugin-card");
    pluginElement(card, "p", plugin.category, "plugin-hint");
    pluginElement(card, "h3", plugin.name);
    pluginElement(card, "p", plugin.description);
    pluginElement(card, "p", plugin.detail, "plugin-hint");
    const controls = pluginElement(card, "div", null, "plugin-bar");
    const toggle = pluginButton(controls, "", async () => {
      if (saving) return;
      saving = true;
      refresh.disabled = true;
      for (const tile of tiles.values()) tile.toggle.disabled = true;
      status.textContent = "Saving " + plugin.name + "…";
      try {
        const change = await postJson("/api/plugins/" + plugin.id, {
          enabled: toggle.getAttribute("aria-pressed") !== "true"
        });
        syncDashboardPluginNav(change.plugins);
        for (const updated of change.plugins) {
          const tile = tiles.get(updated.id);
          if (tile) updatePluginTile(tile, updated);
        }
        status.textContent = plugin.name + (toggle.getAttribute("aria-pressed") === "true" ? " enabled." : " disabled.");
      } catch {
        status.textContent = "Could not save " + plugin.name + ". Try again.";
      } finally {
        refresh.disabled = false;
        for (const tile of tiles.values()) tile.toggle.disabled = false;
        saving = false;
      }
    });
    toggle.classList.add("plugin-toggle");
    toggle.setAttribute("aria-label", plugin.name);
    const open = pluginTabLink(controls, "Open " + plugin.name, plugin.id);
    const tile = { toggle, open };
    tiles.set(plugin.id, tile);
    updatePluginTile(tile, plugin);
  }
}

function pluginFreshness(parent, value) {
  const at = new Date(value);
  if (value && Number.isFinite(at.getTime())) {
    const time = pluginElement(parent, "time", "Last scan: " + at.toLocaleString(), "plugin-hint");
    time.dateTime = at.toISOString();
  }
}

function renderProjectPlugin(parent, data) {
  pluginFreshness(parent, data.snapshotAt);
  if (!data.projects.length) {
    pluginElement(parent, "p", "No projects yet. Ask Supervisor to organize your work, or return after it finds coding sessions.", "plugin-hint");
    pluginLink(parent, "Open Supervisor", "/fleet");
    return;
  }
  if (data.total > data.projects.length) {
    pluginElement(parent, "p", "Showing " + data.projects.length + " of " + data.total + " projects.", "plugin-hint");
  }
  const labels = { waiting_on_you: "Waiting on you", moving_forward: "Moving forward", idle: "Quiet", done: "Done" };
  const grid = pluginElement(parent, "div", null, "plugin-grid");
  for (const project of data.projects) {
    const card = pluginElement(grid, "article", null, "plugin-card");
    pluginElement(card, "p", [project.pinned ? "Pinned" : "", labels[project.stage] || "Project", project.priority].filter(Boolean).join(" · "), "plugin-hint");
    pluginElement(card, "h3", project.name);
    if (project.goal) pluginElement(card, "p", project.goal);
    if (project.reason) pluginElement(card, "p", project.reason, "plugin-hint");
    pluginElement(card, "p", project.running + " running · " + project.active + " tracked · " + project.waitingCi + " waiting on CI · " + project.needsYou + " decisions", "plugin-hint");
    if (project.questionId) pluginLink(card, "Review first decision", "/fleet?q=" + encodeURIComponent(project.questionId));
  }
}

function renderFollowUpPlugin(parent, data) {
  pluginFreshness(parent, data.snapshotAt);
  if (!data.items.length) {
    pluginElement(parent, "p", "No open decisions need your attention.", "plugin-hint");
    return;
  }
  if (data.total > data.items.length) {
    pluginElement(parent, "p", "Showing the first " + data.items.length + " of " + data.total + " decisions.", "plugin-hint");
  }
  const controls = pluginElement(parent, "div", null, "plugin-bar");
  const label = pluginElement(controls, "label", "Filter by project ");
  const filter = pluginElement(label, "select", null, "plugin-input");
  pluginElement(filter, "option", "All projects").value = "";
  const projects = [...new Set(data.items.map(item => item.project))].sort((a, b) => a.localeCompare(b));
  for (const project of projects) pluginElement(filter, "option", project).value = project;
  const results = pluginElement(parent, "div");
  const paint = () => {
    results.replaceChildren();
    const items = data.items.filter(item => !filter.value || item.project === filter.value);
    pluginElement(results, "p", items.length + " to review", "plugin-hint").setAttribute("role", "status");
    for (const item of items) {
      const card = pluginElement(results, "article", null, "plugin-card");
      pluginElement(card, "p", item.project + " · " + item.kind, "plugin-hint");
      pluginElement(card, "h3", item.title);
      if (item.summary) pluginElement(card, "p", item.summary);
      pluginLink(card, "Review in Supervisor", "/fleet?q=" + encodeURIComponent(item.questionId));
    }
  };
  filter.addEventListener("change", paint);
  paint();
}

function handoffDraft(context) {
  const parts = [
    "Session: " + context.title,
    context.workspace && "Workspace: " + context.workspace,
    context.state && "Status: " + context.state,
    context.reason && "Status detail: " + context.reason,
    context.lastActivityAt && "Last activity: " + context.lastActivityAt
  ].filter(Boolean);
  parts.push("", "Next step: [add the outcome, constraints, and how to verify it]", "", "Recent excerpts (reference only):");
  if (!context.messages.length) parts.push("No recent messages were available.");
  for (const message of context.messages) {
    const quote = message.text.split("\n").map(line => "> " + line).join("\n");
    parts.push("", message.role === "user" ? "Owner:" : "Agent:", quote);
  }
  return parts.join("\n");
}

function renderSessionCatchUpPlugin(parent, data) {
  if (!data.sessions.length) {
    pluginElement(parent, "p", "No coding sessions are visible to Supervisor yet.", "plugin-hint");
    pluginLink(parent, "Open Supervisor", "/fleet");
    return;
  }
  if (data.total > data.sessions.length) {
    pluginElement(parent, "p", "Showing the " + data.sessions.length + " most recent sessions.", "plugin-hint");
  }
  const controls = pluginElement(parent, "div", null, "plugin-bar");
  const label = pluginElement(controls, "label", "Coding session ");
  const picker = pluginElement(label, "select", null, "plugin-input");
  pluginElement(picker, "option", "Choose a session").value = "";
  for (const session of data.sessions) {
    pluginElement(picker, "option", session.title + (session.workspace ? " · " + session.workspace : "") + " (" + session.key + ")").value = session.key;
  }
  const detail = pluginElement(parent, "div");
  const status = pluginElement(parent, "p", null, "plugin-hint");
  status.setAttribute("role", "status");
  let draft = null;
  let loadedText = "";
  let loadedKey = "";
  const edits = new Map();
  let request = 0;
  async function load() {
    const seq = ++request;
    const key = picker.value;
    if (draft) {
      if (draft.value !== loadedText) edits.set(loadedKey, draft.value);
      else edits.delete(loadedKey);
    }
    detail.replaceChildren();
    draft = null;
    status.textContent = "";
    if (!key) return;
    status.textContent = "Loading recent context…";
    try {
      const result = await fetchJson("/api/plugins/session-catch-up/view?thread=" + encodeURIComponent(key));
      if (seq !== request || !parent.isConnected || state.tab !== "session-catch-up") return;
      status.textContent = "";
      const draftLabel = pluginElement(detail, "label", "Editable handoff draft");
      draft = pluginElement(draftLabel, "textarea", null, "plugin-input");
      draft.rows = 12;
      loadedKey = key;
      loadedText = handoffDraft(result.context);
      draft.value = edits.get(key) ?? loadedText;
      const box = draft;
      const draftActions = pluginElement(detail, "div", null, "plugin-bar");
      pluginButton(draftActions, "Copy handoff", async () => {
        try {
          await navigator.clipboard.writeText(box.value);
          if (seq === request) status.textContent = "Handoff copied.";
        } catch {
          if (seq !== request) return;
          box.focus();
          box.select();
          status.textContent = "Draft selected. Use your device’s Copy command.";
        }
      });
      pluginButton(draftActions, "Reset draft", () => {
        box.value = loadedText;
        edits.delete(key);
        status.textContent = "Draft reset.";
      });
    } catch (error) {
      if (seq !== request || !parent.isConnected) return;
      status.textContent = error.status === 403 ? "Session catch-up is disabled." : "Recent context could not be loaded.";
    }
  }
  picker.addEventListener("change", load);
  return () => {
    if (edits.size || (draft && draft.value !== loadedText)) {
      status.textContent = "Copy your edits before reloading this view.";
      (draft ?? picker).focus();
      return false;
    }
    return true;
  };
}

async function renderDashboardPluginTab(tab) {
  const page = document.createElement("section");
  page.className = "plugin-page";
  main.replaceChildren(page);
  const current = () => state.tab === tab && page.isConnected;
  const bar = pluginElement(page, "div", null, "plugin-bar");
  pluginElement(bar, "h2", tab === "plugins" ? "Dashboard plugins" : document.getElementById("pageTitle").textContent);
  const actions = pluginElement(bar, "div");
  if (tab !== "plugins") {
    pluginTabLink(actions, "Manage plugins", "plugins");
    pluginLink(actions, "Supervisor", "/fleet");
  }
  const intro = {
    plugins: "Enable the views you want on this OpenAGI dashboard.",
    projects: "Goals, progress, and decisions grouped by project.",
    "follow-up": "The decisions Supervisor needs from you, in priority order.",
    "session-catch-up": "Read recent session context and draft a handoff to copy."
  };
  pluginElement(page, "p", intro[tab], "plugin-hint");
  const status = pluginElement(page, "p", "Loading…");
  status.setAttribute("role", "status");
  let canReload;
  const refresh = pluginButton(actions, "Refresh", () => {
    if (canReload?.() === false) return;
    renderDashboardPluginTab(tab);
  });
  refresh.disabled = true;
  try {
    const data = await fetchJson(tab === "plugins" ? "/api/plugins" : "/api/plugins/" + tab + "/view");
    if (!current()) return;
    status.textContent = "";
    if (tab === "plugins") renderPluginCatalog(page, data.plugins, status, refresh);
    if (tab === "projects") renderProjectPlugin(page, data);
    if (tab === "follow-up") renderFollowUpPlugin(page, data);
    if (tab === "session-catch-up") canReload = renderSessionCatchUpPlugin(page, data);
  } catch (error) {
    if (!current()) return;
    if (tab !== "plugins" && error.status === 403) {
      const button = document.querySelector('nav button[data-plugin="' + CSS.escape(tab) + '"]');
      if (button) button.hidden = true;
      status.textContent = "This view is disabled. Enable it in Plugins.";
    } else {
      status.textContent = "Could not load this view. Try refreshing.";
    }
  } finally {
    if (current()) refresh.disabled = false;
  }
}

export const dashboardPluginUi = [
  pluginElement, pluginButton, pluginLink, pluginTabLink, syncDashboardPluginNav,
  updatePluginTile, renderPluginCatalog, pluginFreshness, renderProjectPlugin,
  renderFollowUpPlugin, handoffDraft, renderSessionCatchUpPlugin, renderDashboardPluginTab
].map(fn => fn.toString()).join("\n");
