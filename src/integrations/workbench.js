// OpenAGI agent tools for Workbench (buildbetter-app/workbench).
// Consolidated into 4 high-leverage, zero-loss tools so OpenAGI keeps full
// parity with Workbench's native Manager + Runner capabilities while staying
// well below the 128-tool model cap:
//   1. workbench_read    — overview, items, item, session, timeline, decisions, tasks, initiatives, schedules, runner_status
//   2. workbench_session — send_message, start_session, answer_decision, post_timeline
//   3. workbench_manage  — create_item, move_stage, manage_task, manage_initiative, manage_bench
//   4. workbench_runner  — interrupt, assignTask, agents, stopAll, runSchedule, startLead, mergeSession, openPr, refreshPr, branchChanges

import { WorkbenchClient } from "./workbench-client.js";
export { WorkbenchClient };

const WRITE_RUNNER_METHODS = new Set([
  "interrupt",
  "assignTask",
  "stopAll",
  "runSchedule",
  "startLead",
  "mergeSession",
  "openPr",
  "refreshPr"
]);

const READ_RUNNER_METHODS = new Set(["agents", "branchChanges"]);

function clip(value, max = 140) {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function registerWorkbenchTools(runtime, client = null) {
  const registry = runtime?.tools;
  if (!registry || typeof registry.register !== "function") return;
  const wb = client ?? runtime.workbench ?? new WorkbenchClient({ dataDir: runtime.dataDir });
  if (registry.has?.("workbench_read")) return;

  // 1. Read-only inspection across all Workbench entities (10 views)
  registry.register({
    name: "workbench_read",
    sideEffects: false,
    untrustedOutput: true,
    description:
      "Read live data from Workbench (benches, projects/items, active agent sessions, transcripts, timelines, open inbox decisions, tasks, initiatives, schedules, and runner status). " +
      "Set `view` to one of: " +
      "`overview` (full snapshot of benches, active items, sessions, decisions, tasks, initiatives), " +
      "`items` (filter by bench/stage/search/mine/limit), " +
      "`item` (full detail + spec page + sessions + artifacts + tasks for an item by `ref` like BLD-14, `itemId`, `bench`+`number`, or `title`), " +
      "`session` (full transcript & status for `sessionId` or `workbench:<id>`), " +
      "`timeline` (item timeline posts & replies), " +
      "`decisions` (open/done Workbench inbox decisions & approvals), " +
      "`tasks` (tasks across items or for one item), " +
      "`initiatives` (benches' initiatives & progress), " +
      "`schedules` (recurring scheduled agent runs), " +
      "`runner_status` (online desktop/remote Workbench runners).",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["view"],
      properties: {
        view: {
          type: "string",
          enum: [
            "overview",
            "items",
            "item",
            "session",
            "timeline",
            "decisions",
            "tasks",
            "initiatives",
            "schedules",
            "runner_status"
          ]
        },
        bench: { type: "string", description: "Bench name, slug, or short key (e.g. 'Build' or 'BLD')." },
        ref: { type: "string", description: "Item reference like 'BLD-14'." },
        itemId: { type: "string", description: "Workbench item UUID." },
        number: { type: "number", description: "Item number within a bench." },
        title: { type: "string", description: "Partial item title search." },
        sessionId: { type: "string", description: "Workbench session UUID or 'workbench:<id>'." },
        stage: { type: "string", description: "Filter items by stage name." },
        search: { type: "string", description: "Free-text search filter." },
        status: { type: "string", description: "Filter decisions ('open'/'done') or tasks ('todo'/'doing'/'done')." },
        mine: { type: "boolean", description: "Only return items/decisions owned by the current user." },
        limit: { type: "number", minimum: 1, maximum: 100 }
      }
    },
    handler: async (args = {}) => {
      switch (args.view) {
        case "overview":
          return await wb.overview({ bench: args.bench ?? null });
        case "items":
          return await wb.listItems({
            bench: args.bench ?? null,
            stage: args.stage ?? null,
            search: args.search ?? args.title ?? null,
            mine: args.mine === true,
            limit: args.limit ?? 30
          });
        case "item":
          return await wb.getItem({
            itemId: args.itemId ?? null,
            ref: args.ref ?? null,
            bench: args.bench ?? null,
            number: args.number ?? null,
            title: args.title ?? null
          });
        case "session":
          return await wb.readSession(args.sessionId, { limit: args.limit ?? 40 });
        case "timeline":
          return await wb.readTimeline({
            itemId: args.itemId ?? null,
            ref: args.ref ?? null,
            bench: args.bench ?? null,
            number: args.number ?? null,
            title: args.title ?? null,
            limit: args.limit ?? 40
          });
        case "decisions":
          return await wb.listDecisions({
            status: args.status ?? "open",
            mine: args.mine !== false,
            limit: args.limit ?? 30
          });
        case "tasks":
          return await wb.listTasks({
            itemId: args.itemId ?? null,
            ref: args.ref ?? null,
            bench: args.bench ?? null,
            number: args.number ?? null,
            title: args.title ?? null,
            status: args.status ?? null,
            limit: args.limit ?? 50
          });
        case "initiatives":
          return await wb.listInitiatives({ bench: args.bench ?? null });
        case "schedules":
          return await wb.listSchedules({ bench: args.bench ?? null });
        case "runner_status":
          return await wb.runnerStatus();
        default:
          throw new Error(`Unsupported workbench_read view: ${args.view}`);
      }
    }
  });

  // 2. Agent session messaging, starting sessions, answering decisions, and timeline posts
  registry.register({
    name: "workbench_session",
    sideEffects: true,
    description:
      "Interact with Workbench agents, inbox decisions, and item timelines. Set `action` to: " +
      "`send_message` (send a message to an existing Workbench agent session by `sessionId` or `workbench:<id>`), " +
      "`start_session` (start a new Workbench agent session on an item by `ref`/`itemId`/`bench`+`number`/`title` with `message` and optional `agent` role like 'builder'/'lead'/'researcher' and `sessionTitle`), " +
      "`answer_decision` (answer an open Workbench inbox decision/approval by `decisionId` and `choice`), " +
      "`post_timeline` (post an update, question with `ask: true`, or reply with `replyTo` on a Workbench item's timeline).",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["send_message", "start_session", "answer_decision", "post_timeline"]
        },
        sessionId: { type: "string", description: "Target Workbench session UUID or 'workbench:<id>'." },
        message: { type: "string", description: "Message text for send_message, start_session, or post_timeline." },
        ref: { type: "string", description: "Item reference like 'BLD-14'." },
        itemId: { type: "string", description: "Workbench item UUID." },
        bench: { type: "string", description: "Bench name, slug, or key." },
        number: { type: "number", description: "Item number." },
        title: { type: "string", description: "Item title lookup." },
        agent: { type: "string", description: "Agent role/name for start_session (e.g. 'builder', 'lead', 'researcher')." },
        sessionTitle: { type: "string", description: "Title for a newly started session." },
        decisionId: { type: "string", description: "Workbench inbox_items UUID for answer_decision." },
        choice: { type: "string", description: "Selected option label for answer_decision." },
        replyTo: { type: "string", description: "Parent timeline event UUID for post_timeline." },
        ask: { type: "boolean", description: "Mark timeline post as an open question." }
      }
    },
    summarize: (args = {}) => {
      if (args.action === "send_message") {
        return `Send message to Workbench session ${clip(args.sessionId, 40)}: "${clip(args.message, 90)}"`;
      }
      if (args.action === "start_session") {
        return `Start Workbench ${args.agent || "agent"} session on ${args.ref || args.title || args.itemId || "item"}: "${clip(args.message, 80)}"`;
      }
      if (args.action === "answer_decision") {
        return `Answer Workbench decision ${clip(args.decisionId, 40)} with "${clip(args.choice, 80)}"`;
      }
      return `Post to Workbench timeline on ${args.ref || args.title || args.itemId || "item"}: "${clip(args.message, 90)}"`;
    },
    confirmationRequired: (args = {}) => args.action === "answer_decision",
    handler: async (args = {}) => {
      switch (args.action) {
        case "send_message":
          return await wb.sendMessage(args.sessionId, args.message);
        case "start_session":
          return await wb.startSession({
            itemId: args.itemId ?? null,
            ref: args.ref ?? null,
            bench: args.bench ?? null,
            number: args.number ?? null,
            title: args.title ?? null,
            agent: args.agent ?? null,
            sessionTitle: args.sessionTitle ?? null,
            message: args.message
          });
        case "answer_decision":
          return await wb.answerDecision({ id: args.decisionId, choice: args.choice });
        case "post_timeline":
          return await wb.postTimeline({
            itemId: args.itemId ?? null,
            ref: args.ref ?? null,
            bench: args.bench ?? null,
            number: args.number ?? null,
            title: args.title ?? null,
            text: args.message,
            replyTo: args.replyTo ?? null,
            ask: args.ask === true
          });
        default:
          throw new Error(`Unsupported workbench_session action: ${args.action}`);
      }
    }
  });

  // 3. Workspace / project / task / initiative / bench management
  registry.register({
    name: "workbench_manage",
    sideEffects: true,
    description:
      "Create or update Workbench projects/items, stages, tasks, initiatives, and benches. Set `action` to: " +
      "`create_item` (create a project/item on `bench` with `title`, optional `type`, `owner`, `startLead`), " +
      "`move_stage` (move an item to `stage`), " +
      "`manage_task` (set `taskAction`: 'create' | 'update' | 'assign' | 'comment' on an item), " +
      "`manage_initiative` (set `initiativeAction`: 'create' | 'assign'), " +
      "`manage_bench` (set `benchAction`: 'create' | 'update' with `name`, `key`, `icon`, `template`, `repoUrl`).",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["create_item", "move_stage", "manage_task", "manage_initiative", "manage_bench"]
        },
        bench: { type: "string" },
        ref: { type: "string" },
        itemId: { type: "string" },
        number: { type: "number" },
        title: { type: "string" },
        type: { type: "string" },
        owner: { type: "string" },
        startLead: { type: "boolean" },
        stage: { type: "string" },
        taskAction: { type: "string", enum: ["create", "update", "assign", "comment"] },
        taskId: { type: "string" },
        taskNumber: { type: "string" },
        listName: { type: "string" },
        text: { type: "string" },
        description: { type: "string" },
        status: { type: "string" },
        agent: { type: "string" },
        comment: { type: "string" },
        initiativeAction: { type: "string", enum: ["create", "assign"] },
        name: { type: "string" },
        goal: { type: "string" },
        initiative: { type: "string" },
        benchAction: { type: "string", enum: ["create", "update"] },
        key: { type: "string" },
        icon: { type: "string" },
        template: { type: "string", enum: ["build", "sales", "support"] },
        repoUrl: { type: "string" }
      }
    },
    summarize: (args = {}) => {
      if (args.action === "create_item") return `Create Workbench item "${clip(args.title, 70)}" on ${args.bench || "bench"}`;
      if (args.action === "move_stage") return `Move Workbench ${args.ref || args.title || args.itemId} to stage "${args.stage}"`;
      if (args.action === "manage_task") return `Workbench task ${args.taskAction || "update"} on ${args.ref || args.title || args.itemId}`;
      if (args.action === "manage_initiative") return `Workbench initiative ${args.initiativeAction || "assign"} "${clip(args.name || args.initiative, 60)}"`;
      return `Workbench bench ${args.benchAction || "update"} "${clip(args.name || args.bench, 60)}"`;
    },
    confirmationRequired: (args = {}) => args.action === "manage_bench" && args.benchAction === "create",
    handler: async (args = {}) => {
      switch (args.action) {
        case "create_item":
          return await wb.createItem({
            bench: args.bench,
            title: args.title,
            type: args.type ?? null,
            owner: args.owner ?? null,
            startLead: args.startLead !== false
          });
        case "move_stage":
          return await wb.moveStage({
            itemId: args.itemId ?? null,
            ref: args.ref ?? null,
            bench: args.bench ?? null,
            number: args.number ?? null,
            title: args.title ?? null,
            stage: args.stage
          });
        case "manage_task":
          return await wb.manageTask({
            action: args.taskAction ?? "update",
            itemId: args.itemId ?? null,
            ref: args.ref ?? null,
            bench: args.bench ?? null,
            number: args.number ?? null,
            title: args.title ?? null,
            taskId: args.taskId ?? null,
            taskNumber: args.taskNumber ?? null,
            listName: args.listName ?? null,
            text: args.text ?? null,
            description: args.description ?? null,
            status: args.status ?? null,
            agent: args.agent ?? undefined,
            comment: args.comment ?? null
          });
        case "manage_initiative":
          return await wb.manageInitiative({
            action: args.initiativeAction ?? "assign",
            bench: args.bench ?? null,
            name: args.name ?? null,
            goal: args.goal ?? null,
            itemId: args.itemId ?? null,
            ref: args.ref ?? null,
            number: args.number ?? null,
            title: args.title ?? null,
            initiative: args.initiative ?? null
          });
        case "manage_bench":
          return await wb.manageBench({
            action: args.benchAction ?? "update",
            bench: args.bench ?? null,
            name: args.name ?? null,
            key: args.key ?? null,
            icon: args.icon ?? null,
            template: args.template ?? "build",
            repoUrl: args.repoUrl ?? null
          });
        default:
          throw new Error(`Unsupported workbench_manage action: ${args.action}`);
      }
    }
  });

  // 4. Workbench Runner RPCs (git diff/merge/PR, interrupt, stopAll, assignTask, startLead, runSchedule, live agents)
  registry.register({
    name: "workbench_runner",
    sideEffects: true,
    description:
      "Execute a live Workbench Runner action via your online desktop/remote Workbench runner. Supported methods: " +
      "`agents` (list live running processes & stats), `branchChanges` (git diff summary for [itemId]), " +
      "`interrupt` (stop active turn for [sessionId]), `stopAll` (stop all running agents), " +
      "`assignTask` ([taskId, agentOrNull]), `startLead` ([itemId]), `runSchedule` ([scheduleId]), " +
      "`mergeSession` ([sessionId]), `openPr` ([itemId]), `refreshPr` ([itemId]).",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["method"],
      properties: {
        method: {
          type: "string",
          enum: [
            "agents",
            "branchChanges",
            "interrupt",
            "stopAll",
            "assignTask",
            "startLead",
            "runSchedule",
            "mergeSession",
            "openPr",
            "refreshPr"
          ]
        },
        args: {
          type: "array",
          items: {},
          description: "Positional arguments passed to the runner method (e.g. [sessionId] or [itemId])."
        },
        timeoutMs: { type: "number", minimum: 1000, maximum: 300000 }
      }
    },
    summarize: (args = {}) => `Run Workbench runner.${args.method}(${(args.args ?? []).map((a) => clip(a, 32)).join(", ")})`,
    confirmationRequired: (args = {}) =>
      WRITE_RUNNER_METHODS.has(String(args.method ?? "")) && !READ_RUNNER_METHODS.has(String(args.method ?? ""))
      && ["mergeSession", "openPr", "stopAll"].includes(String(args.method ?? "")),
    handler: async (args = {}) => {
      return await wb.callRunner(args.method, Array.isArray(args.args) ? args.args : [], {
        timeoutMs: args.timeoutMs ?? null
      });
    }
  });
}
