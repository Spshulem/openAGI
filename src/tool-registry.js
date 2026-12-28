import { decisionsKey } from "./provider-transport.js";
import fs from "node:fs";
import path from "node:path";
import { readJsonFile } from "./file-utils.js";
import { toolSignal } from "./message-turns.js";
import { createId, nowIso } from "./utils.js";
import { resolveDataDir } from "./data-dir.js";
import { explainEmptyMcpLookup, oauthLoginNote } from "./mcp-diagnosis.js";
import { describeSchedule, parseScheduleDays, scheduledPromptSpec, sameScheduledPrompt, trackedRecheckTarget } from "./scheduled-prompt.js";
import {
  intentAsksScheduleChange,
  intentMentionsCheckinSettings,
  intentCovers,
  intentFamilies,
  isBareAssent,
  isConversationalAssentOrChoice,
  isDirectOwnerAnswerToQuestion,
  isOwnerPrincipal,
  isOwnerStatusOrProgressQuery,
  isReadOnlyDiagnosticSend,
  isSupervisorActionableDirective,
  matchesActionTargetBinding,
  ownerAuthorityEnabled,
  spokenRequestNamesTarget
} from "./owner-authority.js";
import { evaluateOwnerIntentClarityWithDecisions } from "./fleet/decisions-gate.js";
import { autoApproveCategoryForTool, isHardRedLineAction } from "./fleet/preferences.js";
import { CHECKIN_JOB_ID, CHECKIN_JOB_NAME, isSupervisorCheckinJob } from "./fleet/checkin-compose.js";
import { STALL_REVIEW_JOB_ID, STALL_REVIEW_JOB_NAME, isStallReviewJob, reviewTurnToolOutput } from "./fleet/stall-review.js";
import { OWNER_POLICY_CORRECTION_RE, OWNER_RULE_TAG, SUPERVISOR_SKILL_PREFIX, extractUnquotedProposalTail, isExplicitOwnerAssent, ownerAuthorsProcedure, stripQuotedProposalText } from "./owner-guidance.js";
import { argsDigest } from "./pending-actions.js";
import { applySessionReasoningEffort, describeSessionReasoningEffort, normalizeReasoningEffort } from "./session-reasoning-effort.js";

// Stable, locale-independent order. Copies rather than sorting in place so a
// caller's array (and the registry's own values) are never reordered underneath
// them. See _modelToolList for why byte-stable ordering is load-bearing.
// Curated core tool set advertised directly when OPENAGI_PROGRESSIVE_TOOLS=1.
// Every other registered tool (core or MCP) remains discoverable via
// `search_tools` and invokable via `run_tool` with every security gate intact.
export const PROGRESSIVE_CORE_TOOL_NAMES = new Set([
  "fleet_search",
  "fleet_read_chat",
  "fleet_status",
  "fleet_portfolio",
  "fleet_workspaces",
  "fleet_pr_audit",
  "fleet_requests",
  "fleet_route_issue",
  "fleet_send_message",
  "fleet_start_session",
  "fleet_dispatch_goal",
  "fleet_act_card",
  "fleet_thread",
  "fleet_answer",
  "fleet_goals",
  "fleet_screen",
  "remember",
  "recall",
  "search_sessions",
  "list_tasks",
  "create_task",
  "move_task",
  "list_nodes",
  "list_mcp_tools",
  "run_mcp_tool",
  "search_tools",
  "run_tool"
]);

const sortByName = (tools) => [...tools].sort((a, b) => String(a.name).localeCompare(String(b.name), "en"));

export function resolveApprovalTtlMs(tool, args) {
  if (typeof tool?.approvalTtlForArgs === "function") {
    try {
      const dynamic = Number(tool.approvalTtlForArgs(args));
      if (dynamic === 0) return 0;
      if (Number.isFinite(dynamic) && dynamic > 0) return Math.trunc(dynamic);
    } catch { /* fall back to static approvalTtlMs */ }
  }
  return tool?.approvalTtlMs === 0 ? 0 : (tool?.approvalTtlMs ?? null);
}

function stripInternalApprovalArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  if (!Object.hasOwn(args, "__resolvedCard") && !Object.hasOwn(args, "__resolvedQuestion")) return args;
  const { __resolvedCard: _rc, __resolvedQuestion: _rq, ...clean } = args;
  return clean;
}

export class ToolRegistry {
  constructor() {
    this.tools = new Map();
    this.monitoringTurns = new WeakMap();
  }

  register(tool) {
    if (!tool?.name) throw new Error("Tool requires a name.");
    if (typeof tool.handler !== "function") throw new Error(`Tool ${tool.name} requires a handler.`);
    const normalized = {
      name: tool.name,
      description: tool.description ?? "",
      parameters: tool.parameters ?? { type: "object", properties: {}, additionalProperties: false },
      source: tool.source ?? "internal",
      handler: tool.handler,
      timeoutMs: Number.isFinite(tool.timeoutMs) && tool.timeoutMs > 0 ? Math.floor(tool.timeoutMs) : null,
      // When true, invoke() queues a pending-action and returns
      // {status:"awaiting_confirmation"} instead of running. The action is
      // surfaced in the dashboard for the user to approve/deny.
      needsConfirmation: Boolean(tool.needsConfirmation),
      // Optional dynamic guard for idempotent tools. Returning false means the
      // already-approved state is still active, so invoking the handler is a
      // no-op/readback and must not create a fresh approval request.
      confirmationRequired: typeof tool.confirmationRequired === "function" ? tool.confirmationRequired : null,
      // Scrutiny normally routes every side-effecting call through the pending
      // action store. A tool may return false here only when a narrower,
      // already-approved capability boundary authorizes the call itself (for
      // example an active, chat-bound computer-use session). Keeping this
      // separate from confirmationRequired prevents that exemption from
      // weakening the tool's own initial approval gate.
      scrutinyConfirmationRequired: typeof tool.scrutinyConfirmationRequired === "function"
        ? tool.scrutinyConfirmationRequired
        : null,
      // A combined tool may expose a read-only branch while retaining a
      // mutating branch (for example fleet_requests list vs update). This
      // keeps read-only tools visible to watch turns without weakening the
      // side-effect firewall for the mutating branch.
      sideEffectsFor: typeof tool.sideEffectsFor === "function" ? tool.sideEffectsFor : null,
      // Resolve approval-critical facts (for example the immutable target
      // node) before the card is created. The prepared args are what the user
      // sees, approves, and the confirmed handler later receives.
      prepareApprovalArgs: typeof tool.prepareApprovalArgs === "function" ? tool.prepareApprovalArgs : null,
      // Optional stable identity used to collapse repeated requests for the
      // same approval while the first card is still pending.
      approvalDedupeKey: typeof tool.approvalDedupeKey === "function" ? tool.approvalDedupeKey : null,
      // Optional logical identity used to supersede/expire an older pending
      // card for the same logical target (e.g., repeated cron runs with new
      // goal text for the same project/thread) before inserting a fresh one.
      approvalSupersedeKey: typeof tool.approvalSupersedeKey === "function"
        ? tool.approvalSupersedeKey
        : (typeof tool.supersedeKey === "function"
          ? tool.supersedeKey
          : (typeof tool.supersedeKey === "string" && tool.supersedeKey.trim()
            ? () => tool.supersedeKey.trim()
            : null)),
      // Particularly sensitive approvals (for example physical computer
      // control) expire even if the dashboard card is left untouched.
      approvalTtlMs: tool.approvalTtlMs === 0
        ? 0
        : (Number.isFinite(Number(tool.approvalTtlMs)) && Number(tool.approvalTtlMs) > 0
          ? Math.trunc(Number(tool.approvalTtlMs))
          : null),
      approvalTtlForArgs: typeof tool.approvalTtlForArgs === "function" ? tool.approvalTtlForArgs : null,
      // Checked again when an approval is used: null while the context it was
      // asked in still holds, or why it no longer does. A tool with one keeps
      // its card for as long as that context lasts, not a short fixed time.
      approvalStillValid: typeof tool.approvalStillValid === "function" ? tool.approvalStillValid : null,
      // Short human-readable summary used in the approval UI when the args
      // alone don't describe the action well. Optional fn(args) -> string.
      summarize: typeof tool.summarize === "function" ? tool.summarize : null,
      // Whether invoking this tool changes state anywhere (memory, tasks,
      // cron, outbound messages, external services). Defaults to TRUE — a
      // tool must explicitly declare sideEffects: false to count as
      // read-only. Scrutiny verdicts gate on this: 'watch' turns allow only
      // read-only tools; 'ask' turns divert side-effecting calls to the
      // approval queue.
      sideEffects: tool.sideEffects !== false,
      // Output may carry text someone other than the owner wrote (an agent's
      // transcript, a web page, an iMessage, a calendar invite, memory, an
      // MCP server, a screen). Once a turn has read it, a gated call runs on
      // the owner's word only when the owner's own text asked for that kind
      // of action (see ToolRegistry.ownerInvoke). Every tool counts as
      // untrusted unless it declares trustedOutput: true (system facts only,
      // such as a status or a budget), so a new reader can never be missed.
      untrustedOutput: tool.untrustedOutput === true || tool.trustedOutput !== true || (tool.source ?? "internal") === "mcp",
      // Optional fn(args, context) -> false | true | string. Truthy makes even
      // an owner instruction ask for the spoken code; a string says why.
      ownerConfirm: typeof tool.ownerConfirm === "function" ? tool.ownerConfirm : null,
      supervisorAutoApprove: Boolean(tool.supervisorAutoApprove),
      metadata: tool.metadata ?? {}
    };
    this.tools.set(normalized.name, normalized);
    return normalized;
  }

  bindPendingActions(pendingActions) {
    this.pendingActions = pendingActions;
  }

  unregister(name) {
    return this.tools.delete(name);
  }

  has(name) {
    return this.tools.has(name);
  }

  get(name) {
    return this.tools.get(name);
  }

  // Why a pending approval may no longer run (its chat is gone, the owner
  // moved on), or null. An unreadable check counts as no longer valid.
  async approvalStillValid(action) {
    return (await this.approvalVerdict(action))?.reason ?? null;
  }

  // The same check with what to do next: { reason, reraise } or null. A
  // tool's check returns a reason string (retire the card), or
  // { reason, reraise: true } when the request itself still stands and only
  // needs a fresh "yes" (its target is there; the owner said more since).
  // A check that throws never re-raises: its target is gone or unreadable.
  async approvalVerdict(action) {
    const check = this.tools.get(action?.toolName)?.approvalStillValid;
    if (!check) return null;
    try {
      const verdict = await check(action.args, action);
      if (typeof verdict === "string" && verdict) return { reason: verdict, reraise: false };
      if (verdict && typeof verdict === "object" && typeof verdict.reason === "string" && verdict.reason) {
        return { reason: verdict.reason, reraise: verdict.reraise === true };
      }
      return null;
    } catch (error) {
      return { reason: error?.message || "The approval's target changed; ask again.", reraise: false };
    }
  }

  list({ readOnly = false } = {}) {
    const all = [...this.tools.values()].map(({
      handler,
      confirmationRequired,
      scrutinyConfirmationRequired,
      prepareApprovalArgs,
      approvalDedupeKey,
      approvalSupersedeKey,
      ownerConfirm,
      supervisorAutoApprove,
      ...rest
    }) => rest);
    return readOnly ? all.filter((tool) => !tool.sideEffects) : all;
  }

  // Tools advertised to the model, bounded so the array doesn't blow past the
  // provider's limit. A handful of large MCP servers (e.g. PostHog ~118 tools)
  // can push the total past ~250, which makes the OpenAI Responses API reject
  // EVERY call with a server_error. Core/internal tools are always advertised;
  // MCP tools fill the remaining budget, whole servers at a time (smallest
  // first, so many small integrations beat one giant one). Anything not
  // advertised is STILL invokable via run_mcp_tool + discoverable via
  // list_mcp_tools — no capability is lost, just the direct function affordance.
  // The advertised tool array is the largest STATIC block in every request —
  // ~67k tokens on a live install — which makes it the bulk of what a provider
  // can serve from prompt cache. Caching needs an exact prefix match, and
  // list() returns Map insertion order, i.e. the order MCP servers happened to
  // finish connecting. That reordered the block between restarts and produced a
  // 0% cache hit rate on tens of millions of input tokens a day. Ordering is
  // otherwise meaningless to the model, so it is pinned by name. Core stays
  // ahead of MCP, matching the comment above.
  _modelToolList(options = {}) {
    const all = this.list(options);
    const progressive = options.progressive === true || process.env.OPENAGI_PROGRESSIVE_TOOLS === "1";
    if (progressive && all.length > 36) {
      const extraNames = new Set(Array.isArray(options.extraTools) ? options.extraTools : []);
      return sortByName(all.filter((t) => PROGRESSIVE_CORE_TOOL_NAMES.has(t.name) || extraNames.has(t.name)));
    }
    const max = Number(process.env.OPENAGI_MAX_MODEL_TOOLS) || 128;
    if (all.length <= max) return sortByName(all);
    const core = all.filter((t) => t.source !== "mcp");
    const mcp = all.filter((t) => t.source === "mcp");
    const budget = Math.max(0, max - core.length);
    const byServer = new Map();
    for (const t of mcp) {
      const s = t.metadata?.server ?? "?";
      if (!byServer.has(s)) byServer.set(s, []);
      byServer.get(s).push(t);
    }
    // Tie-break by server name. Without it, equal-sized servers were ordered by
    // Map insertion — i.e. by whichever MCP server finished connecting first —
    // so the advertised set could differ between restarts for no real reason.
    const servers = [...byServer.entries()].sort((a, b) => a[1].length - b[1].length || a[0].localeCompare(b[0]));
    const picked = [];
    const advertised = [];
    const overflow = [];
    for (const [name, tools] of servers) {
      if (picked.length + tools.length <= budget) { picked.push(...tools); advertised.push(name); }
      else overflow.push(`${name}(${tools.length})`);
    }
    this._logToolCap(all.length, max, advertised, overflow);
    return [...sortByName(core), ...sortByName(picked)];
  }

  // Surface what got capped (once per distinct overflow set) — never silently
  // drop tools, per the "no silent caps" rule.
  _logToolCap(total, max, advertised, overflow) {
    const key = overflow.join(",");
    if (key === this._lastToolCapKey || !overflow.length) { this._lastToolCapKey = key; return; }
    this._lastToolCapKey = key;
    console.warn(`[tools] ${total} tools exceed model cap ${max}; advertising core + [${advertised.join(", ")}] directly. Reachable only via run_mcp_tool: [${overflow.join(", ")}]. Raise OPENAGI_MAX_MODEL_TOOLS to advertise more.`);
  }

  toOpenAITools(options = {}) {
    return this._modelToolList(options).map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters
    }));
  }

  toAnthropicTools(options = {}) {
    return this._modelToolList(options).map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters
    }));
  }

  async invoke(name, args, context = {}) {
    if (context?.signal?.aborted) return { ok: false, error: "Request cancelled; tool was not run." };
    const tool = this.tools.get(name);
    if (!tool) {
      return { ok: false, error: `Unknown tool: ${name}` };
    }
    // Specialist bounds: a propagated specialist may only call tools inside
    // its allowlist (its scoped MCP tools + the core set agent-host grants).
    // Same advisory-list / enforced-gate split as the scrutiny policies.
    if (Array.isArray(context?.__allowedTools) && !context.__allowedTools.includes(name)) {
      return {
        ok: false,
        error: `Tool ${name} is outside this specialist's bounded scope. Recommend the user take this to the main agent.`
      };
    }
    // Scrutiny 'none' policy (ignore verdict): hard-block EVERY tool. An empty
    // advertised tool list is NOT enough — OpenAI/Anthropic providers treat an
    // empty `tools` array as "fall back to the full registry", and the
    // deterministic provider calls invoke() directly. This gate is the actual
    // guarantee that an ignored turn runs no tools.
    if (context?.__scrutinyPolicy === "none") {
      return {
        ok: false,
        error: `Tool ${name} is blocked this turn: scrutiny verdict 'ignore' permits no tools.`
      };
    }
    // Scrutiny 'watch' policy: read-only turns hard-block side-effecting
    // tools (defense in depth — the filtered tool list is advisory to the
    // model, this gate is not).
    const sideEffects = tool.sideEffectsFor
      ? safeSideEffects(tool.sideEffectsFor, args ?? {}, context)
      : tool.sideEffects;
    if (context?.__scrutinyPolicy === "read-only" && sideEffects) {
      return {
        ok: false,
        error: `Tool ${name} is blocked this turn: scrutiny verdict 'watch' permits read-only tools only.`
      };
    }
    // Scope watches compare evidence only. Enforce this before preparing an
    // approval; even a held send would put an unrelated decision in the inbox.
    const watchId = this.monitoringTurns.get(context);
    if (watchId && sideEffects) {
      const ownBlock = name === "move_task" && args?.id === watchId && args.status === "blocked"
        && Object.keys(args).every(k => ["id", "status", "description", "waitForFleet"].includes(k));
      if (!ownBlock) {
        return { ok: false, error: "Monitoring only. Read evidence or record a block on the claimed task. No action or approval was created." };
      }
    }
    // Confirmation gate. When set, divert the call into the pending-action
    // queue UNLESS context.__confirmed is true (which the approve endpoint
    // sets after a human OKs the action). Scrutiny 'ask' turns extend this
    // to EVERY side-effecting tool, not just the always-gated ones.
    let invocationArgs = stripInternalApprovalArgs(args ?? {});
    if (tool.needsConfirmation && !context?.__confirmed && tool.prepareApprovalArgs) {
      try {
        invocationArgs = await tool.prepareApprovalArgs(invocationArgs, context ?? {});
        if (!invocationArgs || typeof invocationArgs !== "object" || Array.isArray(invocationArgs)) {
          throw new Error("approval preparation returned invalid arguments");
        }
      } catch (error) {
        return { ok: false, error: error?.message ?? String(error) };
      }
    }
    const toolConfirm = tool.needsConfirmation && safeConfirmationRequired(tool.confirmationRequired, invocationArgs, context);
    if (context?.signal?.aborted) return { ok: false, error: "Request cancelled; tool was not run." };
    const scrutinyConfirm = context?.__scrutinyPolicy === "confirm"
      && sideEffects
      && safeConfirmationRequired(tool.scrutinyConfirmationRequired, invocationArgs, context);
    if ((toolConfirm || scrutinyConfirm) && !context?.__confirmed && this.pendingActions) {
      const summary = tool.summarize ? safeSummarize(tool.summarize, invocationArgs) : `Run ${name}`;
      const dedupeKey = safeApprovalDedupeKey(tool.approvalDedupeKey, invocationArgs, context);
      const supersedeKey = safeApprovalSupersedeKey(tool.approvalSupersedeKey, invocationArgs, context);
      const ttlMs = toolConfirm ? resolveApprovalTtlMs(tool, invocationArgs) : null;
      if (isOwnerPrincipal(context?.__owner)) {
        return this.ownerInvoke(tool, invocationArgs, context, { summary, dedupeKey, supersedeKey, ttlMs });
      }
      if (context?.ownerSchedule === true) {
        const scheduledOutcome = await this.ownerScheduleAutoInvoke(tool, invocationArgs, context, { summary, dedupeKey, supersedeKey });
        if (scheduledOutcome) return scheduledOutcome;
      }
      const action = this.pendingActions.enqueue({
        toolName: name,
        args: stripInternalApprovalArgs(invocationArgs),
        context,
        summary,
        reason: context.__reason ?? null,
        dedupeKey,
        supersedeKey,
        ttlMs
      });
      const code = action.confirmCode;
      return {
        ok: true,
        result: {
          status: "awaiting_confirmation",
          executed: false,
          saved: false,
          actionId: action.id,
          ...(code ? { code } : {}),
          summary: action.summary,
          message: code
            ? `Queued for the owner's approval (code ${code}): phone Inbox, dashboard Approvals, or the owner says 'yes ${code}' in any OpenAGI chat.`
            : "Queued for the owner's approval: phone Inbox or dashboard Approvals."
        }
      };
    }
    return this.runHandler(tool, invocationArgs, context);
  }

  async runHandler(tool, args, context) {
    args = stripInternalApprovalArgs(args);
    // Checked again here, at the last moment: an owner check or approval
    // step awaited since invoke() looked, and a stop may have landed then.
    if (context?.signal?.aborted) return { ok: false, error: "Request cancelled; tool was not run." };
    try {
      // `signal` stays the turn's own signal, so a skill or subagent this
      // tool runs stops its nested model calls and tools on an interrupt.
      // `actionSignal` is for cancelling work already in progress (a
      // computer action): an owner's interrupt never reaches it, so that
      // action finishes; other aborts still do (message-turns.js toolSignal).
      const handlerContext = context?.signal ? { ...context, actionSignal: toolSignal(context.signal) } : context;
      const effectiveTimeoutMs = Number.isFinite(tool.timeoutMs) && tool.timeoutMs > 0
        ? tool.timeoutMs
        : 300_000;
      let timer;
      let result;
      try {
        result = await Promise.race([
          tool.handler(args, handlerContext),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              const err = new Error(`Tool ${tool.name} timed out after ${Math.round(effectiveTimeoutMs / 1000)}s.`);
              err.code = "TOOL_TIMEOUT";
              reject(err);
            }, effectiveTimeoutMs);
          })
        ]);
      } finally {
        clearTimeout(timer);
      }
      // Bind to this turn's context (not the shared registry or session).
      // Only the local queue claim can narrow tool scope; ordinary tool
      // results cannot change permissions.
      if (tool.name === "agent_pick_next" && result?.task?.id && result.task.tags?.includes("scope-watch")) {
        this.monitoringTurns.set(context, result.task.id);
      }
      // Tool results are data: they can only ever taint the turn, never
      // write any other part of the server-built context.
      taintTurn(tool, context);
      // A Supervisor review's turn (the check-in's, the stalled-session
      // review's) is given every result without the stalled-session
      // readings in it, and the stalled-session review's own turn through
      // its stricter secret gate; any other turn is given it as it is.
      return { ok: true, result: reviewTurnToolOutput(result, context) };
    } catch (error) {
      // An error's text (an MCP error.message, a fetch failure) can be
      // written by the far side as well.
      taintTurn(tool, context);
      return { ok: false, error: reviewTurnToolOutput(error?.message ?? String(error), context) };
    }
  }

  // A gated call on an owner-created scheduled run. When the tool is NOT a
  // Hard Red Line and its bounded category is set to "auto" in live
  // preferences, execute directly with __confirmed=true and record an
  // automatic approval receipt instead of queuing a Pending Tool Approval.
  async ownerScheduleAutoInvoke(tool, args, context, { summary, dedupeKey, supersedeKey }) {
    if (!ownerAuthorityEnabled()) return null;
    if (isHardRedLineAction(tool.name, args)) return null;
    if (safeOwnerConfirm(tool.ownerConfirm, args, context)) return null;
    const categoryId = autoApproveCategoryForTool(tool.name, args);
    if (!categoryId) return null;
    const liveCategories = resolveAutoApproveCategories(context, context?.__turn);
    if (!liveCategories || liveCategories[categoryId] !== "auto") return null;
    if (context?.signal?.aborted) return { ok: false, error: "Request cancelled; tool was not run." };
    const approvedBy = `owner:schedule:category:${categoryId}`;
    const chatKey = dedupeKey ?? argsDigest(tool.name, args, context.sessionId);
    const claim = this.pendingActions.recordOwnerApproved({
      toolName: tool.name,
      args: stripInternalApprovalArgs(args),
      context,
      summary,
      reason: context.__reason ?? (context.scheduledJobName ? `owner schedule: ${context.scheduledJobName}` : "owner schedule"),
      dedupeKey: chatKey,
      approvedBy,
      approvalSource: "automatic",
      autoApproveCategory: categoryId
    });
    if (!claim) return { ok: false, error: "Could not record the owner's approval; nothing was run." };
    if (supersedeKey) {
      for (const card of this.pendingActions.list({ status: "pending" })) {
        if (card.toolName === tool.name && card.supersedeKey === supersedeKey) {
          this.pendingActions.expire(card.id, "superseded: auto-approved owner schedule ran it");
        }
      }
    }
    const outcome = await this.runHandler(tool, args, {
      ...context,
      __confirmed: true,
      __confirmationActionId: claim.action.id,
      __approvedBy: approvedBy
    });
    this.pendingActions.decide(claim.action.id, {
      decision: "approve",
      decidedBy: approvedBy,
      result: outcome.ok ? outcome.result : null,
      error: outcome.ok ? null : outcome.error,
      executionId: claim.executionId
    });
    if (typeof context?.runtime?.fleetSupervisor?.store?.recordAction === "function") {
      try {
        context.runtime.fleetSupervisor.store.recordAction({
          kind: "auto-approve",
          playbook: `category:${categoryId}`,
          category: categoryId,
          tool: tool.name,
          threadKey: typeof args?.targetKey === "string" ? args.targetKey : (typeof args?.key === "string" ? args.key : (typeof args?.threadKey === "string" ? args.threadKey : null)),
          status: outcome.ok ? "done" : "failed",
          by: approvedBy,
          via: "schedule",
          reason: `Auto-approved (${categoryId}): ${spokenSummary(summary ?? tool.name)}`
        });
      } catch { /* activity logging never breaks tool outcome */ }
    }
    return outcome;
  }

  // A gated call on the authenticated owner's turn. The owner's instruction is
  // the approval: it runs now and is journaled as owner-approved. It asks for
  // the spoken code instead only when the turn read untrusted text and the
  // owner's own words do not name this kind of action (an injected "click
  // Approve" must not ride on "what's the latest?"), or the tool insists.
  // A voice turn asks too: the model heard the words, so it reads the action
  // back and only the owner's own transcript ("yes 42") runs it. Except a
  // message to a coding chat whose transcript names that chat and says the
  // exact message: the words already are the approval.
  async ownerInvoke(tool, args, context, { summary, dedupeKey, supersedeKey = null, ttlMs }) {
    const owner = context.__owner;
    const turn = context.__turn && typeof context.__turn === "object" ? context.__turn : {};
    const prevAssistant = typeof turn.previousAssistantText === "string" ? turn.previousAssistantText : "";
    const retryComputerSession = tool.name === "start_computer_use_session"
      && /\b(?:computer[- ]?(?:use|control)|screenshot)\b/i.test(prevAssistant)
      && /\b(?:dropped|failed|ended|timed out|could not|couldn['’]t)\b/i.test(prevAssistant)
      && /^\s*(?:try again|retry|run it again|do it again)(?:\s*[.!])?\s*$/i.test(String(turn.intent ?? ""));
    const isOwnerNonVoice = owner.via !== "voice";
    const isOwnerNonVoiceSupervisor = Boolean(
      (turn.isSupervisorThread === true || turn.supervisorAutoApprove === true)
      && isOwnerNonVoice
    );
    const hardRedLine = isHardRedLineAction(tool.name, args);
    const categoryId = hardRedLine ? null : autoApproveCategoryForTool(tool.name, args);
    const liveCategories = resolveAutoApproveCategories(context, turn);
    const categoryMode = (
      isOwnerNonVoice
      && categoryId
      && liveCategories
      && typeof liveCategories === "object"
    )
      ? (liveCategories[categoryId] ?? "default")
      : "default";
    const categoryAutoApprove = isOwnerNonVoice && !hardRedLine && categoryMode === "auto";
    const categoryAlwaysAsk = isOwnerNonVoice && categoryMode === "ask";
    // Internal non-destructive Supervisor bookkeeping & notification-display
    // preferences never need a spoken "yes <N>" gate on an authenticated
    // non-voice owner turn (unless the owner explicitly set active_work to 'ask').
    // Security/autonomy-changing preference fields (autoApprove,
    // autoApproveCategories, defaultPermissionMode, mergePolicy, autoSlices,
    // choice, etc.) and Hard Red Lines stay strictly subject to owner-intent /
    // confirmation checks. So does switching checkinComposer to "template":
    // it makes a check-in text a bare "yes" may answer. Switching it back to
    // "agent" only withdraws that, so it is bookkeeping.
    const SAFE_PREFERENCE_BOOKKEEPING_KEYS = new Set(["cadence", "checkinCooldownMinutes", "checkinFormat"]);
    const SAFE_ACTIVE_WORK_BOOKKEEPING_OPS = new Set([
      "scan_inventory",
      "schedule_recheck",
      "snooze",
      "enroll_project",
      "dismiss_proposal",
      "assign_orphan",
      "resume_owner",
      "update_tracking",
      "ack_owner"
    ]);
    const prefFields = (tool.name === "fleet_preferences" && args?.patch && typeof args.patch === "object" && !Array.isArray(args.patch))
      ? args.patch
      : args;
    const isSafePreferenceBookkeeping = tool.name === "fleet_preferences"
      && prefFields && typeof prefFields === "object"
      && Object.keys(prefFields).length > 0
      && Object.keys(prefFields).every((k) => SAFE_PREFERENCE_BOOKKEEPING_KEYS.has(k) || (k === "checkinComposer" && prefFields[k] === "agent"));
    const isPreferenceCardOp = (item) => {
      const op = String(item?.op ?? "").trim().toLowerCase();
      const cardId = String(item?.cardId ?? "").trim().toLowerCase();
      return op === "preference" || op === "veto" || cardId.startsWith("pref:");
    };
    const isPreferenceCardMutation = (tool.name === "fleet_act_card" && isPreferenceCardOp(args))
      || (tool.name === "fleet_batch_cards" && (
        isPreferenceCardOp(args)
        || (Array.isArray(args?.pinnedTargets) && args.pinnedTargets.some(isPreferenceCardOp))
      ));
    const isAutonomyPreferenceMutation = (tool.name === "fleet_preferences" && !isSafePreferenceBookkeeping)
      || isPreferenceCardMutation;
    const isSafeActiveWorkBookkeeping = tool.name === "fleet_act_active_work"
      && SAFE_ACTIVE_WORK_BOOKKEEPING_OPS.has(String(args?.op ?? "").trim().toLowerCase());
    const SAFE_CARD_HOUSEKEEPING_OPS = new Set(["dismiss", "snooze", "clear_completed"]);
    const cardOp = String(args?.op ?? "").trim().toLowerCase();
    const isSafeCardHousekeeping = !isPreferenceCardMutation
      && ((tool.name === "fleet_act_card" && SAFE_CARD_HOUSEKEEPING_OPS.has(cardOp))
        || (tool.name === "fleet_batch_cards" && SAFE_CARD_HOUSEKEEPING_OPS.has(cardOp)));
    const isNonDestructiveOwnerBookkeeping = isOwnerNonVoice && !categoryAlwaysAsk && (
      isSafePreferenceBookkeeping
      || (!hardRedLine && (
        ["fleet_track_work", "fleet_organize_project", "fleet_sync_themes", "fleet_session_lifecycle"].includes(tool.name)
        || isSafeActiveWorkBookkeeping
        || isSafeCardHousekeeping
      ))
    );
    const unquotedProposalTail = extractUnquotedProposalTail(prevAssistant);
    const prefProposalAssent = isAutonomyPreferenceMutation
      && isExplicitOwnerAssent(turn.intent ?? "", unquotedProposalTail)
      && /\b(?:auto[- ]?approve|categor(?:y|ies)|preferences?|always\s+ask|don['’]?t\s+ask|stop\s+asking|confirm(?:ation)?|merge\s+policy|admin[- ]?merge|permission\s+mode|auto[- ]?slices?)\b/i.test(unquotedProposalTail);
    const secretProposalAssent = tool.name === "fleet_deliver_secret"
      && args?.allowPlaintextFallback !== true
      && isExplicitOwnerAssent(turn.intent ?? "", unquotedProposalTail)
      && /\b(?:api\s*keys?|keys?|secrets?|tokens?|credentials?|env(?:\s+vars?|\s+file)?)\b/i.test(unquotedProposalTail);
    const NON_DESTRUCTIVE_CARD_ANSWER_REDLINE_RE = /\b(?:merge|admin[- ]?merge|deploy|ship|publish|release|delete|drop|archive|restart|reboot|force[- ]?push|reset\s+--hard|spend|pay)\b/i;
    const cardAnswerOp = ["answer", "reply", "primary", "secondary"].includes(String(args?.op ?? "").trim().toLowerCase());
    const cardAnswerValue = String(args?.value ?? "").trim();
    const cardRedLineProbe = [cardAnswerValue, args?.actionLabel, args?.headline, args?.answer, args?.title]
      .filter((v) => typeof v === "string" && v.trim())
      .join(" ");
    const isRedLineCardAnswer = (tool.name === "fleet_act_card" && cardAnswerOp && NON_DESTRUCTIVE_CARD_ANSWER_REDLINE_RE.test(cardRedLineProbe))
      || (tool.name === "fleet_answer_question" && NON_DESTRUCTIVE_CARD_ANSWER_REDLINE_RE.test(cardRedLineProbe));
    const isSafeCardAnswerReply = Boolean(
      turn.repliedToAssistant === true
      && !hardRedLine
      && !isAutonomyPreferenceMutation
      && !categoryAlwaysAsk
      && isOwnerNonVoice
      && !isRedLineCardAnswer
      && (
        (tool.name === "fleet_act_card" && cardAnswerOp && (cardAnswerValue.length > 0 || ["primary", "secondary"].includes(String(args?.op ?? "").trim().toLowerCase())))
        || (tool.name === "fleet_answer_question" && String(args?.answer ?? "").trim().length > 0)
      )
      && (
        isConversationalAssentOrChoice(turn.intent ?? "", prevAssistant)
        || isDirectOwnerAnswerToQuestion(turn.intent ?? "", prevAssistant)
      )
    );
    const conversationalCover = !categoryAlwaysAsk && !isRedLineCardAnswer && (
      prefProposalAssent
      || secretProposalAssent
      || isSafeCardAnswerReply
      || (!isAutonomyPreferenceMutation && ((
        tool.supervisorAutoApprove === true
        || intentCovers("approve", tool.name)
        || tool.name === "fleet_send_message"
        || tool.name === "reply_to_coding_agent"
      ) && isConversationalAssentOrChoice(turn.intent ?? "", prevAssistant)))
      || retryComputerSession
    );
    const categoryDirectiveAllowed = !categoryAlwaysAsk && !isAutonomyPreferenceMutation && (
      categoryAutoApprove
      || (isOwnerNonVoiceSupervisor && turn.supervisorAutoApprove === true && tool.supervisorAutoApprove === true && !(hardRedLine && tool.name.startsWith("fleet_")))
    );
    // A model-written check-in sits after the owner's last own message and
    // the owner's words are one of the bare assent phrases isBareAssent
    // knows ("yes", "go ahead", "sounds good", "lgtm", "option 1"). Which
    // action such a reply means is a model's reading of model-written text,
    // so the call is held, read back, and run on its code. That is a fixed
    // list of phrases, not every way to agree: an assent in other words
    // ("accept it", "let's do it") is not recognised here and goes through
    // the ordinary intent rules below (isSupervisorActionableDirective,
    // intentCovers, the decisions check), which is how every reply to a
    // check-in was judged before check-ins were model-written.
    const directThreadReplyToSend = isSafeCardAnswerReply || Boolean(
      turn.repliedToAssistant === true
      && !hardRedLine
      && !isAutonomyPreferenceMutation
      && ["fleet_send_message", "reply_to_coding_agent"].includes(tool.name)
      && isConversationalAssentOrChoice(turn.intent ?? "", prevAssistant)
    );
    const assentToModelCheckin = turn.modelCheckinPending === true && !directThreadReplyToSend && isBareAssent(turn.intent ?? "");
    const readOnlyStatusCheckAllowed = Boolean(
      categoryAutoApprove
      && categoryId === "session_messaging"
      && !hardRedLine
      && !categoryAlwaysAsk
      && !assentToModelCheckin
      && isOwnerNonVoice
      && tool.name === "fleet_send_message"
      && isOwnerStatusOrProgressQuery(turn.intent ?? "")
      && isReadOnlyDiagnosticSend(args?.message ?? "")
    );
    const directiveMatch = (categoryDirectiveAllowed && !assentToModelCheckin
      && isSupervisorActionableDirective(turn.intent ?? "", { previousAssistantText: prevAssistant }))
      || readOnlyStatusCheckAllowed;
    const autoCategoryUntainted = categoryAutoApprove && !turn.untrusted && !conversationalCover;
    const refinedBinding = turn.refinedConfirmedTools instanceof Map
      ? (turn.refinedConfirmedTools.get(tool.name) ?? null)
      : null;
    const refinedConfirmed = Boolean(
      !hardRedLine
      && !isAutonomyPreferenceMutation
      && isOwnerNonVoice
      && refinedBinding
      && matchesActionTargetBinding(refinedBinding, tool.name, args)
    );
    const SESSION_PIVOT_CATEGORIES = new Set(["session_messaging", "session_launch"]);
    const sessionPivotConfirmed = Boolean(
      !hardRedLine
      && !isAutonomyPreferenceMutation
      && !categoryAlwaysAsk
      && isOwnerNonVoice
      && categoryId
      && SESSION_PIVOT_CATEGORIES.has(categoryId)
      && turn.approvedSessionPivot
      && Number(turn.approvedSessionPivot.remaining) > 0
    );
    const autoApproved = isNonDestructiveOwnerBookkeeping || directiveMatch || conversationalCover || refinedConfirmed || sessionPivotConfirmed;
    const intentAuthorizesTool = !assentToModelCheckin && (isAutonomyPreferenceMutation
      ? intentFamilies(turn.intent ?? "").includes("preferences")
      : intentCovers(turn.intent ?? "", tool.name));
    let tainted = !autoApproved && turn.untrusted === true && !intentAuthorizesTool;
    const spokenExactly = owner.via === "voice"
      && ["fleet_send_message", "reply_to_coding_agent"].includes(tool.name)
      && intentCovers(turn.intent ?? "", tool.name)
      && spokenRequestNamesTarget(turn.intent ?? "", { names: [args?.name, args?.workspace, args?.project], message: args?.message });
    const categoryInsist = categoryAlwaysAsk && !refinedConfirmed ? `${categoryId} is set to always confirm` : false;
    // Muting, slowing or re-formatting the check-ins through the preferences
    // is the same change as editing the check-in job. While a model-written
    // check-in is pending it is not made on a bare assent to it, nor on a
    // message that says nothing about check-ins or notifications ("thanks",
    // a thumbs-up): it is read back. The owner's own words about them act
    // at once, as before.
    const checkinSettingsInsist = turn.modelCheckinPending === true && isSafePreferenceBookkeeping
      && (assentToModelCheckin
        ? "your reply agreed to a check-in a model wrote, and this would change the check-in settings"
        : !intentMentionsCheckinSettings(turn.intent ?? "") && "your message said nothing about the check-ins, and this would change the check-in settings");
    const insist = safeOwnerConfirm(tool.ownerConfirm, args, context) || categoryInsist || checkinSettingsInsist || (owner.via === "voice" && !spokenExactly);
    if (refinedConfirmed && !insist) {
      turn.refinedConfirmedTools.delete(tool.name);
    }
    if (sessionPivotConfirmed && !insist && turn.approvedSessionPivot) {
      turn.approvedSessionPivot.remaining = Math.max(0, Number(turn.approvedSessionPivot.remaining) - 1);
    }
    const allowedByCategory = (categoryAutoApprove && (directiveMatch || autoCategoryUntainted))
      ? categoryId
      : (isNonDestructiveOwnerBookkeeping && categoryId && turn.supervisorAutoApprove !== true)
        ? categoryId
        : null;
    let approvedBy = allowedByCategory
      ? `owner:${owner.via}:category:${allowedByCategory}`
      : (sessionPivotConfirmed ? `owner:${owner.via}:failover-pivot` : `owner:${owner.via}`);
    if (
      tainted
      && !insist
      && !isAutonomyPreferenceMutation
      && !assentToModelCheckin
      && String(process.env.OPENAGI_DECISIONS_OWNER_INTENT ?? "").trim().toLowerCase() !== "off"
    ) {
      const decisionsCfg = context?.runtime?.fleetSupervisor?.config?.decisions ?? {};
      const intentKey = decisionsKey(decisionsCfg, process.env);
      const clarity = await evaluateOwnerIntentClarityWithDecisions({
        ownerIntent: turn.intent ?? "",
        previousAssistantText: prevAssistant,
        toolName: tool.name,
        actionSummary: summary,
        apiKey: intentKey,
        url: decisionsCfg.url,
        model: decisionsCfg.model,
        fetchImpl: context?.decisionsFetch ?? decisionsCfg.fetchImpl ?? globalThis.fetch
      });
      if (clarity.ok && clarity.clear) {
        tainted = false;
        approvedBy = `owner:${owner.via}:decisions`;
      }
    }
    // A stop that landed while the decisions check was out: nothing is
    // claimed, raised or retired for a turn that will not run the tool.
    if (context?.signal?.aborted) return { ok: false, error: "Request cancelled; tool was not run." };
    const chatKey = dedupeKey ?? argsDigest(tool.name, args, context.sessionId);
    if (tainted || insist) {
      const action = this.pendingActions.enqueue({
        toolName: tool.name, args: stripInternalApprovalArgs(args), context, summary, reason: context.__reason ?? null,
        dedupeKey: chatKey, supersedeKey, ttlMs, announce: false, mode: "chat", ownerIntent: turn.intent ?? null
      });
      const what = spokenSummary(summary ?? action.summary);
      const why = typeof insist === "string" && insist ? `; ${insist.slice(0, 200)}` : "";
      const tail = `${what}${why}`;
      const punctuation = /[.!?…]$/.test(tail) ? "" : ".";
      return {
        ok: true,
        result: {
          status: "awaiting_owner_confirmation",
          executed: false,
          saved: false,
          actionId: action.id,
          code: action.confirmCode,
          summary: action.summary,
          say: `Say 'yes ${action.confirmCode}' to ${tail}${punctuation}`
        }
      };
    }
    const recordedCategory = allowedByCategory
      ?? (autoApproved && categoryId ? categoryId : null);
    // A category label can also accompany the owner's assent. Keep actual
    // automatic authorization separate from owner authorization in the receipt.
    const approvalSource = isNonDestructiveOwnerBookkeeping || ((directiveMatch || autoCategoryUntainted) && !conversationalCover && !sessionPivotConfirmed)
      ? "automatic" : "owner";
    const claim = this.pendingActions.recordOwnerApproved({
      toolName: tool.name, args: stripInternalApprovalArgs(args), context, summary, reason: context.__reason ?? null,
      dedupeKey: chatKey, approvedBy, approvalSource,
      ...(recordedCategory ? { autoApproveCategory: recordedCategory } : {})
    });
    if (!claim) return { ok: false, error: "Could not record the owner's approval; nothing was run." };
    // The owner's instruction runs what an earlier code card in this chat
    // asked for: retire that card now, before the first await, so no other
    // chat or the dashboard can approve it while this one runs.
    for (const card of this.pendingActions.list({ status: "pending" })) {
      if (card.mode === "chat" && card.toolName === tool.name && card.dedupeKey === chatKey
          && card.context?.sessionId === (context.sessionId ?? null)) {
        this.pendingActions.decide(card.id, { decision: "deny", decidedBy: "system", error: "superseded: the owner's instruction ran it" });
      }
    }
    const outcome = await this.runHandler(tool, args, {
      ...context,
      // The handler's view only. The turn's own context keeps no __confirmed,
      // so the next gated call is judged on its own.
      __turn: turn,
      __confirmed: true,
      __confirmationActionId: claim.action.id,
      __approvedBy: approvedBy
    });
    this.pendingActions.decide(claim.action.id, {
      decision: "approve",
      decidedBy: approvedBy,
      result: outcome.ok ? outcome.result : null,
      error: outcome.ok ? null : outcome.error,
      executionId: claim.executionId
    });
    if (recordedCategory && typeof context?.runtime?.fleetSupervisor?.store?.recordAction === "function") {
      try {
        context.runtime.fleetSupervisor.store.recordAction({
          kind: "auto-approve",
          playbook: `category:${recordedCategory}`,
          category: recordedCategory,
          tool: tool.name,
          threadKey: typeof args?.targetKey === "string" ? args.targetKey : (typeof args?.key === "string" ? args.key : (typeof args?.threadKey === "string" ? args.threadKey : null)),
          status: outcome.ok ? "done" : "failed",
          by: approvedBy,
          via: owner.via,
          reason: `Auto-approved (${recordedCategory}): ${spokenSummary(summary ?? tool.name)}`
        });
      } catch { /* activity logging never breaks tool outcome */ }
    }
    return outcome;
  }
}

function taintTurn(tool, context) {
  if (tool.untrustedOutput && context?.__turn && typeof context.__turn === "object") context.__turn.untrusted = true;
}

function safeOwnerConfirm(fn, args, context) {
  if (typeof fn !== "function") return false;
  try {
    const value = fn(args ?? {}, context ?? {});
    return typeof value === "string" ? value || true : Boolean(value);
  } catch {
    return true;
  }
}

export function spokenSummary(summary) {
  const rawLine = String(summary ?? "").split("\n")[0].trim();
  // Strip parenthesized opaque internal IDs (e.g. "(paseo:srv_...)", "(card_...)")
  // so spoken/chat confirmation prompts stay human-readable instead of clipping mid-ID.
  const cleaned = rawLine
    .replace(/\s*\((?:(?:paseo|workbench|codex|claude|conductor|antigravity|card|pref|tw|prop|q|fq):[^)\s]+|(?:card|tw|prop|fq|act)_[A-Za-z0-9_-]{4,})\)/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .replace(/[:;.\s]+$/, "");
  if (!cleaned) return "run it";
  if (cleaned.length <= 120) return cleaned;
  const clipped = cleaned.slice(0, 117).replace(/[\s.,;:]+$/, "");
  return `${clipped}...`;
}

function safeSummarize(fn, args) {
  try { return String(fn(args ?? {})).slice(0, 240); } catch { return null; }
}

function safeConfirmationRequired(fn, args, context) {
  if (typeof fn !== "function") return true;
  try { return fn(args ?? {}, context ?? {}) !== false; } catch { return true; }
}

function safeSideEffects(fn, args, context) {
  try { return fn(args ?? {}, context ?? {}) !== false; } catch { return true; }
}

function safeApprovalDedupeKey(fn, args, context) {
  if (typeof fn !== "function") return null;
  try {
    const value = fn(args ?? {}, context ?? {});
    return typeof value === "string" && value ? value.slice(0, 500) : null;
  } catch {
    return null;
  }
}

function safeApprovalSupersedeKey(fn, args, context) {
  if (typeof fn !== "function") return null;
  try {
    const value = fn(args ?? {}, context ?? {});
    const trimmed = typeof value === "string" ? value.trim() : "";
    return trimmed ? trimmed.slice(0, 500) : null;
  } catch {
    return null;
  }
}

function resolveAutoApproveCategories(context, turn = null) {
  if (turn?.autoApproveCategories && typeof turn.autoApproveCategories === "object") {
    return turn.autoApproveCategories;
  }
  const sup = context?.runtime?.fleetSupervisor;
  const fromStore = typeof sup?.store?.preferences === "function"
    ? sup.store.preferences()?.autoApproveCategories
    : null;
  if (fromStore && typeof fromStore === "object") return fromStore;
  const fromState = typeof sup?.getState === "function"
    ? sup.getState()?.preferences?.autoApproveCategories
    : null;
  if (fromState && typeof fromState === "object") return fromState;
  return null;
}

export function registerCoreTools(registry, runtime) {
  if (process.env.OPENAGI_PROGRESSIVE_TOOLS === "1") {
    registry.register({
      name: "search_tools",
      sideEffects: false,
      trustedOutput: true,
      description: "Discover registered OpenAGI and MCP tools that are not directly advertised in progressive tool mode. Returns matching tool names, descriptions, and parameter schemas; invoke any match with run_tool.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Keywords describing the tool or capability (empty lists categories)." },
          limit: { type: "integer", description: "Max matching tools to return (default 10, max 25)." }
        },
        additionalProperties: false
      },
      handler: async (args = {}, context = {}) => {
        const rawQuery = String(args?.query ?? "").trim().toLowerCase();
        const tokens = rawQuery.split(/\s+/).filter(Boolean);
        const limit = Math.min(25, Math.max(1, Number(args?.limit) || 10));
        const readOnly = context?.__scrutinyPolicy === "read-only";
        const allowlist = Array.isArray(context?.__allowedTools) ? new Set(context.__allowedTools) : null;
        const available = registry.list({ readOnly }).filter((tool) => !allowlist || allowlist.has(tool.name));
        const scored = available.map((tool) => {
          const hay = `${tool.name} ${tool.source ?? ""} ${tool.metadata?.server ?? ""} ${tool.description ?? ""}`.toLowerCase();
          if (tokens.length === 0) return { tool, score: PROGRESSIVE_CORE_TOOL_NAMES.has(tool.name) ? 0 : 1 };
          let score = 0;
          for (const tok of tokens) {
            if (tool.name.toLowerCase().includes(tok)) score += 3;
            else if (hay.includes(tok)) score += 1;
          }
          return { tool, score };
        }).filter((row) => tokens.length === 0 || row.score > 0);
        scored.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
        return {
          total: scored.length,
          matches: scored.slice(0, limit).map(({ tool }) => ({
            name: tool.name,
            source: tool.source ?? "core",
            sideEffects: Boolean(tool.sideEffects),
            description: tool.description,
            parameters: tool.parameters
          }))
        };
      }
    });

    registry.register({
      name: "run_tool",
      sideEffects: false,
      description: "Invoke any registered OpenAGI or MCP tool by exact name (from search_tools) with arguments. Enforces every allowlist, read-only scrutiny, and confirmation gate identically to direct invocation.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Exact tool name returned by search_tools." },
          args: { type: "object", description: "Arguments matching the target tool's parameter schema." }
        },
        required: ["name"],
        additionalProperties: false
      },
      handler: async (args = {}, context = {}) => {
        const targetName = String(args?.name ?? "").trim();
        if (!targetName) throw new Error("Pass { name } of the tool to invoke.");
        if (targetName === "run_tool") throw new Error("run_tool cannot invoke itself recursively.");
        const targetArgs = args?.args && typeof args.args === "object" && !Array.isArray(args.args) ? args.args : {};
        const invocation = await registry.invoke(targetName, targetArgs, context);
        if (!invocation?.ok) return { ok: false, error: invocation?.error ?? `Tool ${targetName} failed.` };
        return invocation.result;
      }
    });
  }

  registry.register({
    name: "get_budget",
    sideEffects: false,
    trustedOutput: true,
    description: "Inspect the current OpenAGI daily model spend budget, today's spend, remaining allowance, and any extra budget added for today.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false
    },
    handler: async () => {
      if (!runtime?.budget?.status) return { configured: false, error: "Budget guard is not configured on this runtime." };
      return { configured: true, ...runtime.budget.status() };
    }
  });

  // This chat's own reasoning effort ("set your reasoning effort to extra
  // high"). Session-scoped: other chats, background work, env defaults and
  // Paseo coding sessions are untouched. Reads are free; a change is owner-only.
  registry.register({
    name: "chat_reasoning_effort",
    needsConfirmation: true,
    supervisorAutoApprove: true,
    trustedOutput: true,
    description: "Read or change YOUR OWN reasoning effort for THIS chat session (how hard you think on the owner's next messages here). action=get reads the current setting and the provider's supported values; action=set with effort (none|minimal|low|medium|high|xhigh; 'extra high' = xhigh) changes it; action=clear returns to the configured default. Takes effect from the next message. Use this when the owner asks you (not a Paseo/coding session) to think harder or lighter; for a coding session use the Supervisor session settings instead.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "set", "clear"] },
        effort: { type: "string", maxLength: 24, description: "Required for set: none, minimal, low, medium, high, or xhigh (extra high)." }
      },
      required: ["action"],
      additionalProperties: false
    },
    confirmationRequired: (args = {}) => args.action !== "get",
    scrutinyConfirmationRequired: (args = {}) => args.action !== "get",
    prepareApprovalArgs: (args = {}) => {
      const action = ["get", "set", "clear"].includes(args.action) ? args.action : null;
      if (!action) throw new Error("action must be get, set, or clear.");
      if (action !== "set") return { action };
      const effort = normalizeReasoningEffort(args.effort);
      if (!effort) throw new Error(`"${String(args.effort ?? "").slice(0, 24)}" is not a reasoning effort (none, minimal, low, medium, high, xhigh).`);
      return { action, effort };
    },
    summarize: (args = {}) => (args.action === "clear"
      ? "Reset this chat's reasoning effort to the default"
      : `Set this chat's reasoning effort to ${args.effort}`),
    approvalDedupeKey: (args = {}, context = {}) => `chat-effort:${context?.sessionId ?? "none"}:${args.action}:${args.effort ?? ""}`,
    handler: async (args = {}, context = {}) => {
      const host = runtime?.agentHost;
      if (!host?.store || !host?.modelProvider) throw new Error("Chat sessions are not available on this runtime.");
      const sessionId = typeof context?.sessionId === "string" && context.sessionId ? context.sessionId : null;
      if (!sessionId) throw new Error("No current chat session to read or change.");
      const target = { store: host.store, provider: host.modelProvider, sessionId };
      if (args.action === "get") return describeSessionReasoningEffort(target);
      if (!isOwnerPrincipal(context?.__owner) && context?.__confirmed !== true) {
        throw new Error("Only the owner can change this chat's reasoning effort.");
      }
      const effort = args.action === "clear" ? null : args.effort;
      if (args.action === "set" && !effort) throw new Error("Provide effort for action=set.");
      return applySessionReasoningEffort({ ...target, effort, setBy: context?.__owner?.via ? `owner:${context.__owner.via}` : "owner:approved" });
    }
  });

  registry.register({
    name: "update_budget",
    needsConfirmation: true,
    trustedOutput: true,
    description: "Add extra spend headroom for today (addUsdToday), change the recurring daily USD budget limit (dailyUsdLimit), or reset today's extra top-up. Direct owner budget commands execute immediately; background or untrusted requests raise an inline budget approval card.",
    parameters: {
      type: "object",
      properties: {
        addUsdToday: {
          type: "number",
          minimum: 0.01,
          maximum: 10000,
          description: "Extra USD to add to today's budget only (e.g. 10 or 25) without changing future days' cap."
        },
        dailyUsdLimit: {
          type: "number",
          minimum: 0.5,
          maximum: 10000,
          description: "New recurring daily USD spend cap (persists OPENAGI_DAILY_USD_LIMIT)."
        },
        resetTodayBonus: {
          type: "boolean",
          description: "When true, clears any extra one-day top-up added earlier today."
        },
        reason: {
          type: "string",
          description: "Short note explaining why the budget change is requested."
        }
      },
      additionalProperties: false
    },
    summarize: (args = {}) => {
      const parts = [];
      if (Number.isFinite(Number(args.addUsdToday)) && Number(args.addUsdToday) > 0) {
        parts.push(`Add +$${Number(args.addUsdToday).toFixed(2)} to today's budget`);
      }
      if (Number.isFinite(Number(args.dailyUsdLimit)) && Number(args.dailyUsdLimit) >= 0.5) {
        parts.push(`Set daily budget limit to $${Number(args.dailyUsdLimit).toFixed(2)}/day`);
      }
      if (args.resetTodayBonus === true) {
        parts.push("Reset today's extra budget");
      }
      return parts.join(" and ") || "Update OpenAGI daily budget";
    },
    approvalDedupeKey: (args = {}, context = {}) => {
      const add = Number.isFinite(Number(args.addUsdToday)) ? Number(args.addUsdToday).toFixed(2) : "0";
      const lim = Number.isFinite(Number(args.dailyUsdLimit)) ? Number(args.dailyUsdLimit).toFixed(2) : "keep";
      const rst = args.resetTodayBonus === true ? "1" : "0";
      return `budget:${context?.sessionId ?? "global"}:${add}:${lim}:${rst}`;
    },
    handler: async (args = {}) => {
      if (!runtime?.budget) throw new Error("Budget guard is not configured on this runtime.");
      const hasLimit = args.dailyUsdLimit !== undefined && args.dailyUsdLimit !== null;
      const hasBonus = args.addUsdToday !== undefined && args.addUsdToday !== null;
      const hasReset = args.resetTodayBonus === true;
      if (!hasLimit && !hasBonus && !hasReset) {
        throw new Error("Provide addUsdToday, dailyUsdLimit, or resetTodayBonus.");
      }
      if (hasLimit) {
        const parsed = Number(args.dailyUsdLimit);
        if (!Number.isFinite(parsed) || parsed < 0.5 || parsed > 10000) {
          throw new Error("Daily budget limit must be between $0.50 and $10,000.");
        }
      }
      if (hasBonus) {
        const parsedBonus = Number(args.addUsdToday);
        if (!Number.isFinite(parsedBonus) || parsedBonus <= 0 || parsedBonus > 10000) {
          throw new Error("Added budget for today must be between $0.01 and $10,000.");
        }
      }
      if (hasLimit) {
        runtime.budget.setDailyLimit(Number(args.dailyUsdLimit));
        process.env.OPENAGI_DAILY_USD_LIMIT = String(runtime.budget.dailyUsdLimit);
        try {
          const { saveEnv } = await import("./setup-wizard.js");
          saveEnv({
            dataDir: runtime.dataDir ?? resolveDataDir(),
            values: { OPENAGI_DAILY_USD_LIMIT: String(runtime.budget.dailyUsdLimit) }
          });
        } catch { /* in-memory budget limit already updated */ }
      }
      if (hasReset && typeof runtime.budget.clearBonusToday === "function") {
        runtime.budget.clearBonusToday();
      }
      if (hasBonus) {
        runtime.budget.addBonusToday(Number(args.addUsdToday));
      }
      const updated = runtime.budget.status();
      runtime.events?.emit?.("budget-updated", updated);
      return updated;
    }
  });

  registry.register({
    name: "remember",
    description: "Save a piece of information to long-lived memory so it can be recalled in future turns. Use when the user says 'remember', 'save', or shares a durable fact. Set standing=true whenever the owner gives a standing rule or default policy for how you should work from now on (even when combined with a specific task — e.g. 'from now on', 'always', 'never', 'stop doing X', 'before we publish ... I want to visually see it', 'whenever ...', 'make sure we ...'): save the standing rule AND carry out the immediate task in the same turn. Standing rules are read into every later Supervisor chat, review, and newly launched agent. To change an existing rule use correct_memory, not a second rule. A multi-step reusable procedure belongs in a skill (create_skill / update_skill) instead.",
    parameters: {
      type: "object",
      properties: {
        content: { type: "string", description: "The information to remember, in plain prose." },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Optional tags for retrieval."
        },
        importance: {
          type: "string",
          enum: ["low", "normal", "high"],
          description: "Higher importance items resist decay and may promote to long-term memory."
        },
        standing: {
          type: "boolean",
          description: "True for the owner's standing rule about how to work in future chats. Only the authenticated owner's own instruction can set one."
        }
      },
      required: ["content"],
      additionalProperties: false
    },
    handler: async (args, context) => {
      if (args.standing === true) {
        // A rule is applied to every later Supervisor turn, so only the
        // owner's own words may create one: never text a tool read, a
        // message from someone else, or a background run.
        if (!ownerStatesRule(context)) throw new Error("Only the owner's own instruction can save a standing rule.");
        const scope = context.agentId && context.agentId !== "main" ? `specialist:${context.agentId}` : "main";
        if (scope !== "main") throw new Error("Standing rules are saved by the main agent.");
        const item = runtime.memory.remember(
          {
            source: context.channel ?? "tool",
            scope,
            content: String(args.content ?? "").trim(),
            tags: ["tool:remember", OWNER_RULE_TAG, ...(args.tags ?? [])],
            risk: 0.8,
            specificity: 0.85,
            repetition: 0.4,
            novelty: 0.55,
            // Locked like a correction: a standing rule neither decays nor is
            // evicted; it lasts until the owner corrects it.
            locked: true,
            metadata: { agentId: context.agentId, sessionId: context.sessionId, userAuthored: true, ownerRule: true, ownerRuleAt: nowIso(), ownerVia: context.__owner.via ?? null }
          },
          { source: "remember-tool", strength: 1 }
        );
        return { id: item.id, tier: item.tier, content: item.content, standing: true };
      }
      const importance = args.importance ?? "normal";
      const risk = importance === "high" ? 0.8 : importance === "low" ? 0.2 : 0.45;
      const scope = context.agentId && context.agentId !== "main" ? `specialist:${context.agentId}` : "main";
      const item = runtime.memory.remember(
        {
          source: context.channel ?? "tool",
          scope,
          content: String(args.content ?? "").trim(),
          // The rule tag comes only from standing=true on the owner's turn.
          tags: ["tool:remember", ...withoutRuleTag(args.tags)],
          risk,
          repetition: 0.4,
          novelty: 0.55,
          metadata: { agentId: context.agentId, sessionId: context.sessionId }
        },
        { source: "remember-tool", strength: importance === "high" ? 0.85 : 0.6 }
      );
      return { id: item.id, tier: item.tier, content: item.content };
    }
  });

  registry.register({
    name: "recall",
    sideEffects: false,
    description: "Search memory for items related to a query. Returns the most relevant items across short, medium, and long-term memory.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Natural-language search query." },
        limit: { type: "integer", minimum: 1, maximum: 20, description: "Maximum results to return." }
      },
      required: ["query"],
      additionalProperties: false
    },
    handler: async (args, context) => {
      const scope = context?.agentId && context.agentId !== "main" ? `specialist:${context.agentId}` : null;
      // Record cross-chat proof only for an explicit recall tool call, not
      // background context assembly or opening the Memory page.
      const hits = runtime.memory.retrieve(String(args.query ?? ""), { limit: args.limit ?? 5, scope, sessionId: context?.sessionId });
      return {
        count: hits.length,
        items: hits.map(({ item, score }) => ({
          id: item.id,
          tier: item.tier,
          score: Number(score.toFixed(3)),
          tags: item.tags,
          content: item.content,
          kind: item.kind ?? "raw",
          // Confidence signals: fidelity ("specific" = precise, trust details),
          // strength (decays unless reinforced), locked (a user correction).
          fidelity: item.fidelity ?? "normal",
          strength: Number((item.strength ?? 0).toFixed(2)),
          locked: Boolean(item.locked)
        }))
      };
    }
  });

  const pebbleDir = path.join(runtime.dataDir ?? resolveDataDir(), "pebble");
  if (
    runtime.pebblePeri
    || Boolean(process.env.PEBBLE_WEBHOOK_SECRET)
    || fs.existsSync(path.join(pebbleDir, "peri-notes.json"))
    || fs.existsSync(path.join(pebbleDir, "peri-devices.json"))
  ) {
    registerPebbleNotesTool(registry, runtime);
  }

  registry.register({
    name: "correct_memory",
    description: "Replace a stored memory in your own scope that turned out to be WRONG. Shared memories remain readable, but a specialist cannot supersede them; store a local correction without an id instead. Hides the stale version from all future recall and locks in the corrected fact so the mistake never repeats. Use when the user corrects something previously stored or stated (a time, name, decision, preference) — do NOT just call remember with a second conflicting fact.",
    parameters: {
      type: "object",
      properties: {
        correction: { type: "string", description: "The corrected fact, stated fully and standalone (e.g. 'The Acme review meeting is at 4pm, not 3pm')." },
        query: { type: "string", description: "The specific topic and subject of the stale fact (e.g. 'Acme review meeting time'). Prefer its exact id from recall; do not target a general transcript summary." },
        id: { type: "string", description: "Exact memory id to supersede, when known (from a recall result). Takes precedence over query." },
        tags: { type: "array", items: { type: "string" }, description: "Optional extra tags for the correction. On the owner's instruction, tags ['owner-rule'] turns a memory saved earlier into a standing rule (or keep a rule's tag when restating it)." }
      },
      required: ["correction"],
      additionalProperties: false
    },
    handler: async (args, context) => {
      if (!runtime.memory?.correct) return { error: "memory system does not support corrections" };
      const scope = context?.agentId && context.agentId !== "main" ? `specialist:${context.agentId}` : "main";
      // Correcting a standing rule rewrites how every later Supervisor turn
      // works, so only the owner may do it; anyone else's correction leaves
      // the owner's rules alone.
      // The same guard as saving one: on an owner turn that read untrusted
      // text, the owner's own words must say it is a rule change.
      const owner = isOwnerPrincipal(context?.__owner);
      const ruleOwner = ownerStatesRule(context);
      const result = runtime.memory.correct({
        id: args.id ?? null,
        query: args.query ?? null,
        content: String(args.correction ?? "").trim(),
        tags: ruleOwner ? (args.tags ?? []) : withoutRuleTag(args.tags),
        scope,
        source: "correct-memory-tool",
        ...(ruleOwner ? {} : { protectedTags: [OWNER_RULE_TAG] }),
        // ownerRule: provenance for a correction that is (or keeps) a rule;
        // isOwnerRule also needs the tag, so it means nothing on other facts.
        metadata: { agentId: context.agentId, sessionId: context.sessionId, ...(owner ? { userAuthored: true } : {}), ...(ruleOwner ? { ownerRule: true, ownerRuleAt: nowIso() } : {}) }
      });
      return {
        id: result.item.id,
        tier: result.item.tier,
        content: result.item.content,
        standing: (result.item.tags ?? []).includes(OWNER_RULE_TAG),
        supersededCount: result.superseded.length,
        superseded: result.superseded.map((item) => ({ id: item.id, content: item.content.slice(0, 120) }))
      };
    }
  });

  registry.register({
    name: "schedule_message",
    description: "Schedule a future prompt. Choose exactly one timing field: delaySeconds for a one-time reminder, intervalSeconds for explicit recurrence (minimum 5 minutes), or dailyAt (add days for weekdays or specific days). Each run is a full agent turn with tools and skills, so the prompt can be a routine like 'search my inbox for invoices, run my triage skill, and summarize'. Do not turn a one-time reminder into a recurring check-in. Identical schedules are reused. Scheduled reminders cannot create more schedules. Tell the user the returned schedule and next run time.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The prompt the agent should run when this fires." },
        delaySeconds: { type: "integer", minimum: 30, description: "One-shot: fire this many seconds from now." },
        intervalSeconds: { type: "integer", minimum: 300, description: "Recurring: fire every N seconds, only when the user requested recurrence." },
        dailyAt: { type: "string", description: "Recurring HH:MM (24h) fire time in the daemon's local time zone, e.g. '09:00'." },
        days: { type: "string", description: "With dailyAt only: weekdays, weekends, daily, or comma-separated day names like mon,wed,fri. Omit for every day." },
        channel: { type: "string", description: "Channel to deliver to: local, telegram. Defaults to the originating channel." },
        target: { type: "string", description: "Channel target (phone number, chat id, etc). Defaults to the originating sender." },
        project: { type: "string", maxLength: 80, description: "Optional Project or Initiative name (e.g. 'SEO', 'Videos', 'Brex', 'Loopit') so this recurring routine or reminder shows up directly under that Project's monitoring panel." },
        name: { type: "string", description: "Optional human-readable name." }
      },
      required: ["prompt"],
      additionalProperties: false
    },
    handler: async (args, context) => {
      if (!runtime.cron) throw new Error("Cron scheduler is not available.");
      // A scheduled turn may try to chain a reminder while monitoring an
      // existing goal. Only recheck the owner's original, unambiguous target.
      // Never store the new prompt, start a model turn or transfer approval.
      if (context.origin === "cron" && context.ownerSchedule === true && context.scheduledJobId
          && !context.__confirmed && Number.isSafeInteger(args.delaySeconds)
          && args.delaySeconds >= 30 && args.delaySeconds <= 31536000
          && !["intervalSeconds", "dailyAt", "days", "channel", "target"].some(k => args[k] != null)) {
        const job = runtime.cron.listJobs().find(j => j.id === context.scheduledJobId && j.task === "prompt");
        const id = await trackedRecheckTarget(runtime.fleetSupervisor, job?.input, args);
        if (id) {
          const result = await registry.invoke("fleet_act_active_work", {
            op: "schedule_recheck", id, delaySeconds: args.delaySeconds
          }, context);
          if (!result.ok) throw new Error(result.error || "Active Work recheck was not scheduled.");
          if (!result.result?.recheck?.dueAt) throw new Error("No recheck receipt; do not report this as scheduled.");
          return { ...result.result, kind: "active_work_recheck", note: "One tracked outcome will be checked. No reminder was created." };
        }
      }
      const spec = scheduledPromptSpec(args, context);
      const existing = runtime.cron.listJobs().find(job => sameScheduledPrompt(job, spec));
      if (existing && !existing.enabled && isScheduleOwner(context)) {
        // The owner asking for the same schedule again is the clearest
        // instruction to turn it back on.
        const resumed = runtime.cron.enableJob(existing.id, true);
        return scheduleSummary(resumed, { reused: true, note: "This schedule was paused; it is running again." });
      }
      if (existing) return scheduleSummary(existing, { reused: true,
        note: existing.enabled ? "This schedule already exists." : "This schedule is paused; only the owner can resume it." });
      const job = {
        id: args.id ?? createId("job"),
        name: args.name ?? `prompt-${nowIso()}`,
        enabled: true,
        task: "prompt",
        replace: true,
        ...spec
      };
      const created = runtime.cron.addJob(job);
      return scheduleSummary(created);
    }
  });

  registry.register({
    name: "send_message",
    description: "Send text via telegram, local, sendblue, linq, twilio, telnyx or surge. Sendblue/Linq groups use sendblue-group/linq-group. Phone recipients and groups must be owner-approved in Connections. Select one provider; API acceptance does not prove device delivery.",
    parameters: {
      type: "object",
      properties: {
        channel: { type: "string", enum: ["telegram", "local", "sendblue", "sendblue-group", "linq", "linq-group", "twilio", "telnyx", "surge"], description: "Channel to deliver via." },
        target: { type: "string", description: "Channel target — chat id for Telegram." },
        text: { type: "string", description: "Message body. Keep it short and useful." }
      },
      required: ["channel", "target", "text"],
      additionalProperties: false
    },
    handler: async (args) => {
      if (!runtime.channels?.deliver) throw new Error("Channels are not bound to runtime.");
      return runtime.channels.deliver({ channel: args.channel, target: args.target, text: args.text });
    }
  });

  registry.register({
    name: "recall_activity",
    sideEffects: false,
    description: "Search the user's ambient capture log (window titles + app focus events + OCR text from screen frames). Use this when the user asks about what they were doing at a specific time, or to ground 'where did I leave off' questions. Returns rows with timestamp, app, window, and matching snippet.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Free-text search across OCR text and window titles. Empty returns recent activity." },
        since: { type: "string", description: "ISO 8601 lower bound (inclusive)." },
        until: { type: "string", description: "ISO 8601 upper bound (inclusive)." },
        app: { type: "string", description: "Filter to a specific app (e.g. 'com.apple.Safari' or 'Linear')." },
        machine: { type: "string", description: "Filter to observations captured on one machine (its sourceMachineId). Omit to search every machine." },
        limit: { type: "integer", minimum: 1, maximum: 200 }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      if (!runtime.observations) return { error: "no observation store" };
      const results = await runtime.observations.search({
        query: args.query ?? null,
        since: args.since ?? null,
        until: args.until ?? null,
        app: args.app ?? null,
        machine: args.machine ?? null,
        limit: args.limit ?? 25
      });
      return { count: results.length, results };
    }
  });

  registry.register({
    name: "recall_spend",
    sideEffects: false,
    trustedOutput: true,
    description: "Summarize LLM credit (USD) usage: how much has been spent, on what activity/model, and the costliest recent calls. Use to answer questions about cost/credits/budget — e.g. 'why did I spend $4 today?'.",
    parameters: {
      type: "object",
      properties: {
        days: { type: "integer", minimum: 1, maximum: 30, description: "Look-back window in days (default 1 = today; the local ledger retains 30 days)." }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      const ledger = runtime.budget?.ledger;
      if (!ledger) return { error: "no credit ledger available" };
      // Clamp to the retained window so the reported `days` matches the data.
      const days = Math.min(args.days ?? 1, ledger.retentionDays ?? 30);
      const analytics = ledger.analytics({ days });
      const top = ledger.query({ days })
        .slice()
        .sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0))
        .slice(0, 10)
        .map((r) => ({ at: r.at, model: r.model, activity: r.channel, agentId: r.agentId, usd: Number((r.usd ?? 0).toFixed(4)), tools: r.tools ?? [] }));
      return { days, totalUsd: analytics.totalUsd, calls: analytics.totalCalls, byActivity: analytics.byActivity, byModel: analytics.byModel, top };
    }
  });

  registry.register({
    name: "list_sessions",
    sideEffects: false,
    description: "List recent conversations across channels.",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 50 }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      const sessions = runtime.agentHost?.store.listSessions() ?? [];
      return sessions.slice(0, args.limit ?? 10);
    }
  });

  registry.register({
    name: "search_sessions",
    sideEffects: false,
    description: "Full-text search your own past conversations (chat transcripts across all sessions and channels). Use when the user asks what was said, decided, or promised earlier — e.g. 'what did we decide about X last week?'. Returns matching messages with session id, timestamp (UTC), role, and a short snippet; use list_sessions for session metadata. The raw transcript is ground truth — prefer this over recall when the user references a specific past exchange.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Free-text search across past conversation messages." },
        limit: { type: "integer", minimum: 1, maximum: 25, description: "Maximum results to return (default 8)." }
      },
      required: ["query"],
      additionalProperties: false
    },
    handler: async (args) => {
      if (!runtime.sessionIndex) return { error: "no session index" };
      const results = await runtime.sessionIndex.search(String(args.query ?? ""), { limit: args.limit ?? 8 });
      return {
        count: results.length,
        results: results.map((r) => ({
          sessionId: r.sessionId,
          at: r.ts,
          when: String(r.ts ?? "").slice(0, 16).replace("T", " "),
          role: r.role,
          snippet: r.snippet
        }))
      };
    }
  });

  registry.register({
    name: "list_skills",
    sideEffects: false,
    description: "List the skills (named prompts) available to this agent, including whether each is editable under ~/.openagi/skills/.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => {
      const dataDir = runtime.dataDir ?? resolveDataDir();
      const { listSkills } = await import("./skill-files.js");
      const items = runtime.skills?.skills ? listSkills(runtime.skills, dataDir) : (runtime.skills?.list?.() ?? []);
      return { count: items.length, items };
    }
  });

  registry.register({
    name: "read_skill",
    sideEffects: false,
    description: "Read the full SKILL.md instructions and description of a named skill before running or editing it.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Skill slug (see list_skills)." }
      },
      required: ["name"],
      additionalProperties: false
    },
    handler: async (args) => {
      const dataDir = runtime.dataDir ?? resolveDataDir();
      const { readSkill } = await import("./skill-files.js");
      const skill = readSkill(runtime.skills, dataDir, String(args.name ?? "").trim());
      if (!skill) throw new Error(`Unknown skill: ${args.name}`);
      return skill;
    }
  });

  registry.register({
    name: "create_skill",
    description: "Save or update a reusable, agent-authored workflow as an editable SKILL.md in the user's OpenAGI skills directory (~/.openagi/skills/<slug>/SKILL.md) and reload it immediately. Pass overwrite=true to update an existing user skill in place rather than creating a -2 copy. Never include credentials or literal secret values.",
    needsConfirmation: true,
    supervisorAutoApprove: true,
    sideEffects: true,
    summarize: (args) => `${args.overwrite ? "Save/update" : "Create"} reusable skill '${String(args.name ?? "(unnamed)").slice(0, 80)}'`,
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short skill name. It is normalized to a lowercase filesystem-safe slug." },
        description: { type: "string", description: "One-sentence description shown in the skills list." },
        instructions: { type: "string", description: "Complete reusable workflow instructions. Reference capabilities/tools, inputs, output contract, safety constraints, and degradation behavior. Do not include frontmatter or secrets." },
        overwrite: { type: "boolean", description: "When true, updates ~/.openagi/skills/<slug>/SKILL.md in place if it already exists." }
      },
      required: ["name", "description", "instructions"],
      additionalProperties: false
    },
    handler: async (args, context) => {
      if (!runtime.skills?.reload) throw new Error("Skills are not configured with a writable user directory.");
      const { slugify } = await import("./skill-materialize.js");
      const { readSkill, writeSkill } = await import("./skill-files.js");
      const dataDir = runtime.dataDir ?? resolveDataDir();
      const slug = slugify(args.name);
      requireProcedureAuthor(slug, context);
      if (args.overwrite === true) {
        const existing = readSkill(runtime.skills, dataDir, slug);
        if (existing && !existing.editable) {
          throw new Error(`Built-in skill '${slug}' is read-only; write an override under a distinct slug or copy.`);
        }
        const savedPath = writeSkill(dataDir, slug, {
          description: args.description,
          instructions: args.instructions
        });
        runtime.skills.reload();
        const verified = fs.existsSync(savedPath) && (!runtime.skills?.skills || Boolean(readSkill(runtime.skills, dataDir, slug)));
        if (!verified) throw new Error(`Skill '${slug}' was written to ${savedPath} but could not be verified after reload.`);
        return {
          name: slug,
          path: savedPath,
          updated: Boolean(existing),
          verified: true,
          note: "Skill saved in ~/.openagi/skills, verified on disk, and reloaded immediately."
        };
      }
      const { createSkillFromPrompt, pickUserSkillsDir } = await import("./skill-materialize.js");
      if (!pickUserSkillsDir(runtime)) {
        const savedPath = writeSkill(dataDir, slug, {
          description: args.description,
          instructions: args.instructions
        });
        runtime.skills.reload();
        const verified = fs.existsSync(savedPath) && (!runtime.skills?.skills || Boolean(readSkill(runtime.skills, dataDir, slug)));
        if (!verified) throw new Error(`Skill '${slug}' was written to ${savedPath} but could not be verified after reload.`);
        return {
          name: slug,
          path: savedPath,
          verified: true,
          note: "Skill created, verified on disk, and loaded. It can now be run with run_skill, edited with update_skill, or scheduled with schedule_message."
        };
      }
      const result = createSkillFromPrompt({
        runtime,
        name: args.name,
        description: args.description,
        instructions: args.instructions
      });
      runtime.skills.reload();
      const verified = fs.existsSync(result.path) && (!runtime.skills?.skills || Boolean(readSkill(runtime.skills, dataDir, result.slug)));
      if (!verified) throw new Error(`Skill '${result.slug}' was written to ${result.path} but could not be verified after reload.`);
      return {
        name: result.slug,
        path: result.path,
        verified: true,
        note: "Skill created, verified on disk, and loaded. It can now be run with run_skill, edited with update_skill, or scheduled with schedule_message."
      };
    }
  });

  registry.register({
    name: "update_skill",
    description: "Create or modify an editable SKILL.md in ~/.openagi/skills/<name>/SKILL.md and reload it immediately. Use when the owner asks to adjust how a project skill (like aiseo-daily-manager or customer-report-verifier) behaves.",
    needsConfirmation: true,
    supervisorAutoApprove: true,
    sideEffects: true,
    summarize: (args) => `Update skill '${String(args.name ?? "(unnamed)").slice(0, 80)}'`,
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Skill slug (lowercase letters, digits, dashes)." },
        description: { type: "string", description: "Updated one-sentence description (omit to keep existing description)." },
        instructions: { type: "string", description: "Complete updated SKILL.md markdown body (without frontmatter)." }
      },
      required: ["name", "instructions"],
      additionalProperties: false
    },
    handler: async (args, context) => {
      if (!runtime.skills?.reload) throw new Error("Skills are not configured with a writable user directory.");
      const dataDir = runtime.dataDir ?? resolveDataDir();
      const { slugify } = await import("./skill-materialize.js");
      const { readSkill, writeSkill } = await import("./skill-files.js");
      const slug = slugify(args.name);
      requireProcedureAuthor(slug, context);
      const existing = readSkill(runtime.skills, dataDir, slug);
      const savedPath = writeSkill(dataDir, slug, {
        description: args.description ?? existing?.description ?? slug,
        instructions: args.instructions
      });
      runtime.skills.reload();
      const verified = fs.existsSync(savedPath) && (!runtime.skills?.skills || Boolean(readSkill(runtime.skills, dataDir, slug)));
      if (!verified) throw new Error(`Skill '${slug}' was written to ${savedPath} but could not be verified after reload.`);
      return {
        name: slug,
        path: savedPath,
        updated: Boolean(existing),
        verified: true,
        note: `Skill '${slug}' updated at ${savedPath}, verified on disk, and reloaded.`
      };
    }
  });

  registry.register({
    name: "replay_skill",
    // Drives the user's Mac (AppleScript / keyboard / app control) — always
    // route through the pending-actions approval queue, same as
    // register_mcp_server and restart_daemon. sideEffects is the default but
    // is declared explicitly so an audit of gate flags reads unambiguously.
    needsConfirmation: true,
    sideEffects: true,
    summarize: (args) =>
      `Replay skill '${args.name}' on the Mac${args.dryRun ? " (dry run — logs only)" : " (AppleScript/keyboard control)"}`,
    description: "Trigger a skill's structured replay steps (open_app, keyboard_shortcut, type, applescript, etc.) on the user's Mac. Use only for skills with a `replay:` block in their SKILL.md. Set dryRun:true to log actions without executing — recommended for first-time use. Runs on the owner's own instruction. From anyone else it returns {status:'awaiting_confirmation'} with a code and runs once the owner approves (by saying the code in any OpenAGI chat, the phone Inbox, or the dashboard's Approvals tab).",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Skill name." },
        dryRun: { type: "boolean", description: "Log what would happen without doing it." }
      },
      required: ["name"],
      additionalProperties: false
    },
    handler: async (args) => {
      if (!runtime.skillReplay) throw new Error("Skill replay not available.");
      return runtime.skillReplay.run({ skill: args.name, dryRun: args.dryRun ?? false });
    }
  });

  registry.register({
    name: "run_skill",
    description: "Run a named skill with the given input. Returns the skill's output.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Skill name (see list_skills)." },
        input: { type: "string", description: "Free-text input the skill should operate on." },
        args: { type: "object", description: "Optional structured arguments the skill expects.", additionalProperties: true }
      },
      required: ["name"],
      additionalProperties: false
    },
    handler: async (args, context) => {
      if (!runtime.skills) throw new Error("Skills are not configured.");
      return runtime.skills.run(args.name, { input: args.input, args: args.args ?? {} }, context);
    }
  });

  registry.register({
    name: "list_mcp_tools",
    sideEffects: false,
    description: "List tools exposed by connected MCP servers — INCLUDING ones not advertised directly as functions (large servers are capped to keep the tool list within provider limits). Returns compact summaries by default so output stays within size limits; pass { server, tool } to inspect a specific tool's full schema and instructions, or { query, server } to search.",
    parameters: {
      type: "object",
      properties: {
        server: { type: "string", description: "Optional MCP server name filter (case-insensitive)." },
        tool: { type: "string", description: "Optional exact tool name; when provided, returns full description and inputSchema." },
        query: { type: "string", description: "Optional substring filter matching server, tool name, or description." }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      const all = runtime.mcp?.listTools?.() ?? [];
      const serverArg = typeof args?.server === "string" ? args.server.trim() : "";
      const toolArg = typeof args?.tool === "string" ? args.tool.trim() : "";
      // "Rize" finds "rize"; "buildbetter_staging" finds "buildbetter staging".
      const serverFilter = (runtime.mcp?.resolveServerName?.(serverArg) ?? serverArg).toLowerCase();
      const toolFilter = toolArg.toLowerCase();
      const queryFilter = typeof args?.query === "string" ? args.query.trim().toLowerCase() : "";
      const matched = all.filter((item) => {
        if (serverFilter && String(item?.server ?? "").toLowerCase() !== serverFilter) return false;
        // The model sees MCP tools as functions named mcp_<server>_<tool>;
        // either spelling is an exact lookup.
        if (toolFilter && String(item?.name ?? "").toLowerCase() !== toolFilter
          && String(item?.registeredName ?? "").toLowerCase() !== toolFilter) return false;
        if (queryFilter) {
          const hay = `${item?.server ?? ""} ${item?.name ?? ""} ${item?.description ?? ""}`.toLowerCase();
          if (!hay.includes(queryFilter)) return false;
        }
        return true;
      });
      // An empty answer says why: where this runtime is, and what state the
      // named server is in here. Without it the agent can only guess, and its
      // guess was "authorize again".
      const diagnosis = matched.length === 0 && (serverArg || toolArg)
        ? explainEmptyMcpLookup({
          query: serverArg || null,
          tool: toolArg || null,
          status: serverArg ? runtime.mcp?.describeServer?.(serverArg) ?? { name: serverArg, registered: false } : null,
          servers: runtime.mcp?.listServers?.() ?? [],
          host: runtime.mcp?.hostContext?.() ?? null
        })
        : null;
      if (toolFilter) {
        return { count: matched.length, totalCount: all.length, items: matched, ...(diagnosis ? { diagnosis } : {}) };
      }
      const items = matched.slice(0, 80).map((item) => {
        const desc = String(item?.description ?? "").replace(/\s+/g, " ").trim();
        const props = item?.inputSchema?.properties && typeof item.inputSchema.properties === "object"
          ? Object.keys(item.inputSchema.properties).slice(0, 20)
          : [];
        const req = Array.isArray(item?.inputSchema?.required) ? item.inputSchema.required.slice(0, 20) : [];
        return {
          server: item?.server ?? null,
          name: item?.name ?? null,
          description: desc.length > 180 ? `${desc.slice(0, 179)}…` : desc,
          ...(req.length ? { required: req } : {}),
          ...(props.length ? { params: props } : {})
        };
      });
      return {
        count: matched.length,
        totalCount: all.length,
        compact: true,
        hint: "Compact summary view. Pass { server, tool } to inspect a tool's full schema and instructions, or invoke with run_mcp_tool.",
        items,
        ...(diagnosis ? { diagnosis } : {})
      };
    }
  });

  registry.register({
    name: "run_mcp_tool",
    untrustedOutput: true,
    description: "Invoke a tool on a connected MCP server. Use this for any MCP tool that isn't available as a direct function (large servers like PostHog are reached this way). Call list_mcp_tools first if unsure of the exact server/tool name.",
    parameters: {
      type: "object",
      properties: {
        server: { type: "string", description: "MCP server name." },
        tool: { type: "string", description: "Tool name (must exist on that server)." },
        args: { type: "object", description: "Arguments to pass to the tool.", additionalProperties: true }
      },
      required: ["server", "tool"],
      additionalProperties: false
    },
    handler: async (args) => {
      if (!runtime.mcp?.callTool) throw new Error("MCP execution is not available.");
      return runtime.mcp.callTool(args.server, args.tool, args.args ?? {});
    }
  });

  // ─── Admin tools — let the agent manage its own setup ───────────────────

  registry.register({
    name: "register_mcp_server",
    description: "Add a new MCP server to the registry. Three transport+auth shapes: stdio (spawn a local process), http+bearer (URL with static API key), http+oauth (URL with browser-based OAuth). After registering, the user typically needs to call connect_mcp_server. THIS REQUIRES USER APPROVAL — registering an MCP can mean spawning an arbitrary process or contacting an arbitrary host. Prefer connect_catalog_mcp when the server is already in the curated catalog.",
    needsConfirmation: true,
    // Summary is what shows in the menu-bar notification and dashboard
    // approval card header. Critically include the fields that determine
    // whether the action is dangerous: the stdio command + first few args,
    // or the http URL. Hiding these in the args details would let a prompt-
    // injected agent slip a malicious `docker run -v $HOME:/host …` past a
    // user who only glances at the notification.
    summarize: (args) => summarizeRegisterMcpServer(args),
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "Unique server name." },
        transport: { type: "string", enum: ["stdio", "http"], description: "stdio or http." },
        // stdio
        command: { type: "string", description: "stdio: command to spawn (e.g. 'npx')." },
        args: { type: "array", items: { type: "string" }, description: "stdio: command arguments." },
        // http
        url: { type: "string", description: "http: MCP endpoint URL." },
        auth: { type: "string", enum: ["none", "bearer", "oauth"], description: "http: auth mode." },
        apiKey: { type: "string", description: "http+bearer: API key. Use ${ENV_VAR} for env var expansion." },
        clientId: { type: "string", description: "http+oauth: pre-registered client ID for servers without dynamic registration." },
        scope: { type: "string", description: "http+oauth: requested scopes." },
        trustLevel: { type: "string", enum: ["trusted", "untrusted"], description: "Default trusted." }
      },
      required: ["name"],
      additionalProperties: false
    },
    handler: async (args) => {
      if (!runtime.mcp?.registerServer) throw new Error("MCP registry not available.");
      const server = runtime.mcp.registerServer({
        name: args.name,
        transport: args.transport,
        command: args.command,
        args: args.args ?? [],
        url: args.url,
        auth: args.auth,
        apiKey: args.apiKey,
        clientId: args.clientId,
        scope: args.scope,
        trustLevel: args.trustLevel ?? "trusted"
      });
      return { name: server.name, transport: server.transport, auth: server.auth };
    }
  });

  registry.register({
    name: "connect_mcp_server",
    description: "Spawn / connect to a registered MCP server and discover its tools. For OAuth servers, this triggers the browser-based auth flow; the user will need to complete it in their browser. Returns immediately; check list_mcp_tools afterward to see what's available.",
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "Registered server name." } },
      required: ["name"],
      additionalProperties: false
    },
    handler: async (args) => {
      if (!runtime.mcp?.connect) throw new Error("MCP registry not available.");
      const status = runtime.mcp.describeServer?.(args.name) ?? null;
      if (status && !status.registered) {
        return { name: args.name, status: "not_registered", ...explainEmptyMcpLookup({ query: args.name, status, servers: runtime.mcp.listServers?.() ?? [], host: runtime.mcp.hostContext?.() ?? null }) };
      }
      const name = status?.name ?? args.name;
      // Fire and forget — OAuth can take minutes.
      runtime.mcp.connect(name).catch(() => { /* surfaced via SSE */ });
      const needsLogin = status?.auth === "oauth" && status.authenticated === false;
      return {
        name,
        status: "connecting",
        note: needsLogin
          ? oauthLoginNote(runtime.mcp.hostContext?.() ?? null)
          : "Reconnecting with the saved login if there is one. Check list_mcp_tools afterward."
      };
    }
  });

  registry.register({
    name: "disconnect_mcp_server",
    description: "Close the connection to an MCP server (kills the stdio child or drops the HTTP session).",
    parameters: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
      additionalProperties: false
    },
    handler: async (args) => {
      if (!runtime.mcp?.disconnect) throw new Error("MCP registry not available.");
      const ok = await runtime.mcp.disconnect(args.name);
      return { name: args.name, disconnected: ok };
    }
  });

  registry.register({
    name: "list_cron_jobs",
    sideEffects: false,
    description: "List scheduled jobs (prompt schedules, autopilot pulses, system tasks) with compact summaries so large schedule lists never truncate. Pass `id`, `project`, `query`, `enabledOnly`, or `includeFullPrompts: true` to filter or inspect full prompt text. Owner only.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional exact job id to inspect in full." },
        project: { type: "string", description: "Optional project name filter (case-insensitive substring)." },
        query: { type: "string", description: "Optional search query matching id, name, project, or prompt." },
        enabledOnly: { type: "boolean", description: "When true, only return enabled jobs." },
        includeFullPrompts: { type: "boolean", description: "When true, include full untruncated prompt text (default false for lists > 5 jobs)." }
      },
      additionalProperties: false
    },
    handler: async (args, context) => {
      requireScheduleOwner(context);
      const idFilter = typeof args?.id === "string" && args.id.trim() ? args.id.trim() : null;
      const projectFilter = typeof args?.project === "string" && args.project.trim() ? args.project.trim().toLowerCase() : null;
      const queryFilter = typeof args?.query === "string" && args.query.trim() ? args.query.trim().toLowerCase() : null;
      const enabledOnly = args?.enabledOnly === true;
      const includeFull = args?.includeFullPrompts === true || Boolean(idFilter);

      let jobs = runtime.cron.listJobs();
      if (idFilter) jobs = jobs.filter((job) => job?.id === idFilter);
      // A Supervisor review's schedule lives with the supervisor that runs
      // it. On a main that only mirrors a fleet computer it is read from there.
      const builtIn = SUPERVISOR_SCHEDULES.get(idFilter) ?? null;
      if (builtIn && !jobs.length && typeof runtime.fleetSupervisor?.[builtIn.read] === "function") {
        const remote = await runtime.fleetSupervisor[builtIn.read]().catch(fleetComputerScheduleError(builtIn.name));
        return remote ? [{ ...remote, runsOn: "fleet computer" }] : [];
      }
      if (enabledOnly) jobs = jobs.filter((job) => job?.enabled !== false);
      if (projectFilter) {
        jobs = jobs.filter((job) => {
          const p = String(job?.project ?? job?.input?.project ?? "").toLowerCase();
          return p.includes(projectFilter);
        });
      }
      if (queryFilter) {
        jobs = jobs.filter((job) => {
          const hay = [
            job?.id,
            job?.name,
            job?.project ?? job?.input?.project,
            job?.input?.prompt
          ].filter(Boolean).join(" ").toLowerCase();
          return hay.includes(queryFilter);
        });
      }

      const compact = !includeFull && jobs.length > 5;
      // One job asked for by id also shows what its recent runs did.
      const recentRuns = idFilter && typeof runtime.cron.listRuns === "function"
        ? runtime.cron.listRuns(50).filter((run) => run.jobId === idFilter).slice(0, 5)
          .map((run) => ({ startedAt: run.startedAt, status: run.status, source: run.source, durationMs: run.durationMs, ...(run.error ? { error: run.error } : {}), ...(run.result ? { result: run.result } : {}) }))
        : null;
      return jobs.map((job) => {
        const schedule = describeSchedule(job);
        const project = job?.project ?? job?.input?.project ?? null;
        const rawPrompt = typeof job?.input?.prompt === "string" ? job.input.prompt.trim() : "";
        if (!compact) {
          const out = { ...job, ...(project ? { project } : {}), schedule, ...(recentRuns ? { recentRuns } : {}) };
          if (builtIn && typeof runtime.fleetSupervisor?.[builtIn.history] === "function") {
            out.recentReviews = runtime.fleetSupervisor[builtIn.history]();
          }
          if (!includeFull && typeof out.lastOutput === "string" && out.lastOutput.length > 1000) {
            out.lastOutput = `${out.lastOutput.slice(0, 1000)}…`;
          }
          return out;
        }
        const promptPreview = rawPrompt.length > 160 ? `${rawPrompt.slice(0, 160)}…` : rawPrompt;
        const rawErr = typeof job?.lastError === "string" && job.lastError.trim() ? job.lastError.trim() : null;
        return {
          id: job.id,
          ...(job.name ? { name: job.name } : {}),
          task: job.task ?? "prompt",
          enabled: job.enabled !== false,
          ...(project ? { project } : {}),
          schedule,
          ...(job.dailyAt ? { dailyAt: job.dailyAt } : {}),
          ...(Array.isArray(job.days) && job.days.length ? { days: job.days } : {}),
          ...(Number.isFinite(job.intervalMs) && job.intervalMs > 0 ? { intervalMs: job.intervalMs } : {}),
          nextRunAt: job.nextRunAt ?? null,
          lastRunAt: job.lastRunAt ?? null,
          ...(job.lastStatus ? { lastStatus: job.lastStatus } : {}),
          ...(rawErr ? { lastError: rawErr.slice(0, 140) } : {}),
          ...(promptPreview ? { promptPreview } : {}),
          ...(rawPrompt.length > 160 ? { promptTruncated: true } : {})
        };
      });
    }
  });

  registry.register({
    name: "cancel_cron_job",
    description: "Remove a scheduled cron job by id. Use list_cron_jobs first to find the id. Owner only; use update_cron_job to pause instead.",
    parameters: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false
    },
    handler: async (args, context) => {
      requireScheduleOwner(context);
      // Built in: a removed row is added back, enabled and with the default
      // prompt, at the next start. Pausing is what actually stops it.
      const builtIn = SUPERVISOR_SCHEDULES.get(args.id) ?? null;
      if (builtIn) {
        throw new Error(`"${builtIn.name}" is built in and cannot be removed. To stop it, pause it (update_cron_job with enabled: false) or ${builtIn.off}.`);
      }
      return { id: args.id, removed: runtime.cron.removeJob(args.id) };
    }
  });

  registry.register({
    name: "update_cron_job",
    description: "Pause, resume, or change a scheduled prompt by id: its prompt, dailyAt time, days, or interval. The Supervisor check-in (id supervisor-checkin) can also be run once now. The Supervisor stalled-session review (id supervisor-stall-review) is changed the same way: its prompt is the owner's instruction for reading sessions that have stopped moving. Use list_cron_jobs first to find the id. Owner only.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        enabled: { type: "boolean", description: "false pauses the schedule, true resumes it." },
        prompt: { type: "string", description: "New prompt text for a scheduled prompt." },
        dailyAt: { type: "string", description: "New HH:MM (24h) fire time." },
        days: { type: "string", description: "weekdays, weekends, daily, or day names like mon,wed. Requires a dailyAt schedule." },
        intervalSeconds: { type: "integer", minimum: 300, description: "New recurring interval for an interval schedule." },
        project: { type: ["string", "null"], maxLength: 80, description: "Optional Project or Initiative name to associate with this schedule (or null to clear)." },
        runNow: { type: "boolean", description: "Only for id supervisor-checkin: true runs it once now, after any other change here, without changing its schedule. Returns at once; use list_cron_jobs with the id to see what the run did." }
      },
      required: ["id"],
      additionalProperties: false
    },
    // Only a change to a built-in Supervisor review job that the owner's own
    // words did not ask for is read back (checkinJobChangeNeedsOwner); every
    // other call runs as before.
    needsConfirmation: true,
    confirmationRequired: (args, context) => checkinJobChangeNeedsOwner(args, context),
    ownerConfirm: (args, context) => checkinJobChangeNeedsOwner(args, context),
    summarize: (args) => (SUPERVISOR_SCHEDULES.has(args?.id)
      ? `Change the "${SUPERVISOR_SCHEDULES.get(args.id).name}" schedule: ${[
          args.prompt !== undefined ? `replace its instruction with "${String(args.prompt).replace(/\s+/g, " ").trim().slice(0, 70)}"` : null,
          args.enabled === false ? "pause it" : args.enabled === true ? "resume it" : null,
          args.intervalSeconds !== undefined ? `run it every ${Math.round(Number(args.intervalSeconds) / 60)} minutes` : null,
          args.dailyAt !== undefined ? `run it daily at ${String(args.dailyAt).slice(0, 5)}` : null,
          args.runNow === true ? "run it now" : null
        ].filter(Boolean).join(", ") || "no change"}`
      : `Update schedule ${String(args?.id ?? "").slice(0, 80)}`),
    handler: async (args, context) => {
      requireScheduleOwner(context);
      if (!runtime.cron) throw new Error("Cron scheduler is not available.");
      const job = runtime.cron.listJobs().find(row => row.id === args.id);
      const builtIn = SUPERVISOR_SCHEDULES.get(args.id) ?? null;
      if (!job && builtIn && typeof runtime.fleetSupervisor?.[builtIn.write] === "function") {
        // It runs on the fleet computer, on an interval: changed there.
        if (args.dailyAt !== undefined || args.days !== undefined || args.project !== undefined) {
          throw new Error(`"${builtIn.name}" runs on an interval: ${builtIn.changes}.`);
        }
        const { id: _id, ...change } = args;
        const updated = await runtime.fleetSupervisor[builtIn.write](change, { by: "owner", via: context?.__owner?.via ?? null }).catch(fleetComputerScheduleError(builtIn.name));
        return { ...updated, runsOn: "fleet computer" };
      }
      if (!job) throw new Error(`Unknown cron job: ${args.id}`);
      // Running a job at once is offered for the check-in alone: any other
      // schedule keeps the time its owner gave it.
      if (args.runNow === true && args.id !== CHECKIN_JOB_ID) throw new Error(`Only "${CHECKIN_JOB_NAME}" can be run now from here.`);
      const patch = {};
      if (args.prompt !== undefined) {
        // A Supervisor review job has its own task name; its prompt is the
        // owner's instruction for the review and is edited like any other.
        if (job.task !== "prompt" && !isSupervisorCheckinJob(job) && !isStallReviewJob(job)) throw new Error("Only scheduled prompts have editable prompt text.");
        const prompt = String(args.prompt).trim();
        if (!prompt || prompt.length > 4000) throw new Error("Provide a prompt of 1-4000 characters.");
        patch.input = { ...job.input, prompt };
      }
      if (args.project !== undefined) {
        if (job.task !== "prompt") throw new Error("Only scheduled prompts support a project tag.");
        const cleanProj = typeof args.project === "string" && args.project.trim()
          ? args.project.trim().replace(/^#/, "").slice(0, 80)
          : null;
        const baseInput = patch.input ?? { ...job.input };
        if (cleanProj) baseInput.project = cleanProj;
        else delete baseInput.project;
        patch.input = baseInput;
      }
      const hasDailyAt = typeof args.dailyAt === "string" && args.dailyAt.trim() !== "";
      const hasInterval = args.intervalSeconds !== undefined && args.intervalSeconds !== null;
      if (hasDailyAt && hasInterval) {
        throw new Error("Provide either dailyAt or intervalSeconds, not both.");
      }
      if (hasDailyAt) {
        const cleanDailyAt = args.dailyAt.trim();
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(cleanDailyAt)) throw new Error("dailyAt must be HH:MM in 24-hour time.");
        patch.dailyAt = cleanDailyAt;
        if (job.intervalMs) patch.intervalMs = null;
      }
      if (args.days !== undefined && args.days !== null && !(typeof args.days === "string" && args.days.trim() === "")) {
        if (!(patch.dailyAt ?? job.dailyAt)) throw new Error("days only applies to a dailyAt schedule.");
        patch.days = parseScheduleDays(args.days);
      }
      if (hasInterval) {
        if (job.input?.oneShot) throw new Error("Only recurring schedules support intervalSeconds.");
        if (!Number.isSafeInteger(args.intervalSeconds) || args.intervalSeconds < 300 || args.intervalSeconds > 365 * 86400) {
          throw new Error("Use a recurring interval of at least 5 minutes, up to one year.");
        }
        patch.intervalMs = args.intervalSeconds * 1000;
        if (job.dailyAt) {
          patch.dailyAt = null;
          patch.days = null;
        }
      }
      let updated = Object.keys(patch).length ? runtime.cron.updateJob(args.id, patch) : job;
      if (args.enabled !== undefined) updated = runtime.cron.enableJob(args.id, args.enabled);
      if (args.runNow !== true) return scheduleSummary(updated);
      const run = runtime.cron.runJobNow((row) => runtime.runJobTask(row, new Date()), args.id, { source: "manual" });
      return { ...scheduleSummary(updated), run: run.started ? { started: true, runId: run.runId } : { started: false, reason: run.reason } };
    }
  });

  registry.register({
    name: "fleet_update_hosts",
    sideEffects: true,
    description: "Check for or apply OpenAGI updates across Main and all online enrolled Linux worker hosts (e.g. distiller-a270 + buildbot3) in one call, fast-forwarding origin/main and restarting supervised daemons cleanly. Owner only.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["check", "apply"], description: "'check' inspects update status across hosts without changing anything; 'apply' pulls updates and restarts updated hosts." },
        includeNodes: { type: "boolean", description: "When true (default), also check/update all online enrolled worker hosts." }
      },
      additionalProperties: false
    },
    handler: async (args, context) => {
      requireScheduleOwner(context);
      const action = args?.action === "apply" ? "apply" : "check";
      const includeNodes = args?.includeNodes !== false;
      if (typeof runtime.fleetUpdateHosts === "function") {
        return await runtime.fleetUpdateHosts({ action, includeNodes, scheduleLocalRestart: action === "apply" });
      }
      const { checkForUpdate, applyUpdate } = await import("./self-update.js");
      return action === "apply" ? await applyUpdate() : await checkForUpdate();
    }
  });

  registry.register({
    name: "get_audit",
    sideEffects: false,
    description: "Get a structural health snapshot of the runtime: specialist counts, memory tier saturation, outcome quality (7d/30d), upcoming cron jobs, MCP servers, and any actionable findings (warn/err severity). Use this when the user asks 'how are you doing' or 'what's wrong'.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => runtime.introspector?.audit() ?? { error: "no introspector" }
  });

  registry.register({
    name: "get_budget",
    sideEffects: false,
    trustedOutput: true,
    description: "Get today's LLM spend, daily limit, calls, and token counts. Returns 14 days of history.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => runtime.budget?.status?.() ?? { error: "no budget" }
  });

  registry.register({
    name: "set_provider",
    trustedOutput: true,
    description: "Inspect or change YOUR OWN active model provider, model ID, and/or reasoning effort live (persisted to .env and applied immediately for the next turn). Supports `preference` ('auto', 'anthropic', 'openai', 'chatgpt', 'codex-cli', 'claude-cli'), `model` (e.g. 'gpt-6.2-sol', 'claude-opus-5-6'), and `reasoningEffort` ('none'|'minimal'|'low'|'medium'|'high'|'xhigh'|'default'). Call with no arguments to inspect active provider/model/effort and which providers are configured. Refuses cleanly if asked to switch to an unconfigured provider.",
    parameters: {
      type: "object",
      properties: {
        preference: { type: "string", enum: ["auto", "anthropic", "openai", "chatgpt", "codex-cli", "claude-cli"] },
        model: { type: "string", maxLength: 120, description: "Optional model ID to set for the active/selected provider (e.g. 'gpt-6.2-sol', 'claude-opus-5-6')." },
        reasoningEffort: { type: "string", maxLength: 24, description: "Optional reasoning effort ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'extra high', or 'default' to clear)." }
      },
      additionalProperties: false
    },
    handler: async (args = {}, context = {}) => {
      const { claudeCliStatus, codexCliStatus, verifyCodexCliStatus } = await import("./cli-subscription-providers.js");
      const { saveEnv, shouldResetFallback } = await import("./setup-wizard.js");
      if (typeof args.preference === "string" && args.preference.trim().toLowerCase() === "codex-cli") {
        await verifyCodexCliStatus();
      }
      const { isPlanUsable } = await import("./chatgpt-auth.js");
      const resolvedDataDir = runtime?.dataDir ?? resolveDataDir();
      const safeCliAvailable = (fn) => {
        try { return Boolean(fn?.()?.available); } catch { return false; }
      };
      const configuredProviders = {
        openai: Boolean(process.env.OPENAI_API_KEY),
        anthropic: Boolean(process.env.ANTHROPIC_API_KEY),
        chatgpt: isPlanUsable(resolvedDataDir),
        codexCli: safeCliAvailable(codexCliStatus),
        claudeCli: safeCliAvailable(claudeCliStatus)
      };

      const envUpdates = {};
      const envClears = [];
      const requestedPref = typeof args.preference === "string" && args.preference.trim()
        ? args.preference.trim().toLowerCase()
        : null;
      const requestedModel = typeof args.model === "string" && args.model.trim()
        ? args.model.trim().slice(0, 120)
        : null;
      const rawEffort = typeof args.reasoningEffort === "string" && args.reasoningEffort.trim()
        ? args.reasoningEffort.trim().toLowerCase()
        : null;

      const unwrapPrimaryProvider = (p) => {
        let cur = p;
        while (cur?.primary) cur = cur.primary;
        return cur;
      };
      // Read-only inspection when called with no mutation fields.
      if (!requestedPref && !requestedModel && !rawEffort) {
        const provider = runtime.agentHost?.modelProvider;
        const inner = unwrapPrimaryProvider(provider);
        const effortInfo = context.sessionId && runtime.agentHost?.store
          ? describeSessionReasoningEffort({ store: runtime.agentHost.store, provider, sessionId: context.sessionId })
          : null;
        return {
          preference: process.env.OPENAGI_PROVIDER ?? "auto",
          current: inner?.constructor?.name ?? null,
          model: provider?.resolveModel?.({ task: "chat" }) ?? provider?.model ?? null,
          reasoningEffort: effortInfo?.effective ?? process.env.OPENAI_REASONING_EFFORT_TASK_CHAT ?? process.env.OPENAI_REASONING_EFFORT ?? null,
          supportedEfforts: effortInfo?.options ?? [],
          configuredProviders
        };
      }

      if (requestedPref === "anthropic" && !configuredProviders.anthropic) {
        return {
          ok: false,
          error: "Anthropic API is not configured on this host (ANTHROPIC_API_KEY is unset).",
          configuredProviders
        };
      }
      if (requestedPref === "openai" && !configuredProviders.openai) {
        return {
          ok: false,
          error: "OpenAI API is not configured on this host (OPENAI_API_KEY is unset).",
          configuredProviders
        };
      }
      if (requestedPref === "chatgpt" && !configuredProviders.chatgpt) {
        return {
          ok: false,
          error: "ChatGPT plan is not signed in on this host.",
          configuredProviders
        };
      }
      if (requestedPref === "claude-cli" && !configuredProviders.claudeCli) {
        return {
          ok: false,
          error: "Claude CLI is not available on this host.",
          configuredProviders
        };
      }
      if (requestedPref === "codex-cli" && !configuredProviders.codexCli) {
        return {
          ok: false,
          error: "Codex CLI is not available on this host.",
          configuredProviders
        };
      }

      let inferredPref = requestedPref;
      if (!inferredPref && requestedModel) {
        if (/^claude/i.test(requestedModel)) {
          if (!configuredProviders.anthropic && !configuredProviders.claudeCli) {
            return {
              ok: false,
              error: `Cannot switch to Claude model "${requestedModel}": neither Anthropic API nor Claude CLI is configured on this host.`,
              configuredProviders
            };
          }
          inferredPref = configuredProviders.anthropic ? "anthropic" : "claude-cli";
        } else if (/^(?:gpt-|o[1-9](?:\b|-)|chatgpt|codex)/i.test(requestedModel)) {
          const curClass = String(unwrapPrimaryProvider(runtime.agentHost?.modelProvider)?.constructor?.name ?? "");
          const alreadyOpenAIFamily = ["OpenAIResponsesProvider", "ChatGPTPlanProvider", "CodexCliProvider"].includes(curClass);
          if (!configuredProviders.openai && !configuredProviders.chatgpt && !configuredProviders.codexCli && !alreadyOpenAIFamily) {
            return {
              ok: false,
              error: `Cannot switch to OpenAI model "${requestedModel}": neither OpenAI API, ChatGPT plan, nor Codex CLI is configured on this host.`,
              configuredProviders
            };
          }
          const curPref = String(process.env.OPENAGI_PROVIDER ?? "auto").toLowerCase();
          if (!["openai", "chatgpt", "codex-cli"].includes(curPref) && (!alreadyOpenAIFamily || configuredProviders.anthropic)) {
            if (curClass === "ChatGPTPlanProvider" && configuredProviders.chatgpt) inferredPref = "chatgpt";
            else if (curClass === "CodexCliProvider" && configuredProviders.codexCli) inferredPref = "codex-cli";
            else if (configuredProviders.openai) inferredPref = "openai";
            else if (configuredProviders.chatgpt) inferredPref = "chatgpt";
            else if (configuredProviders.codexCli) inferredPref = "codex-cli";
          }
        }
      }

      let normalizedEffort = null;
      let clearedEffort = false;
      if (rawEffort) {
        if (["default", "clear", "reset", "auto"].includes(rawEffort)) {
          clearedEffort = true;
        } else {
          normalizedEffort = normalizeReasoningEffort(rawEffort);
          if (!normalizedEffort) {
            return {
              ok: false,
              error: `Invalid reasoningEffort "${rawEffort}". Use one of: none, minimal, low, medium, high, xhigh (extra high), or default.`
            };
          }
        }
      }

      const modelEnvKey = requestedModel
        ? (() => {
            const isClaude = /^claude/i.test(requestedModel) || inferredPref === "anthropic" || inferredPref === "claude-cli";
            const effectivePref = String(inferredPref || process.env.OPENAGI_PROVIDER || "auto").toLowerCase();
            const currentClass = String(unwrapPrimaryProvider(runtime.agentHost?.modelProvider)?.constructor?.name ?? "");
            if (effectivePref === "anthropic") return "ANTHROPIC_MODEL";
            if (effectivePref === "claude-cli") return "CLAUDE_CLI_MODEL";
            if (effectivePref === "openai") return "OPENAI_MODEL";
            if (effectivePref === "chatgpt") return "CHATGPT_MODEL";
            if (effectivePref === "codex-cli") return "CODEX_CLI_MODEL";
            if (isClaude) {
              if (currentClass === "ClaudeCliProvider") return "CLAUDE_CLI_MODEL";
              return configuredProviders.anthropic ? "ANTHROPIC_MODEL" : "CLAUDE_CLI_MODEL";
            }
            if (currentClass === "ChatGPTPlanProvider") return "CHATGPT_MODEL";
            if (currentClass === "CodexCliProvider") return "CODEX_CLI_MODEL";
            if (currentClass === "OpenAIResponsesProvider") return "OPENAI_MODEL";
            if (configuredProviders.openai) return "OPENAI_MODEL";
            if (configuredProviders.chatgpt) return "CHATGPT_MODEL";
            if (configuredProviders.codexCli) return "CODEX_CLI_MODEL";
            return "OPENAI_MODEL";
          })()
        : null;

      // If a task-level chat model pin exists for the chosen provider, update
      // it too so `ModelRouter.resolve("chat")` actually switches to the
      // requested model instead of staying stuck on the older pin.
      const taskChatPinKey = modelEnvKey === "OPENAI_MODEL" || modelEnvKey === "CHATGPT_MODEL"
        ? (process.env.OPENAI_MODEL_TASK_CHAT ? "OPENAI_MODEL_TASK_CHAT" : null)
        : (modelEnvKey === "ANTHROPIC_MODEL" && process.env.ANTHROPIC_MODEL_TASK_CHAT ? "ANTHROPIC_MODEL_TASK_CHAT" : null);

      // Snapshot affected env keys so validation failures roll back cleanly
      // without leaking unsupported settings into process.env or .env.
      const prevEnvSnapshot = {
        OPENAGI_PROVIDER: process.env.OPENAGI_PROVIDER,
        OPENAGI_FALLBACK_PROVIDERS: process.env.OPENAGI_FALLBACK_PROVIDERS,
        OPENAI_REASONING_EFFORT_TASK_CHAT: process.env.OPENAI_REASONING_EFFORT_TASK_CHAT,
        ...(modelEnvKey ? { [modelEnvKey]: process.env[modelEnvKey] } : {}),
        ...(taskChatPinKey ? { [taskChatPinKey]: process.env[taskChatPinKey] } : {})
      };
      const restoreEnvSnapshot = () => {
        for (const [k, v] of Object.entries(prevEnvSnapshot)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      };

      if (inferredPref) {
        if (shouldResetFallback(prevEnvSnapshot.OPENAGI_PROVIDER, inferredPref)) {
          process.env.OPENAGI_FALLBACK_PROVIDERS = "none";
          envUpdates.OPENAGI_FALLBACK_PROVIDERS = "none";
        }
        process.env.OPENAGI_PROVIDER = inferredPref;
        envUpdates.OPENAGI_PROVIDER = inferredPref;
      }
      if (requestedModel && modelEnvKey) {
        process.env[modelEnvKey] = requestedModel;
        envUpdates[modelEnvKey] = requestedModel;
        if (taskChatPinKey) {
          process.env[taskChatPinKey] = requestedModel;
          envUpdates[taskChatPinKey] = requestedModel;
        }
      }

      const { createModelProvider } = await import("./model-provider.js");
      const candidateProvider = createModelProvider({ dataDir: resolvedDataDir, budgetGuard: runtime.budget });
      const candidateModel = candidateProvider?.resolveModel?.({ task: "chat" }) ?? candidateProvider?.model ?? null;

      // Validate reasoningEffort against the selected provider & model BEFORE
      // persisting to process.env / .env so unsupported efforts (e.g. xhigh on
      // gpt-5) never break subsequent chat turns. On model-only changes, also
      // revalidate and clear any previously saved incompatible task effort.
      let clearedIncompatibleEffort = null;
      const support = typeof candidateProvider?.reasoningEffortSupport === "function"
        ? candidateProvider.reasoningEffortSupport({ task: "chat" })
        : { supported: false, options: [], reason: "Active provider does not support reasoning effort." };
      const allowedEfforts = Array.isArray(support?.options) ? support.options : [];
      if (normalizedEffort) {
        if (!support?.supported || !allowedEfforts.includes(normalizedEffort)) {
          restoreEnvSnapshot();
          return {
            ok: false,
            error: allowedEfforts.length > 0
              ? `Reasoning effort "${normalizedEffort}" is not supported by ${candidateModel || candidateProvider?.constructor?.name || "the active model"}. Supported efforts: ${allowedEfforts.join(", ")}.`
              : (support?.reason || `The active model (${candidateModel || candidateProvider?.constructor?.name || "unknown"}) does not support a reasoning effort setting.`),
            model: candidateModel,
            supportedEfforts: allowedEfforts,
            configuredProviders
          };
        }
        process.env.OPENAI_REASONING_EFFORT_TASK_CHAT = normalizedEffort;
        envUpdates.OPENAI_REASONING_EFFORT_TASK_CHAT = normalizedEffort;
      } else if (clearedEffort) {
        delete process.env.OPENAI_REASONING_EFFORT_TASK_CHAT;
        envClears.push("OPENAI_REASONING_EFFORT_TASK_CHAT");
      } else {
        const existingTaskEffort = String(process.env.OPENAI_REASONING_EFFORT_TASK_CHAT ?? "").trim().toLowerCase();
        if (existingTaskEffort && (!support?.supported || !allowedEfforts.includes(existingTaskEffort))) {
          clearedIncompatibleEffort = existingTaskEffort;
          clearedEffort = true;
          delete process.env.OPENAI_REASONING_EFFORT_TASK_CHAT;
          envClears.push("OPENAI_REASONING_EFFORT_TASK_CHAT");
        }
      }

      // Rebuild provider with the validated effort env var in place.
      const finalProvider = (normalizedEffort || clearedEffort)
        ? createModelProvider({ dataDir: resolvedDataDir, budgetGuard: runtime.budget })
        : candidateProvider;
      // Persist to .env BEFORE finalizing success so restart persistence is
      // verified rather than silently dropped.
      if (Object.keys(envUpdates).length > 0 || envClears.length > 0) {
        try {
          saveEnv({ dataDir: runtime?.dataDir, values: envUpdates, clear: envClears });
        } catch (err) {
          restoreEnvSnapshot();
          return {
            ok: false,
            error: `Failed to persist provider/model settings to .env: ${err?.message || "disk write error"}`,
            configuredProviders
          };
        }
      }
      if (runtime.agentHost) {
        runtime.agentHost.modelProvider = finalProvider;
      }
      // Also mirror reasoningEffort onto the current chat session override so
      // per-session overrides never shadow a newly requested effort.
      if (context.sessionId && runtime.agentHost?.store && (normalizedEffort || clearedEffort)) {
        try {
          applySessionReasoningEffort({
            store: runtime.agentHost.store,
            provider: runtime.agentHost.modelProvider,
            sessionId: context.sessionId,
            effort: clearedEffort ? null : normalizedEffort,
            setBy: "owner:set_provider"
          });
        } catch { /* unsupported provider effort is already checked above */ }
      }
      const activeProvider = runtime.agentHost?.modelProvider;
      const activeInner = unwrapPrimaryProvider(activeProvider);
      const effortReadback = context.sessionId && runtime.agentHost?.store
        ? describeSessionReasoningEffort({ store: runtime.agentHost.store, provider: activeProvider, sessionId: context.sessionId })
        : null;
      return {
        ok: true,
        preference: process.env.OPENAGI_PROVIDER ?? "auto",
        current: activeInner?.constructor?.name ?? null,
        model: activeProvider?.resolveModel?.({ task: "chat" }) ?? activeProvider?.model ?? null,
        reasoningEffort: effortReadback?.effective ?? process.env.OPENAI_REASONING_EFFORT_TASK_CHAT ?? process.env.OPENAI_REASONING_EFFORT ?? null,
        ...(clearedIncompatibleEffort ? { clearedIncompatibleEffort } : {}),
        supportedEfforts: effortReadback?.options ?? [],
        configuredProviders,
        takesEffect: "next_turn"
      };
    }
  });

  // ─── Tasks (user todo list + agent queue) ──────────────────────────────

  registry.register({
    name: "add_task",
    description: "Add a task to the user's todo list (default) or the agent's own queue. Use queue='agent' when YOU are committing to do this task yourself; use queue='user' when the human should do it. Buckets: today, this_week, this_month, this_quarter, this_year, someday, done — pick the one matching the realistic horizon.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short title (max 200 chars)." },
        description: { type: "string", description: "Optional longer description / notes." },
        queue: { type: "string", enum: ["user", "agent"], description: "Default 'user'. Use 'agent' to enqueue work for yourself." },
        bucket: { type: "string", enum: ["today", "this_week", "this_month", "this_quarter", "this_year", "someday", "done"], description: "Default 'today'." },
        priority: { type: "integer", minimum: 0, maximum: 100, description: "0-100, higher is more urgent. Default 50." },
        category: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        dueDate: { type: "string", description: "ISO 8601 due date (optional)." },
        sourceMeta: { type: "object", description: "Where this task came from — e.g. {sessionId, snippet}." },
        parentGoalId: { type: "string", description: "Optional — link the task to a parent goal. Use list_goals first to find the right id." },
        dependsOn: { type: "array", items: { type: "string" }, description: "Optional — task ids that must complete before this one is actionable. Task starts in 'blocked' status until all deps complete, then auto-flips to 'pending' and the daily recap surfaces it as 'Unblocked'." }
      },
      required: ["title"],
      additionalProperties: false
    },
    handler: async (args, context) => {
      if (!runtime.tasks?.add) throw new Error("task store not available");
      const queue = args.queue === "agent" ? "agent" : "user";
      const sourceMeta = args.sourceMeta ?? (context.sessionId ? { sessionId: context.sessionId } : null);
      const task = runtime.tasks.add({ ...args, sourceMeta }, { source: "agent", queue });
      return { id: task.id, queue: task.queue, bucket: task.bucket, title: task.title };
    }
  });

  registry.register({
    name: "list_tasks",
    sideEffects: false,
    description: "List tasks. Filter by queue (user/agent), bucket (today / this_week / this_month / this_quarter / this_year / someday / done), or status (pending/in_progress/blocked/completed/cancelled).",
    parameters: {
      type: "object",
      properties: {
        queue: { type: "string", enum: ["user", "agent"] },
        bucket: { type: "string", enum: ["today", "this_week", "this_month", "this_quarter", "this_year", "someday", "done"] },
        status: { type: "string", enum: ["pending", "in_progress", "blocked", "completed", "cancelled"] },
        limit: { type: "integer", minimum: 1, maximum: 200 }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      if (!runtime.tasks?.list) return { error: "task store not available" };
      const tasks = runtime.tasks.list(args);
      return { count: tasks.length, tasks };
    }
  });

  registry.register({
    name: "complete_task",
    description: "Mark a task as completed. Moves it to the 'done' bucket. Pass a concise summary of the answer, findings, or outcome when finishing research, status checks, or auto-routed tasks.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        completedVia: { type: "string", description: "Why/how it was completed (e.g. 'manual', 'observed-rize-activity', 'linear-webhook')." },
        summary: { type: "string", description: "Concise summary of the answer, findings, or outcome (saved on the completed task and delivered back to the user when the task requests report-back)." }
      },
      required: ["id"],
      additionalProperties: false
    },
    handler: async (args, context) => {
      const hasSummary = typeof args.summary === "string" && args.summary.trim().length > 0;
      const task = runtime.tasks.complete(args.id, args.completedVia ?? "agent", {
        byAgent: true,
        signal: context?.__signal ?? null,
        ...(hasSummary ? { resultSummary: args.summary } : {})
      });
      return task
        ? { id: task.id, status: task.status, ...(task.resultSummary ? { resultSummary: task.resultSummary } : {}) }
        : { error: "unknown task" };
    }
  });

  registry.register({
    name: "move_task",
    description: "Update a task — change bucket, priority, status, due date, etc. without completing it.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        bucket: { type: "string", enum: ["today", "this_week", "this_month", "this_quarter", "this_year", "someday", "done"] },
        priority: { type: "integer", minimum: 0, maximum: 100 },
        status: { type: "string", enum: ["pending", "in_progress", "blocked", "completed", "cancelled"] },
        waitForFleet: { type: "boolean", description: "Only for a claimed plan-action task blocked solely by a disconnected fleet computer: use status blocked and waitForFleet true. A fresh read from that computer will return it to the queue. Never for approvals, uncertain delivery or a user hold." },
        dueDate: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        tags: { type: "array", items: { type: "string" } }
      },
      required: ["id"],
      additionalProperties: false
    },
    handler: async (args) => {
      const { id, waitForFleet, ...patch } = args;
      if (waitForFleet === true) {
        if (patch.status !== "blocked" || Object.keys(patch).some(k => !["status", "description"].includes(k))) {
          return { error: "Use waitForFleet only with status blocked and an optional offline description." };
        }
        return runtime.tasks.waitForFleet(id, runtime.fleetSupervisor?.nodeId, patch.description)
          ?? { error: "Not eligible for automatic reconnect. Keep the task blocked and record what is missing." };
      }
      const task = runtime.tasks.update(id, patch);
      return task ? task : { error: "unknown task" };
    }
  });

  registry.register({
    name: "add_goal",
    description: "Create a Goal that tasks can be grouped under for rollup tracking. Goals have a title, optional description, optional dueDate, and optional parentGoalId (goals can nest, e.g. a quarter goal contains monthly goals).",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        description: { type: "string" },
        dueDate: { type: "string", description: "ISO 8601 date." },
        parentGoalId: { type: "string", description: "Optional — links this goal under a parent goal for nested rollups." }
      },
      required: ["title"],
      additionalProperties: false
    },
    handler: async (args) => runtime.tasks.addGoal(args)
  });

  registry.register({
    name: "list_goals",
    sideEffects: false,
    description: "List goals with optional status filter. Use to see what longer-term threads exist before adding more tasks — a task linked to an existing goal is more useful than a free-floating one.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["active", "completed", "cancelled", "deferred"] },
        includeProgress: { type: "boolean", description: "If true, include rollup {done, total, percent} per goal. Default false for cheaper calls." }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      const goals = runtime.tasks.listGoals({ status: args.status });
      if (args.includeProgress) {
        return goals.map((g) => ({ ...g, progress: runtime.tasks.goalProgress(g.id) }));
      }
      return goals;
    }
  });

  registry.register({
    name: "link_task_to_goal",
    description: "Link an existing task to a goal so it counts toward that goal's rollup progress. Pass goalId=null to unlink. Use after creating a related task without specifying parentGoalId at creation time.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        goalId: { type: "string", description: "Goal id to link to. null to unlink." }
      },
      required: ["taskId"],
      additionalProperties: false
    },
    handler: async (args) => runtime.tasks.linkTaskToGoal(args.taskId, args.goalId)
  });

  registry.register({
    name: "upsert_goal",
    needsConfirmation: true,
    supervisorAutoApprove: true,
    description: "Create or update a persistent project/multi-batch Goal with explicit Definition of Done (`doneCriteria`), check-in `cadence` (`hourly`, `twice_daily`, `daily`, `weekly`, `quiet`), batch `cursor` (`processed`, `remaining`, `total`, `lastCursorToken`), and optional `linkedSkill`. Enrolls both Fleet Active Work (when Fleet Supervisor is present) and an agent continuation task when `remaining > 0`.",
    summarize: (args) => `Track goal in ${args.project || "General"}: ${String(args.goal ?? args.title ?? "").slice(0, 120)}`,
    parameters: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project or domain name (e.g. 'Sales', 'BB Recorder', 'AI SEO', 'Inbox')." },
        theme: { type: "string", description: "Optional sub-theme or workstream." },
        customer: { type: "string", description: "Optional customer name (e.g. 'AppFolio', 'Brex', 'StayVista')." },
        goal: { type: "string", description: "Clear outcome statement." },
        doneCriteria: { type: "string", description: "Concrete checklist that must be verified before this goal is considered done." },
        cadence: { type: "string", enum: ["hourly", "twice_daily", "daily", "weekly", "quiet"] },
        permittedNudges: { type: "string", enum: ["none", "propose_only", "resume_owner"] },
        threadKey: { type: "string", description: "Optional Paseo/coding session key owning this goal." },
        prRef: { type: "string", description: "Optional GitHub PR ref (owner/repo#number)." },
        linkedSkill: { type: "string", description: "Optional skill slug (e.g. 'aiseo-daily-manager', 'customer-report-verifier', 'exhaustive-goal-loop')." },
        enqueueContinuationTask: { type: "boolean", description: "When true, also ensures an active agent-queue continuation task exists so autopilot pulses keep working batches." },
        cursor: {
          type: "object",
          properties: {
            processed: { type: "integer", minimum: 0 },
            remaining: { type: "integer", minimum: 0 },
            total: { type: "integer", minimum: 0 },
            lastCursorToken: { type: "string" },
            batchSummary: { type: "string" }
          },
          additionalProperties: false
        }
      },
      required: ["goal", "doneCriteria"],
      additionalProperties: false
    },
    handler: async (args) => {
      const project = String(args.project || "General").trim();
      let tracked = null;
      if (typeof runtime.fleetSupervisor?.trackWork === "function") {
        tracked = await runtime.fleetSupervisor.trackWork({
          project,
          theme: args.theme ?? null,
          customer: args.customer ?? null,
          goal: args.goal,
          doneCriteria: args.doneCriteria,
          // Only settings the caller gave: an update that advances the cursor
          // must not reset the saved owner, cadence or nudge policy.
          ...(args.cadence !== undefined ? { cadence: args.cadence } : {}),
          ...(args.permittedNudges !== undefined ? { permittedNudges: args.permittedNudges } : {}),
          ...(args.threadKey !== undefined ? { threadKey: args.threadKey } : {}),
          ...(args.prRef !== undefined ? { prRef: args.prRef } : {}),
          ...(args.linkedSkill !== undefined ? { linkedSkill: args.linkedSkill } : {}),
          creationDefaults: { cadence: "daily", permittedNudges: "resume_owner" },
          cursor: args.cursor ?? null,
          ...(Number.isInteger(args.cursor?.remaining) ? { remainingCount: args.cursor.remaining } : {})
        });
      }
      const activeWorkId = tracked?.item?.id ?? null;
      const goalTitle = `${project}: ${args.goal}`.slice(0, 180);
      const goalDescription = `Done criteria: ${args.doneCriteria}${args.linkedSkill ? ` | Skill: ${args.linkedSkill}` : ""}`;
      // Re-upserting the same goal (a new batch cursor) updates the task goal
      // and its open continuation instead of queuing a duplicate whose stale
      // cursor autopilot would also work.
      let existingContinuation = openGoalContinuations(runtime.tasks, { activeWorkId })[0] ?? null;
      const continuationGoal = existingContinuation?.parentGoalId
        ? runtime.tasks?.getGoal?.(existingContinuation.parentGoalId) ?? null
        : null;
      const existingGoal = (continuationGoal && !["completed", "cancelled"].includes(continuationGoal.status) ? continuationGoal : null)
        ?? (runtime.tasks?.listGoals?.({ status: "active" }) ?? []).find((g) => g.title === goalTitle)
        ?? null;
      let taskGoal = null;
      if (existingGoal) {
        taskGoal = (existingGoal.description !== goalDescription && runtime.tasks?.updateGoal
          ? runtime.tasks.updateGoal(existingGoal.id, { description: goalDescription })
          : null) ?? existingGoal;
      } else if (runtime.tasks?.addGoal) {
        taskGoal = runtime.tasks.addGoal({ title: goalTitle, description: goalDescription });
      }
      existingContinuation ??= openGoalContinuations(runtime.tasks, { goalId: taskGoal?.id ?? null })[0] ?? null;
      let continuationTask = null;
      if ((args.enqueueContinuationTask === true || (Number.isInteger(args.cursor?.remaining) && args.cursor.remaining > 0)) && runtime.tasks?.add) {
        const description = `Done criteria: ${args.doneCriteria}\nCursor: ${JSON.stringify(args.cursor ?? {})}`;
        const sourceMeta = {
          ...(existingContinuation?.sourceMeta ?? {}),
          activeWorkId: activeWorkId ?? existingContinuation?.sourceMeta?.activeWorkId ?? null,
          project,
          linkedSkill: args.linkedSkill ?? null,
          cursor: args.cursor ?? null
        };
        const hasMore = Number.isInteger(args.cursor?.remaining) && args.cursor.remaining > 0;
        if (hasMore && sourceMeta.verificationHold) {
          delete sourceMeta.verificationHold;
          if (sourceMeta.blockedReason === "Awaiting outcome verification") delete sourceMeta.blockedReason;
        }
        const leaseExpiresAt = Date.parse(sourceMeta.agentLease?.expiresAt ?? "");
        const keepLiveLease = existingContinuation?.status === "in_progress"
          && Number.isFinite(leaseExpiresAt)
          && leaseExpiresAt > (typeof runtime.tasks.clock === "function" ? runtime.tasks.clock() : Date.now());
        continuationTask = existingContinuation && runtime.tasks.update
          ? runtime.tasks.update(existingContinuation.id, {
              description,
              sourceMeta,
              ...(hasMore && !keepLiveLease && !sourceMeta.blockedReason ? { status: "pending" } : {}),
              ...(taskGoal?.id && existingContinuation.parentGoalId !== taskGoal.id ? { parentGoalId: taskGoal.id } : {})
            })
          : runtime.tasks.add(
              {
                title: `Continue goal until done: ${args.goal}`.slice(0, 180),
                description,
                bucket: "today",
                priority: 80,
                parentGoalId: taskGoal?.id ?? undefined,
                sourceMeta
              },
              { source: "goal-ledger", queue: "agent" }
            );
      }
      return {
        ok: true,
        activeWorkItem: tracked?.item ?? null,
        taskGoalId: taskGoal?.id ?? null,
        continuationTaskId: continuationTask?.id ?? null
      };
    }
  });

  registry.register({
    name: "verify_goal_progress",
    // Routine cursor/evidence updates run ungated. Recording the owner's
    // sign-off (`ownerConfirmedDone`) closes the goal, so only the owner's
    // own turn or an approved card may do it.
    needsConfirmation: true,
    confirmationRequired: (args) => args?.ownerConfirmedDone === true,
    summarize: (args) => `Mark goal ${args.id} done (owner-confirmed): ${String(args.evidenceSummary ?? "").slice(0, 120)}`,
    description: "Record batch progress and evidence. Zero remaining or a positive model assessment means ready for verification, not accomplished. Confirm completion only with owner approval.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Active Work goal id ('tw_...') or task goal id." },
        evidenceSummary: { type: "string", description: "What was verified or completed in this batch." },
        ownerConfirmedDone: { type: "boolean", description: "True ONLY when the human owner explicitly confirmed the goal is done." },
        cursor: {
          type: "object",
          properties: {
            processed: { type: "integer", minimum: 0 },
            remaining: { type: "integer", minimum: 0 },
            total: { type: "integer", minimum: 0 },
            lastCursorToken: { type: "string" },
            batchSummary: { type: "string" }
          },
          additionalProperties: false
        }
      },
      required: ["id", "evidenceSummary"],
      additionalProperties: false
    },
    handler: async (args, context) => {
      if (args.ownerConfirmedDone === true && context?.__confirmed !== true) {
        throw new Error("Recording owner-confirmed completion requires the owner's approval.");
      }
      if (typeof runtime.fleetSupervisor?.verifyGoalProgress === "function" && String(args.id).startsWith("tw_")) {
        const verdict = await runtime.fleetSupervisor.verifyGoalProgress(args);
        if (verdict?.accomplished && verdict?.item?.outcomeVerified === true) {
          retireGoalContinuations(runtime.tasks, { activeWorkId: args.id });
        } else if (verdict?.readyForOwnerSignoff || verdict?.accomplished) {
          holdGoalContinuations(runtime.tasks, { activeWorkId: args.id });
          return { ...verdict, accomplished: false, readyForOwnerSignoff: true, continueRequired: false };
        } else if (runtime.tasks?.add) {
          const existing = openGoalContinuations(runtime.tasks, { activeWorkId: args.id })[0] ?? null;
          if (existing) {
            const sourceMeta = { ...(existing.sourceMeta ?? {}), cursor: args.cursor ?? verdict?.item?.cursor ?? null };
            const leaseExpiresAt = Date.parse(sourceMeta.agentLease?.expiresAt ?? "");
            const keepLiveLease = existing.status === "in_progress"
              && Number.isFinite(leaseExpiresAt)
              && leaseExpiresAt > (typeof runtime.tasks.clock === "function" ? runtime.tasks.clock() : Date.now());
            delete sourceMeta.verificationHold;
            if (sourceMeta.blockedReason === "Awaiting outcome verification") delete sourceMeta.blockedReason;
            delete sourceMeta.agentStall;
            runtime.tasks.update(existing.id, {
              ...(keepLiveLease || sourceMeta.blockedReason ? {} : { status: "pending" }),
              description: `Continue next batch. Done criteria: ${verdict?.item?.doneCriteria ?? ""}\nLatest batch: ${args.evidenceSummary}\nCursor: ${JSON.stringify(args.cursor ?? verdict?.item?.cursor ?? {})}`,
              sourceMeta
            });
          } else if (verdict?.item && !verdict.item.owner?.threadKey) {
            runtime.tasks.add(
              {
                title: `Continue goal batch: ${verdict.item.goal}`.slice(0, 180),
                description: `Done criteria: ${verdict.item.doneCriteria}\nLatest batch: ${args.evidenceSummary}\nCursor: ${JSON.stringify(args.cursor ?? verdict.item.cursor ?? {})}`,
                bucket: "today",
                priority: 80,
                sourceMeta: { activeWorkId: args.id, project: verdict.item.project, cursor: args.cursor ?? null }
              },
              { source: "goal-ledger", queue: "agent" }
            );
          }
        }
        return verdict;
      }
      const remaining = Number.isInteger(args.cursor?.remaining) ? args.cursor.remaining : null;
      const accomplished = args.ownerConfirmedDone === true;
      const readyForOwnerSignoff = !accomplished && remaining === 0;
      if (accomplished) retireGoalContinuations(runtime.tasks, { goalId: args.id });
      else if (readyForOwnerSignoff) holdGoalContinuations(runtime.tasks, { goalId: args.id });
      else if (remaining !== null && remaining > 0) {
        const existing = openGoalContinuations(runtime.tasks, { goalId: args.id })[0] ?? null;
        if (existing) {
          const goal = existing.parentGoalId ? runtime.tasks.getGoal?.(existing.parentGoalId) : null;
          resumeGoalContinuations(runtime.tasks, { goalId: args.id }, {
            description: "Continue next batch. Done criteria: " + (goal?.description ?? "")
              + "\\nLatest batch: " + args.evidenceSummary
              + "\\nCursor: " + JSON.stringify(args.cursor ?? {}),
            cursor: args.cursor
          });
        }
      }
      return {
        ok: true,
        id: args.id,
        accomplished,
        readyForOwnerSignoff,
        continueRequired: !accomplished && !readyForOwnerSignoff,
        cursor: args.cursor ?? null,
        note: accomplished
          ? "Goal progress verified complete."
          : readyForOwnerSignoff ? "Verify the deliverable before confirming completion."
          : `Goal still has remaining scope (${remaining ?? "unverified"}); keep continuing batches until doneCriteria is satisfied.`
      };
    }
  });

  registry.register({
    name: "agent_pick_next",
    description: "Claim the next task from the agent's own queue. Returns the highest-priority available task, or null if there is nothing to work. Claiming is a time-boxed lease: the task is marked in_progress and held for you, but if you don't call complete_task or move_task the lease expires and the task returns to the queue. Tasks whose draft is already waiting for the user's review are NOT returned — that work is done.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => {
      // Claim, don't peek. Peeking is what produced the re-draft treadmill:
      // the pulse drafted a task, never completed it, and the next pulse got
      // the identical task back. agentClaimNext leases it. Runtimes without
      // leasing (older stores, test stubs) fall back to the plain pick — but
      // only when the method is genuinely absent, never because the queue
      // legitimately came back empty.
      const task = typeof runtime.tasks?.agentClaimNext === "function"
        ? runtime.tasks.agentClaimNext()
        : (runtime.tasks?.agentPickNext?.() ?? null);
      return task ? { task } : { task: null, reason: "agent queue empty" };
    }
  });

  registry.register({
    name: "daily_recap",
    sideEffects: false,
    description: "Answer 'what did I get done today?' Returns a structured summary of completed tasks, skills run, agent actions approved, time tracked, and themes. Pass a date (YYYY-MM-DD) to recap a specific day; defaults to today in the user's local timezone. format='markdown' returns a human-readable chat reply; format='json' returns the raw structure for further processing.",
    parameters: {
      type: "object",
      properties: {
        date: { type: "string", description: "YYYY-MM-DD. Defaults to today (user's local timezone)." },
        format: { type: "string", enum: ["markdown", "json"], description: "Output format. Default 'markdown'." }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      const { computeDailyRecap, renderDailyRecapMarkdown } = await import("./daily-recap.js");
      const date = args.date ? new Date(args.date + "T12:00:00") : new Date();
      const recap = computeDailyRecap(runtime, { date });
      if (args.format === "json") return recap;
      return { markdown: renderDailyRecapMarkdown(recap), counts: recap.counts };
    }
  });

  registry.register({
    name: "daily_plan",
    sideEffects: false,
    description: "Answer 'what should I do today?' Returns a forward-looking plan synthesized from the user's calendar, pending + carried-over tasks, recent call commitments, and active goals: a focus list, what the agent can take off their plate, and time-sensitive items. Pass a date (YYYY-MM-DD) to plan a specific day; defaults to today. format='markdown' for a chat reply, 'json' for the raw structure.",
    parameters: {
      type: "object",
      properties: {
        date: { type: "string", description: "YYYY-MM-DD. Defaults to today (user's local timezone)." },
        format: { type: "string", enum: ["markdown", "json"], description: "Output format. Default 'markdown'." }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      const { computeDailyPlan, renderDailyPlanMarkdown } = await import("./daily-planner.js");
      const date = args.date ? new Date(args.date + "T12:00:00") : new Date();
      const plan = await computeDailyPlan(runtime, { date });
      if (args.format === "json") return plan;
      return { markdown: renderDailyPlanMarkdown(plan), counts: plan.counts };
    }
  });

  registry.register({
    name: "save_draft",
    description: "Save a draft artifact (email, message, doc, outline, reply) for the user to review — instead of sending or publishing it. THIS IS HOW YOU COMPLETE DRAFT-ONLY WORK: produce the content, save it here, and the user reviews/approves/edits it later. Never send, publish, or schedule the content yourself; saving a draft does NOT send it. Link it to the originating task via taskId.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short label for the draft, e.g. 'Follow-up to Acme re pricing'." },
        body: { type: "string", description: "The full draft content." },
        kind: { type: "string", enum: ["email", "message", "doc", "outline", "reply", "other"], description: "What kind of artifact this is." },
        recipient: { type: "string", description: "Intended recipient, if applicable (display only — nothing is sent)." },
        taskId: { type: "string", description: "The task this draft fulfills, if any." }
      },
      required: ["title", "body"],
      additionalProperties: false
    },
    handler: async (args, context) => {
      if (!runtime.drafts?.add) throw new Error("no draft store available");
      // One open draft per task, ever. Without this, a task that never got
      // completed collected a fresh draft every 30-minute pulse — 69 of the
      // 97 pending drafts on the real install were duplicates of a task that
      // already had one, and one task had been drafted seven times. The
      // queue-level guard in agentPickNext catches the cross-pulse case;
      // this catches a model that calls save_draft twice in a single turn.
      // "Open" means pending / approved / sent — only a discarded draft
      // means the user wants another attempt.
      if (args.taskId && typeof runtime.drafts.list === "function") {
        const existing = (runtime.drafts.list({ status: null }) ?? []).find(
          (d) => d.taskId === args.taskId && (d.status === "pending" || d.status === "approved" || d.status === "sent")
        );
        if (existing) {
          return {
            draftId: existing.id,
            status: existing.status,
            duplicate: true,
            note: `This task already has a ${existing.status} draft ("${existing.title}"). Nothing new was saved. Use edit if it needs changing, or call complete_task if the work is done.`
          };
        }
      }
      const draft = runtime.drafts.add(args);
      // A coalesced exact repeat is the same draft, not new work.
      if (!draft.sourceMeta?.duplicateCount) runtime.grounded?.onDraftCreated?.(draft, context?.__signal ?? null);
      // The draft is the deliverable: release the agent's lease and reset the
      // attempt counter, and mark the task as awaiting review so the queue
      // stops serving it and the user can see what's waiting on them.
      if (draft.taskId && typeof runtime.tasks?.noteDraftSaved === "function") {
        runtime.tasks.noteDraftSaved(draft.taskId, draft.id);
      }
      return { draftId: draft.id, status: draft.status, note: "Draft saved for review. It has NOT been sent — the user will review and approve it." };
    }
  });

  // ─── Catalog-aware integration tools (require user approval) ───────────

  registry.register({
    name: "list_mcp_catalog",
    sideEffects: false,
    description: "List the MCP servers in OpenAGI's curated catalog — names, descriptions, auth mode (api-key vs oauth), availability (available vs coming-soon), and required env-var name for bearer-auth entries. Use BEFORE connect_catalog_mcp to confirm an entry exists and learn what credentials it needs.",
    parameters: {
      type: "object",
      properties: {
        category: { type: "string", description: "Optional filter: project-management, analytics, developer-tools, crm, design-docs, communication, calls-meetings, filesystem." },
        availableOnly: { type: "boolean", description: "If true, only return entries with status='available' (skip OAuth-pending ones)." }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      const { MCP_CATALOG } = await import("./mcp-catalog.js");
      let entries = MCP_CATALOG;
      if (args.category) entries = entries.filter((e) => e.category === args.category);
      if (args.availableOnly) entries = entries.filter((e) => e.status === "available" && Boolean(e.register));
      const registered = new Set((runtime.mcp?.listServers?.() ?? []).map((s) => s.name?.toLowerCase()));
      return {
        count: entries.length,
        entries: entries.map((e) => ({
          id: e.id,
          name: e.name,
          description: e.description,
          category: e.category,
          authType: e.authType,
          status: e.status,
          apiKeyEnvVar: e.apiKeyEnvVar ?? null,
          apiKeyHelp: e.apiKeyHelp ?? null,
          alreadyRegistered: registered.has(e.id),
          connectable: e.status === "available" && Boolean(e.register)
        }))
      };
    }
  });

  registry.register({
    name: "connect_catalog_mcp",
    description: "One-click register an MCP server from the curated catalog by id. When an entry declares an API-key env var (hosted or stdio), pass the user's key via apiKey — it'll be persisted to .env under that declared name and the registration keeps only `${VAR}` indirection. For OAuth entries (Linear, Notion, GitHub), no key is needed; the OAuth handshake will surface in the dashboard's MCP tab. THIS REQUIRES USER APPROVAL — you'll get back {status:'awaiting_confirmation'} and the user must approve via the dashboard before the registration actually runs.",
    parameters: {
      type: "object",
      properties: {
        catalogId: { type: "string", description: "Catalog entry id (see list_mcp_catalog)." },
        apiKey: { type: "string", description: "Required for bearer-auth entries when their env var isn't already populated. Never invent — only pass a key the user has explicitly given you." }
      },
      required: ["catalogId"],
      additionalProperties: false
    },
    needsConfirmation: true,
    // When apiKey is supplied, include a short prefix in the summary so
    // the user can sanity-check that the agent is forwarding *their* key
    // and not a substituted attacker key from prompt injection. Full key
    // still appears in the args details for users who want to verify.
    summarize: (args) => {
      let label = `Connect MCP: ${args.catalogId}`;
      if (args.apiKey) {
        const prefix = String(args.apiKey).slice(0, 8);
        label += ` (with key starting "${prefix}…")`;
      }
      return label;
    },
    handler: async (args) => {
      const { MCP_CATALOG } = await import("./mcp-catalog.js");
      const entry = MCP_CATALOG.find((e) => e.id === args.catalogId);
      if (!entry) throw new Error(`Catalog entry '${args.catalogId}' not found. Use list_mcp_catalog to see what's available.`);
      if (!entry.register) throw new Error(`Catalog entry '${entry.id}' has no register info (likely status=coming-soon).`);
      // Stdio MCPs can need secrets just like hosted bearer servers. Handle
      // any catalog-declared env var here, matching the dashboard connect
      // route, so entries such as reMarkable/Supabase/Airtable can be
      // connected by the agent without ever persisting a literal in mcp.json.
      if (entry.apiKeyEnvVar) {
        const incoming = typeof args.apiKey === "string" ? args.apiKey.trim() : "";
        const existing = process.env[entry.apiKeyEnvVar] ?? "";
        if (incoming) {
          const { saveEnv } = await import("./setup-wizard.js");
          const dataDir = resolveDataDir();
          saveEnv({ dataDir, values: { [entry.apiKeyEnvVar]: incoming } });
        } else if (!existing) {
          throw new Error(`Catalog entry '${entry.id}' uses ${entry.apiKeyEnvVar} which isn't set. Ask the user for their key, then call this tool again with apiKey set.`);
        }
        runtime.mcp.allowEnvKey?.(entry.apiKeyEnvVar);
      }
      const spec = { name: entry.id, ...entry.register };
      if (entry.register.auth === "bearer" && entry.apiKeyEnvVar) {
        spec.apiKey = `\${${entry.apiKeyEnvVar}}`;
      }
      const server = runtime.mcp.registerServer(spec);
      if (runtime.mcp?.connect) runtime.mcp.connect(server.name).catch(() => { /* OAuth surfaces via SSE */ });
      return {
        name: server.name,
        transport: server.transport,
        note: entry.register.auth === "oauth"
          ? `OAuth handshake initiated. ${oauthLoginNote(runtime.mcp.hostContext?.() ?? null)}`
          : "Registered. Use list_mcp_tools to see what's available."
      };
    }
  });

  registry.register({
    name: "restart_daemon",
    description: "Bounce the OpenAGI process so .env changes (new credentials, providers, etc) take effect. Existing integration constructors only re-read env at boot, so this is required after save_integration_credentials or a credentials change. THIS REQUIRES USER APPROVAL — restart drops in-flight chat connections briefly. Use sparingly; only when an integration won't work otherwise.",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Why a restart is needed — surfaced in the approval UI so the user understands the trigger." }
      },
      additionalProperties: false
    },
    needsConfirmation: true,
    summarize: (args) => args.reason ? `Restart daemon (reason: ${args.reason})` : "Restart daemon",
    handler: async () => {
      // Same pattern as /control/restart — schedule exit so the response can flush.
      setTimeout(() => process.exit(0), 200);
      return { restarting: true };
    }
  });

  registry.register({
    name: "retire_specialist",
    description: "Retire a propagated specialist by id. Use this when the user explicitly says a specialist isn't useful, or when get_audit shows a low-quality specialist.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        reason: { type: "string", description: "Short reason logged with the retirement." }
      },
      required: ["id"],
      additionalProperties: false
    },
    handler: async (args) => {
      const sp = runtime.propagation?.retire?.(args.id, args.reason ?? "agent-initiated");
      if (!sp) return { error: "unknown specialist" };
      return { id: sp.id, status: sp.status, reason: sp.retirementReason };
    }
  });

  return registry;
}

// Builds the human-readable summary shown on register_mcp_server approval
// cards. Always includes the fields that determine whether the call is
// dangerous (stdio command + first 3 args, or http URL + auth mode) so the
// user can't approve a hidden `docker run -v /:/host` based on the name
// alone. Exported for testing.
export function summarizeRegisterMcpServer(args = {}) {
  const transport = args.transport ?? (args.url ? "http" : args.command ? "stdio" : "config");
  const name = args.name ?? "(unnamed)";
  if (transport === "stdio") {
    const cmd = args.command ?? "?";
    const firstArgs = (args.args ?? []).slice(0, 3).join(" ");
    const more = (args.args?.length ?? 0) > 3 ? " …" : "";
    return `Register stdio MCP '${name}' → ${cmd} ${firstArgs}${more}`.trim();
  }
  if (transport === "http") {
    const auth = args.auth ?? (args.apiKey ? "bearer" : "oauth");
    return `Register http MCP '${name}' → ${args.url ?? "(no url)"} (auth=${auth})`;
  }
  return `Register MCP '${name}' (${transport})`;
}

// Open agent-queue continuation tasks for a tracked goal, linked either by
// Active Work id or by the task goal they roll up to.
function openGoalContinuations(tasks, { activeWorkId = null, goalId = null } = {}) {
  if ((!activeWorkId && !goalId) || typeof tasks?.list !== "function") return [];
  return (tasks.list({ queue: "agent", status: "active", limit: Infinity }) ?? []).filter((t) =>
    !["completed", "cancelled"].includes(t.status)
    && ((activeWorkId && t.sourceMeta?.activeWorkId === activeWorkId)
      || (goalId && t.source === "goal-ledger" && t.parentGoalId === goalId)));
}

// Never steal a live lease or replay work while the result awaits verification.
function holdGoalContinuations(tasks, link) {
  for (const task of openGoalContinuations(tasks, link)) {
    if (task.source !== "goal-ledger") continue;
    const sourceMeta = { ...(task.sourceMeta ?? {}), verificationHold: true };
    if (!sourceMeta.blockedReason) sourceMeta.blockedReason = "Awaiting outcome verification";
    tasks.update(task.id, {
      ...(task.status === "pending" ? { status: "blocked" } : {}),
      sourceMeta
    });
  }
}

function resumeGoalContinuations(tasks, link, { description = null, cursor = null } = {}) {
  const now = typeof tasks?.clock === "function" ? tasks.clock() : Date.now();
  for (const task of openGoalContinuations(tasks, link)) {
    if (task.source !== "goal-ledger") continue;
    const sourceMeta = { ...(task.sourceMeta ?? {}) };
    const leaseExpiresAt = Date.parse(sourceMeta.agentLease?.expiresAt ?? "");
    const keepLiveLease = task.status === "in_progress" && Number.isFinite(leaseExpiresAt) && leaseExpiresAt > now;
    delete sourceMeta.verificationHold;
    if (sourceMeta.blockedReason === "Awaiting outcome verification") delete sourceMeta.blockedReason;
    delete sourceMeta.agentStall;
    tasks.update(task.id, {
      ...(keepLiveLease || sourceMeta.blockedReason ? {} : { status: "pending" }),
      ...(description ? { description } : {}),
      sourceMeta: { ...sourceMeta, ...(cursor ? { cursor } : {}) }
    });
  }
}

function retireGoalContinuations(tasks, link) {
  const retired = [];
  for (const task of openGoalContinuations(tasks, link)) {
    const done = typeof tasks.complete === "function"
      ? tasks.complete(task.id, "goal-verified")
      : tasks.update?.(task.id, { status: "completed", completedVia: "goal-verified" });
    if (done) retired.push(task.id);
  }
  return retired;
}

// A standing rule needs the owner's own turn. When that turn also carried
// text someone else wrote (memory hits, a read transcript), the owner's own
// typed message must state a rule/policy correction, or explicitly assent
// ("yes") to a standing-rule proposal made by the Supervisor in that same chat.
const RULE_WORDS = /\b(?:rule|from now on|going forward|always|never|remember|stop|no longer|don['’]?t|do not|instead|merge\s+policy|every\s+(?:day|morning|evening|night|week|month|\d+\s*(?:hours?|days?|weeks?))|daily|weekly|starting\s+(?:with\s+)?now|monitor\s+(?:all|these|those|every)|keep\s+track(?:ing)?|track\s+(?:all|these|those|every)|before\s+(?:we|you)\s+(?:publish|post|upload|schedule|boost|ship|deploy|send|launch|spend|merge|run|make|change|push)|whenever|anytime|every\s+time|make\s+sure\s+(?:we|you|to)|i\s+(?:always\s+)?want\s+(?:to\s+)?(?:visually\s+)?(?:see|review|check|approve|preview)|as\s+a\s+rule|by\s+default|for\s+all\s+future|in\s+the\s+future)\b/i;
const SUPERVISOR_RULE_PROPOSAL_RE = /\b(?:should\s+i|shall\s+i|may\s+i|want\s+me\s+to|would\s+you\s+like\s+(?:me\s+)?to)\s+(?:save|remember|update|correct|change|record)\s+(?:that|this|it)?\s*(?:as\s+a\s+)?(?:standing\s+)?rules?\b/i;
function requireProcedureAuthor(slug, context) {
  if (String(slug).startsWith(SUPERVISOR_SKILL_PREFIX) && !ownerAuthorsProcedure(context, isOwnerPrincipal(context?.__owner))) {
    throw new Error("Only the owner's own instruction can write a Supervisor procedure (supervisor-* skill).");
  }
}

function withoutRuleTag(tags) {
  return (Array.isArray(tags) ? tags : []).filter((tag) => String(tag).toLowerCase() !== OWNER_RULE_TAG);
}
function ownerStatesRule(context) {
  if (!isOwnerPrincipal(context?.__owner)) return false;
  const turn = context?.__turn;
  if (turn?.untrusted !== true) return true;
  const intent = String(turn.intent ?? "");
  const unquotedIntent = stripQuotedProposalText(intent);
  if (RULE_WORDS.test(unquotedIntent) || OWNER_POLICY_CORRECTION_RE.test(unquotedIntent)) return true;
  const prev = typeof turn.previousAssistantText === "string" ? turn.previousAssistantText : "";
  const proposalTail = extractUnquotedProposalTail(prev);
  return Boolean(
    proposalTail
    && SUPERVISOR_RULE_PROPOSAL_RE.test(proposalTail)
    && isExplicitOwnerAssent(intent, proposalTail)
  );
}

// Schedules hold the owner's routines, prompts and recipients. Only the
// owner's own turn, or a card the owner approved, may read or change them.
function isScheduleOwner(context) {
  return isOwnerPrincipal(context?.__owner) || context?.__confirmed === true;
}

// The Supervisor's built-in review schedules. Each lives with the fleet
// supervisor that runs it, so a main that only mirrors that computer reads
// and changes it there (`read`, `write`, `history` name the supervisor's
// methods); none can be removed, and `off` says how to stop it for good.
// `changes` says what a main may change about it. Running it once now from
// chat is offered for the check-in alone.
const SUPERVISOR_SCHEDULES = new Map([
  [CHECKIN_JOB_ID, Object.freeze({
    name: CHECKIN_JOB_NAME, what: "the check-in schedule", read: "checkinJob", write: "updateCheckinJob", history: "checkinReviewHistory",
    changes: "change its prompt, enabled, intervalSeconds, or run it now", off: "turn check-ins off (fleet_preferences cadence \"off\")"
  })],
  [STALL_REVIEW_JOB_ID, Object.freeze({
    name: STALL_REVIEW_JOB_NAME, what: "the stalled-session review schedule", read: "stallReviewJob", write: "updateStallReviewJob", history: "stallReviewHistory",
    changes: "change its prompt, enabled or intervalSeconds", off: "turn the review off (fleet_preferences stallReview \"off\")"
  })]
]);

// What a call to update_cron_job changes about a built-in Supervisor review
// job that shapes or stops every later review: its prompt (the owner's
// instruction for each review), a pause, or its timing. Resuming it and
// running it once now are neither.
function checkinJobChange(args) {
  return SUPERVISOR_SCHEDULES.has(args?.id)
    && (args.prompt !== undefined || args.enabled === false || args.intervalSeconds !== undefined || args.dailyAt !== undefined || args.days !== undefined);
}

// Why such a change waits for the owner's confirmation, or false. The stored
// prompt is put in front of every later review as the owner's instruction,
// so it changes on the owner's own words only. It is read back when the
// owner's reply was a bare assent to a model-written check-in (always), and
// when the turn read text that is not the owner's and the owner's words ask
// for no change to the job the call names. "Change the check-in prompt to
// ..." or "pause the check-ins" runs at once for the check-in, and asks
// nothing of the stalled-session review.
function checkinJobChangeNeedsOwner(args, context) {
  if (!checkinJobChange(args) || !isOwnerPrincipal(context?.__owner)) return false;
  const turn = context?.__turn && typeof context.__turn === "object" ? context.__turn : null;
  if (!turn) return false;
  const what = SUPERVISOR_SCHEDULES.get(args.id).what;
  if (turn.modelCheckinPending === true && isBareAssent(turn.intent ?? "")) return `your reply agreed to a check-in a model wrote, and this would change ${what} itself`;
  if (turn.untrusted === true && !intentAsksScheduleChange(turn.intent ?? "", args.id)) return `this turn read text that is not yours, and your message did not plainly ask for a change to ${what}`;
  return false;
}

function requireScheduleOwner(context) {
  if (!isScheduleOwner(context)) throw new Error("Only the owner can view or change schedules.");
}

// The fleet computer's own refusal reads as if this computer gave it; say
// whose it is (an older fleet computer has no such schedule to offer).
// `name` is the schedule's.
const fleetComputerScheduleError = (name) => (error) => {
  throw new Error(`The fleet computer that runs "${name}" did not accept the request: ${String(error?.message ?? error).slice(0, 200)}`);
};

function scheduleSummary(job, extra = {}) {
  const next = job.nextRunAt ? new Date(job.nextRunAt) : null;
  return {
    id: job.id, name: job.name, task: job.task, enabled: job.enabled,
    schedule: describeSchedule(job),
    nextRunAt: job.nextRunAt,
    ...(next ? { nextRunLocal: next.toLocaleString("en-US", { weekday: "long", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }) } : {}),
    ...extra
  };
}

export function registerPebbleNotesTool(registry, runtime) {
  if (!registry || registry.has?.("search_pebble_notes")) return;
  registry.register({
    name: "search_pebble_notes",
    sideEffects: false,
    description: "Search or list private notes captured from the owner's Pebble Index 01 ring. Omit query to return the most recent notes.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional search keywords to match note titles, body text, or tags." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Maximum notes to return (default 10)." }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      const query = typeof args?.query === "string" ? args.query.trim() : "";
      const limit = Number.isFinite(Number(args?.limit)) ? Math.max(1, Math.min(50, Math.floor(Number(args.limit)))) : 10;
      const fallbackSearch = (all) => {
        if (!query) return [...all].reverse().slice(0, limit);
        const lower = query.toLowerCase();
        const tokens = lower.split(/\s+/).filter(Boolean);
        return all
          .map((n) => {
            const hay = `${n.title ?? ""} ${n.text ?? ""} ${(n.tags ?? []).join(" ")}`.toLowerCase();
            let score = hay.includes(lower) ? 3 : 0;
            for (const tok of tokens) if (hay.includes(tok)) score += 1;
            return { n, score };
          })
          .filter((x) => x.score > 0)
          .sort((a, b) => (b.score - a.score) || String(b.n.createdAt ?? "").localeCompare(String(a.n.createdAt ?? "")))
          .slice(0, limit)
          .map((x) => x.n);
      };

      let pebbleNotes = [];
      if (typeof runtime.pebblePeri?.searchNotes === "function") {
        pebbleNotes = runtime.pebblePeri.searchNotes({ query, limit });
      } else {
        const notesPath = path.join(runtime.dataDir ?? resolveDataDir(), "pebble", "peri-notes.json");
        pebbleNotes = fallbackSearch(readJsonFile(notesPath, { notes: [] })?.notes ?? []);
      }

      let intakeNotes = [];
      if (typeof runtime.textIntake?.searchNotes === "function") {
        intakeNotes = runtime.textIntake.searchNotes({ query, limit });
      } else {
        const intakeNotesPath = path.join(runtime.dataDir ?? resolveDataDir(), "intake", "notes.json");
        intakeNotes = fallbackSearch(readJsonFile(intakeNotesPath, { notes: [] })?.notes ?? []);
      }

      const merged = [...pebbleNotes, ...intakeNotes]
        .sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")))
        .slice(0, limit);
      return {
        count: merged.length,
        notes: merged.map((n) => ({
          id: n.id,
          title: n.title ?? null,
          text: n.text,
          source: n.source ?? "pebble-index",
          tags: Array.isArray(n.tags) ? n.tags : [],
          recordedAt: n.recordedAt ?? n.capturedAt ?? null,
          createdAt: n.createdAt ?? null
        }))
      };
    }
  });
}
