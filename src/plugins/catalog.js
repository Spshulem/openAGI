// Built-in dashboard extensions. Enabling one reveals a view; it never grants
// tools, installs third-party code, or starts a scan, model turn or schedule.
export const dashboardPlugins = Object.freeze([
  Object.freeze({
    id: "projects", name: "Projects", category: "Workspace",
    description: "See pinned initiatives, goals, active work and decisions in one board.",
    detail: "Project data and background supervision stay in place when this view is off."
  }),
  Object.freeze({
    id: "follow-up", name: "Follow-up", category: "Supervision",
    description: "Triage open decisions from your coding agents in Supervisor priority order.",
    detail: "Review decisions in Supervisor using its existing approval controls."
  }),
  Object.freeze({
    id: "session-catch-up", name: "Session catch-up", category: "Handoffs",
    description: "Read recent context from a coding session and turn it into an editable handoff.",
    detail: "Review and copy the draft yourself. OpenAGI doesn't send it."
  })
]);

export function findDashboardPlugin(id) {
  return dashboardPlugins.find((plugin) => plugin.id === id);
}
