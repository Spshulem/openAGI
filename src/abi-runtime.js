import path from "node:path";
import { resolveDataDir } from "./data-dir.js";
import { AgentHost } from "./agent-host.js";
import { CodingSupervisor, registerCodingSupervisorTools } from "./coding-supervisor.js";
import { FleetSupervisor } from "./fleet/supervisor.js";
import { RemoteFleetSupervisor } from "./fleet/remote.js";
import { registerFleetTools } from "./fleet/tools.js";
import { FileBackedAgentStore } from "./agent-store.js";
import { CronScheduler, createDailyAdaptationReviewJob } from "./cron-scheduler.js";
import { DirectionalAdaptiveScrutiny } from "./directional-adaptive-scrutiny.js";
import { FileBackedCronScheduler } from "./file-backed-cron-scheduler.js";
import { FileBackedMemorySystem } from "./file-backed-memory-system.js";
import { FileBackedPropagationController } from "./file-backed-propagation-controller.js";
import { createAbiIntegration, IntegrationRegistry } from "./integration-registry.js";
import { fileURLToPath } from "node:url";
import { BudgetGuard, chatBudget } from "./budget-guard.js";
import { registerRizeIntegration } from "./integrations/rize.js";
import { registerLinearTaskSource } from "./integrations/linear-tasks.js";
import { registerInboxWatcher } from "./integrations/inbox-watcher.js";
import { registerIMessagePoller } from "./integrations/imessage-poller.js";
import { registerBuildBetterTaskSource } from "./integrations/buildbetter-tasks.js";
import { registerCalendarIntegration } from "./integrations/calendar.js";
import { registerWebSearchTools } from "./integrations/web-search.js";
import { GoogleClient, registerGoogleTools } from "./integrations/google.js";
import { registerSubagentTools } from "./subagent-tools.js";
import { VocaleoClient, registerVocaleoTools } from "./integrations/vocaleo.js";
import { WorkbenchClient, registerWorkbenchTools } from "./integrations/workbench.js";
import { registerImessageSearchTool } from "./integrations/imessage-search-tool.js";
import { createEmbedder } from "./embeddings.js";
import { McpRegistry } from "./mcp-registry.js";
import { MemoryCondenser } from "./memory-condenser.js";
import { ObservationStore } from "./observation-store.js";
import { buildAmbientDigest } from "./ambient-digest.js";
import { OutcomeStore } from "./outcome-store.js";
import { SessionIndex } from "./session-index.js";
import { resolveAutoUpdateSchedule } from "./self-update.js";
import { Introspector } from "./introspector.js";
import { PatternMiner } from "./pattern-miner.js";
import { SessionMiner } from "./session-miner.js";
import { IMessageExtractor } from "./imessage-extractor.js";
import { TaskSweep } from "./task-sweep.js";
import { BacklogTriage, summarizeTriagePass } from "./backlog-triage.js";
import { ProactiveObserver } from "./proactive-observer.js";
import { TaskStore } from "./task-store.js";
import { PendingActionStore } from "./pending-actions.js";
import { ComputerUseLog } from "./computer-use-log.js";
import { ClarificationStore } from "./clarification-store.js";
import { DraftStore } from "./draft-store.js";
import { GroundedOutcomes } from "./learning/grounded-outcomes.js";
import { createLearnedModelClient } from "./learning/organ-client.js";
import { LEARNED_HEADS, learnedModeFor } from "./learning/learned-scores.js";
import { ClusterStats } from "./learning/cluster-stats.js";
import { specialistExperimentVerdicts } from "./learning/specialist-experiment.js";
import { registerComputerUseTools, isComputerUseEnabled } from "./integrations/computer-use.js";
import { SuggestionFeedback } from "./suggestion-feedback.js";
import { ScrutinyFitter } from "./scrutiny-fitter.js";
import { SkillReplay } from "./skill-replay.js";
import { ScrutinyPanel } from "./scrutiny-panel.js";
import { SpecialistRouter } from "./specialist-router.js";
import { TunnelWatcher } from "./tunnel-watcher.js";
import { VectorStore } from "./vector-store.js";
import { OutreachStore } from "./outreach-store.js";
import { describeSchedule } from "./scheduled-prompt.js";
import { OutreachMapper } from "./outreach-mapper.js";
import { loadOutreachConfig } from "./outreach-config.js";
import { surfaceStalledTasks } from "./outreach-stalled.js";
import { composeDigest, deliverDigest } from "./outreach-digest.js";
import { MemorySystem } from "./memory-system.js";
import { PropagationController } from "./propagation-controller.js";
import { SkillRegistry } from "./skills.js";
import { formatSupervisorSkillSeedSummary, seedSupervisorSkills } from "./supervisor-skills.js";
import { logOperationalEvent } from "./operational-log.js";
import { installMobileCronFilter, isMobileProfile } from "./mobile-profile.js";
import { registerCoreTools, ToolRegistry } from "./tool-registry.js";
import { registerDefaultWorkflows, WorkflowRegistry } from "./workflow-registry.js";
import { applyPersona } from "./persona.js";
import { createId, nowIso, summarizeText } from "./utils.js";
import { registerLocalFileHandoffTool } from "./fleet/local-file-handoff.js";
import { MediaStore } from "./media-store.js";
import { buildChiefOfStaffBriefPrompt, isPortfolioBriefJob, scheduledPortfolioCadence } from "./fleet/brief.js";
import { CHECKIN_INTERVAL_MS, CHECKIN_JOB_ID, CHECKIN_JOB_KIND, CHECKIN_JOB_NAME, CHECKIN_JOB_TASK, CHECKIN_JOB_TIMEOUT_MS, DEFAULT_CHECKIN_PROMPT, isSupervisorCheckinJob } from "./fleet/checkin-compose.js";
import { DEFAULT_STALL_REVIEW_PROMPT, STALL_REVIEW_INTERVAL_MS, STALL_REVIEW_JOB_ID, STALL_REVIEW_JOB_KIND, STALL_REVIEW_JOB_NAME, STALL_REVIEW_JOB_TASK, STALL_REVIEW_JOB_TIMEOUT_MS, isStallReviewJob } from "./fleet/stall-review.js";

const AUTOPILOT_DEFAULT_PROMPT = `Autopilot pulse. Look at what's recent — sessions, memory, scheduled jobs, MCP tools you have access to.
Decide if anything needs action right now: a follow-up to send, a memory to record, a schedule to set, a check to run.
- If yes: take the action by calling tools (use \`send_message\` to reach the user, \`schedule_message\` to defer, \`remember\` for facts).
- If nothing needs doing, reply with exactly one short sentence describing what you observed and "standing by".
Do not invent work. Be conservative — fewer actions, higher signal.`;

// Default pulse that actually drains the agent's queue. Without this
// being scheduled by default, the agent queue ("things I committed to
// do for the user") would just sit there waiting. Fires every 30 min,
// queue-first: pull the next task, work it via tools, complete or update.
// Conservative on the empty path so we don't burn LLM cycles inventing
// work. Users who want a different cadence can edit the cron job in
// the dashboard; setting it to disabled turns the autopilot off entirely.
const AGENT_COMPLETION_RULE = `once the ENTIRE goal is verified. Preserve the original scope and acceptance criteria. A block, partial PR, draft or sent handoff is not completion. Record real blocks with move_task (status blocked), not complete_task.
   - For a claimed plan-action monitoring task blocked solely by the selected fleet computer being offline, call move_task with status blocked and waitForFleet true, leaving the brief intact. Never use this for a hold, an approval, an ambiguous send or an execution failure.`;

const AGENT_RESULT_SUMMARY_RULE = `   - When calling \`complete_task\`, pass a concise \`summary\` with the actual answer, findings, or outcome (especially for questions, lookups, and Pebble/intake tasks with \`reportBack: true\`, where your \`summary\` is delivered back to the user).`;

const AGENT_PULSE_PROMPT = `Agent autopilot pulse. Drain your queue and advance active goals until their Definition of Done is genuinely met.

1. Call \`agent_pick_next\` to get the highest-priority task you've committed to do (and check \`list_goals\` if multi-batch goals are active).
2. If there's a task: work on it. Use tools as needed (\`recall\`, \`run_mcp_tool\`, \`send_message\`, \`schedule_message\`, \`verify_goal_progress\`, etc).
   - **CRITICAL CONTINUATION RULE (Never Stop After 10 Items):** If the user's goal covers an exhaustive set (e.g. "clean ALL my emails", "go through all 888 issues", "verify all 10 customer questions"), processing one batch of 5-20 items is NOT completion. Update progress via \`verify_goal_progress\` (recording \`cursor.processed\`, \`cursor.remaining\`, and \`cursor.lastCursorToken\`) or \`move_task\` so the next pulse automatically continues the next batch until \`remaining === 0\` and \`doneCriteria\` is verified. Only call \`complete_task\` ${AGENT_COMPLETION_RULE}
${AGENT_RESULT_SUMMARY_RULE}
   - DRAFT-ONLY & HARD RED LINES: Never merge PRs, deploy to production, send external emails/messages to customers, or spend money without explicit owner confirmation. Prepare drafts (\`save_draft\`) for human review when external sends are needed.
3. If the queue is empty (\`{task: null}\`): you don't need to invent work. Glance at recent sessions only if something obviously needs a follow-up — otherwise reply "standing by" in one sentence and stop.

The user is not in this conversation — the only output that matters is what you DO via tools, not what you say. Take no action if you have no committed work; do not summarize, do not editorialize.`;

const HARSH_REVIEW_PROMPT = `Weekly harsh review. Be skeptical and direct, not generous.

1. Call \`recall\` for "this week" and surface the most repeated themes.
2. Call \`list_sessions\` and judge: which conversations went somewhere, which fizzled?
3. Look at any specialists you've spawned — are they earning their keep, or should they be retired?
4. Are any scheduled jobs noise (firing without producing useful output)?
5. Did the user push back on or ignore anything you sent?

Output four short bullets:
- KEEP: what worked
- KILL: what to retire / unschedule (use the retire/cancel tools when sure)
- CHANGE: what to recalibrate
- ASK: what you genuinely need the user to clarify

No generalities. Cite specific session ids, job names, specialist ids.`;

// B3 (docs/scope/abi-completion.md:116-127): the harsh review runs under a
// raised scrutiny act threshold (0.68 -> 0.85) so the agent must clear a
// much higher bar before acting unprompted during its own self-review turn.
const HARSH_REVIEW_SCRUTINY_OVERRIDES = { act: 0.85 };

function nextSundayEvening() {
  const d = new Date();
  d.setHours(20, 0, 0, 0);
  const daysUntilSunday = (7 - d.getDay()) % 7;
  d.setDate(d.getDate() + (daysUntilSunday === 0 ? 7 : daysUntilSunday));
  return d;
}

function nextSundayMorning(hour = 5) {
  const d = new Date();
  d.setHours(hour, 0, 0, 0);
  const daysUntilSunday = (7 - d.getDay()) % 7;
  d.setDate(d.getDate() + (daysUntilSunday === 0 ? 7 : daysUntilSunday));
  return d;
}

export class AbiRuntime {
  constructor(options = {}) {
    this.context = {
      name: "OpenAGI ABI",
      goalAlignment: 0.8,
      strategicFit: 0.75,
      policyFit: 0.82,
      environmentalPressure: 0.45,
      internalPressure: 0.55,
      ...(options.context ?? {})
    };
    this.integrations = options.integrations ?? new IntegrationRegistry();
    this.workflows = options.workflows ?? registerDefaultWorkflows(new WorkflowRegistry());
    this.memory = options.memory ?? new MemorySystem(options.memoryOptions);
    this.scrutiny = options.scrutiny ?? (options.scrutinyMode === "single"
      ? new DirectionalAdaptiveScrutiny(options.scrutinyOptions)
      : new ScrutinyPanel(options.scrutinyOptions));
    this.propagation = options.propagation ?? new PropagationController(options.propagationOptions);
    this.cron = options.cron ?? new CronScheduler();
    this.mcp = options.mcp ?? new McpRegistry(options.mcpOptions ?? {});
    this.tools = options.tools ?? new ToolRegistry();
    this.mcp.bindToolRegistry(this.tools);
    // Pending-action queue: tools flagged needsConfirmation route through
    // here so the user can approve/deny before the agent's intent runs.
    this.pendingActions = options.pendingActions ?? new PendingActionStore({
      dir: options.dataDir ? path.join(options.dataDir, "pending-actions") : undefined,
      ...(options.pendingActionStoreOptions ?? {})
    });
    this.tools.bindPendingActions(this.pendingActions);
    // Computer-use log is always allocated so the dashboard can render the
    // log surface even when the feature is off (showing zero sessions).
    // The actual tools only register when OPENAGI_COMPUTER_USE=1.
    this.computerUseLog = options.computerUseLog ?? new ComputerUseLog({
      dir: options.dataDir ? path.join(options.dataDir, "computer-use") : undefined
    });
    const resolvedMediaDataDir = options.dataDir ?? resolveDataDir();
    this.mediaStore = options.mediaStore ?? new MediaStore({
      dataDir: resolvedMediaDataDir,
      mediaDir: path.join(resolvedMediaDataDir, "media"),
      ...(options.mediaStoreOptions ?? {})
    });
    this.skills = options.skills ?? null;
    this.budget = options.budget ?? new BudgetGuard(options.budgetOptions ?? {});
    // Optional learned scoring service (Executive Organ v3.1 API via
    // OPENAGI_ORGAN_API_URL, or legacy loopback ModelClient via OPENAGI_MODEL_URL).
    // Completely inert unless configured.
    this.modelClient = options.modelClient ?? createLearnedModelClient();
    // Learned keep-scores for memory decay and eviction (shadow by default,
    // nothing at all without the service). Set once the client exists.
    const memoryMode = learnedModeFor("memory", this.modelClient);
    if (memoryMode !== "off" && this.memory instanceof MemorySystem) {
      this.memory.learnedMode = memoryMode;
      this.memory.keepScoresUsable = () => this.modelClient.usable(LEARNED_HEADS.keep);
      if (typeof this.modelClient?.onMemoryOutcome === "function") {
        this.memory.onMemoryOutcome = (ev) => this.modelClient.onMemoryOutcome(ev);
      }
    }
    // Per-topic grades for need-based spawning; created on first use, and
    // only while OPENAGI_LEARNED_PROPAGATION is not off (learnedClusterStats).
    this.clusterStats = options.clusterStats ?? null;
    this.learningDir = options.dataDir ? path.join(options.dataDir, "learning") : undefined;
    this.modelUpgradeDir = options.dataDir ?? resolveDataDir();
    this.outcomes = options.outcomes ?? new OutcomeStore(options.outcomeOptions ?? {});
    this.observations = options.observations ?? new ObservationStore(options.observationOptions ?? {});
    // FTS5 index over the agent's own chat transcripts, so search_sessions can
    // answer "what did we decide about X?" from the raw conversation record.
    // Lives next to the transcripts at <dataDir>/agent-host/session-index.db.
    this.sessionIndex = options.sessionIndex ?? new SessionIndex({
      dir: options.dataDir ? path.join(options.dataDir, "agent-host") : undefined,
      ...(options.sessionIndexOptions ?? {})
    });
    // When an outcome resolves, push the quality into the matching specialist's running mean
    // and feed online outcomes back to the optional Organ client.
    this.outcomes.onResolve = (outcome) => {
      const specialistId = outcome.metadata?.specialistId;
      if (specialistId && typeof outcome.qualityScore === "number") {
        this.propagation.recordOutcomeQuality?.(specialistId, outcome.qualityScore);
      }
      this.modelClient?.onOutcomeGraded?.(outcome);
    };
    // Grounded grades (what happened to the work) feed the specialist's quality
    // and close the loop on any configured Organ API streams.
    this.outcomes.onGrounded = (outcome, previous) => {
      const specialistId = outcome.metadata?.specialistId;
      if (specialistId && typeof outcome.groundedScore === "number") {
        this.propagation.recordGroundedQuality?.(specialistId, outcome.groundedScore, previous);
      }
      this.modelClient?.onOutcomeGraded?.(outcome);
    };
    this.outcomes.onFeedback = (outcome, previous) => {
      const specialistId = outcome.metadata?.specialistId;
      if (specialistId && typeof outcome.qualityScore === "number") {
        this.propagation.replaceOutcomeQuality?.(specialistId, previous?.previousQualityScore, outcome.qualityScore);
      }
      this.modelClient?.onOutcomeGraded?.(outcome);
    };
    this.embedder = options.embedder ?? createEmbedder({ budgetGuard: this.budget, ...(options.embedderOptions ?? {}) });
    this.vectorStore = options.vectorStore ?? new VectorStore({ embedder: this.embedder, ...(options.vectorStoreOptions ?? {}) });
    if (typeof this.propagation.bindVectorStore === "function") this.propagation.bindVectorStore(this.vectorStore);
    if (typeof this.memory.bindVectorStore === "function") this.memory.bindVectorStore(this.vectorStore);
    this.specialistRouter = options.specialistRouter ?? new SpecialistRouter({ vectorStore: this.vectorStore, ...(options.routerOptions ?? {}) });
    this.condenser = options.condenser ?? new MemoryCondenser({ runtime: this, ...(options.condenserOptions ?? {}) });
    this.scrutinyFitter = options.scrutinyFitter ?? new ScrutinyFitter({
      runtime: this,
      // Root persisted weights under the runtime's data dir (not the global
      // resolveDataDir default), so a custom createDurableRuntime({dataDir})
      // keeps its calibration with the rest of its state.
      dir: options.dataDir ? path.join(options.dataDir, "scrutiny") : undefined,
      ...(options.scrutinyFitterOptions ?? {})
    });
    this.introspector = options.introspector ?? new Introspector({ runtime: this });
    this.tunnelWatcher = options.tunnelWatcher ?? new TunnelWatcher(options.tunnelWatcherOptions ?? {});
    this.patternMiner = options.patternMiner ?? new PatternMiner({ runtime: this, dataDir: options.dataDir, ...(options.patternMinerOptions ?? {}) });
    this.sessionMiner = options.sessionMiner ?? new SessionMiner({ runtime: this, dataDir: options.dataDir, ...(options.sessionMinerOptions ?? {}) });
    this.imessageExtractor = options.imessageExtractor ?? new IMessageExtractor({ runtime: this, dataDir: options.dataDir });
    this.proactiveObserver = options.proactiveObserver ?? new ProactiveObserver({ runtime: this, dataDir: options.dataDir, ...(options.proactiveObserverOptions ?? {}) });
    // Story 3: closes the suggestion → outcome → next-suggestion loop.
    // Reads resolved suggestion history + user mute preferences, feeds
    // a compact summary into the observer's system prompt each pass.
    this.suggestionFeedback = options.suggestionFeedback ?? new SuggestionFeedback({ runtime: this, dataDir: options.dataDir });
    this.tasks = options.tasks ?? new TaskStore({ runtime: this, dataDir: options.dataDir, ...(options.taskStoreOptions ?? {}) });
    // Periodic task-list hygiene: dedupe, re-home to the right queue, cancel
    // stale auto-extracted items, archive old terminal tasks.
    this.taskSweep = options.taskSweep ?? new TaskSweep({ runtime: this });
    // Weekly backlog cleanup: retires suggestions/drafts that rules or a cheap
    // model pass can show are dead, and reports what still matters. See
    // backlog-triage.js — every resolution is evidenced and reversible.
    this.backlogTriage = options.backlogTriage ?? new BacklogTriage({
      runtime: this,
      dataDir: options.dataDir,
      ...(options.backlogTriageOptions ?? {})
    });
    // The "ask me" queue: ambiguous task-reconciliation outcomes become
    // questions instead of bad guesses. dataDir-scoped like other stores.
    this.clarifications = options.clarifications ?? new ClarificationStore({
      runtime: this,
      dir: options.dataDir ? `${options.dataDir}/clarifications` : undefined
    });
    // Where the agent's draft-only work lands for human review.
    this.drafts = options.drafts ?? new DraftStore({
      runtime: this,
      dir: options.dataDir ? `${options.dataDir}/drafts` : undefined
    });
    // Grades drafts, suggestions and agent-completed tasks by what the owner
    // did with them (see src/learning/grounded-outcomes.js).
    this.grounded = options.grounded ?? new GroundedOutcomes({ runtime: this });
    // Proactive outreach: store + mapper that turn existing runtime events
    // (drafts, suggestions, pending actions, clarifications) into a single
    // outreach feed. The event bus is late-bound by hosted-interface.js (this
    // runtime never assigns this.events in the constructor — it's defined non-
    // enumerably later), so the mapper is created here but only attaches once
    // events exist: guarded below, and re-attached via bindOutreachEvents().
    this.outreachConfig = loadOutreachConfig(options.dataDir);
    this.outreach = options.outreach ?? new OutreachStore({
      dir: options.dataDir ? path.join(options.dataDir, "outreach") : undefined,
      runtime: this
    });
    this.codingSupervisor = options.codingSupervisor ?? new CodingSupervisor({
      ...options.codingSupervisorOptions, dataDir: options.dataDir, runtime: this
    });
    // Watches every recent Codex/Claude/Conductor coding thread. The
    // constructor has no side effects; hosted-interface starts it on listen.
    this.fleetSupervisor = options.fleetSupervisor ?? (process.env.OPENAGI_FLEET_NODE
      ? new RemoteFleetSupervisor({ runtime: this, mediaStore: this.mediaStore, nodeId: process.env.OPENAGI_FLEET_NODE, dataDir: options.dataDir ?? resolveDataDir() })
      : new FleetSupervisor({ ...options.fleetSupervisorOptions, dataDir: options.dataDir, runtime: this, mediaStore: this.mediaStore }));
    if (this.outreachConfig.enabled) {
      this.outreachMapper = new OutreachMapper({ store: this.outreach, events: this.events });
      if (this.events) this.outreachMapper.attach();
    }
    this.skillReplay = options.skillReplay ?? new SkillReplay({ runtime: this, dataDir: options.dataDir, ...(options.skillReplayOptions ?? {}) });
    this.outputs = [];
    this.feedback = [];
    // Overlap guard state for tick(): the hosted-interface ticker fires
    // every 10s without awaiting, so a slow tick must cause later fires
    // to skip instead of stacking concurrent runs of the same jobs.
    this._tickInFlight = false;
    this._tickSkips = 0;

    // Mobile profile: default jobs a phone cannot run are not registered
    // (src/mobile-profile.js). Restored after integrations register below.
    const mobileProfile = isMobileProfile();
    const restoreCronAddJob = mobileProfile ? installMobileCronFilter(this.cron) : null;
    if (options.registerDefaults !== false) {
      this.integrations.register(createAbiIntegration());
      this.cron.addJob(createDailyAdaptationReviewJob());
      this.cron.addJob({
        id: "daily-memory-condense",
        name: "Daily memory condensation",
        enabled: true,
        task: "condense",
        dailyAt: "03:30"
      });
      // Cadence is env-tunable: autopilot pulses carry a large prompt, so on a
      // metered model the interval is the single biggest cost lever. Default
      // 30 min; set OPENAGI_AUTOPILOT_INTERVAL_MIN to slow it (e.g. 120 = 2h).
      const autopilotMin = Number(process.env.OPENAGI_AUTOPILOT_INTERVAL_MIN) || 30;
      const existingPulse = this.cron.jobs?.get?.("agent-pulse") ?? null;
      // Match previous built-in wordings exactly; do not overwrite custom instructions.
      const previousPulseV2 = AGENT_PULSE_PROMPT.replace(`\n${AGENT_RESULT_SUMMARY_RULE}`, "");
      const previousPulseV1 = previousPulseV2.replace(
        AGENT_COMPLETION_RULE,
        "once the ENTIRE goal is satisfied or blocked on a hard owner red line."
      );
      const savedPrompt = String(existingPulse?.input?.prompt ?? "");
      const upgradeLegacyPulse = Boolean(
        existingPulse && (
          !savedPrompt.includes("verify_goal_progress")
          || savedPrompt === previousPulseV1
          || savedPrompt === previousPulseV2
        )
      );
      if (upgradeLegacyPulse && typeof this.cron.updateJob === "function") {
        // Upgrade only the prompt: the owner's saved cadence, timeout, enabled
        // state, and next run stay exactly as they were configured.
        this.cron.updateJob("agent-pulse", {
          input: { ...(existingPulse.input ?? {}), prompt: AGENT_PULSE_PROMPT, requireQueuedWork: true }
        });
      } else {
        this.cron.addJob({
          id: "agent-pulse",
          name: `Agent autopilot — drain agent queue every ${autopilotMin} min`,
          enabled: existingPulse ? existingPulse.enabled !== false : true,
          replace: upgradeLegacyPulse,
          task: "autopilot",
          intervalMs: autopilotMin * 60 * 1000,
          ...(existingPulse?.nextRunAt ? { nextRunAt: existingPulse.nextRunAt } : {}),
          ...(existingPulse?.createdAt ? { createdAt: existingPulse.createdAt } : {}),
          input: {
            agentId: "main",
            prompt: AGENT_PULSE_PROMPT,
            // Only fire (spend a base-model call) when there's queued agent work.
            requireQueuedWork: true
          }
        });
      }
      this.cron.addJob({
        id: "weekly-harsh-review",
        name: "Weekly harsh review",
        enabled: true,
        task: "autopilot",
        intervalMs: 7 * 24 * 60 * 60 * 1000,
        nextRunAt: nextSundayEvening().toISOString(),
        input: {
          agentId: "main",
          prompt: HARSH_REVIEW_PROMPT,
          scrutinyOverrides: HARSH_REVIEW_SCRUTINY_OVERRIDES
        }
      });
      this.cron.addJob({
        id: "daily-retirement-sweep",
        name: "Daily specialist retirement sweep",
        enabled: true,
        task: "retirement-sweep",
        dailyAt: "04:00"
      });
      // Self-update: automatically enabled every 10 minutes on supervised Linux
      // services (systemd sets INVOCATION_ID) unless explicitly disabled with
      // OPENAGI_AUTO_UPDATE=0; opt-in via OPENAGI_AUTO_UPDATE=1 elsewhere.
      const autoUpdateCfg = resolveAutoUpdateSchedule(process.env, process.platform);
      const existingSelfUpdate = this.cron.listJobs().find((job) => job.id === "self-update") ?? null;
      if (!existingSelfUpdate) {
        this.cron.addJob({
          id: "self-update",
          name: "Self-update (fast-forward + restart when a new version ships)",
          enabled: autoUpdateCfg.enabled,
          task: "self-update",
          ...(autoUpdateCfg.dailyAt ? { dailyAt: autoUpdateCfg.dailyAt } : { intervalMs: autoUpdateCfg.intervalMs })
        });
      } else if (
        autoUpdateCfg.enabled
        && existingSelfUpdate.enabled === false
        && existingSelfUpdate.lastRunAt == null
        && existingSelfUpdate.dailyAt === "04:30"
        && !existingSelfUpdate.intervalMs
      ) {
        this.cron.updateJob("self-update", {
          enabled: true,
          dailyAt: autoUpdateCfg.dailyAt ?? null,
          intervalMs: autoUpdateCfg.dailyAt ? null : autoUpdateCfg.intervalMs
        });
      }
      // Ambient capture is the only store in the system with unbounded growth:
      // observation-store.js documented "caller (autopilot job) prunes old rows
      // by date" and no such caller was ever registered, so a live install
      // reached 1.26 GiB of screen OCR. 05:15 is deliberately AFTER the 02:30
      // nightly miner (which reads a 28-day window) and off every other slot, so
      // retention never shares a tick with another job.
      // Daily: list the models the owner's keys can reach and suggest newer
      // ones (or flag a configured model that no longer exists). Read-only
      // against the provider; never changes config.
      this.cron.addJob({
        id: "model-upgrade-check",
        name: "Daily check for newer models (suggests, never switches)",
        enabled: true,
        task: "model-upgrade-check",
        dailyAt: "05:35"
      });
      this.cron.addJob({
        id: "grounded-sweep",
        name: "Daily grading of drafts, suggestions and agent tasks by what happened",
        enabled: true,
        task: "grounded-sweep",
        dailyAt: "04:45"
      });
      // Randomized specialist comparison: registered only while the router
      // runs in experiment mode. Sets each specialist's experimentVerdict,
      // which the retirement sweep acts on.
      if (this.specialistRouter?.mode === "experiment") {
        this.cron.addJob({
          id: "specialist-experiment",
          name: "Daily verdicts for the randomized specialist comparison",
          enabled: true,
          task: "specialist-experiment",
          dailyAt: "04:55"
        });
      }
      // Manual only: run it from the dashboard or POST /cron/grounded-backfill/run
      // with input { apply: true }. Without apply it reports what it would grade.
      this.cron.addJob({
        id: "grounded-backfill",
        name: "One-time grading of work resolved before grading existed (manual)",
        enabled: false,
        task: "grounded-backfill",
        dailyAt: "04:50"
      });
      this.cron.addJob({
        id: "observation-retention",
        name: "Daily observation retention — prune expired capture, reclaim disk",
        enabled: true,
        task: "observation-retention",
        dailyAt: "05:15"
      });
      this.cron.addJob({
        id: "weekly-scrutiny-fit",
        name: "Weekly scrutiny weight fit",
        enabled: true,
        task: "scrutiny-fit",
        intervalMs: 7 * 24 * 60 * 60 * 1000,
        nextRunAt: nextSundayMorning().toISOString()
      });
      const existingNightlyPatternJob = this.cron.listJobs().find((job) => job.id === "nightly-pattern-mine") ?? null;
      const existingHourlyPatternJob = this.cron.listJobs().find((job) => job.id === "hourly-pattern-mine") ?? null;
      this.cron.addJob({
        id: "nightly-pattern-mine",
        name: "Nightly deep activity workflow miner",
        enabled: true,
        task: "pattern-mine",
        dailyAt: "02:30",
        input: { maxCandidates: 5, mode: "deep" }
      });
      // Fast workflow-learning pass. The ambient digest above is deliberately
      // only a cheap app-count heartbeat; it does not preserve action order.
      // Run the semantic/action sequence miner separately every hour so a
      // newly repeated workflow can surface while it is still useful, while
      // retaining the nightly pass for day/week recalculation. A new job id
      // is intentional: FileBackedCronScheduler preserves existing jobs, so
      // deployed installs pick this cadence up without rewriting the user's
      // enabled/disabled choice for the nightly job.
      const configuredPatternMineMin = Number(process.env.OPENAGI_PATTERN_MINE_INTERVAL_MIN);
      const patternMineMin = Number.isFinite(configuredPatternMineMin) && configuredPatternMineMin >= 15
        ? configuredPatternMineMin
        : 60;
      this.cron.addJob({
        id: "hourly-pattern-mine",
        name: `Continuous activity workflow miner every ${patternMineMin} min`,
        // A deployed user who disabled the old miner likely did so for
        // privacy/cost reasons. Carry that preference into the new faster job
        // instead of silently re-enabling observation mining.
        enabled: existingNightlyPatternJob ? existingNightlyPatternJob.enabled !== false : true,
        task: "pattern-mine",
        intervalMs: patternMineMin * 60 * 1000,
        input: { maxCandidates: 2, mode: "continuous" }
      });
      // Once the new job exists, an explicit env setting is authoritative on
      // later boots. Preserve dashboard/manual edits when the env is absent.
      if (existingHourlyPatternJob && process.env.OPENAGI_PATTERN_MINE_INTERVAL_MIN && existingHourlyPatternJob.intervalMs !== patternMineMin * 60 * 1000) {
        this.cron.updateJob("hourly-pattern-mine", {
          name: `Continuous activity workflow miner every ${patternMineMin} min`,
          intervalMs: patternMineMin * 60 * 1000,
          input: { maxCandidates: 2, mode: "continuous" }
        });
      }
      this.cron.addJob({
        id: "nightly-session-mine",
        name: "Nightly chat-session skill miner",
        enabled: true,
        task: "session-mine",
        dailyAt: "03:30"
      });
      // Lighter hourly pass so new patterns surface within ~hour of forming
      // rather than waiting until the nightly run.
      this.cron.addJob({
        id: "hourly-session-mine",
        name: "Hourly chat-session skill miner",
        enabled: true,
        task: "session-mine",
        intervalMs: 60 * 60 * 1000
      });
      // Proactive iMessage extraction: scan newly-captured texts for follow-ups,
      // events, and links. Cheap (early-returns when no new messages; nano tier
      // otherwise). Tunable via OPENAGI_IMESSAGE_EXTRACT_MIN (default 15 min).
      const extractMin = Number(process.env.OPENAGI_IMESSAGE_EXTRACT_MIN) || 15;
      this.cron.addJob({
        id: "imessage-extract",
        name: `iMessage extraction — surface follow-ups/events/links every ${extractMin} min`,
        enabled: true,
        task: "imessage-extract",
        intervalMs: extractMin * 60 * 1000
      });
      // Proactive observer — fast cadence so the agent reacts within
      // minutes when it sees something worth saying.
      this.cron.addJob({
        id: "proactive-observer",
        name: "Proactive observer (continuous skill/MCP suggester)",
        enabled: true,
        task: "proactive-observe",
        intervalMs: 10 * 60 * 1000
      });
      // Morning task digest — local 8am, fires a notification with the
      // pending today bucket so the user starts the day knowing what's
      // queued. Skipped silently if there are zero pending tasks.
      this.cron.addJob({
        id: "daily-task-digest",
        name: "Daily morning task digest",
        enabled: true,
        task: "task-digest",
        dailyAt: "08:00"
      });
      // Story 7: evening recap. Fires at 18:00 local, builds the daily
      // recap, fires a "daily-recap" event so the Mac app can show a
      // notification that taps into chat with the recap pre-loaded.
      this.cron.addJob({
        id: "daily-recap-evening",
        name: "Daily evening recap — what did you get done today",
        enabled: true,
        task: "daily-recap",
        dailyAt: "18:00"
      });
      // Morning counterpart: "here's what I'm going to do today + what I
      // can help with." Reads calendar, pending/carried-over tasks, call
      // commitments, and goals; fires a "daily-plan" event for the Mac app.
      this.cron.addJob({
        id: "daily-plan-morning",
        name: "Daily morning plan — what you're going to do today",
        enabled: true,
        task: "daily-plan",
        dailyAt: "08:00"
      });
      // Story 9: Sunday rollup. Pulls the last 7 daily retros from
      // long-tier memory and condenses into one "week of <date>"
      // entry the observer can lean on for multi-week narrative.
      this.cron.addJob({
        id: "weekly-retrospective",
        name: "Weekly retrospective — roll up 7 daily retros",
        enabled: true,
        task: "weekly-retrospective",
        intervalMs: 7 * 24 * 60 * 60 * 1000,
        nextRunAt: nextSundayEvening().toISOString(),
        input: { agentId: "main" }
      });
      // Story 10: mid-horizon observer. Daily at 17:30 (right before
      // the evening recap so its proposals appear in today's themes).
      // Different prompt + 7-day lookback; output tagged
      // source: "weekly-observer" so the dashboard can distinguish.
      this.cron.addJob({
        id: "weekly-project-scan",
        name: "Mid-horizon observer — 7-day project threads",
        enabled: true,
        task: "weekly-project-scan",
        dailyAt: "17:30"
      });
      // Due-date reminders — every 15 min, check if any task crossed its
      // dueDate since the last check. Fires a 'task-reminder' event the
      // SSE relay + Mac notify pipeline picks up.
      this.cron.addJob({
        id: "task-reminders",
        name: "Due-date reminders for user tasks",
        enabled: true,
        task: "task-reminders",
        intervalMs: 15 * 60 * 1000
      });
      // Observation-driven task lifecycle — every 15 min, scan recent
      // OCR against pending tasks and auto-complete / mark in-progress
      // when there's strong evidence. Conservative thresholds; the user
      // can always revert via the dashboard.
      this.cron.addJob({
        id: "task-activity-scan",
        name: "Auto-detect task completion / progress from screen",
        enabled: true,
        task: "task-activity-scan",
        intervalMs: 15 * 60 * 1000
      });
      // Task-list hygiene — dedupe, re-home to the right queue (agent vs
      // user), cancel stale auto-extracted items, archive old terminal
      // tasks. Tunable via OPENAGI_TASK_SWEEP_MIN (default 60 min).
      const sweepMin = Number(process.env.OPENAGI_TASK_SWEEP_MIN) || 60;
      this.cron.addJob({
        id: "task-sweep",
        name: `Task-list hygiene — dedupe / re-home / archive every ${sweepMin} min`,
        enabled: true,
        task: "task-sweep",
        intervalMs: sweepMin * 60 * 1000
      });
      // The Supervisor's check-in, as a schedule the owner can see, edit,
      // pause and run: its stored prompt is the instruction for the review
      // of open decisions. Added without replace, so an edited prompt and a
      // paused state survive a restart. A run with nothing to review asks
      // no model (FleetSupervisor.runScheduledCheckin).
      //
      // The row carries its own task name. Code from before this job existed
      // runs a "prompt" row as an ordinary scheduled prompt and skips a task
      // it does not know, so older code started on this data directory
      // leaves the row alone. A row stored as "prompt" by an earlier build
      // is converted here; its prompt, paused state and interval are kept.
      if (typeof this.fleetSupervisor?.runScheduledCheckin === "function") {
        const stored = this.cron.listJobs().find((job) => job.id === CHECKIN_JOB_ID) ?? null;
        if (!stored) {
          this.cron.addJob({
            id: CHECKIN_JOB_ID,
            name: CHECKIN_JOB_NAME,
            enabled: true,
            task: CHECKIN_JOB_TASK,
            intervalMs: CHECKIN_INTERVAL_MS,
            timeoutMs: CHECKIN_JOB_TIMEOUT_MS,
            input: { kind: CHECKIN_JOB_KIND, prompt: DEFAULT_CHECKIN_PROMPT }
          });
        } else if (stored.task !== CHECKIN_JOB_TASK || stored.input?.kind !== CHECKIN_JOB_KIND) {
          const prompt = typeof stored.input?.prompt === "string" && stored.input.prompt.trim() ? stored.input.prompt : DEFAULT_CHECKIN_PROMPT;
          this.cron.updateJob(CHECKIN_JOB_ID, { task: CHECKIN_JOB_TASK, input: { ...(stored.input ?? {}), kind: CHECKIN_JOB_KIND, prompt } });
        }
      }
      // The Supervisor's stalled-session review, as a second schedule the
      // owner can see, edit and pause: its stored prompt is the owner's
      // instruction for reading sessions that have stopped moving. Added
      // without replace, so an edited prompt and a paused state survive a
      // restart. It carries its own task name, which older code skips. A run
      // with nothing new to read asks no model
      // (FleetSupervisor.runScheduledStallReview).
      if (typeof this.fleetSupervisor?.runScheduledStallReview === "function" && !this.cron.listJobs().some((job) => job.id === STALL_REVIEW_JOB_ID)) {
        this.cron.addJob({
          id: STALL_REVIEW_JOB_ID,
          name: STALL_REVIEW_JOB_NAME,
          enabled: true,
          task: STALL_REVIEW_JOB_TASK,
          intervalMs: STALL_REVIEW_INTERVAL_MS,
          timeoutMs: STALL_REVIEW_JOB_TIMEOUT_MS,
          input: { kind: STALL_REVIEW_JOB_KIND, prompt: DEFAULT_STALL_REVIEW_PROMPT }
        });
      }
      // Daily deterministic cleanup drains legacy duplicate/dead suggestions
      // in bounded reversible passes. BacklogTriage caps and budget-bounds the
      // daily LLM judgement phase so a legacy queue drains without an
      // unbounded spend. 05:45 stays clear of observation retention
      // and the nightly miners, then lands before the morning plan reads the
      // review queue.
      const existingBacklogTriageJob = this.cron.listJobs().find((job) => job.id === "backlog-triage") ?? null;
      this.cron.addJob({
        id: "backlog-triage",
        name: "Daily backlog hygiene — retire duplicates and review relevance",
        enabled: true,
        task: "backlog-triage",
        dailyAt: "05:45"
      });
      // FileBackedCronScheduler preserves existing rows. Upgrade the old
      // weekly default without changing a user's enabled/disabled choice.
      if (existingBacklogTriageJob?.intervalMs === 7 * 24 * 60 * 60 * 1000) {
        this.cron.updateJob("backlog-triage", {
          name: "Daily backlog hygiene — retire duplicates and review relevance",
          intervalMs: null,
          dailyAt: "05:45",
          ...(existingBacklogTriageJob.enabled ? {} : { nextRunAt: null })
        });
      }
      this.cron.addJob({
        id: "outreach-digest",
        name: `Outreach digest every ${this.outreachConfig.cadenceHours}h`,
        enabled: this.outreachConfig.enabled,
        task: "outreach-digest",
        intervalMs: this.outreachConfig.cadenceHours * 60 * 60 * 1000
      });
      // G1: hourly rollup of the ambient observation stream into ONE ABI
      // signal (see runAmbientDigest). Deterministic, no LLM, and quiet when
      // idle — buildAmbientDigest returns null when the window has no
      // activity rows, so an idle machine produces no signal and no memory
      // write.
      this.cron.addJob({
        id: "ambient-digest",
        name: "Hourly ambient observation digest",
        enabled: true,
        task: "ambient-digest",
        intervalMs: 60 * 60 * 1000
      });
      registerCoreTools(this.tools, this);
      registerSubagentTools(this.tools, this);
      if (!mobileProfile) registerCodingSupervisorTools(this.tools, this.codingSupervisor);
      // Read-only fleet_status / fleet_thread. this.fleetSupervisor is
      // constructed above, before this block runs.
      registerFleetTools(this.tools, this.fleetSupervisor);
      // One owner-approved file or folder from a paired computer into one
      // coding chat (local-file-handoff.js).
      if (!mobileProfile) registerLocalFileHandoffTool(this.tools, this);
      // Computer-use tools register only when explicitly opted-in via env
      // (OPENAGI_COMPUTER_USE=1). Default install doesn't expose them so
      // an LLM can't accidentally try to drive the user's screen. The
      // dashboard's toggle can flip this at runtime without a restart;
      // see /computer-use/toggle in hosted-interface.js.
      if (!mobileProfile && isComputerUseEnabled()) {
        registerComputerUseTools(this.tools, this);
      }
    }

    if (options.skills !== false && !this.skills) {
      const bundled = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "examples", "skills");
      const userDir = options.skillsDir ?? null;
      const dirs = [bundled];
      if (userDir) dirs.push(userDir);
      this.skills = new SkillRegistry({ runtime: this, dirs });
    }

    if (options.integrations !== false) {
      this.vocaleo = options.vocaleoClient ?? new VocaleoClient({ dataDir: options.dataDir });
      registerVocaleoTools(this, this.vocaleo);
      this.workbench = options.workbenchClient ?? new WorkbenchClient({ dataDir: options.dataDir });
      if (this.workbench.configured) registerWorkbenchTools(this, this.workbench);
      registerRizeIntegration(this);
      // Calendar via secret ICS feed — env-gated on CALENDAR_ICS_URL.
      // Feeds reconciliation ("did the meeting happen?") + daily planner.
      registerCalendarIntegration(this);
      this.google = options.googleClient ?? new GoogleClient();
      registerGoogleTools(this.tools, this.google);
      // Linear is env-gated — silently no-ops if LINEAR_API_KEY isn't set.
      registerLinearTaskSource(this);
      // BuildBetter is env-gated too. Needs BUILDBETTER_API_KEY plus either
      // BUILDBETTER_USER_EMAIL or BUILDBETTER_USER_NAME so it knows which
      // attendee's action items to pull.
      registerBuildBetterTaskSource(this);
      // Inbox watcher always runs — it just polls a local dir; if nothing's
      // dropped in there it returns { processed: 0 } and moves on. Sources
      // like reMarkable / Obsidian / Bear can sync into .openagi/inbox/.
      registerInboxWatcher(this);
      // iMessage chat.db poller. Off by default — requires explicit
      // IMESSAGE_ENABLED=1 + a self-handle, and macOS Full Disk Access.
      // The source attaches to runtime even when disabled so the dashboard
      // can render the toggle + permission status.
      if (!mobileProfile) registerIMessagePoller(this);
      // Web search tools (web_search / fetch_url). Always registered; web_search
      // returns a clear "no provider configured" error until a key is set.
      registerWebSearchTools(this);
      // search_imessages — only when an iMessage node (a Mac running
      // `openagi imessage-server`) is configured via OPENAGI_IMESSAGE_NODE.
      registerImessageSearchTool(this);
    }
    restoreCronAddJob?.();
  }

  processIntegrationEvent(source, payload) {
    const signals = this.integrations.ingest(source, payload);
    return signals.map((signal) => this.processSignal(signal));
  }

  processSignal(signal, options = {}) {
    const scope = options.scope ?? "main";
    // Use the same evidence for pre-decision recall and subsequent storage.
    // Accepted JSON bodies must not collapse to "[object Object]" in queries.
    const body = signal.content != null && typeof signal.content === "object"
      ? JSON.stringify(signal.content)
      : signal.content;
    const workflow = this.workflows.select(signal);
    const memoryHits = options.isolatedContext ? [] : this.memory.retrieve([signal.summary, body, ...(signal.tags ?? [])]
      .filter((part) => part != null && part !== "")
      .join(" "), {
      limit: 6,
      scope
    });
    // signal.learned (agent-host messageToSignal) exists only when a learned
    // use is on. A learned scrutiny value is passed only when it may act: a
    // live flag and a usable head. Otherwise the rule score stands.
    const learned = signal.learned ?? null;
    const learnedValue = learned?.mode === "live"
      && learnedModeFor("scrutiny", this.modelClient) === "live"
      && this.modelClient.usable(LEARNED_HEADS.value)
      ? (learned.value ?? null)
      : null;
    const scrutiny = this.scrutiny.evaluate({
      signal,
      workflow,
      memories: memoryHits,
      context: this.context,
      overrides: learned?.mode
        ? { ...(signal.scrutinyOverrides ?? {}), learnedValue }
        : signal.scrutinyOverrides ?? {}
    });
    if (learned?.mode) scrutiny.shadowLearnedValue = learned.value ?? null;

    const parentSpecialistId = options.parentSpecialistId ?? null;
    const propagationMode = learnedModeFor("propagation", this.modelClient);
    const clusterId = learned?.cluster ?? null;
    const propagationDecision = propagationMode === "off"
      ? this.propagation.shouldPropagate({ signal, scrutiny, memoryHits, parentSpecialistId })
      : this.propagation.shouldPropagate({
          signal,
          scrutiny,
          memoryHits,
          parentSpecialistId,
          clusterStats: clusterId !== null ? this.clusterStatsFor(clusterId) : null,
          learnedMode: propagationMode
        });
    const propagated =
      options.allowPropagation !== false && propagationDecision.decision && scrutiny.action !== "ignore"
        ? this.propagation.propagate({
            signal,
            workflow,
            scrutiny,
            tools: this.mcp.listTools(),
            parentSpecialistId
          })
        : { created: false, reason: propagationDecision.blockedBy ?? "not-needed", specialist: null };

    if (propagated.specialist && this.agentHost?.ensureSpecialistAgent) {
      this.agentHost.ensureSpecialistAgent(propagated.specialist, "main");
    }

    // Two reasons a signal is NOT committed to memory:
    //   - an 'ignore' verdict (forgetting low-signal noise is the point) —
    //     audit-logged via the signal-ignored event;
    //   - an ephemeral turn (setup-wizard connectivity test) — a round-trip
    //     check, not lived experience.
    let memoryItem = null;
    if (scrutiny.action === "ignore") {
      this.events?.emit?.("signal-ignored", {
        at: nowIso(),
        signalId: signal.id,
        source: signal.source,
        summary: signal.summary,
        score: scrutiny.score
      });
    } else if (!options.ephemeral && !options.isolatedContext && options.memoryWrite !== false) {
      memoryItem = this.memory.remember(
        {
          source: signal.source,
          // Match the caller's retrieval scope; specialist evidence must not
          // become shared main memory or deduplicate across specialists.
          scope,
          // Put body evidence first so a long summary cannot consume its
          // compression budget. Normalization may use the summary as the
          // body fallback; compare using the same normalization and length
          // limit as integration summaries. Chat summaries can also be a
          // shorter body prefix; omit that repetition to retain diagnostics.
          // Preserve the full body regardless of the comparison.
          content: [body, (
            summarizeText(body, Infinity).startsWith(summarizeText(signal.summary, Infinity)) ||
            summarizeText(body, 500) === summarizeText(signal.summary, 500)
          ) ? null : signal.summary, `Decision: ${scrutiny.action}`, `Reasons: ${scrutiny.reasons.join(" ")}`]
            .filter((part) => part != null && part !== "")
            .join("\n"),
          tags: ["signal", signal.domain, signal.taskType, ...(signal.tags ?? [])],
          novelty: signal.novelty,
          risk: signal.risk,
          repetition: signal.repetition,
          specificity: signal.specificity,
          metadata: {
            signalId: signal.id,
            workflowId: workflow?.id,
            scrutiny: scrutiny.dimensions
          }
        },
        {
          source: "abi-runtime",
          strength: scrutiny.score,
          critical: signal.risk >= 0.85
        }
      );
      if (memoryItem && learnedModeFor("memory", this.modelClient) !== "off") this.requestKeepScore(memoryItem);
    }

    const output = {
      id: createId("out"),
      createdAt: nowIso(),
      signal,
      workflow,
      action: scrutiny.action,
      scrutiny,
      memory: memoryItem,
      propagation: propagated,
      customContext: memoryHits.map(({ item, score }) => ({
        id: item.id,
        tier: item.tier,
        score,
        content: item.content
      }))
    };
    // Shadow (or live) record of the need-based spawn rule beside the keyword rule.
    if (propagationMode !== "off") {
      output.learnedPropagation = {
        mode: propagationMode,
        clusterId,
        explicitlyRequired: propagationDecision.explicitlyRequired === true,
        ruleDecision: propagationMode === "live" ? propagationDecision.ruleDecision : propagationDecision.decision,
        learnedDecision: propagationMode === "live" ? propagationDecision.decision : propagationDecision.learnedDecision
      };
    }

    // Ephemeral turns (setup-wizard connectivity test) leave NO trace — that
    // includes the in-memory outputs/feedback logs the dashboard reads, not
    // just durable memory. Skip recording them.
    if (!options.ephemeral) {
      this.outputs.push(output);
      this.feedback.push({
        id: createId("fb"),
        outputId: output.id,
        createdAt: nowIso(),
        loop: "outputs-to-integrations",
        summary: memoryItem
          ? `Output ${output.id} fed back into memory tier ${memoryItem.tier}.`
          : `Output ${output.id} not committed to memory (ignored).`
      });
    }

    return output;
  }

  // Ask the scoring service how likely this memory is to be recalled, and
  // store the answer on the item. Never awaited: processSignal stays
  // synchronous, and a missing answer leaves the item as it is.
  requestKeepScore(item) {
    try {
      const memory = this.memory;
      Promise.resolve(this.modelClient.keepScores([{
        id: item.id,
        text: item.content,
        tier: item.tier,
        kind: item.kind,
        source: item.source,
        novelty: item.novelty,
        risk: item.risk,
        repetition: item.repetition,
        specificity: item.specificity,
        strength: item.strength
      }])).then((result) => {
        if (result?.scores && Object.hasOwn(result.scores, item.id)) {
          memory.setKeepScore?.(item.id, result.scores[item.id], result.version);
        }
      }).catch(() => {});
    } catch { /* keep-scores are optional */ }
  }

  // ClusterStats while need-based spawning is on (shadow or live), else null.
  learnedClusterStats() {
    if (learnedModeFor("propagation", this.modelClient) === "off") return null;
    if (!this.clusterStats) this.clusterStats = new ClusterStats({ dir: this.learningDir });
    return this.clusterStats;
  }

  // { n, mean, overallMean } of the generalist's grounded grades for one
  // topic over the last 30 days, for PropagationController.shouldPropagate.
  clusterStatsFor(clusterId) {
    try {
      const stats = this.learnedClusterStats();
      if (!stats || clusterId === null || clusterId === undefined) return null;
      return { ...stats.stats(clusterId), overallMean: stats.overall().mean };
    } catch {
      return null;
    }
  }

  // Daily job: verdicts of the randomized specialist comparison onto each
  // specialist (experimentVerdict), for the retirement sweep to act on.
  runSpecialistExperiment() {
    const verdicts = specialistExperimentVerdicts([...(this.outcomes?.outcomes?.values?.() ?? [])]);
    const summary = { specialists: 0, changed: 0, byVerdict: {} };
    for (const sp of this.propagation?.list?.({ includeRetired: false }) ?? []) {
      const result = verdicts.get(sp.id);
      const verdict = result?.verdict ?? "undecided";
      summary.specialists += 1;
      summary.byVerdict[verdict] = (summary.byVerdict[verdict] ?? 0) + 1;
      if (sp.experimentVerdict !== verdict) {
        sp.experimentVerdict = verdict;
        summary.changed += 1;
      }
      sp.experiment = result
        ? { specialist: result.specialist, generalist: result.generalist, difference: result.difference, interval: result.interval }
        : null;
    }
    if (summary.specialists > 0) this.propagation.save?.();
    return summary;
  }

  async tick(now = new Date()) {
    // Skip, don't stack: if a previous tick is still awaiting (slow LLM call
    // inside a cron job), this fire returns immediately. Log once per skip
    // streak so a wedged tick is visible without spamming a line every 10s.
    if (this._tickInFlight) {
      this._tickSkips += 1;
      if (this._tickSkips === 1) {
        console.warn("[openagi] cron tick still in flight — skipping overlapping tick(s) until it finishes");
      }
      return [];
    }
    this._tickInFlight = true;
    try {
      return await this._tickOnce(now);
    } finally {
      this._tickInFlight = false;
      this._tickSkips = 0;
    }
  }

  async _tickOnce(now = new Date()) {
    this.memory.decay(now);

    // If any due jobs are >5min overdue, this tick is catching up after
    // a sleep / suspended-process window. Emit a 'cron-catchup' event so
    // the dashboard can show a "✓ Caught up N missed jobs" toast and the
    // user can see the system is doing the right thing rather than
    // wondering why scheduled prompts didn't fire on time.
    const due = this.cron.dueJobs(now);
    const overdue = due.filter((j) => {
      const next = new Date(j.nextRunAt).getTime();
      return next > 0 && (now.getTime() - next) > 5 * 60 * 1000;
    });
    if (overdue.length > 0) {
      this.events?.emit?.("cron-catchup", {
        at: nowIso(),
        count: overdue.length,
        jobs: overdue.map((j) => ({ id: j.id, name: j.name, lateBySeconds: Math.round((now.getTime() - new Date(j.nextRunAt).getTime()) / 1000) }))
      });
    }

    return this.cron.runDue((job) => this.runJobTask(job, now, { scheduled: true }), now, {
      onTimeout: (job, timeoutMs) => {
        this.events?.emit?.("cron-job-timeout", {
          at: nowIso(),
          jobId: job.id,
          jobName: job.name,
          timeoutMs
        });
      },
      onFailure: (job, error) => {
        if (error && typeof error === "object" && error.__cronFailureReported) return;
        const errMsg = String(error?.message ?? error ?? "unknown error").slice(0, 500);
        console.error(`[openagi] cron job "${job.name ?? job.id}" (${job.id}, task=${job.task}) failed: ${errMsg}`);
        this.events?.emit?.("cron-job-failed", {
          at: nowIso(),
          jobId: job.id,
          jobName: job.name ?? "Scheduled run",
          task: job.task,
          error: errMsg
        });
      },
      onBudgetExceeded: (job, budgetMs) => {
        // The fire ran out of wall clock before reaching this job. It stays
        // due and runs on the next tick — say so rather than let the schedule
        // quietly slip.
        this.events?.emit?.("cron-tick-budget", {
          at: nowIso(),
          deferredJobId: job.id,
          deferredJobName: job.name,
          budgetMs
        });
      }
    });
  }

  // The single dispatch table for a cron job's task. Shared by the tick
  // (_tickOnce) and by a user-initiated run (POST /cron/:id/run). It used to
  // live inline in the runDue callback, which meant the manual route had no
  // access to it: that route special-cased task==="autopilot" and sent
  // EVERYTHING else to runScheduledPrompt(), so "Run now" on backlog-triage
  // fired an agent chat turn with the text "(empty scheduled prompt)" and
  // never called backlogTriage.run(). One table, both callers.
  //
  // `scheduled` is set by the tick alone. The tick runs due jobs one after
  // another, so a job whose work can take minutes and need not be waited
  // for (the check-in review) starts it and returns; a user-initiated run
  // overlaps other jobs anyway and waits for the result it reports.
  async runJobTask(job, now = new Date(), { scheduled = false } = {}) {
    if (job.task === "daily-adaptation-review") {
      return this.processSignal({
        id: createId("sig"),
        ...job.input,
        receivedAt: nowIso()
      });
    }
    // The check-in job, whichever task name its row carries: a row with
    // this id that an older build or a client stored as "prompt" is still
    // the check-in, never an ordinary scheduled prompt.
    if (isSupervisorCheckinJob(job)) {
      return this.runSupervisorCheckinJob(job, { scheduled });
    }
    if (isStallReviewJob(job)) {
      return this.runSupervisorStallReviewJob(job, { scheduled });
    }
    if (job.task === "prompt") {
      return this.runScheduledPrompt(job);
    }
    if (job.task === "autopilot") {
      return this.runAutopilot(job);
    }
    if (job.task === "condense") {
      return this.condenser.condense({ now });
    }
    if (job.task === "self-update") {
      const { applyUpdate } = await import("./self-update.js");
      const result = await applyUpdate();
      if (result.updated) {
        this.events?.emit?.("self-update", { at: nowIso(), from: result.from, to: result.to });
        // Respawn with the new code (systemd Restart=always / launchd
        // KeepAlive / Mac DaemonController bring it back). Defer so the
        // tick result can flush first and avoid interrupting active turns.
        if (!result.restartRequired) {
          const scheduleRestart = (attemptsLeft = 12) => {
            const busy = typeof this.isBusyForRestart === "function" && this.isBusyForRestart();
            if (busy && attemptsLeft > 0) {
              const t = setTimeout(() => scheduleRestart(attemptsLeft - 1), 5_000);
              t.unref?.();
              return;
            }
            process.exit(0);
          };
          const t = setTimeout(() => scheduleRestart(), 500);
          t.unref?.();
        }
      }
      return result;
    }
    if (job.task === "model-upgrade-check") {
      const { checkModelUpgrades } = await import("./model-upgrades.js");
      // Outreach opt-out (OPENAGI_OUTREACH_DISABLED / outreach.json) silences
      // the announcement; the read-only check and settings cache still run.
      return checkModelUpgrades({ dataDir: this.modelUpgradeDir, outreach: this.outreachConfig?.enabled ? this.outreach : null, now });
    }
    if (job.task === "grounded-sweep") {
      return this.grounded?.sweep({ now }) ?? { skipped: true, reason: "grading unavailable" };
    }
    if (job.task === "grounded-backfill") {
      return this.grounded?.backfill({ apply: job.input?.apply === true }) ?? { skipped: true, reason: "grading unavailable" };
    }
    if (job.task === "observation-retention") {
      const { pruneObservations } = await import("./observation-retention.js");
      // job.input is the override surface: { dryRun }, { policy }, { reclaim }.
      // Spread after `now` so a job row can pin a clock in a test but the
      // scheduled row (input {}) uses the tick's clock.
      const result = await pruneObservations(this.observations, {
        now,
        logger: (line) => console.log(`[openagi] ${line}`),
        // Whole-file VACUUM is synchronous in node:sqlite. On a mature capture
        // database it can block /health long enough for the Mac supervisor to
        // restart the daemon, after which catch-up retries the same job and
        // creates a permanent restart loop. Scheduled retention still deletes
        // expired rows (SQLite reuses those pages); explicit maintenance can
        // request full/incremental compaction through job.input or the admin
        // retention route where the user can see the operation in progress.
        reclaim: "none",
        ...(job.input ?? {})
      });
      this.events?.emit?.("observation-retention", {
        at: nowIso(),
        applied: result.applied,
        deleted: result.deleted,
        cutoffs: result.cutoffs,
        bytesAfter: result.footprint?.bytes ?? null,
        reclaimedBytes: result.reclaim?.reclaimedBytes ?? 0
      });
      return result;
    }
    if (job.task === "specialist-experiment") {
      return this.runSpecialistExperiment();
    }
    if (job.task === "retirement-sweep") {
      const retired = this.propagation.retirementSweep?.() ?? [];
      // C3: cross-generation inheritance — distill each retired specialist's
      // scoped memory into a legacy principle that lives in main long-tier.
      const legacies = [];
      for (const sp of retired) {
        try {
          const result = await this.condenser.condense({
            scope: `specialist:${sp.id}`,
            writeScope: "main",
            originSpecialistId: sp.id
          });
          legacies.push({ specialistId: sp.id, principles: result.principles ?? 0 });
        } catch { /* skip */ }
      }
      return { retired: retired.map((s) => ({ id: s.id, name: s.name, reason: s.retirementReason })), legacies };
    }
    if (job.task === "scrutiny-fit") {
      return this.scrutinyFitter.fit({ now });
    }
    if (job.task === "pattern-mine") {
      const result = await this.patternMiner.mine({ now, ...(job.input ?? {}) });
      this.events?.emit?.("miner-result", { source: "pattern-miner", at: nowIso(), ...result });
      return result;
    }
    if (job.task === "session-mine") {
      const result = await this.sessionMiner.mine({ now });
      this.events?.emit?.("miner-result", { source: "session-miner", at: nowIso(), ...result });
      return result;
    }
    if (job.task === "imessage-extract") {
      const result = await this.imessageExtractor.extract();
      this.events?.emit?.("miner-result", { source: "imessage-extractor", at: nowIso(), ...result });
      return result;
    }
    if (job.task === "proactive-observe") {
      const result = await this.proactiveObserver.observe({ now });
      this.events?.emit?.("miner-result", { source: "proactive-observer", at: nowIso(), ...result });
      return result;
    }
    if (job.task === "linear-task-sync") {
      if (!this.linearTaskSource?.sync) return { skipped: true, reason: "no linear source" };
      return this.linearTaskSource.sync({ now });
    }
    if (job.task === "buildbetter-task-sync") {
      if (!this.buildBetterTaskSource?.sync) return { skipped: true, reason: "no buildbetter source" };
      return this.buildBetterTaskSource.sync({ now });
    }
    if (job.task === "inbox-sweep") {
      if (!this.inboxWatcher?.sweep) return { skipped: true, reason: "no inbox watcher" };
      return this.inboxWatcher.sweep();
    }
    if (job.task === "imessage-sync") {
      if (!this.imessagePoller?.sync) return { skipped: true, reason: "no imessage poller" };
      return this.imessagePoller.sync({ now });
    }
    if (job.task === "task-digest") {
      return this.runTaskDigest({ now });
    }
    if (job.task === "daily-recap") {
      return this.runDailyRecap({ now });
    }
    if (job.task === "daily-plan") {
      return this.runDailyPlan({ now });
    }
    if (job.task === "weekly-retrospective") {
      return this.runWeeklyRetrospective({ now });
    }
    if (job.task === "weekly-project-scan") {
      if (!this.proactiveObserver?.observe) return { skipped: true, reason: "no observer" };
      const result = await this.proactiveObserver.observe({ now, mode: "long-horizon", force: true });
      this.events?.emit?.("miner-result", { source: "weekly-observer", at: nowIso(), ...result });
      return result;
    }
    if (job.task === "task-reminders") {
      return this.runTaskReminders({ now });
    }
    if (job.task === "task-activity-scan") {
      if (!this.proactiveObserver?.scanTasksAgainstActivity) return { skipped: true, reason: "no observer" };
      const result = await this.proactiveObserver.scanTasksAgainstActivity({ now });
      this.events?.emit?.("miner-result", { source: "task-activity-scan", at: nowIso(), ...result });
      return result;
    }
    if (job.task === "task-sweep") {
      const result = await this.taskSweep.sweep({ now });
      if (this.outreachConfig?.enabled && Array.isArray(result.flaggedTasks)) {
        surfaceStalledTasks(this.outreach, result.flaggedTasks);
      }
      this.events?.emit?.("miner-result", { source: "task-sweep", at: nowIso(), ...result });
      return result;
    }
    if (job.task === "backlog-triage") {
      // run() is written never to throw — everything that can fail lands in
      // result.degraded — so this handler needs no try/catch of its own and a
      // bad pass can never turn the scheduler into a crash loop.
      // Input spreads FIRST so the dashboard can set { dryRun: true } or
      // { useLLM: false } on the job — but never `now`, which is the
      // scheduler's to supply.
      const result = await this.backlogTriage.run({ ...(job.input ?? {}), now });
      const summary = summarizeTriagePass(result);
      this.events?.emit?.("miner-result", { source: "backlog-triage", at: nowIso(), ...summary });
      return summary;
    }
    if (job.task === "outreach-digest") {
      return this.runOutreachDigest({ now });
    }
    if (job.task === "ambient-digest") {
      return this.runAmbientDigest({ now });
    }
    return { skipped: true, reason: `No handler for task ${job.task}` };
  }

  // Late-bind the event bus to the outreach mapper. hosted-interface.js owns
  // the bus and calls this (like pendingActions.bindEvents) once it exists, so
  // the mapper can subscribe even though it was constructed before the bus.
  bindOutreachEvents(events) {
    if (!this.outreachConfig?.enabled || !events) return;
    if (!this.outreachMapper) {
      this.outreachMapper = new OutreachMapper({ store: this.outreach, events });
    } else {
      this.outreachMapper.events = events;
    }
    this.outreachMapper.attach();
  }

  async runOutreachDigest({ now = new Date() } = {}) {
    if (!this.outreachConfig?.enabled) return { skipped: true, reason: "outreach disabled" };
    const item = composeDigest(this.outreach, this.outreachConfig, { now });
    if (!item) return { ok: true, empty: true };
    // Destination routing: "mac" keeps the status quo (the item is already in
    // the outreach store, which the Mac app consumes); "telegram"/"both" also
    // push the digest text to every allowlisted chat, falling back to
    // mac-only with a logged warning when telegram isn't ready. this.channels
    // is assigned by ChannelManager's constructor (src/channels.js) when the
    // hosted interface builds it.
    const delivery = await deliverDigest(item, {
      destination: this.outreachConfig.destination,
      telegram: this.channels?.telegram ?? null
    });
    return { ok: true, digestId: item.id, title: item.title, delivery };
  }

  // G1 fix: the core severed hop. Roll the last hour of ambient observations
  // into ONE deterministic ABI signal (no LLM) so the capture stream flows
  // through Signals→Scrutiny→Memory instead of sitting inert in the side
  // SQLite store. Axes are measured, not template constants: repetition
  // grows with how often this domain's digest recurred in the last 7 days,
  // novelty is its complement. Expected steady state: scrutiny verdicts stay
  // mid-band (watch/ask) and the digest absorbs into tiered memory — only an
  // ignore verdict skips memory. Act/propagate emerges from repetition alone
  // (propagate needs pressure >= 0.72, i.e. ~11 same-domain digests in 7d).
  async runAmbientDigest({ now = new Date() } = {}) {
    const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
    const digest = await buildAmbientDigest({
      observations: this.observations,
      sinceMs: nowMs - 60 * 60 * 1000,
      nowMs
    });
    if (!digest) return { skipped: true, reason: "no activity in window" };
    const rawRepetition = Math.min(1, this.countAmbientMemories(digest.domain, nowMs) / 14);
    const repetition = Number(rawRepetition.toFixed(3));
    const novelty = Number((1 - rawRepetition).toFixed(3));
    const outputs = this.processIntegrationEvent("abi", {
      source: "ambient-digest",
      type: "ambient-capture",
      domain: digest.domain,
      taskType: "ambient-capture",
      summary: digest.summary,
      content: digest.summary,
      tags: ["ambient", "digest"],
      urgency: 0.2,
      impact: 0.4,
      novelty,
      repetition,
      risk: 0.1,
      confidence: 0.7,
      specificity: 0.6,
      metadata: { stats: digest.stats }
    });
    const output = outputs[0] ?? null;
    return { fired: 1, domain: digest.domain, action: output ? output.action : null, repetition };
  }

  // Repetition denominator for ambient digests: memory items prior digests
  // left behind for this domain in the last 7 days. Chosen over the outcome
  // store because processSignal writes a memory item tagged with the signal's
  // domain + taskType but records nothing in the OutcomeStore — memory is the
  // only durable trace prior digests leave, and iterating the in-RAM items
  // Map (present on MemorySystem and FileBackedMemorySystem alike) is
  // O(items) with zero I/O.
  countAmbientMemories(domain, nowMs) {
    if (!this.memory?.items) return 0;
    const since = nowMs - 7 * 24 * 60 * 60 * 1000;
    let count = 0;
    for (const item of this.memory.items.values()) {
      if (!Array.isArray(item.tags)) continue;
      if (!item.tags.includes("ambient-capture") || !item.tags.includes(domain)) continue;
      const createdMs = new Date(item.createdAt).getTime();
      if (Number.isFinite(createdMs) && createdMs >= since) count += 1;
    }
    return count;
  }

  // Morning digest: roll up pending today-bucket user tasks into one
  // notification. Skipped silently when there's nothing pending.
  runTaskDigest({ now = new Date() } = {}) {
    if (!this.tasks?.list) return { skipped: true, reason: "no task store" };
    const todayPending = this.tasks.list({ queue: "user", bucket: "today", status: "pending", limit: 12 });
    if (todayPending.length === 0) return { skipped: true, reason: "no pending tasks today" };
    const titles = todayPending.slice(0, 6).map((t) => t.title);
    const more = todayPending.length > 6 ? ` (+${todayPending.length - 6} more)` : "";
    this.events?.emit?.("task-reminder", {
      kind: "digest",
      at: nowIso(),
      count: todayPending.length,
      title: `${todayPending.length} task${todayPending.length === 1 ? "" : "s"} for today`,
      body: titles.join(" · ") + more
    });
    return { fired: 1, count: todayPending.length };
  }

  // Story 7: evening recap. Builds the daily recap, persists a short
  // summary to long-tier memory, fires a notification the Mac app
  // surfaces. Skipped silently if nothing happened today (the recap
  // would be empty).
  async runDailyRecap({ now = new Date() } = {}) {
    const { computeDailyRecap, renderDailyRecapMarkdown } = await import("./daily-recap.js");
    const recap = computeDailyRecap(this, { date: now });
    const total = (recap.counts.completedTasks ?? 0)
      + (recap.counts.skillRuns ?? 0)
      + (recap.counts.approvedActions ?? 0);
    if (total === 0 && (!recap.activity || (recap.activity.hoursTracked ?? 0) < 0.5)) {
      return { skipped: true, reason: "no meaningful activity today" };
    }
    const markdown = renderDailyRecapMarkdown(recap);
    // Persist to memory so tomorrow's observer has historical context.
    try {
      this.memory?.remember?.(
        {
          source: "daily-recap",
          scope: "main",
          content: markdown,
          tags: ["retro", "daily", `day-${recap.date.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase()}`],
          kind: "daily-retrospective",
          risk: 0.5,
          repetition: 0.3,
          novelty: 0.6
        },
        { source: "daily-recap", strength: 0.7 }
      );
    } catch { /* memory write is best-effort */ }
    // Fire a notification. Mac app's notification routing already
    // handles "daily-recap" → land in chat with the recap pre-loaded.
    const headline = [
      recap.counts.completedTasks ? `${recap.counts.completedTasks} task${recap.counts.completedTasks === 1 ? "" : "s"}` : null,
      recap.counts.skillRuns ? `${recap.counts.skillRuns} skill run${recap.counts.skillRuns === 1 ? "" : "s"}` : null,
      recap.activity?.hoursTracked ? `${recap.activity.hoursTracked}h tracked` : null
    ].filter(Boolean).join(" · ");
    this.events?.emit?.("daily-recap", {
      kind: "evening",
      at: nowIso(),
      date: recap.dateISO,
      dateLabel: recap.date,
      title: `Today's recap · ${recap.date}`,
      body: headline || "Quiet day. Tap to see anyway.",
      markdown
    });
    return { fired: 1, date: recap.date, counts: recap.counts };
  }

  async runDailyPlan({ now = new Date() } = {}) {
    const { computeDailyPlan, renderDailyPlanMarkdown, queuePlanActions } = await import("./daily-planner.js");
    const plan = await computeDailyPlan(this, { date: now });
    // Persist BEFORE the skip guard. GET /plan/daily re-runs the LLM on every
    // request, so the Quick Ask brief can never call it — it reads this cache
    // instead. A thin day must still leave an artifact, otherwise the brief
    // has no plan to pin all day. The guard below suppresses only the
    // notification, never the cache write.
    try {
      const { writeJsonAtomic } = await import("./file-utils.js");
      // AbiRuntime carries no dataDir property of its own — resolveDataDir()
      // is the single source of truth for where state lives, and it is what
      // the reader resolves to as well (hosted-interface.js resolves it once
      // and threads it into composeBrief). Resolving it here rather than
      // reading some per-instance field is what keeps writer and reader
      // pointed at the same directory. writeJsonAtomic creates the parent
      // directory itself, so there is no mkdir to do first.
      const dir = path.join(resolveDataDir(), "plan");
      writeJsonAtomic(path.join(dir, `${plan.dateISO}.json`), {
        ...plan,
        cachedAt: new Date().toISOString()
      });
    } catch (error) {
      console.warn(`[openagi] daily plan cache write failed: ${error.message}`);
    }
    // Skip a truly empty day rather than firing a hollow notification.
    if (plan.counts.events === 0 && plan.counts.focus === 0) {
      return { skipped: true, reason: "nothing scheduled and no pending tasks" };
    }
    // Plan → action: queue the agent's "I'll handle" items as draft-only
    // agent-queue tasks. The 30-min autopilot pulse drains them into drafts
    // for review; nothing outbound happens without approval. Only the cron
    // path queues — the read-only tool/endpoint never mutates as a side
    // effect.
    const queuedActions = queuePlanActions(this, plan);
    const markdown = renderDailyPlanMarkdown(plan);
    // Persist so the evening recap + observer can compare plan vs actual.
    try {
      this.memory?.remember?.(
        {
          source: "daily-plan",
          scope: "main",
          content: markdown,
          tags: ["plan", "daily", `day-${plan.dateISO}`],
          kind: "daily-plan",
          risk: 0.4,
          repetition: 0.3,
          novelty: 0.6
        },
        { source: "daily-plan", strength: 0.6 }
      );
    } catch { /* best-effort */ }
    const headline = [
      plan.counts.events ? `${plan.counts.events} event${plan.counts.events === 1 ? "" : "s"}` : null,
      plan.counts.focus ? `${plan.counts.focus} focus` : null,
      plan.counts.agentWillDo ? `${plan.counts.agentWillDo} I'll handle` : null
    ].filter(Boolean).join(" · ");
    this.events?.emit?.("daily-plan", {
      kind: "morning",
      at: nowIso(),
      date: plan.dateISO,
      dateLabel: plan.date,
      title: `Your day · ${plan.date}`,
      body: headline || "Open day.",
      markdown
    });
    return { fired: 1, date: plan.date, queuedActions, counts: plan.counts };
  }

  // Story 9: weekly rollup. Pulls daily retros from memory written by
  // runDailyRecap, condenses into one "week of X" entry. Without this,
  // the observer would see at most yesterday's daily — with it, the
  // observer has a continuous multi-week narrative.
  runWeeklyRetrospective({ now = new Date() } = {}) {
    if (!this.memory?.retrieve || !this.memory?.remember) {
      return { skipped: true, reason: "no memory system" };
    }
    const since = new Date(now.getTime() - 7 * 86_400_000);
    // Pull recent daily-retros via tag-based retrieval. The recall
    // memory layer does fuzzy retrieval — we accept whatever comes
    // back tagged with "retro" + "daily" since the last 7 days.
    const hits = this.memory.retrieve("daily retrospective recap", { limit: 14 });
    const daily = hits
      .map((h) => h.item ?? h)
      .filter((m) => Array.isArray(m.tags) && m.tags.includes("daily") && m.tags.includes("retro"))
      .filter((m) => new Date(m.metadata?.recordedAt ?? m.createdAt ?? 0) >= since)
      .slice(0, 7);
    if (daily.length === 0) return { skipped: true, reason: "no daily retros in last week" };
    const summary = [
      `## Week of ${now.toISOString().slice(0, 10)} (rolled up from ${daily.length} daily retros)`,
      "",
      ...daily.map((m, i) => {
        const head = (m.content ?? "").split("\n")[0] ?? "";
        return `- Day ${i + 1}: ${head.replace(/^##\s*/, "").slice(0, 200)}`;
      })
    ].join("\n");
    this.memory.remember(
      {
        source: "weekly-retrospective",
        scope: "main",
        content: summary,
        tags: ["retro", "weekly", `week-of-${now.toISOString().slice(0, 10)}`],
        kind: "weekly-retrospective",
        risk: 0.5,
        repetition: 0.3,
        novelty: 0.6
      },
      { source: "weekly-retrospective", strength: 0.75 }
    );
    return { fired: 1, daysCovered: daily.length };
  }

  // Due-date reminders: tasks whose dueDate just crossed (since the last
  // tick) get a reminder. Uses sourceMeta.lastReminderAt to avoid spamming
  // the same task every 15 min.
  runTaskReminders({ now = new Date() } = {}) {
    if (!this.tasks?.list) return { skipped: true, reason: "no task store" };
    const cutoffMs = now.getTime();
    const reminderWindowMs = 6 * 60 * 60 * 1000; // don't re-remind within 6h
    let fired = 0;
    for (const t of this.tasks.list({ status: "pending", limit: 200 })) {
      if (!t.dueDate) continue;
      const dueMs = Date.parse(t.dueDate);
      if (!Number.isFinite(dueMs)) continue;
      if (dueMs > cutoffMs) continue; // not yet due
      const lastReminded = t.sourceMeta?.lastReminderAt ? Date.parse(t.sourceMeta.lastReminderAt) : 0;
      if (Number.isFinite(lastReminded) && cutoffMs - lastReminded < reminderWindowMs) continue;
      this.events?.emit?.("task-reminder", {
        kind: "due",
        at: nowIso(),
        taskId: t.id,
        title: `Due: ${t.title}`,
        body: t.description ? t.description.slice(0, 200) : "",
        dueDate: t.dueDate
      });
      this.tasks.update(t.id, {
        sourceMeta: { ...(t.sourceMeta ?? {}), lastReminderAt: nowIso() }
      });
      fired += 1;
    }
    return { fired };
  }

  async runAutopilot(job) {
    if (!this.agentHost) return { skipped: true, reason: "agent-host-disabled" };
    // Cheap gate (no tokens): a queue-draining pulse must NOT spend a base-model
    // call when there's nothing committed to do. Jobs opt in via
    // input.requireQueuedWork; scheduled review prompts (weekly-harsh-review)
    // leave it off and run unconditionally. This is the "react only to new work"
    // rule — the agent wakes only when agentPickNext has a real task.
    if (job.input?.requireQueuedWork && !this.tasks?.agentPickNext?.()) {
      return { skipped: true, reason: "no queued agent work" };
    }
    try {
      chatBudget(this)?.check();
    } catch (error) {
      return { skipped: true, reason: error.message };
    }
    const input = job.input ?? {};
    const sessionId = input.sessionId ?? `autopilot:${job.id}`;
    const prompt = input.prompt ?? AUTOPILOT_DEFAULT_PROMPT;
    // B3: the harsh review runs under a raised act threshold. Cron stores
    // persisted before this field existed keep their old saved input
    // (CronScheduler.addJob returns the existing row), so fall back by job
    // id — an already-deployed weekly-harsh-review still gets the bar.
    const scrutinyOverrides = input.scrutinyOverrides
      ?? (job.id === "weekly-harsh-review" ? HARSH_REVIEW_SCRUTINY_OVERRIDES : null);
    const pendingReportBackIds = new Set(
      (this.tasks?.list?.({ queue: "agent", status: "active", limit: 200 }) ?? [])
        .filter((t) => t?.sourceMeta?.reportBack === true && !t.sourceMeta?.reportedBackAt)
        .map((t) => t.id)
    );
    const result = await this.agentHost.handleMessage({
      channel: "autopilot",
      from: "autopilot",
      agentId: input.agentId ?? "main",
      sessionId,
      text: prompt,
      scrutinyOverrides,
      metadata: {
        scheduledJobId: job.id,
        scheduledJobName: job.name,
        firedAt: nowIso()
      },
      origin: "autopilot"
    });
    // Fallback for reportBack tasks that autopilot completed without passing
    // `summary` to complete_task: capture the autopilot turn's reply (when
    // unambiguous — single task completed) and deliver it back to the source.
    if (pendingReportBackIds.size > 0 && typeof this.tasks?.get === "function") {
      const newlyCompleted = [...pendingReportBackIds]
        .map((id) => this.tasks.get(id))
        .filter((t) => t && t.status === "completed" && !t.sourceMeta?.reportedBackAt);
      const rawReply = String(result?.reply ?? result?.text ?? "").trim();
      const usableReply = rawReply && !/^standing\s+by\.?$/i.test(rawReply) ? rawReply.slice(0, 4000) : "";
      for (const task of newlyCompleted) {
        let finalTask = task;
        if (!finalTask.resultSummary && newlyCompleted.length === 1 && usableReply) {
          finalTask = this.tasks.update(task.id, { resultSummary: usableReply }) ?? finalTask;
        }
        for (const receiver of [this.pebblePeri, this.textIntake]) {
          if (typeof receiver?.deliverTaskResult !== "function") continue;
          try {
            await receiver.deliverTaskResult(finalTask, { allowFallbackTitle: true });
          } catch { /* best effort */ }
        }
      }
    }
    result.autopilot = true;
    return result;
  }

  // The "Supervisor check-in" job. Not an ordinary scheduled prompt: the
  // fleet supervisor picks the decisions and runs the review, the check-in
  // it posts is the delivery, and a review that fails is held and later
  // replaced by a labelled automatic summary there. So no result is sent to
  // chat from here and no failure notice either.
  //
  // From the tick the review is not awaited: what is known at once is
  // returned (nothing to review, a post that would have to wait), and a
  // review that starts is reported as started. Its outcome is in the
  // supervisor's review history (list_cron_jobs shows it).
  async runSupervisorCheckinJob(job, { scheduled = false } = {}) {
    const fleet = this.fleetSupervisor;
    if (typeof fleet?.runScheduledCheckin !== "function") return { skipped: true, reason: "no-fleet-supervisor" };
    return fleet.runScheduledCheckin({ job, detach: scheduled });
  }

  // The "Supervisor stalled-session review" job. Like the check-in, not an
  // ordinary scheduled prompt: the fleet supervisor picks the sessions and
  // runs the review, and what it stores beside each session is the result.
  // Nothing is sent to chat from here, on success or on failure. From the
  // tick the review turn is not awaited; its outcome is in the supervisor's
  // run history (list_cron_jobs shows it).
  async runSupervisorStallReviewJob(job, { scheduled = false } = {}) {
    const fleet = this.fleetSupervisor;
    if (typeof fleet?.runScheduledStallReview !== "function") return { skipped: true, reason: "no-fleet-supervisor" };
    return fleet.runScheduledStallReview({ job, detach: scheduled });
  }

  async runScheduledPrompt(job) {
    if (!this.agentHost) return { skipped: true, reason: "agent-host-disabled" };
    const input = job.input ?? {};
    // Persist consumption before spending or delivering. A failed one-shot
    // stays paused for inspection, not retried forever as a recurring job.
    if (input.oneShot) this.cron.enableJob(job.id, false);
    // The model has no clock of its own, and the stored prompt alone reads
    // like the owner typing it now. Say what this run is and when it fired.
    const firedAt = new Date();
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const header = `[Scheduled run "${job.name}", ${describeSchedule(job)}. Now: ${firedAt.toLocaleString("en-US", { dateStyle: "full", timeStyle: "short" })} (${zone}). Do the task now and reply with the result.]`;
    const portfolioCadence = scheduledPortfolioCadence(job);
    const prompt = portfolioCadence ? buildChiefOfStaffBriefPrompt({ cadence: portfolioCadence }) : input.prompt;
    const taskInstructions = portfolioCadence
      ? "Read the current portfolio and present the brief. Do not take actions in this reporting turn."
      : "Do not create another reminder. If an authorized follow-up is needed, find the exact existing Active Work goal and use fleet_act_active_work (op=schedule_recheck, id, delaySeconds). Verify the returned status and due time. A queued request or a promise to check is not a result.";
    let result;
    try {
      result = await this.agentHost.handleMessage({
        channel: input.channel ?? "cron",
        from: input.target ?? "cron",
        agentId: input.agentId ?? "main",
        sessionId: input.sessionId,
        ...(portfolioCadence ? { ephemeral: true } : {}),
        text: `${header}\n${taskInstructions}\n\n${prompt ?? "(empty scheduled prompt)"}`,
        metadata: { scheduledJobId: job.id, scheduledJobName: job.name, requestId: createId("req") },
        origin: "cron"
      }, {
        // Set only from the stored job, which only an owner turn can mark
        // (scheduled-prompt.js). It lifts the scrutiny throttle so the owner's
        // routine can read and run skills; it is not owner authority, so
        // approval-gated tools still queue for the owner.
        ownerSchedule: input.createdBy === "owner",
        ...(portfolioCadence ? { isolatedContext: true, toolAllowlist: ["fleet_portfolio"], maxOutputTokens: 16_000 } : {})
      });
    } catch (error) {
      const errMsg = String(error?.message ?? error ?? "unknown error");
      if (typeof this.reportScheduledPromptFailure === "function") {
        await this.reportScheduledPromptFailure(job, errMsg);
      } else {
        await AbiRuntime.prototype.reportScheduledPromptFailure.call(this, job, errMsg);
      }
      if (error && typeof error === "object") {
        try { error.__cronFailureReported = true; } catch { /* frozen error */ }
      }
      throw error;
    }
    await this.deliverScheduledResult(job, result);
    if (result?.stoppedAtProviderFailure) {
      const failMsg = `provider failure (${result.stoppedAtProviderFailure}); partial tool receipts delivered and one-shot job kept paused for inspection`;
      if (typeof this.reportScheduledPromptFailure === "function") {
        await this.reportScheduledPromptFailure(job, failMsg);
      } else {
        await AbiRuntime.prototype.reportScheduledPromptFailure.call(this, job, failMsg);
      }
      return result;
    }
    if (input.oneShot) {
      this.cron.removeJob(job.id);
    }
    return result;
  }

  // An approval card raised by a scheduled run gets approved later, after the
  // run already replied. Run one more turn in the same session so the routine
  // finishes and its report still goes out.
  async resumeScheduledRun(action, invokeResult) {
    if (!this.agentHost) return null;
    const context = action.context ?? {};
    const job = this.cron?.listJobs().find(row => row.id === context.scheduledJobId)
      ?? { id: context.scheduledJobId, name: context.scheduledJobName ?? "Scheduled run", input: {} };
    const input = { channel: context.channel, target: context.from, agentId: context.agentId ?? undefined, ...job.input };
    const outcome = invokeResult?.ok
      ? `It ran. Result: ${JSON.stringify(invokeResult.result ?? null).slice(0, 2000)}`
      : `It failed: ${String(invokeResult?.error ?? "unknown error").slice(0, 500)}`;
    const result = await this.agentHost.handleMessage({
      channel: input.channel ?? "cron",
      from: input.target ?? "cron",
      agentId: input.agentId ?? "main",
      sessionId: context.sessionId,
      text: `[Scheduled run "${job.name}" update: the owner approved "${action.summary}". ${outcome}]\n\nFinish the scheduled task and reply with the result.`,
      metadata: { scheduledJobId: job.id, scheduledJobName: job.name, approvalActionId: action.id, requestId: createId("req") },
      origin: "cron"
    }, { ownerSchedule: context.ownerSchedule === true || input.createdBy === "owner" });
    await this.deliverScheduledResult({ ...job, input }, result);
    return result;
  }

  async deliverScheduledResult(job, result) {
    const input = job.input ?? {};
    const cadence = scheduledPortfolioCadence(job);
    if (this.channels && input.channel && input.target) {
      try {
        const sent = await this.channels.deliver({
          channel: input.channel,
          target: input.target,
          text: result.reply
        });
        // "local" and "cron" have no outbound transport and say so. Do not
        // report those as delivered.
        if (sent?.delivered === false || (cadence && ["local", "cron"].includes(input.channel))) {
          result.deliveryError = sent?.reason ?? `channel ${input.channel} has no outbound transport`;
        } else result.delivered = { channel: input.channel, target: input.target };
      } catch (error) {
        result.deliveryError = error.message;
      }
    }
    // Whatever could not be sent still reaches the owner's feed (Mac
    // notification, phone), instead of sitting unread in a session.
    if (!result.delivered) {
      const notice = this.noticeScheduledRun(job, result.reply);
      if (notice?.id && isPortfolioBriefJob(job)) result.accountabilityOutreachId = notice.id;
    }
    // Also surface Supervisor-originated scheduled runs (e.g. weekly SEO review,
    // daily blog check, video performance digest) into the Supervisor chat feed
    // when available — UNLESS the exact assistant reply was already persisted
    // into `devices:supervisor:main` by agentHost (preventing duplicate
    // back-to-back "**Scheduled check — ...**" copies in Supervisor chat).
    const fleet = this.fleet ?? this.fleetSupervisor;
    const trimmedReply = String(result?.reply ?? "").trim();
    const alreadyInSupervisorChat = (() => {
      if (cadence || input.sessionId !== "devices:supervisor:main" || !trimmedReply) return false;
      try {
        const sess = this.agentHost?.store?.getSession?.("devices:supervisor:main");
        const recent = Array.isArray(sess?.messages) ? sess.messages.slice(-4) : [];
        return recent.some(
          (m) => m?.role === "assistant" && String(m?.content ?? "").trim() === trimmedReply
        );
      } catch {
        return false;
      }
    })();
    // A main with remote Fleet owns the chat store, but not the worker's
    // postSupervisorChatUpdate method. Never send a main's brief back to it.
    const post = cadence && fleet?.isRemote ? fleet.postScheduledBrief : fleet?.postSupervisorChatUpdate;
    if (
      (!result.delivered || cadence)
      && typeof post === "function"
      && trimmedReply
      && (input.sessionId === "devices:supervisor:main" || Boolean(input.project) || isPortfolioBriefJob(job))
    ) {
      try {
        const isBrief = isPortfolioBriefJob(job);
        const maxChars = isBrief ? 64_000 : 4_000;
        const heading = input.project
          ? `**Scheduled check — ${input.project} (${job.name ?? "Routine"})**`
          : `**Scheduled check — ${job.name ?? "Routine"}**`;
        const replyMedia = Array.isArray(result?.media) && result.media.length > 0
          ? result.media
          : (Array.isArray(result?.metadata?.media) && result.metadata.media.length > 0 ? result.metadata.media : null);
        const bodyText = (() => {
          if (trimmedReply.length <= maxChars) return trimmedReply;
          const head = trimmedReply.slice(0, maxChars);
          const nl = head.lastIndexOf("\n");
          if (nl > maxChars * 0.7) return `${head.slice(0, nl).trimEnd()}\n\n_(truncated cleanly at ${maxChars.toLocaleString("en-US")} characters)_`;
          const sp = head.lastIndexOf(" ");
          return `${(sp > maxChars * 0.7 ? head.slice(0, sp) : head).trimEnd()}…`;
        })();
        const receipt = await post.call(fleet, `${heading}\n${bodyText}`, {
          ...(cadence ? { messageId: createId("msg_brief") } : {}),
          alreadyPersistedLocally: alreadyInSupervisorChat,
          dedupeKey: `cron:${job.id}:${Math.floor(Date.now() / 60_000)}`,
          minGapMs: 60_000,
          proactive: false,
          maxChars,
          ...(replyMedia ? { media: replyMedia } : {}),
          metadata: {
            kind: isBrief ? "portfolio_brief" : "scheduled_routine",
            ...(cadence ? { cadence } : {}),
            ...(result.stoppedAtProviderFailure ? { stoppedAtProviderFailure: result.stoppedAtProviderFailure } : {}),
            scheduledJobId: job.id,
            scheduledJobName: job.name ?? null,
            project: input.project ?? null,
            ...(replyMedia ? { media: replyMedia } : {})
          }
        });
        if (cadence && !result.delivered) {
          if (receipt?.queuedForHub) {
            result.pendingBriefId = receipt.messageId;
            result.deliveryError = "Waiting for the main to confirm the brief";
          } else if (receipt?.posted && (receipt.remoteRequired ? receipt.deliveredRemote : receipt.deliveredLocal)) {
            result.delivered = { channel: "supervisor", target: "devices:supervisor:main" };
            delete result.deliveryError;
          } else {
            result.deliveryError = receipt?.reason || "Supervisor brief delivery unconfirmed";
          }
        }
      } catch {
        if (cadence && !result.delivered) result.deliveryError = "Supervisor brief delivery failed";
      }
    }
  }

  noticeScheduledRun(job, text) {
    try {
      return this.outreach?.append({
        type: "scheduled-run",
        sourceRef: { kind: "cron", id: job.id },
        title: job.name ?? "Scheduled run",
        summary: String(text ?? "").slice(0, 2000),
        // Without an action the overlay row has no control to clear it.
        actions: ["dismiss"]
      });
    } catch { /* the run result stays in its session */ }
  }

  async reportScheduledPromptFailure(job, errorMessage, { dedupeWindowMs = 30 * 60_000 } = {}) {
    const cleanErr = String(errorMessage ?? "unknown error").trim().slice(0, 500) || "unknown error";
    const jobName = job?.name ?? "Scheduled run";
    const jobId = job?.id ?? "unknown";
    const input = job?.input ?? {};
    console.error(`[openagi] scheduled-prompt "${jobName}" (${jobId}) failed: ${cleanErr}`);
    this.events?.emit?.("cron-job-failed", {
      at: nowIso(),
      jobId,
      jobName,
      task: job?.task ?? "prompt",
      error: cleanErr
    });
    const summary = `Scheduled run failed: ${cleanErr}`;
    // Throttle duplicate outreach & supervisor notices during retry loops.
    this._scheduledFailureNoticeAt = this._scheduledFailureNoticeAt ?? new Map();
    const errBucket = cleanErr.toLowerCase().replace(/\s+/g, " ").slice(0, 80);
    const throttleKey = `${jobId}:${errBucket}`;
    const nowMs = Date.now();
    const lastNoticedAt = this._scheduledFailureNoticeAt.get(throttleKey) ?? 0;
    if (nowMs - lastNoticedAt < dedupeWindowMs) return;
    this._scheduledFailureNoticeAt.set(throttleKey, nowMs);
    if (this._scheduledFailureNoticeAt.size > 200) {
      const oldestKey = this._scheduledFailureNoticeAt.keys().next().value;
      if (oldestKey) this._scheduledFailureNoticeAt.delete(oldestKey);
    }
    this.noticeScheduledRun(job, summary);
    const fleet = this.fleet ?? this.fleetSupervisor;
    if (typeof fleet?.postSupervisorChatUpdate === "function") {
      try {
        const heading = input.project
          ? `**Scheduled run failed — ${input.project} (${jobName})**`
          : `**Scheduled run failed — ${jobName}**`;
        const bucketSlot = Math.floor(nowMs / Math.max(60_000, dedupeWindowMs));
        await fleet.postSupervisorChatUpdate(`${heading}\n${cleanErr}`, {
          dedupeKey: `cron-fail:${jobId}:${bucketSlot}`,
          minGapMs: dedupeWindowMs,
          proactive: false,
          metadata: {
            kind: "scheduled_routine_failed",
            scheduledJobId: jobId,
            project: input.project ?? null,
            error: cleanErr.slice(0, 200)
          }
        });
      } catch { /* best-effort */ }
    }
  }

  reconcilePrincipleVectors() {
    if (!this.vectorStore || !this.memory?.items) return { checked: 0, removed: 0 };
    const entries = this.vectorStore.list("principle");
    let removed = 0;
    for (const entry of entries) {
      const item = this.memory.items.get(entry.id);
      if (!item || item.metadata?.supersededBy) {
        this.vectorStore.delete("principle", entry.id);
        removed += 1;
      }
    }
    if (removed > 0) {
      console.log(`[openagi] principle-vector reconcile: removed ${removed} of ${entries.length} vectors (orphaned or superseded)`);
    }
    return { checked: entries.length, removed };
  }

  status() {
    return {
      context: this.context,
      integrations: this.integrations.list(),
      workflows: this.workflows.list().map((workflow) => ({
        id: workflow.id,
        name: workflow.name,
        domain: workflow.domain,
        taskType: workflow.taskType
      })),
      memory: {
        short: this.memory.byTier("short").length,
        medium: this.memory.byTier("medium").length,
        long: this.memory.byTier("long").length
      },
      specialists: this.propagation.list().length,
      cron: this.cron.listJobs(),
      outputs: this.outputs.length,
      feedback: this.feedback.length,
      agentHost: this.agentHost
        ? {
            provider: this.agentHost.modelProvider.constructor.name,
            providerConfigured: this.agentHost.modelProvider.isConfigured(),
            agents: this.agentHost.store.listAgents().length,
            sessions: this.agentHost.store.listSessions().length
          }
        : null
    };
  }
}

export function createDefaultRuntime(options = {}) {
  const runtime = new AbiRuntime(options);
  if (options.agentHost !== false) {
    runtime.agentHost =
      options.agentHostInstance ??
      new AgentHost({
        runtime,
        store: options.agentStore,
        storeOptions: options.agentStoreOptions,
        modelProvider: options.modelProvider,
        modelProviderOptions: { ...(options.modelProviderOptions ?? {}), budgetGuard: runtime.budget }
      });
  }
  // First boot / backfill: when the session index is empty (missing DB, or a
  // DB file created empty), seed it from the transcripts already on disk.
  // Non-blocking and best-effort so a large history can't hold up startup;
  // indexMessage dedupes by message id, so overlap with live appends during
  // the walk is safe. The promise is kept on the index so tests can await it.
  if (runtime.agentHost && runtime.sessionIndex) {
    runtime.sessionIndex.rebuildPromise = Promise.resolve()
      .then(async () => {
        const s = await runtime.sessionIndex.stats();
        if (s.messages > 0) return { skipped: true, reason: "index already populated" };
        return runtime.sessionIndex.rebuildFromTranscripts(runtime.agentHost.store);
      })
      .catch(() => {});
  }
  // Note: we used to register a placeholder "openagi-mcp" entry here listing
  // memory-search / create-specialist / publish-output. Those are now real
  // tools in the internal ToolRegistry, so the placeholder is redundant and
  // produced "transport config not supported" when users tried to connect it.
  // Real MCP servers come from .openagi/mcp.json or POST /mcp/register.
  return runtime;
}

export function createDurableRuntime(options = {}) {
  const dataDir = options.dataDir ?? resolveDataDir();
  const mcpLogDir = path.join(dataDir, "mcp", "logs");
  const runtime = createDefaultRuntime({
    ...options,
    skillsDir: options.skillsDir ?? path.join(dataDir, "skills"),
    mcpOptions: {
      logDir: mcpLogDir,
      dataDir,
      configPath: options.mcpConfigPath ?? path.join(dataDir, "mcp.json"),
      ...(options.mcpOptions ?? {})
    },
    budgetOptions: { storePath: path.join(dataDir, "budget", "usage.json"), ...(options.budgetOptions ?? {}) },
    outcomeOptions: { dir: path.join(dataDir, "outcomes"), ...(options.outcomeOptions ?? {}) },
    observationOptions: { dir: path.join(dataDir, "observations"), ...(options.observationOptions ?? {}) },
    vectorStoreOptions: { dir: path.join(dataDir, "vectors"), ...(options.vectorStoreOptions ?? {}) },
    tunnelWatcherOptions: { dataDir, ...(options.tunnelWatcherOptions ?? {}) },
    memory: options.memory ?? new FileBackedMemorySystem({ ...(options.memoryOptions ?? {}), dir: path.join(dataDir, "memory") }),
    cron: options.cron ?? new FileBackedCronScheduler({ storePath: path.join(dataDir, "cron", "jobs.json") }),
    propagation:
      options.propagation ??
      new FileBackedPropagationController({
        ...(options.propagationOptions ?? {}),
        storePath: path.join(dataDir, "agents", "specialists.json"),
        workspaceRoot: path.join(dataDir, "agents", "workspaces")
      }),
    agentStore:
      options.agentStore ??
      new FileBackedAgentStore({
        ...(options.agentStoreOptions ?? {}),
        dir: path.join(dataDir, "agent-host")
      })
  });
  const mcpConfigPath = options.mcpConfigPath ?? path.join(dataDir, "mcp.json");
  runtime.mcp.loadConfigFile(mcpConfigPath);
  // Apply persona.md (if present) to the main agent — name + system prompt.
  // Re-applied every boot so editing the file + restarting updates the agent.
  applyPersona(runtime, dataDir);
  if (
    options.skills !== false
    && options.seedSupervisorSkills === true
    && runtime.skills
    && (!options.skillsDir || path.resolve(options.skillsDir) === path.resolve(path.join(dataDir, "skills")))
  ) {
    try {
      const report = seedSupervisorSkills(dataDir, { skillsRegistry: runtime.skills });
      runtime.supervisorSkillSeedReport = report;
      const summary = formatSupervisorSkillSeedSummary(report);
      logOperationalEvent(
        "supervisor-skills-seeded",
        { component: "supervisor-skills", status: summary.status, reason: summary.reason },
        summary.failed.length > 0 ? "warn" : "info"
      );
    } catch (error) {
      runtime.supervisorSkillSeedReport = [];
      logOperationalEvent(
        "supervisor-skills-seed-failed",
        { component: "supervisor-skills", status: "error", reason: String(error?.code || "seed_error").slice(0, 80) },
        "warn"
      );
    }
  }
  runtime.reconcilePrincipleVectors();
  // Reconnect previously-authorized MCP servers on boot, silently — servers
  // with a cached OAuth token / bearer key / stdio command come back "live"
  // instead of showing "idle" until someone clicks Connect. Never opens a
  // browser: OAuth servers without a usable token just stay idle. Non-blocking
  // and best-effort so a slow/dead server can't hold up startup.
  if (options.autoConnectMcp !== false && runtime.mcp?.connectAll) {
    Promise.resolve().then(() => runtime.mcp.connectAll({ silent: true })).catch(() => {});
  }
  return runtime;
}
