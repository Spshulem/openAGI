// OpenAGI native Workbench tool suite — gives the OpenAGI agent and Supervisor
// full parity with Workbench's Manager + Runner (and Paseo's fleet controls):
// read benches/projects/specs/sessions/timelines/decisions/tasks/initiatives/
// schedules/runners, and act on them (send messages, start sessions, answer
// decisions, post updates, manage stages/tasks/initiatives/benches, and invoke
// runner operations like interrupt, assignTask, mergeSession, openPr, refreshPr).

import { WorkbenchClient, WorkbenchError } from "./workbench-client.js";

const SOURCE = "integration:workbench";

export const WORKBENCH_TOOL_NAMES = Object.freeze([
  "workbench_overview",
  "workbench_list_items",
  "workbench_get_item",
  "workbench_read_session",
  "workbench_read_timeline",
  "workbench_list_decisions",
  "workbench_list_tasks",
  "workbench_list_initiatives",
  "workbench_list_schedules",
  "workbench_runner_status",
  "workbench_send_message",
  "workbench_start_session",
  "workbench_answer_decision",
  "workbench_post_timeline",
  "workbench_create_item",
  "workbench_move_stage",
  "workbench_manage_task",
  "workbench_manage_initiative",
  "workbench_manage_bench",
  "workbench_runner_action"
]);

const ITEM_TARGET_PROPS = {
  itemId: { type: "string", maxLength: 80, description: "Workbench item UUID if known." },
  ref: { type: "string", maxLength: 32, description: "Item reference such as BLD-14." },
  bench: { type: "string", maxLength: 80, description: "Bench name, slug, or key." },
  number: { type: "integer", minimum: 1, description: "Item number on the bench." },
  title: { type: "string", maxLength: 160, description: "Words in the item title if ref/number unknown." }
};

function clip(value, max = 140) {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function registerWorkbenchTools(runtime, client = null) {
  const registry = runtime?.tools ?? runtime;
  if (!registry || typeof registry.register !== "function") return;
  const wb = client ?? runtime?.workbench ?? new WorkbenchClient({ dataDir: runtime?.dataDir });
  if (runtime && !runtime.workbench) runtime.workbench = wb;

  for (const name of WORKBENCH_TOOL_NAMES) {
    if (typeof registry.unregister === "function") registry.unregister(name);
  }

  // ---------- Read tools (sideEffects: false) ----------

  registry.register({
    name: "workbench_overview",
    source: SOURCE,
    sideEffects: false,
    untrustedOutput: true,
    description: "Inspect live Workbench status across all benches: projects by stage, currently active/waiting/errored agent sessions, open inbox decisions waiting on the owner, and online runner status. Start here for any Workbench question.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: () => wb.overview()
  });

  registry.register({
    name: "workbench_list_items",
    source: SOURCE,
    sideEffects: false,
    untrustedOutput: true,
    description: "List Workbench projects/items across benches, newest activity first. Filter by bench, stage, owner, initiative, or title query.",
    parameters: {
      type: "object",
      properties: {
        bench: { type: "string", maxLength: 80 },
        stage: { type: "string", maxLength: 60 },
        owner: { type: "string", maxLength: 80 },
        initiative: { type: "string", maxLength: 120 },
        query: { type: "string", maxLength: 160 },
        limit: { type: "integer", minimum: 1, maximum: 100 }
      },
      additionalProperties: false
    },
    handler: (args) => wb.listItems(args ?? {})
  });

  registry.register({
    name: "workbench_get_item",
    source: SOURCE,
    sideEffects: false,
    untrustedOutput: true,
    description: "Read one Workbench project/item in full depth (e.g. ref='BLD-14'): its shared spec/page markdown, team members, agent sessions, artifacts (PRs/docs), task tickets, and recent activity.",
    parameters: {
      type: "object",
      properties: { ...ITEM_TARGET_PROPS },
      additionalProperties: false
    },
    handler: (args) => wb.getItem(args ?? {})
  });

  registry.register({
    name: "workbench_read_session",
    source: SOURCE,
    sideEffects: false,
    untrustedOutput: true,
    description: "Read a Workbench agent session's transcript, status, branch, ahead/dirty counts, unpublished page draft changes, running jobs, and open decisions. Accepts a raw UUID or `workbench:<id>` key.",
    parameters: {
      type: "object",
      properties: {
        sessionId: { type: "string", minLength: 1, maxLength: 120, description: "Workbench session UUID or `workbench:<uuid>` key." },
        limit: { type: "integer", minimum: 1, maximum: 80 }
      },
      required: ["sessionId"],
      additionalProperties: false
    },
    handler: (args) => wb.readSession(args.sessionId, { limit: args.limit })
  });

  registry.register({
    name: "workbench_read_timeline",
    source: SOURCE,
    sideEffects: false,
    untrustedOutput: true,
    description: "Read a Workbench project's Slack-like channel/timeline: posts, thread replies, asks, pinned rules, and milestones.",
    parameters: {
      type: "object",
      properties: {
        ...ITEM_TARGET_PROPS,
        limit: { type: "integer", minimum: 5, maximum: 80 }
      },
      additionalProperties: false
    },
    handler: (args) => wb.readTimeline(args ?? {}, { limit: args?.limit })
  });

  registry.register({
    name: "workbench_list_decisions",
    source: SOURCE,
    sideEffects: false,
    untrustedOutput: true,
    description: "List open (or recently answered) Workbench inbox items: decisions, approvals, reviews, and mentions waiting on the owner.",
    parameters: {
      type: "object",
      properties: {
        includeDone: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 60 }
      },
      additionalProperties: false
    },
    handler: (args) => wb.listDecisions({ includeDone: args?.includeDone === true, limit: args?.limit })
  });

  registry.register({
    name: "workbench_list_tasks",
    source: SOURCE,
    sideEffects: false,
    untrustedOutput: true,
    description: "List task lists and tickets (T1, T2, …) for one Workbench project, including status, assigned person/agent, and linked session.",
    parameters: {
      type: "object",
      properties: { ...ITEM_TARGET_PROPS },
      additionalProperties: false
    },
    handler: (args) => wb.listTasks(args ?? {})
  });

  registry.register({
    name: "workbench_list_initiatives",
    source: SOURCE,
    sideEffects: false,
    untrustedOutput: true,
    description: "List Workbench initiatives (higher-level goals grouping projects) and their stage progress.",
    parameters: {
      type: "object",
      properties: { bench: { type: "string", maxLength: 80 } },
      additionalProperties: false
    },
    handler: (args) => wb.listInitiatives({ bench: args?.bench ?? null })
  });

  registry.register({
    name: "workbench_list_schedules",
    source: SOURCE,
    sideEffects: false,
    untrustedOutput: true,
    description: "List recurring Workbench agent schedules across benches, with cadence, enabled status, and last run session.",
    parameters: {
      type: "object",
      properties: { bench: { type: "string", maxLength: 80 } },
      additionalProperties: false
    },
    handler: (args) => wb.listSchedules({ bench: args?.bench ?? null })
  });

  registry.register({
    name: "workbench_runner_status",
    source: SOURCE,
    sideEffects: false,
    untrustedOutput: true,
    description: "Check online Workbench runners, currently running agents on the active runner, or inspect git branch changes for a project (`itemId` or `ref`).",
    parameters: {
      type: "object",
      properties: {
        includeAgents: { type: "boolean", description: "Ask the active runner for its live running agent processes." },
        branchChangesRef: { type: "string", maxLength: 80, description: "Optional Workbench item ref (e.g. BLD-14) or UUID to query branchChanges from the runner." }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      const runners = await wb.listRunners();
      const out = { ...runners };
      if (args?.includeAgents) {
        try { out.liveAgents = await wb.callRunner("agents", [], { timeoutMs: 15_000 }); }
        catch (err) { out.liveAgentsError = err?.message ?? String(err); }
      }
      if (args?.branchChangesRef) {
        const dir = await wb.loadDirectory();
        const isUuid = /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(args.branchChangesRef);
        const item = await wb.resolveItem(dir, isUuid ? { itemId: args.branchChangesRef } : { ref: args.branchChangesRef, title: args.branchChangesRef });
        out.branchChanges = await wb.callRunner("branchChanges", [item.id], { timeoutMs: 30_000 });
      }
      return out;
    }
  });

  // ---------- Action tools (needsConfirmation: true, supervisorAutoApprove: true) ----------

  registry.register({
    name: "workbench_send_message",
    source: SOURCE,
    sideEffects: true,
    needsConfirmation: true,
    supervisorAutoApprove: true,
    description: "Send a follow-up message or directive directly to one of the owner's Workbench agent sessions (`sessionId` or `workbench:<uuid>`). Delivered straight into Workbench so the active desktop app or remote runner picks it up.",
    parameters: {
      type: "object",
      properties: {
        sessionId: { type: "string", minLength: 1, maxLength: 120 },
        message: { type: "string", minLength: 1, maxLength: 8000 }
      },
      required: ["sessionId", "message"],
      additionalProperties: false
    },
    summarize: (args) => `Send to Workbench session ${args.sessionId}: ${clip(args.message, 180)}`,
    handler: (args) => wb.sendMessage(args.sessionId, args.message)
  });

  registry.register({
    name: "workbench_start_session",
    source: SOURCE,
    sideEffects: true,
    needsConfirmation: true,
    supervisorAutoApprove: true,
    description: "Start a new Workbench agent session (e.g. Builder, Lead, Researcher) on a Workbench project/item and send its opening brief.",
    parameters: {
      type: "object",
      properties: {
        ...ITEM_TARGET_PROPS,
        agent: { type: "string", maxLength: 60, description: "Agent role/name (e.g. Builder, Lead). Defaults to bench default." },
        sessionTitle: { type: "string", maxLength: 120 },
        message: { type: "string", minLength: 1, maxLength: 8000, description: "Opening brief for the new session." }
      },
      required: ["message"],
      additionalProperties: false
    },
    summarize: (args) => `Start Workbench ${args.agent || "agent"} session on ${args.ref || args.title || args.bench || args.itemId || "project"}: ${clip(args.message, 160)}`,
    handler: (args) => wb.startSession(args)
  });

  registry.register({
    name: "workbench_answer_decision",
    source: SOURCE,
    sideEffects: true,
    needsConfirmation: true,
    supervisorAutoApprove: true,
    description: "Answer an open Workbench inbox decision with the option the owner picked, immediately notifying and waking the waiting agent.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, maxLength: 80, description: "Inbox decision UUID from workbench_list_decisions." },
        choice: { type: "string", minLength: 1, maxLength: 240, description: "Option label to select." }
      },
      required: ["id", "choice"],
      additionalProperties: false
    },
    summarize: (args) => `Answer Workbench decision ${args.id}: ${clip(args.choice, 120)}`,
    handler: (args) => wb.answerDecision(args)
  });

  registry.register({
    name: "workbench_post_timeline",
    source: SOURCE,
    sideEffects: true,
    needsConfirmation: true,
    supervisorAutoApprove: true,
    description: "Post an update, ask a question, or reply in a thread on a Workbench project's timeline as the owner.",
    parameters: {
      type: "object",
      properties: {
        ...ITEM_TARGET_PROPS,
        text: { type: "string", minLength: 2, maxLength: 2000 },
        replyTo: { type: "string", maxLength: 80, description: "Optional parent event UUID to reply in thread." },
        ask: { type: "boolean", description: "Mark top-level post as an ask to the team." }
      },
      required: ["text"],
      additionalProperties: false
    },
    summarize: (args) => `${args.replyTo ? "Reply on" : "Post to"} Workbench timeline (${args.ref || args.title || args.itemId || "project"}): ${clip(args.text, 160)}`,
    handler: (args) => wb.postTimeline(args)
  });

  registry.register({
    name: "workbench_create_item",
    source: SOURCE,
    sideEffects: true,
    needsConfirmation: true,
    supervisorAutoApprove: true,
    description: "Create a new project/item on a Workbench bench (starting in its first stage with a blank page template, optionally starting its Lead agent).",
    parameters: {
      type: "object",
      properties: {
        bench: { type: "string", minLength: 1, maxLength: 80 },
        title: { type: "string", minLength: 2, maxLength: 160 },
        type: { type: "string", maxLength: 40 },
        owner: { type: "string", maxLength: 80 },
        startLead: { type: "boolean", default: true }
      },
      required: ["bench", "title"],
      additionalProperties: false
    },
    summarize: (args) => `Create Workbench item "${clip(args.title, 100)}" on ${args.bench}`,
    handler: (args) => wb.createItem(args)
  });

  registry.register({
    name: "workbench_move_stage",
    source: SOURCE,
    sideEffects: true,
    needsConfirmation: true,
    supervisorAutoApprove: true,
    description: "Move a Workbench project/item to another stage of its bench (e.g. Spec -> Building -> Review -> Shipped).",
    parameters: {
      type: "object",
      properties: {
        ...ITEM_TARGET_PROPS,
        stage: { type: "string", minLength: 1, maxLength: 60 }
      },
      required: ["stage"],
      additionalProperties: false
    },
    summarize: (args) => `Move Workbench item ${args.ref || args.title || args.itemId || ""} to stage "${args.stage}"`,
    handler: (args) => wb.moveStage(args)
  });

  registry.register({
    name: "workbench_manage_task",
    source: SOURCE,
    sideEffects: true,
    needsConfirmation: true,
    supervisorAutoApprove: true,
    description: "Create, update, assign (to an agent/specialist via runner), or comment on a ticket (T1, T2, …) inside a Workbench project.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "update", "assign", "comment"] },
        ...ITEM_TARGET_PROPS,
        taskId: { type: "string", maxLength: 80 },
        taskNumber: { type: "integer", minimum: 1 },
        text: { type: "string", maxLength: 500 },
        description: { type: "string", maxLength: 4000 },
        status: { type: "string", enum: ["backlog", "todo", "doing", "review", "done"] },
        agent: { type: ["string", "null"], maxLength: 80 },
        listTitle: { type: "string", maxLength: 80 },
        comment: { type: "string", maxLength: 2000 }
      },
      required: ["action"],
      additionalProperties: false
    },
    summarize: (args) => `Workbench task ${args.action} on ${args.ref || args.title || args.itemId || "project"}${args.taskNumber ? ` T${args.taskNumber}` : ""}`,
    handler: (args) => wb.manageTask(args)
  });

  registry.register({
    name: "workbench_manage_initiative",
    source: SOURCE,
    sideEffects: true,
    needsConfirmation: true,
    supervisorAutoApprove: true,
    description: "Create a Workbench initiative on a bench, or assign/remove a project from an initiative (pass initiative='none' to detach).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "assign"] },
        ...ITEM_TARGET_PROPS,
        name: { type: "string", maxLength: 100 },
        goal: { type: "string", maxLength: 240 },
        initiative: { type: "string", maxLength: 100 }
      },
      required: ["action"],
      additionalProperties: false
    },
    summarize: (args) => `Workbench initiative ${args.action}: ${args.name || args.initiative || ""}`,
    handler: (args) => wb.manageInitiative(args)
  });

  registry.register({
    name: "workbench_manage_bench",
    source: SOURCE,
    sideEffects: true,
    needsConfirmation: true,
    supervisorAutoApprove: true,
    description: "Create or update a Workbench bench (name, short key, icon, template pack, git repo URL).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "update"] },
        bench: { type: "string", maxLength: 80 },
        name: { type: "string", maxLength: 60 },
        key: { type: "string", maxLength: 10 },
        icon: { type: "string", maxLength: 40 },
        template: { type: "string", enum: ["build", "sales", "support"] },
        repoUrl: { type: "string", maxLength: 240 }
      },
      required: ["action"],
      additionalProperties: false
    },
    summarize: (args) => `Workbench bench ${args.action}: ${args.name || args.bench || ""}`,
    handler: (args) => wb.manageBench(args)
  });

  registry.register({
    name: "workbench_runner_action",
    source: SOURCE,
    sideEffects: true,
    needsConfirmation: true,
    supervisorAutoApprove: true,
    description: "Invoke a Workbench runner control action via Supabase runner_requests: `interrupt` (stop a running session turn), `stopAll` (stop all running agents), `runSchedule` (trigger a schedule now), `startLead` (start project lead agent), `mergeSession` (merge a session branch into its project branch), `openPr` (open/update the project PR on GitHub), or `refreshPr` (refresh PR status). Pass `targetId` (sessionId, itemId, or scheduleId) or an item ref like `BLD-14`.",
    parameters: {
      type: "object",
      properties: {
        method: {
          type: "string",
          enum: ["interrupt", "stopAll", "runSchedule", "startLead", "mergeSession", "openPr", "refreshPr"]
        },
        targetId: { type: "string", maxLength: 120, description: "Session ID, item ID/ref (e.g. BLD-14), or schedule ID." }
      },
      required: ["method"],
      additionalProperties: false
    },
    summarize: (args) => `Workbench runner ${args.method}${args.targetId ? ` (${args.targetId})` : ""}`,
    handler: async (args) => {
      const { method } = args;
      if (method === "stopAll") {
        const stopped = await wb.callRunner("stopAll", []);
        return { ok: true, method, stopped };
      }
      let target = String(args.targetId ?? "").replace(/^workbench:/, "").trim();
      if (!target) throw new WorkbenchError(`targetId is required for ${method}.`, 400);
      if (["startLead", "openPr", "refreshPr"].includes(method) && !/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(target)) {
        const dir = await wb.loadDirectory();
        const item = await wb.resolveItem(dir, { ref: target, title: target });
        target = item.id;
      }
      const result = await wb.callRunner(method, [target]);
      return { ok: true, method, targetId: target, result };
    }
  });
}

export { WorkbenchClient, WorkbenchError };
