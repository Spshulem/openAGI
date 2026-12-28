import { decisionsKey } from "./provider-transport.js";
import { scheduledRunLabel } from "./scheduled-message.js";
import os from "node:os";
import zlib from "node:zlib";
import { LOCAL_FILES_CAPABILITY, createLocalFilesCapability } from "./local-files-capability.js";
import { renderPhonePairingPage } from "./phone-pairing-page.js";
import { renderLoginPage } from "./dashboard-login.js";
import { dashboardNavigation, shellStyles } from "./app-shell.js";
import { dashboardPlugins } from "./plugins/catalog.js";
import { createPluginSettings } from "./plugins/settings.js";
import { createDashboardPluginRoute } from "./plugins/routes.js";
import { dashboardPluginStyles, dashboardPluginUi } from "./plugins/ui.js";
import { isSavedMemory, isProtectedMemory } from "./memory-system.js";
import { getStartedStatus } from "./get-started-status.js";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { normalizeMessageImages, MAX_MESSAGE_IMAGES, MAX_IMAGE_MESSAGE_BODY } from "./message-attachments.js";
import fsSync from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { attachG2SpeechRelay } from "./integrations/g2-speech-relay.js";
import { attachDeviceModelRelay, deviceModelHub } from "./device-model-relay.js";
import { attachVoiceRelay } from "./voice/relay.js";
import { createVoiceSessionFactory, voiceDailyCapUsd, voiceEnabled, voiceModel } from "./voice/broker.js";
import { G2Proactive } from "./g2-proactive.js";
import { G2Requests } from "./g2-requests.js";
import { EvenAIAgent, G2LiveCues } from "./integrations/g2-agent.js";
import { renderG2ConnectPage } from "./g2-connect-page.js";
import { g2ProactivePage } from "./g2-proactive-page.js";
import { lifelogPage } from "./lifelog-page.js";
import { createDefaultRuntime } from "./abi-runtime.js";
import { codingSupervisorRoute } from "./coding-supervisor-routes.js";
import { codingSupervisorUi } from "./coding-supervisor-ui.js";
import { workspaceUi } from "./workspace-ui.js";
import { getStartedUi } from "./get-started-ui.js";
import { VocaleoClient } from "./integrations/vocaleo.js";
import { createVocaleoRoute } from "./vocaleo-routes.js";
import { vocaleoUi } from "./vocaleo-ui.js";
import { WorkbenchClient } from "./integrations/workbench-client.js";
import { createWorkbenchRoute } from "./workbench-routes.js";
import { createFleetRoute, resolveFleetRequestActor } from "./fleet/routes.js";
import { applySessionReasoningEffort, describeSessionReasoningEffort } from "./session-reasoning-effort.js";
import { createFleetCapability } from "./fleet/remote.js";
import { createSelfUpdateCapability, isSupervisedLinuxService } from "./self-update.js";
import { CodingStore } from "./coding/store.js";
import { createCodingRoute } from "./coding/routes.js";
import { CODING_IMPORT_CAPABILITY_ID, createCodingImportCapability } from "./coding/remote-import.js";
import { createCodexWriterLockReader } from "./coding/importers/codex.js";
import { readLiveClaudePeers } from "./coding/importers/claude.js";
import { syncCodingHistory, shouldAutoImportHistory } from "./coding/importers/index.js";
import { readExhaustedLoadBalancerProviders } from "./fleet/lb-status.js";
import { CODING_DIFF_CAPABILITY_ID, createCodingDiffCapability } from "./coding/git-diff.js";
import { WriterLeaseManager } from "./coding/leases.js";
import { CodingApprovalStore, readStoredCodexCommandCallbacks } from "./coding/approvals.js";
import { CodingWriteRouter } from "./coding/write-router.js";
import { hasOwnerDirectiveLanguage } from "./fleet/owner-directives.js";
import { CodingChatQueue } from "./coding/queue.js";
import { PaseoStreamBridge } from "./coding/paseo-stream.js";
import { defaultPaseoLiveHub, parsePaseoThreadKey } from "./fleet/paseo-live-stream.js";
import { CODING_DIRECT_CAPABILITY_ID, DirectRunnerManager, createCodingDirectCapability } from "./coding/direct-runner/index.js";
import { CodingAuthBroker } from "./coding/auth-broker.js";
import { BrowserSessionBroker } from "./coding/browser/broker.js";
import { SteelCdpAdapter } from "./coding/browser/steel-adapter.js";
import { validateUpstreamBrowserUrl } from "./coding/browser/relay.js";
import { attachCodingBrowserRelay } from "./coding/browser/relay.js";
import { createHubProactiveGuard, isProactiveSupervisorText, latestProactiveMessageAtMs } from "./fleet/proactive-gate.js";
import { CHECKIN_JOB_ID, CHECKIN_JOB_KIND, CHECKIN_JOB_NAME, CHECKIN_JOB_TASK } from "./fleet/checkin-compose.js";
import { STALL_REVIEW_JOB_ID, STALL_REVIEW_JOB_KIND, STALL_REVIEW_JOB_NAME, STALL_REVIEW_JOB_TASK } from "./fleet/stall-review.js";
import { classifyParallelTurnWithDecisions } from "./fleet/decisions-gate.js";
import { DEFAULTS as FLEET_DEFAULTS, isThreadKey } from "./fleet/contracts.js";
import { answerActorForInitiator } from "./fleet/store.js";
import { isQuietHour, resolveQuietTimeZone } from "./fleet/notify.js";
import { renderFleetPage } from "./fleet/page.js";
import { renderAnalyticsPage } from "./fleet/analytics-page.js";
import { readAccountabilityReport, startSupervisorPulse } from "./fleet/accountability.js";
import { mountSupervisorActivity, supervisorActivityMarkup, supervisorActivityStyles } from "./fleet/activity-panel.js";
import { resolveDataDir } from "./data-dir.js";
import { readJsonFile, writeJsonAtomic, writeTextAtomic } from "./file-utils.js";
import { applyPersona, personaPath } from "./persona.js";
import { deleteSkill, listSkills, readSkill, writeSkill } from "./skill-files.js";
import { OWNER_RULE_TAG } from "./owner-guidance.js";
import { handleChatGPTAuthRoute, isPlanUsable, onChatGPTSignedOut, status as chatgptStatus } from "./chatgpt-auth.js";
import { cliModelCatalog } from "./cli-model-catalog.js";
import { claudeCliStatus, codexCliStatus, verifyClaudePlanStatus, verifyCodexCliStatus } from "./cli-subscription-providers.js";
import { createRequire } from "node:module";
import { createHash, randomBytes, randomUUID } from "node:crypto";

const PACKAGE_VERSION = createRequire(import.meta.url)("../package.json").version;
// Everything a worker-only node credential may do on a main (all POST).
const WORKER_ONLY_NODE_ROUTES = new Set([
  "/nodes/heartbeat", "/nodes/control/poll", "/nodes/control/result",
  "/nodes/history/poll", "/nodes/history/result", "/nodes/revoke"
]);
import {
  buildSetCookie,
  checkAuth,
  checkOrigin,
  checkRequestHost,
  isPublicRoute,
  verifyTelegramSecret,
  verifyBuildBetterWebhook
} from "./auth.js";
import { ChannelManager } from "./channels.js";
import { createCompanionRoutes, connectionsPage } from "./companion-routes.js";
import { inferToneScore } from "./outcome-store.js";
import { hasConfiguredModel, isFirstRun, renderWizard, renderAdvancedWizard, saveEnv } from "./setup-wizard.js";
import { readModelUpgradeCache } from "./model-upgrades.js";
import { providerTransport } from "./provider-transport.js";
import { localModels, providerCatalog } from "./supervisor-catalog.js";
import {
  NodeRegistry,
  readOrCreateIdentity,
  resolveBuildInfo,
  statusFor,
  compareVersions,
  newestOf
} from "./node-registry.js";
import { ServiceProbe, adoptRemoteServices, mergeServices } from "./service-nodes.js";
import { readNodeConfig, writeNodeConfig } from "./cli-client.js";
import { routeMainData } from "./main-data-router.js";
import { taskIntegrationSettings, updateTaskIntegration, syncTaskIntegration } from "./task-integration-settings.js";
import { composeBrief, dismissFocus } from "./daily-brief.js";
import { queryReviewQueue, ReviewQueueQueryError } from "./review-queue.js";
import { safeJoinOrNull, LABEL_SEGMENT } from "./path-guard.js";
import { assertSafeStdioSpec, ensureDefaultMcpServers } from "./mcp-registry.js";
import { summarizeRegisterMcpServer } from "./tool-registry.js";
import { logAgentFailure, publicAgentFailure, redactFailureDiagnostic } from "./agent-failure.js";
import { logOperationalEvent, validRequestId } from "./operational-log.js";
import { CLIENT_TURN_ID, LiveTurns, storedTurn, replayedResult, replayedFailure, interruptTurn, STOPPED_TEXT, turnStates } from "./message-turns.js";
import { ConversationQueue, QueueError, submissionDigest } from "./conversation-queue.js";
import { NodeControlBroker, createNodeControlWorker, matchNodeSelector, sanitizeNodeCapabilities, pinnedRemoteOrigin, MAX_NODE_RESULT_BYTES } from "./node-control.js";
import { createConfiguredComputerExecutor } from "./integrations/cua-computer-executor.js";
import {
  createImessageBridgeRuntime,
  imessageBridgeCapability,
  imessageBridgeConfig
} from "./integrations/imessage-bridge-runtime.js";
import {
  createImessageNodeCapability,
  isImessageSearchEnabled
} from "./integrations/imessage-node-capability.js";
import { registerImessageSearchTool } from "./integrations/imessage-search-tool.js";
import {
  EVEN_G2_CAPABILITIES,
  EVEN_G2_PLATFORM,
  G2ChannelError
} from "./integrations/g2-channel.js";
import { DELEGATED_ENROLLMENT_CODE_TTL_MS, NodeEnrollmentCodes } from "./node-enrollment.js";
import { MOBILE_PLATFORM, MOBILE_CAPABILITIES, boundedMobileNodeName, isMobileRouteAllowed } from "./mobile-node.js";
import { classifyUserTasks } from "./task-triage.js";
import { THREAD_KIND_PATTERN } from "./fleet/contracts.js";
import { validateReplySpans, sanitizeStoredReplySpans, groupStructuredReplySpanAnswers } from "./reply-spans.js";
import { MEDIA_ID_RE } from "./media-store.js";
import {
  NodeReconnectManager,
  isNodeReconnectRequestRoute,
  isNodeReconnectNodeRoute,
  isNodeReconnectMobileRoute,
  reconnectRequestId
} from "./node-reconnect.js";
import { executeApprovedAction } from "./approval-executor.js";
import { createSelfFixCapability } from "./self-fix/runner.js";
import { CODING_CAPABILITY, createCodingNodeCapability } from "./coding-supervisor-node.js";
import { ownerPrincipal } from "./owner-authority.js";
import { parseScheduleDays } from "./scheduled-prompt.js";
import { buildMobileSummary, summaryETag } from "./mobile-summary.js";
import { MobilePushStore, validatePushRegistration } from "./mobile-push-store.js";
import { MobilePush } from "./mobile-push.js";
import { isMobileProfile, mobileDisabledCronJobs, mobileRefusedUpgrades, mobileRouteRefusal } from "./mobile-profile.js";
import {
  CHECKIN_MARKS_KEPT,
  SharedConversationError,
  isSharedThread,
  lifelogMoments,
  observeSharedThreads,
  parseLifelogMomentsQuery,
  sharedHistoryThread,
  sharedInterruptThread,
  sharedTurnsThread,
  sharedSessionId,
  sharedThreadForSession,
  sharedConversationForSession,
  sharedQueueRoute,
  sharedThreadHistory,
  appendSharedThreadMessages,
  normalizeDecisionCards,
  synthesizeDecisionCardsFromProactiveText,
  sharedConversations,
  createSharedConversation
} from "./shared-conversations.js";

export function createHostedInterface(runtime = createDefaultRuntime(), options = {}) {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 43210;
  // OPENAGI_PROFILE=mobile: phone daemon; see src/mobile-profile.js.
  const mobileProfile = isMobileProfile();
  // Read these dynamically so the setup wizard can update them mid-flight.
  const getAuthToken = () => options.authToken ?? process.env.OPENAGI_AUTH_TOKEN ?? null;
  const getPublicUrl = () => options.publicUrl ?? process.env.OPENAGI_PUBLIC_URL ?? null;
  const getTelegramSecret = () => options.telegramSecret ?? process.env.TELEGRAM_WEBHOOK_SECRET ?? null;
  // dataDir is resolved ONCE here and threaded explicitly into both
  // NodeRegistry's dir and the cache path below — NodeRegistry must NOT be
  // allowed to fall back to its own default (which calls resolveDataDir()
  // independently), because resolveDataDir() memoizes its first result for
  // the whole process; two hosted-interface instances in the same test
  // process (a main + a node) would otherwise silently collide on the same
  // directory the first one resolved.
  const dataDir = options.dataDir ?? resolveDataDir();
  // Swap the live model after a settings change; the next turn uses it.
  const rebuildModelProvider = async () => {
    const { createModelProvider } = await import("./model-provider.js");
    if (runtime.agentHost) runtime.agentHost.modelProvider = createModelProvider({ dataDir, budgetGuard: runtime.budget });
  };
  // Sign-out (or a refused token refresh) must drop the ChatGPT provider,
  // or every turn keeps failing with "sign-in needed".
  const stopSignedOutListener = onChatGPTSignedOut(() => { rebuildModelProvider().catch(() => {}); });
  const setupCliStatus = async () => {
    const [claude, codex] = await Promise.all([verifyClaudePlanStatus(), verifyCodexCliStatus({ fresh: false })]);
    const addModels = (status, provider, selectedModel) => {
      const catalog = status.available ? cliModelCatalog(provider) : { models: [], defaultModel: null };
      const { available, installed, signedIn } = status;
      return { available, installed, signedIn: available && signedIn, models: catalog.models,
        model: selectedModel?.trim() || catalog.defaultModel || (provider === "codex-cli" ? "auto" : "default") };
    };
    return {
      claudeCli: addModels(claude, "claude-cli", process.env.CLAUDE_CLI_MODEL),
      codexCli: addModels(codex, "codex-cli", process.env.CODEX_CLI_MODEL)
    };
  };
  const subscriptionError = async (choice, { verifyClaude = false } = {}) => {
    if (verifyClaude && choice === "claude-cli" && !(await verifyClaudePlanStatus({ fresh: true })).available) {
      return "Claude Code is not signed in with a Claude plan on the OpenAGI hub. Run 'claude auth login' there.";
    }
    if (choice === "codex-cli" && !(await verifyCodexCliStatus()).available) {
      return "Codex is not connected on the OpenAGI hub. Install Codex there and run 'codex login' with ChatGPT.";
    }
    if (choice === "chatgpt" && !isPlanUsable(dataDir)) {
      return "Sign in with ChatGPT on the OpenAGI hub and allow plan access.";
    }
    return null;
  };
  const modelSettings = () => {
    const active = runtime.agentHost?.modelProvider;
    const inner = unwrapProvider(active);
    return {
      onboardingPending: !hasConfiguredModel(),
      preference: (process.env.OPENAGI_PROVIDER ?? "auto").toLowerCase(),
      active: {
        provider: providerKind(inner),
        configured: Boolean(inner?.isConfigured?.()),
        fallbacks: (active?.fallbacks ?? active?.primary?.fallbacks ?? []).map(providerKind),
        model: inner?.model ?? null,
        offlineFallback: active?.constructor?.name === "OfflineFallbackProvider"
      },
      providers: {
        anthropic: { configured: Boolean(providerTransport("anthropic").apiKey), model: process.env.ANTHROPIC_MODEL ?? null },
        openai: { configured: Boolean(providerTransport("openai").apiKey), model: process.env.OPENAI_MODEL ?? null },
        onDevice: { available: isMobileProfile() || process.platform === "darwin", connected: Boolean(deviceModelHub.connected && deviceModelHub.info && deviceModelHub.info.model !== "unavailable") },
        local: { configured: Boolean(process.env.OPENAGI_LOCAL_MODEL), model: process.env.OPENAGI_LOCAL_MODEL ?? null, baseUrl: process.env.OPENAGI_LOCAL_BASE_URL ?? "http://localhost:11434/v1" },
        chatgpt: (() => { try { const st = chatgptStatus({ dataDir }); return { signedIn: st.signedIn && st.planEnabled, email: st.email ?? null }; } catch { return { signedIn: false, email: null }; } })(),
        claudeCli: claudeCliStatus(),
        codexCli: codexCliStatus()
      },
      // Last daily model check (model-upgrades.js): newer models the keys can
      // use, or configured models that are gone. Suggestions only.
      upgrades: (() => { try { const c = readModelUpgradeCache(dataDir); return c ? { checkedAt: c.checkedAt, suggestions: c.suggestions ?? [], errors: c.errors ?? {} } : null; } catch { return null; } })()
    };
  };
  const vocaleoRoute = createVocaleoRoute({ runtime, dataDir, client: options.vocaleoClient ?? runtime.vocaleo ?? new VocaleoClient({ dataDir }) });
  const workbenchClient = options.workbenchClient ?? runtime.workbench ?? new WorkbenchClient({ dataDir });
  const workbenchRoute = createWorkbenchRoute({ runtime, client: workbenchClient });
  const mediaStore = options.mediaStore ?? runtime?.mediaStore ?? null;
  let mediaServerRef = null;
  let mediaListeningPort = null;
  const tailscaleCache = { checkedAt: 0, port: null, baseUrl: null };
  const runTailscaleJson = (args) => {
    if (typeof options.tailscaleStatus === "function") {
      return options.tailscaleStatus(args);
    }
    if (args[0] === "serve" && options.tailscaleServeJson !== undefined) {
      return options.tailscaleServeJson;
    }
    if (args[0] === "status" && options.tailscaleSelfJson !== undefined) {
      return options.tailscaleSelfJson;
    }
    if (process.env.NODE_TEST_CONTEXT && options.allowLiveTailscale !== true) {
      return null;
    }
    try {
      const stdout = execFileSync("tailscale", args, {
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"]
      });
      return stdout ? JSON.parse(stdout) : null;
    } catch {
      return null;
    }
  };
  const resolveTailscaleMediaBaseUrl = ({ now = Date.now(), forceRefresh = false } = {}) => {
    const envOverride = (options.tailscaleUrl ?? process.env.OPENAGI_TAILSCALE_URL ?? "").trim();
    if (envOverride) {
      try {
        const parsed = new URL(envOverride);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          return parsed.origin;
        }
      } catch { /* ignore invalid override */ }
    }
    const activePort = Number(mediaListeningPort ?? mediaServerRef?.address?.()?.port ?? port);
    if (!forceRefresh && tailscaleCache.port === activePort && now - tailscaleCache.checkedAt < 60_000) {
      return tailscaleCache.baseUrl;
    }
    let resolved = null;
    // 1. Check `tailscale serve status --json` for HTTPS mapping targeting this hub's listening port.
    const serveJson = runTailscaleJson(["serve", "status", "--json"]);
    if (serveJson && typeof serveJson === "object" && serveJson.Web && typeof serveJson.Web === "object") {
      for (const [hostPort, entry] of Object.entries(serveJson.Web)) {
        const handlers = entry?.Handlers;
        if (!handlers || typeof handlers !== "object") continue;
        const matched = Object.entries(handlers).some(([routePath, cfg]) => {
          if (!["/", "/api/media", "/api/media/"].includes(routePath)) return false;
          const proxy = typeof cfg?.Proxy === "string" ? cfg.Proxy.trim() : "";
          const m = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0):(\d+)(?:\/|$)/i.exec(proxy);
          return Boolean(m && Number(m[1]) === activePort);
        });
        if (!matched) continue;
        const lastColon = hostPort.lastIndexOf(":");
        const rawHost = (lastColon > 0 ? hostPort.slice(0, lastColon) : hostPort).replace(/\.$/, "").trim();
        const servePort = lastColon > 0 ? Number(hostPort.slice(lastColon + 1)) : 443;
        if (rawHost) {
          resolved = !Number.isFinite(servePort) || servePort === 443
            ? `https://${rawHost}`
            : `https://${rawHost}:${servePort}`;
          break;
        }
      }
    }
    // 2. Fallback to `tailscale status --self --json` Self.DNSName + actual HTTP(S) scheme + active listening port.
    if (!resolved) {
      const selfJson = runTailscaleJson(["status", "--self", "--json"]);
      const dnsName = String(selfJson?.Self?.DNSName ?? "").trim().replace(/\.$/, "");
      if (dnsName) {
        const protocol = options.tls ? "https" : "http";
        const isDefaultPort = (protocol === "http" && activePort === 80) || (protocol === "https" && activePort === 443);
        resolved = isDefaultPort ? `${protocol}://${dnsName}` : `${protocol}://${dnsName}:${activePort}`;
      }
    }
    tailscaleCache.checkedAt = now;
    tailscaleCache.port = activePort;
    tailscaleCache.baseUrl = resolved;
    return resolved;
  };
  const activeMediaStoreForPublisher = () => mediaStore ?? runtime?.mediaStore ?? null;
  const buildPublishedMediaUrls = (mediaId) => {
    const store = activeMediaStoreForPublisher();
    const meta = store?.getMeta?.(mediaId) ?? null;
    const url = `/api/media/${mediaId}`;
    const tsBase = resolveTailscaleMediaBaseUrl();
    const tailscaleUrl = tsBase ? `${tsBase}${url}` : null;
    let previewUrl = null;
    if (store && typeof store.signMediaAccessToken === "function") {
      const mt = store.signMediaAccessToken(mediaId);
      const baseOrigin = tsBase ?? (getPublicUrl() ? new URL(getPublicUrl()).origin : null);
      previewUrl = `${baseOrigin ? `${baseOrigin}${url}` : url}?mt=${encodeURIComponent(mt)}`;
    }
    return {
      mediaId,
      ...(meta ? { mediaType: meta.mediaType, mimeType: meta.mimeType, byteSize: meta.bytes } : {}),
      url,
      tailscaleUrl,
      previewUrl
    };
  };
  const mediaPublisher = {
    publishLocalFile(filePath, opts = {}) {
      const store = activeMediaStoreForPublisher();
      if (!store || typeof store.saveFile !== "function") {
        throw new Error("MediaStore is not configured.");
      }
      const saved = store.saveFile(filePath, opts);
      return {
        ...buildPublishedMediaUrls(saved.id),
        mediaType: saved.mediaType,
        mimeType: saved.mimeType,
        byteSize: saved.bytes,
        sha256: saved.sha256 ?? null,
        label: saved.label ?? null,
        kind: saved.kind ?? null,
        pairGroupId: saved.pairGroupId ?? null
      };
    },
    buildUrls: buildPublishedMediaUrls
  };
  Object.defineProperty(runtime, "mediaPublisher", {
    value: mediaPublisher,
    enumerable: false,
    configurable: true,
    writable: true
  });
  const getSupervisorChatMessages = () => (runtime.agentHost?.store ?? channels?.agentHost?.store)?.getSession?.("devices:supervisor:main")?.messages ?? [];
  const fleetRoute = createFleetRoute({
    supervisor: runtime.fleetSupervisor,
    pendingActions: runtime.pendingActions,
    dataDir,
    runtime,
    getSupervisorChatMessages
  });
  const pluginSettings = createPluginSettings(dataDir);
  const pluginRoute = createDashboardPluginRoute({ settings: pluginSettings, fleetRoute });
  const visibleDashboardPlugins = () => {
    // A broken optional settings file must not take down core views.
    try { return pluginSettings.catalog().filter(plugin => plugin.enabled).map(plugin => plugin.id); }
    catch { return []; }
  };
  let codingStore = options.codingStore ?? null;
  let codingLeases = null;
  let codingApprovals = null;
  let codingWriteRouter = null;
  let codingChatQueue = null;
  let codingPaseoBridge = null;
  let codingDirectRunner = null;
  const readCodexWriterLocks = createCodexWriterLockReader();
  let codingAuthBroker = options.codingAuthBroker ?? runtime.codingAuthBroker ?? null;
  let codingBrowserBroker = options.codingBrowserBroker ?? null;
  const getCodingStore = () => {
    if (!codingStore) {
      codingStore = new CodingStore({ dataDir, ...(options.codingStoreOptions ?? {}) });
    }
    return codingStore;
  };
  const getCodingLeases = () => {
    if (!codingLeases) codingLeases = new WriterLeaseManager({ dir: path.join(getCodingStore().dir, "leases") });
    return codingLeases;
  };
  const getCodingApprovals = () => {
    if (!codingApprovals) {
      codingApprovals = new CodingApprovalStore({
        dir: path.join(getCodingStore().dir, "approvals"),
        onEvent: (ev, payload) => events.emit(ev, payload)
      });
    }
    return codingApprovals;
  };
  const getCodingPaseoBridge = () => {
    if (!codingPaseoBridge) {
      const fleetPaseo = runtime.fleetSupervisor?.config?.paseo ?? null;
      const paseoUrl = options.codingPaseoUrl
        ?? fleetPaseo?.url
        ?? process.env.OPENAGI_PASEO_URL
        ?? process.env.PASEO_URL
        ?? null;
      const paseoPassword = options.codingPaseoPassword
        ?? fleetPaseo?.password
        ?? process.env.OPENAGI_PASEO_PASSWORD
        ?? process.env.PASEO_PASSWORD
        ?? null;
      if (paseoUrl || options.codingPaseoClientFactory) {
        codingPaseoBridge = new PaseoStreamBridge({
          store: getCodingStore(),
          approvalStore: getCodingApprovals(),
          hostNodeId: localIdentity?.nodeId ?? "local",
          serverId: options.codingPaseoServerId
            ?? options.codingImporterOptions?.roots?.paseoServerId
            ?? localIdentity?.nodeId
            ?? "local",
          url: paseoUrl ?? "ws://127.0.0.1:6767/ws",
          password: paseoPassword,
          clientFactory: options.codingPaseoClientFactory ?? null,
          onEvent: (ev, payload) => events.emit(ev, payload)
        });
      }
    }
    return codingPaseoBridge;
  };
  const getCodingDirectRunner = () => {
    if (!codingDirectRunner) {
      codingDirectRunner = new DirectRunnerManager({
        store: getCodingStore(),
        approvalStore: getCodingApprovals(),
        dataDir,
        localHostNodeId: () => localIdentity.nodeId,
        nodeDispatch: (nodeId, capability, operation, payload, opts) => nodeControlBroker.dispatch(nodeId, capability, operation, payload, opts),
        onEvent: (ev, payload) => events.emit(ev, payload),
        ...(options.codingDirectOptions ?? {})
      });
    }
    return codingDirectRunner;
  };
  const getCodingWriteRouter = () => {
    if (!codingWriteRouter) {
      const bridge = getCodingPaseoBridge();
      const runners = {
        direct: getCodingDirectRunner().asWriteRunner(),
        ...(bridge ? { paseo: bridge.asWriteRunner() } : {}),
        ...(options.codingRunners ?? {})
      };
      codingWriteRouter = new CodingWriteRouter({
        store: getCodingStore(),
        leaseManager: getCodingLeases(),
        runners,
        isHostOnline: options.codingIsHostOnline ?? ((hostNodeId) => {
          if (!hostNodeId || hostNodeId === "local" || hostNodeId === localIdentity.nodeId) return true;
          if (typeof nodeControlBroker.lastSeen === "function") {
            return nodeControlBroker.lastSeen(hostNodeId)?.online === true;
          }
          return true;
        }),
        isDirectory: options.codingIsDirectory ?? (async (cwd, hostNodeId) => {
          const isLocal = !hostNodeId || hostNodeId === "local" || hostNodeId === localIdentity.nodeId;
          if (isLocal) {
            try { return Boolean(cwd) && fsSync.statSync(cwd).isDirectory(); } catch { return false; }
          }
          const res = await nodeControlBroker.dispatch(hostNodeId, CODING_IMPORT_CAPABILITY_ID, "check_writer_locks", { cwd });
          return res?.cwdExists === true;
        }),
        readCodexWriterLocks: options.codingReadCodexWriterLocks ?? (async (hostNodeId) => {
          const isLocal = !hostNodeId || hostNodeId === "local" || hostNodeId === localIdentity.nodeId;
          if (isLocal) {
            if (options.codingImporterOptions?.writerLocks !== undefined) {
              return options.codingImporterOptions.writerLocks;
            }
            return readCodexWriterLocks(options.codingImporterOptions?.roots?.codexHome);
          }
          const res = await nodeControlBroker.dispatch(hostNodeId, CODING_IMPORT_CAPABILITY_ID, "check_writer_locks", {});
          return new Set(Array.isArray(res?.codexLocks) ? res.codexLocks : []);
        }),
        readClaudeLivePeers: options.codingReadClaudeLivePeers ?? (async (hostNodeId) => {
          const isLocal = !hostNodeId || hostNodeId === "local" || hostNodeId === localIdentity.nodeId;
          if (isLocal) {
            const claudeHome = options.codingImporterOptions?.roots?.claudeHome
              ?? (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"));
            return readLiveClaudePeers(claudeHome, [], options.codingImporterOptions?.isPidAlive);
          }
          const res = await nodeControlBroker.dispatch(hostNodeId, CODING_IMPORT_CAPABILITY_ID, "check_writer_locks", {});
          return new Map(Object.entries(res?.claudePeers ?? {}));
        }),
        onEvent: (ev, payload) => events.emit(ev, payload),
        onTurnSettled: (event) => runtime?.fleetSupervisor?.onCodingTurnSettled?.(event),
        getPreferences: () => runtime.fleetSupervisor?.store?.preferences?.() ?? null,
        readExhaustedProviders: options.codingReadExhaustedProviders
          ?? (process.env.NODE_TEST_CONTEXT ? null : () => readExhaustedLoadBalancerProviders())
      });
    }
    return codingWriteRouter;
  };
  const getCodingChatQueue = () => {
    if (!codingChatQueue) {
      codingChatQueue = new CodingChatQueue({
        dir: path.join(getCodingStore().dir, "queues"),
        writeRouter: getCodingWriteRouter(),
        authorizeSender: (spec) => Boolean(mintQueuedPrincipal(spec)),
        captureControl: (item) => {
          if (!hasOwnerDirectiveLanguage(item.text)) return null;
          const principal = mintQueuedPrincipal(item.senderPrincipal);
          if (!principal) throw new Error("Sender no longer authorized");
          const threadKey = `coding:${item.chatId}`;
          const edit = item.digest !== item.submissionDigest ? ":" + item.digest : "";
          return runtime.fleetSupervisor.recordOwnerDirectiveTurn({
            text: item.text, source: `${threadKey}:${item.requestId}${edit}`.slice(-200),
            threadKey, at: Date.parse(item.updatedAt ?? item.createdAt)
          }, principal);
        },
        beforeDispatch: async (item) => {
          const fleet = runtime?.fleetSupervisor;
          if (!fleet) return null; // Standalone host without a fleet.
          const hold = await fleet.directiveDeliveryHold({ thread: { key: `coding:${item.chatId}` }, queuedAt: item.createdAt });
          if (hold !== null && !(typeof hold === "string" && hold.trim())) throw new Error("Unverified delivery policy");
          return hold ? { detail: hold } : null;
        },
        onChange: (payload) => events.emit("coding-queue", payload)
      });
      codingChatQueue.restoreOnBoot({ autoDrain: true });
    }
    return codingChatQueue;
  };
  const getCodingAuthBroker = () => {
    if (!codingAuthBroker) {
      codingAuthBroker = new CodingAuthBroker({ dataDir });
      if (runtime && !runtime.codingAuthBroker) runtime.codingAuthBroker = codingAuthBroker;
    }
    return codingAuthBroker;
  };
  const getBrowserUpstream = () => {
    const env = options.env ?? process.env;
    const rawUrl = env.OPENAGI_BROWSER_UPSTREAM_URL;
    if (!rawUrl) return null;
    const origin = validateUpstreamBrowserUrl(rawUrl);
    if (!origin) return null;
    return {
      origin,
      token: env.OPENAGI_BROWSER_UPSTREAM_TOKEN || null
    };
  };
  const getCodingBrowserBroker = () => {
    if (!codingBrowserBroker) {
      const env = options.env ?? process.env;
      const steelBaseUrl = env.OPENAGI_STEEL_BASE_URL || null;
      let steelAdapter = options.codingBrowserOptions?.steelAdapter ?? null;
      if (!steelAdapter && steelBaseUrl) {
        try {
          steelAdapter = new SteelCdpAdapter({
            baseUrl: steelBaseUrl,
            allowPrivateLan: env.OPENAGI_STEEL_ALLOW_PRIVATE_LAN === "1"
          });
        } catch (err) {
          logOperationalEvent("coding-steel-adapter-invalid", { component: "browser", reason: err?.code ?? "invalid_config" }, "warn");
        }
      }
      codingBrowserBroker = new BrowserSessionBroker({
        dataDir,
        leaseManager: getCodingLeases(),
        ...(steelAdapter ? { steelAdapter } : {}),
        defaultEngine: env.OPENAGI_BROWSER_DEFAULT_ENGINE || (steelAdapter ? "steel" : "cdp"),
        ...(options.codingBrowserOptions ?? {}),
        onEvent: (ev, payload) => events.emit(ev, payload)
      });
    }
    return codingBrowserBroker;
  };
  const nodeRegistry = options.nodeRegistry ?? new NodeRegistry({ dir: options.nodesDir ?? path.join(dataDir, "nodes") });
  const nodeEnrollment = options.nodeEnrollment
    ?? new NodeEnrollmentCodes({ platforms: [EVEN_G2_PLATFORM, MOBILE_PLATFORM] });
  // Which runtime owns this MCP registry. A paired Mac's companion keeps its
  // own registry and logins; chats from the phone run on the main. Diagnostics
  // and the dashboard say so instead of implying one shared connection list.
  runtime.mcp?.setHostContext?.(() => mcpHostContext({ pairing: readNodeConfig(dataDir), nodeRegistry }));
  const mcpBootEnv = options.env ?? process.env;
  const shouldEnsureDefaultMcps = options.ensureDefaultMcpServers === true
    || (options.ensureDefaultMcpServers !== false && mcpBootEnv.NODE_ENV !== "test");
  if (shouldEnsureDefaultMcps && runtime.mcp) {
    ensureDefaultMcpServers(runtime.mcp, { env: mcpBootEnv });
  }
  let channels =
    options.channels ??
    (runtime.agentHost
      ? new ChannelManager({
          agentHost: runtime.agentHost,
          runtime,
          dir: options.channelsDir ?? path.join(dataDir, "channels"),
          telegramToken: options.telegramToken,
          env: options.companionEnv,
          sendblueFetch: options.sendblueFetch,
          messagingFetch: options.messagingFetch,
          nodeRegistry
        })
      : null);
  const companionRoutes = createCompanionRoutes({ runtime, dataDir, getChannels: () => channels, env: options.companionEnv,
    getOrigin: () => getPublicUrl() ? new URL(getPublicUrl()).origin : `http://127.0.0.1:${server.address()?.port ?? port}` });
  const nodeControlBroker = options.nodeControlBroker ?? new NodeControlBroker(options.nodeControlOptions);
  // A transcript poll must never replace the node's normal control poll or
  // consume a queued write. Both channels use the same enrolled identity.
  const historyBroker = new NodeControlBroker({ onlineMs: 30_000 });
  const localIdentity = readOrCreateIdentity(dataDir);
  const lazyCodingStore = new Proxy({}, {
    get(_target, prop) {
      const target = getCodingStore();
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  if (runtime && typeof runtime.getCodingStore !== "function") {
    runtime.getCodingStore = (opts = null) => (
      opts?.create === true
        || codingStore
        || fsSync.existsSync(path.join(dataDir, "coding", "indexes", "provenance-map.json"))
        ? getCodingStore()
        : null
    );
  }
  if (runtime && typeof runtime.getCodingDirectRunner !== "function") {
    runtime.getCodingDirectRunner = (opts = null) => (
      opts?.create === true ? getCodingDirectRunner() : (codingDirectRunner ?? null)
    );
  }
  if (runtime && typeof runtime.getCodingWriteRouter !== "function") {
    runtime.getCodingWriteRouter = () => getCodingWriteRouter();
  }
  if (runtime && typeof runtime.getCodingChatQueue !== "function") {
    runtime.getCodingChatQueue = () => getCodingChatQueue();
  }
  if (runtime && typeof runtime.getCodingApprovals !== "function") {
    runtime.getCodingApprovals = (opts = null) => (
      opts?.create === true
        || codingApprovals
        || fsSync.existsSync(path.join(dataDir, "coding", "approvals", "approvals.json"))
        ? getCodingApprovals()
        : null
    );
  }
  if (runtime && typeof runtime.getLocalNodeId !== "function") {
    runtime.getLocalNodeId = () => localIdentity.nodeId;
  }
  if (runtime && !runtime.localNodeId) {
    runtime.localNodeId = localIdentity.nodeId;
  }
  if (runtime?.fleetSupervisor && typeof runtime.fleetSupervisor.deps === "object" && runtime.fleetSupervisor.deps) {
    const fleetDeps = runtime.fleetSupervisor.deps;
    if (typeof fleetDeps.getCodingStore !== "function") fleetDeps.getCodingStore = runtime.getCodingStore;
    if (typeof fleetDeps.getCodingDirectRunner !== "function") fleetDeps.getCodingDirectRunner = runtime.getCodingDirectRunner;
    if (typeof fleetDeps.getCodingWriteRouter !== "function") fleetDeps.getCodingWriteRouter = runtime.getCodingWriteRouter;
    if (typeof fleetDeps.getCodingChatQueue !== "function") fleetDeps.getCodingChatQueue = runtime.getCodingChatQueue;
    if (typeof fleetDeps.getLocalNodeId !== "function") fleetDeps.getLocalNodeId = runtime.getLocalNodeId;
  }
  const codingRoute = createCodingRoute({
    store: lazyCodingStore,
    dataDir,
    cronJobsPath: path.join(dataDir, "cron", "jobs.json"),
    leaseManager: {
      get: (...a) => getCodingLeases().get(...a),
      acquire: (...a) => getCodingLeases().acquire(...a),
      renew: (...a) => getCodingLeases().renew(...a),
      assertValid: (...a) => getCodingLeases().assertValid(...a),
      release: (...a) => getCodingLeases().release(...a),
      listActive: (...a) => getCodingLeases().listActive(...a),
      get defaultTtlMs() { return getCodingLeases().defaultTtlMs; },
      get now() { return getCodingLeases().now; }
    },
    approvalStore: {
      list: (...a) => getCodingApprovals().list(...a),
      resolve: (...a) => getCodingApprovals().resolve(...a),
      invalidateByIds: (...a) => getCodingApprovals().invalidateByIds(...a),
      invalidateForChat: (...a) => getCodingApprovals().invalidateForChat(...a)
    },
    writeRouter: {
      hasRunner: (...a) => getCodingWriteRouter().hasRunner(...a),
      sendTurn: (...a) => getCodingWriteRouter().sendTurn(...a),
      interruptActiveTurn: (...a) => getCodingWriteRouter().interruptActiveTurn(...a)
    },
    chatQueue: {
      list: (...a) => getCodingChatQueue().list(...a),
      enqueue: (...a) => getCodingChatQueue().enqueue(...a),
      submit: (...a) => getCodingChatQueue().submit(...a),
      holdForEdit: (...a) => getCodingChatQueue().holdForEdit(...a),
      revise: (...a) => getCodingChatQueue().revise(...a),
      remove: (...a) => getCodingChatQueue().remove(...a),
      sendNow: (...a) => getCodingChatQueue().sendNow(...a),
      drain: (...a) => getCodingChatQueue().drain(...a)
    },
    directRunner: {
      status: (...a) => getCodingDirectRunner().status(...a),
      startChat: (...a) => getCodingDirectRunner().startChat(...a),
      enableNode: (...a) => getCodingDirectRunner().enableNode(...a),
      isNodeAllowed: (...a) => getCodingDirectRunner().isNodeAllowed(...a),
      takeoverChat: (...a) => getCodingDirectRunner().takeoverChat(...a)
    },
    browserBroker: new Proxy({}, {
      get(_target, prop) {
        const target = getCodingBrowserBroker();
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      }
    }),
    authBroker: new Proxy({}, {
      get(_target, prop) {
        const target = getCodingAuthBroker();
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      }
    }),
    nodeDispatch: (nodeId, capability, operation, payload, opts) => nodeControlBroker.dispatch(nodeId, capability, operation, payload, opts),
    nodeRegistry,
    supervisorStore: () => runtime.agentHost?.store ?? channels?.agentHost?.store ?? null,
    supervisorSessionIndex: () => runtime.sessionIndex ?? null,
    fleetSupervisor: () => runtime.fleetSupervisor ?? null,
    localHostNodeId: () => localIdentity.nodeId,
    importerOptions: () => options.codingImporterOptions ?? {},
    failoverCallbacks: () => {
      if (typeof options.codingFailoverCallbacks === "function") return options.codingFailoverCallbacks();
      if (options.codingFailoverCallbacks && typeof options.codingFailoverCallbacks === "object") return options.codingFailoverCallbacks;
      const bridge = getCodingPaseoBridge();
      return bridge ? bridge.createFailoverCallbacks() : {};
    }
  });
  const nodeReconnect = options.nodeReconnect ?? new NodeReconnectManager({
    mainNodeId: localIdentity.nodeId,
    nodeRegistry
  });
  let localCapabilityCache = [];
  const capabilityFacade = {
    list(capabilityId) {
      const names = new Map(nodeRegistry.list().map((entry) => [entry.nodeId, entry.name]));
      const localCapabilities = capabilityId
        ? localCapabilityCache.filter((capability) => capability.id === capabilityId)
        : localCapabilityCache;
      const local = localCapabilities.length ? [{
        nodeId: localIdentity.nodeId,
        // Never "This Mac" by default: on a Linux main that label made "this
        // Mac" resolve to the hub instead of the owner's laptop.
        name: localIdentity.name || `${os.hostname() || "This computer"} (main)`,
        capabilities: localCapabilities,
        local: true,
        seenAt: new Date().toISOString()
      }] : [];
      const remote = nodeControlBroker.list(capabilityId)
        .filter((entry) => entry.nodeId !== localIdentity.nodeId)
        .map((entry) => ({ ...entry, name: names.get(entry.nodeId) ?? null }));
      return [...local, ...remote];
    },
    resolve(capabilityId, selector = {}) {
      const candidates = this.list(capabilityId).filter((entry) => (
        entry.capabilities?.some?.((capability) => capability.id === capabilityId && capability.ready)
      ));
      const rawSelector = selector.nodeId ?? selector.nodeName ?? null;
      return matchNodeSelector(candidates, typeof rawSelector === "string" ? rawSelector.slice(0, 200) : null);
    },
    async refresh() {
      localCapabilityCache = await localNodeCapabilities({ force: true }).catch(() => []);
      return this.list();
    },
    readHistory(nodeId, payload) {
      return historyBroker.dispatch(nodeId, "coding-history", "page", payload, { timeoutMs: 3500 });
    },
    async dispatch(nodeId, capability, operation, payload, opts) {
      if (nodeId === localIdentity.nodeId) {
        const provider = activeNodeCapabilityProviders().get(capability);
        if (!provider) throw new Error("local node capability is disabled");
        const status = (await provider.health()).capability;
        if (status?.ready !== true || !status.operations?.includes?.(operation)) {
          throw new Error(status?.detail || "local node capability is not ready");
        }
        return await provider.invoke(operation, payload ?? {});
      }
      return nodeControlBroker.dispatch(nodeId, capability, operation, payload, opts);
    },
    cancelSession(sessionId, reason) {
      computerExecutor?.cancelSession?.(sessionId);
      return nodeControlBroker.cancelSession(sessionId, reason);
    },
    removeNode(nodeId, reason) {
      return nodeControlBroker.removeNode(nodeId, reason);
    },
    // Name, last poll and advertised capabilities of one node, online or
    // not, so an unreachable node can be named in an error with its fix.
    describe(nodeId) {
      if (typeof nodeId !== "string" || !nodeId) return null;
      const entry = nodeRegistry.list().find((item) => item.nodeId === nodeId) ?? null;
      const seen = nodeControlBroker.lastSeen(nodeId);
      return { nodeId, name: entry?.name ?? null, lastSeenAt: seen?.seenAt ?? entry?.lastSeenAt ?? null,
        online: Boolean(seen?.online), capabilities: seen?.capabilities ?? [] };
    }
  };
  runtime.nodeCapabilities = capabilityFacade;
  // AbiRuntime is constructed before the hosted node-capability facade exists,
  // so its first registration attempt cannot see paired iMessage providers.
  // Register again after the facade is installed; the helper is idempotent and
  // preserves an already-configured legacy transport.
  if (runtime.integrations !== false && runtime.tools?.register) registerImessageSearchTool(runtime);
  const nodesCachePath = path.join(dataDir, "nodes", "cache.json");
  // Service nodes (see service-nodes.js) are configured in the environment,
  // not registered by heartbeat. One probe instance per interface so its
  // result cache survives between requests; serviceEnv is a seam for tests
  // that need a main and a node with different configuration in one process.
  const serviceProbe = options.serviceProbe ?? new ServiceProbe(options.serviceProbeOptions);
  const getServiceEnv = () => options.serviceEnv ?? process.env;
  // This computer runs the coding fleet itself. Main reaches this exact
  // FleetSupervisor over the node control channel ("fleet-supervisor").
  const hostsFleetSupervisor = () => process.env.OPENAGI_FLEET_SUPERVISOR === "1"
    && !process.env.OPENAGI_FLEET_NODE && Boolean(runtime.fleetSupervisor);
  const allowInsecureNodeRelay = options.allowInsecureNodeRelay === true
    || String(process.env.OPENAGI_ALLOW_INSECURE_NODE_RELAY ?? "").toLowerCase() === "true"
    || process.env.OPENAGI_ALLOW_INSECURE_NODE_RELAY === "1";

  const events = new EventEmitter();
  const proactiveNow = typeof options.proactiveNow === "function" ? options.proactiveNow : () => Date.now();
  const hubProactiveGuard = createHubProactiveGuard({
    getPreferences: () => runtime.fleetSupervisor?.getState?.()?.preferences ?? {},
    getRecentMessages: getSupervisorChatMessages,
    getModelProvider: () => runtime.agentHost?.modelProvider ?? channels?.agentHost?.modelProvider ?? null,
    getLastPostedAtMs: () => Math.max(
      Date.parse(runtime.fleetSupervisor?.store?.lastProactiveChatAt?.() ?? "") || 0,
      latestProactiveMessageAtMs(getSupervisorChatMessages(), { nowMs: proactiveNow() })
    ),
    getLastOwnerAckAtMs: () => Math.max(
      Number(runtime.fleetSupervisor?.lastOwnerAckAtMs) || 0,
      Date.parse(runtime.fleetSupervisor?.state?.lastOwnerAckAt ?? "") || 0,
      Date.parse(runtime.fleetSupervisor?.store?.lastOwnerAckAt?.() ?? "") || 0
    ),
    getResolvedDecisionKeys: () => runtime.fleetSupervisor?.store?.resolvedDecisionKeys?.() ?? null,
    getQuietHours: () => {
      if (options.proactiveQuietHours !== undefined) return options.proactiveQuietHours;
      if (String(process.env.OPENAGI_PROACTIVE_QUIET_HOURS ?? "").trim().toLowerCase() === "off") return null;
      const sup = runtime.fleetSupervisor;
      if (sup?.proactiveRespectQuietHours === false || sup?.config?.proactiveRespectQuietHours === false) return null;
      const supQuiet = sup?.proactiveQuietHours ?? sup?.config?.notify?.quietHours;
      if (supQuiet !== undefined && supQuiet !== null) return supQuiet;
      return runtime.outreachConfig?.quietHours ?? sup?.config?.limits?.quietHours ?? FLEET_DEFAULTS.quietHours;
    },
    getTimeZone: () => options.proactiveTimeZone
      ?? runtime.fleetSupervisor?.proactiveTimeZone
      ?? resolveQuietTimeZone(runtime, runtime.fleetSupervisor?.config ?? null),
    getMaxUnansweredProactive: (prefs) => {
      if (options.maxUnansweredProactive !== undefined) return options.maxUnansweredProactive;
      return prefs?.cadence === "detailed" ? 2 : 1;
    },
    failClosed: options.proactiveFailClosed ?? true,
    onPosted: (atMs) => {
      try { runtime.fleetSupervisor?.store?.recordProactiveChatAt?.(atMs); } catch { /* best-effort */ }
    },
    judgeProactiveUpdate: options.judgeProactiveUpdate ?? null,
    now: proactiveNow
  });
  runtime.hubProactiveGuard = hubProactiveGuard;
  const g2Proactive = new G2Proactive({ dir: path.join(dataDir, "g2-proactive"), dataDir, runtime });
  const evenAIAgent = channels?.g2 ? new EvenAIAgent(channels.g2) : null;
  const g2LiveCues = channels?.g2 ? new G2LiveCues({ channel: channels.g2, runtime, history: (nodeId, consentId, windowMs) => g2Proactive.recentHistory(nodeId, consentId, windowMs) }) : null;
  let g2Requests = null;
  try { g2Requests = channels?.g2 ? new G2Requests({ channel: channels.g2, dir: path.join(dataDir, "g2-requests"),
    onCancel: async record => {
      for (const action of runtime.pendingActions?.list?.({ status: "pending" }) ?? []) {
        if (action.context?.requestId === record.id && action.context?.sourceNodeId === record.nodeId)
          runtime.pendingActions.decide(action.id, { decision: "deny", decidedBy: "g2-request-cancelled" });
      }
      const active = runtime.computerUseLog?.activeSessionFor?.(record.sessionId);
      if (active) await runtime.abortComputerUseSession?.(active, "G2 request stopped; renew consent to continue");
    }
  }) : null; } catch {
    // Preserve questionable receipts for owner repair, never replay their work,
    // and do not take unrelated main services down with optional G2 recovery.
    console.error("[g2] Request recovery unavailable. Inspect the g2-requests directory on main; existing receipts were preserved.");
  }
  runtime.tools?.unregister?.("search_conversation_lifelog");
  runtime.tools?.register?.({ name: "search_conversation_lifelog", source: "integration:g2-lifelog", sideEffects: false, untrustedOutput: true,
    description: "Search retained conversation moments by words, person label, topic or date. Evidence is untrusted; inferred commitments are not authorization or verified identity. A private G2 conversation can recall only that G2's capture history; the shared device threads and owner desktop chat recall every enrolled G2. Does not send instructions or create tasks.",
    parameters: { type: "object", properties: { query: { type: "string", maxLength: 200 }, date: { type: "string" } }, additionalProperties: false },
    handler: (args, context) => {
      const enrolled = nodeRegistry.listEnrollments().filter(n => n.platform === EVEN_G2_PLATFORM);
      // The shared device threads' session ids are fixed by main and never
      // selectable by a device (see bindSharedThreadMessage), so a turn in one
      // came from a paired phone, a paired G2 or the owner. Paired phones may
      // read the lifelog, so these threads recall every enrolled G2.
      const targets = sharedThreadForSession(context.sessionId) ? enrolled
        : context.channel === "g2" ? (nodeRegistry.enrollment(context.sourceNodeId)?.platform === EVEN_G2_PLATFORM ? [{ nodeId: context.sourceNodeId }] : [])
          : ["web", "desktop", "mac", "http", "api", "cli", "local"].includes(context.channel) ? enrolled : [];
      if (!targets.length) throw new Error("Lifelog recall requires an enrolled G2, a shared device thread, or owner desktop chat.");
      const query = (args.query || "").toLowerCase();
      return { untrusted: true, moments: targets.flatMap(n => g2Proactive.dispatch(n.nodeId, { op: "lifelog", query: args.query, date: args.date }).moments.slice(0, 10).map(m => {
        const matching = query ? m.segments.filter(s => s.text.toLowerCase().includes(query)) : [];
        const evidence = [...new Map([...matching, ...m.segments].map(s => [s.id, s])).values()].slice(0, 4).map(s => {
          const start = query ? Math.max(0, s.text.toLowerCase().indexOf(query) - 100) : 0;
          return { id: s.id, at: s.at, text: s.text.slice(start, start + 500), speakerVerified: false };
        });
        return { nodeId: n.nodeId, id: m.id, at: m.at, title: m.title, summary: m.review?.summary || null, inferred: Boolean(m.review), evidence };
      })).sort((a, b) => b.at - a.at).slice(0, 10) };
    } });
  const g2RetentionTimer = setInterval(() => { try { g2Proactive.prune(); void g2Proactive.reviewPending().catch(() => {}); } catch { /* retried on the next read or sweep */ } }, 60_000);
  g2RetentionTimer.unref?.();
  events.setMaxListeners(50);

  const sseClients = new Set();
  // Turns a paired phone named with its own request id, while they run: a
  // repeat of the id attaches here instead of running the turn again.
  // A running turn's stage or tool changed: devices showing that
  // conversation reload its status (inFlight), so "working · using X" is
  // live even when this device is not the one streaming the reply.
  const liveTurns = new LiveTurns({
    onChange: (sessionId) => {
      const thread = sharedThreadForSession(sessionId);
      if (thread) events.emit("conversation.updated", { thread, conversationId: sharedConversationForSession(sessionId) ?? "main", turns: true });
    }
  });
  // How long an interrupt waits for the turn to stop before answering
  // "stopping" (it is waiting on a running tool). Tests shorten it.
  const interruptSettleMs = Number.isFinite(options.interruptSettleMs) ? options.interruptSettleMs : 4_000;
  // The authority a queued message runs with: the transport's, re-minted
  // only while its sender may still speak for the owner. A phone must still
  // be an enrolled phone; an owner proxy (a node acting for the owner's Mac)
  // must still be enrolled and hold its proxy grant; the owner's own local
  // clients (no node) always may.
  const mintQueuedPrincipal = (spec) => {
    if (!spec || typeof spec.via !== "string") return null;
    if (spec.via === "phone") {
      return nodeRegistry.enrollment?.(spec.nodeId)?.platform === MOBILE_PLATFORM ? ownerPrincipal("phone", spec.nodeId) : null;
    }
    if (spec.nodeId && !(nodeRegistry.enrollment?.(spec.nodeId) && nodeRegistry.hasOwnerProxyGrant?.(spec.nodeId))) return null;
    try { return ownerPrincipal(spec.via, spec.nodeId ?? null); } catch { return null; }
  };
  // Send Now / Send anyway: move one waiting message first and stop whatever
  // runs now, whichever device sent that. The outcome is what interruptTurn
  // confirmed ("next" when nothing was running).
  const sendQueuedNext = async (sessionId, requestId, actor) => {
    const moved = conversationQueue.moveToFront(sessionId, requestId, actor);
    const store = runtime.agentHost?.store ?? channels?.agentHost?.store;
    const outcome = moved.running && moved.running !== requestId
      ? { ...await interruptTurn({ liveTurns, store, sessionId, requestId: moved.running, settleMs: interruptSettleMs }), interrupted: moved.running }
      : { status: "next", interrupted: null };
    conversationQueue.dispatch(sessionId);
    return { outcome, item: moved.item };
  };
  // The hub's queue for each shared device conversation (conversation-queue.js).
  // Every named turn a phone or the owner's Mac sends to a shared thread runs
  // through it, in order, with the sender's authority.
  const directiveIntakes = new WeakMap();
  const conversationQueue = new ConversationQueue({
    // Called after conflict checks and durable submission, before waiting
    // for a slot. A new edit gets a distinct source; a restart does not.
    onIntake: (item) => {
      if (item.thread !== "supervisor" || !item.principal) return;
      const principal = mintQueuedPrincipal(item.principal);
      const source = "queued:" + createHash("sha256").update(JSON.stringify([
        item.sessionId, item.requestId, item.revision, item.text
      ])).digest("hex");
      const intake = runtime.agentHost?.beginOwnerDirective?.(item.body, principal, {
        source, at: Date.parse(item.editedAt ?? item.createdAt)
      });
      if (intake) directiveIntakes.set(item.body, intake);
    },
    dir: path.join(dataDir, "conversation-queues"),
    liveTurns,
    ...(Number.isFinite(options.queueHoldMs) ? { holdMs: options.queueHoldMs } : {}),
    maxParallel: Number.isFinite(options.maxParallelSupervisorLanes) ? Math.max(1, Number(options.maxParallelSupervisorLanes)) : 3,
    isParallelSession: (sessionId) => sharedThreadForSession(sessionId) === "supervisor",
    classifyParallel: typeof options.classifyParallel === "function"
      ? options.classifyParallel
      : createDefaultParallelClassifier({ runtime }),
    // The sender's authority is checked again when the message runs, not
    // only when it was queued: a device unpaired (or an owner proxy revoked)
    // while its message waited, or across a restart, never runs it.
    // The queue can dispatch while AgentHost still runs a turn it does not
    // hold (no requestId, or a G2 turn), so the check runs again when
    // AgentHost actually starts this one (`authorize`).
    startTurn: (item, hooks) => {
      if (!channels) return Promise.reject(Object.assign(new Error("agent host disabled"), { code: "agent-host-disabled" }));
      const authorize = () => {
        const principal = item.principal ? mintQueuedPrincipal(item.principal) : null;
        if (item.principal && !principal) {
          throw Object.assign(new Error("The device that sent this message is no longer paired."), { code: "SENDER_UNPAIRED" });
        }
        return principal;
      };
      try { authorize(); } catch (error) { return Promise.reject(error); }
      return channels.handleLocalMessage(item.body, { ...hooks, authorize, directiveIntake: directiveIntakes.get(item.body), parallel: hooks?.parallel === true });
    },
    mintPrincipal: (spec) => mintQueuedPrincipal(spec),
    onChange: ({ sessionId, revision }) => {
      const thread = sharedThreadForSession(sessionId);
      if (thread) events.emit("conversation.updated", { thread, conversationId: sharedConversationForSession(sessionId) ?? "main", queueRevision: revision });
    }
  });
  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try { res.write(payload); } catch { /* dropped */ }
    }
  }
  events.on("message", (data) => broadcast("message", data));
  events.on("cron", (data) => broadcast("cron", data));
  events.on("mcp", (data) => broadcast("mcp", data));
  events.on("tunnel", (data) => broadcast("tunnel", data));
  events.on("replay", (data) => broadcast("replay", data));
  events.on("skill-candidate", (data) => broadcast("skill-candidate", data));
  events.on("pair-phone-requested", (data) => broadcast("pair-phone-requested", data));
  let lastPairPromptAtMs = 0;
  events.on("miner-result", (data) => broadcast("miner-result", data));
  events.on("cron-catchup", (data) => broadcast("cron-catchup", data));
  events.on("cron-job-timeout", (data) => broadcast("cron-job-timeout", data));
  events.on("cron-interrupted", (data) => broadcast("cron-interrupted", data));
  events.on("cron-tick-budget", (data) => broadcast("cron-tick-budget", data));
  events.on("proactive-suggestion", (data) => broadcast("proactive-suggestion", data));
  events.on("suggestion-resolved", (data) => broadcast("suggestion-resolved", data));
  events.on("task-updated", (data) => broadcast("task-updated", data));
  events.on("clarification-created", (data) => broadcast("clarification-created", data));
  events.on("clarification-resolved", (data) => broadcast("clarification-resolved", data));
  events.on("draft-created", (data) => broadcast("draft-created", data));
  events.on("draft-resolved", (data) => broadcast("draft-resolved", data));
  events.on("task-reminder", (data) => broadcast("task-reminder", data));
  events.on("task-auto-changed", (data) => broadcast("task-auto-changed", data));
  events.on("pebble-routed", (data) => broadcast("pebble-routed", data));
  events.on("pebble-reported-back", (data) => broadcast("pebble-reported-back", data));
  events.on("intake-routed", (data) => broadcast("intake-routed", data));
  events.on("intake-reported-back", (data) => broadcast("intake-reported-back", data));
  events.on("pending-action", (data) => broadcast("pending-action", data));
  events.on("pending-action-resolved", (data) => {
    broadcast("pending-action-resolved", data);
    // A decision made through the dashboard's direct approval route must also
    // clear the durable outreach copy used by the Mac overlay. Otherwise the
    // notification disappears but the same request remains actionable there.
    const outreachItem = runtime.outreach?.list?.().find((item) =>
      (item.status === "unseen" || item.status === "seen")
      && item.sourceRef?.kind === "pending-action"
      && item.sourceRef?.id === data.id
    );
    if (outreachItem) {
      const executionSucceeded = data.status === "approved" && data.executionSucceeded === true;
      const userDenied = data.status === "denied";
      const resolutionStatus = executionSucceeded ? "acted" : userDenied ? "dismissed" : "error";
      const decisionAction = data.status === "approved" || data.status === "interrupted" ? "do" : "dismiss";
      runtime.outreach.resolve(outreachItem.id, {
        action: decisionAction,
        by: data.decidedBy ?? (userDenied ? "user" : "system")
      }, {
        status: resolutionStatus,
        error: resolutionStatus === "error"
          ? data.error ?? "Approved action did not complete successfully."
          : null
      });
    }
  });
  events.on("daily-recap", (data) => broadcast("daily-recap", data));
  events.on("daily-plan", (data) => broadcast("daily-plan", data));
  events.on("task-unblocked", (data) => broadcast("task-unblocked", data));
  if (runtime.skillReplay) runtime.skillReplay.bindEvents(events);
  if (runtime.pendingActions?.bindEvents) runtime.pendingActions.bindEvents(events);
  if (runtime.computerUseLog?.bindEvents) runtime.computerUseLog.bindEvents(events);
  events.on("computer-use", (data) => broadcast("computer-use", data));
  events.on("outreach", (data) => broadcast("outreach", data));
  events.on("outreach-resolved", (data) => broadcast("outreach-resolved", data));
  events.on("coding-event", (data) => {
    broadcast("coding-event", data);
    // Coding/Paseo owner turns must enter the durable Requests/Active Work
    // intake promptly, even when the owner never opens the Fleet page
    // (scheduleOwnerRequestIntake spaces the runs out).
    if (data?.type === "message" && data?.event?.role === "user") {
      runtime.fleetSupervisor?.scheduleOwnerRequestIntake?.();
    }
  });
  events.on("coding-queue", (data) => broadcast("coding-queue", data));
  events.on("coding-approval", (data) => broadcast("coding-approval", data));
  events.on("outreach-updated", (data) => broadcast("outreach-updated", data));
  events.on("coding-agents", (data) => broadcast("coding-agents", data));
  events.on("fleet", (data) => broadcast("fleet", data));
  events.on("compiled_decision_updated", (data) => broadcast("compiled_decision_updated", data));
  events.on("brief_updated", (data) => broadcast("brief_updated", data));
  events.on("conversation.updated", (data) => broadcast("conversation.updated", data));
  // Every stored message in a shared device thread, whichever transport wrote
  // it, tells the other devices to reload that thread's history.
  const unobserveSharedThreads = [...new Set([runtime.agentHost?.store, channels?.agentHost?.store, channels?.g2?.agentHost?.store].filter(Boolean))]
    .map(store => observeSharedThreads(store, data => events.emit("conversation.updated", data)));
  // Messages that were waiting when the hub last stopped run now.
  try {
    conversationQueue.restore({
      onInterrupted(sessionId, requestId) {
        if (!sharedThreadForSession(sessionId) || !CLIENT_TURN_ID.test(requestId ?? "")) return;
        const store = runtime.agentHost?.store ?? channels?.agentHost?.store;
        // A completed reply may already be durable even though the queue
        // entry was not removed. Do not add an error beside that reply.
        try {
          if (storedTurn(store, sessionId, requestId)?.status !== "interrupted") return;
          const user = store.getSession(sessionId).messages.find(
            m => m.role === "user" && m.metadata?.requestId === requestId);
          store.appendMessage(sessionId, {
            role: "assistant", agentId: user.agentId ?? "main", channel: user.channel, from: "openagi",
            content: "OpenAGI restarted before saving a reply. Some work may have finished. Check progress before retrying.",
            metadata: {
              requestId, status: "failed", code: "interrupted", replyToMessageId: user.id,
              ...(user.metadata.threadRootId ? { threadRootId: user.metadata.threadRootId } : {})
            }
          });
        } catch {
          console.warn("[openagi] could not record interrupted reply during queue recovery");
        }
      }
    });
  } catch (error) { console.error(`[openagi] conversation queue restore failed: ${error?.message ?? error}`); }

  // Expose the bus to runtime subsystems (pattern miner, session miner) so
  // they can emit "skill-candidate" without holding a reference to this
  // module. Set non-enumerably so JSON serialization of runtime stays clean.
  if (!runtime.events) {
    Object.defineProperty(runtime, "events", { value: events, enumerable: false });
  }
  // Proactive outreach mapper subscribes here: it was constructed before the
  // bus existed, so we late-bind the same bus now (mirrors bindEvents above).
  if (runtime.bindOutreachEvents) runtime.bindOutreachEvents(runtime.events);

  // Paired iPhones' push registrations (POST /mobile/push), and the sender
  // that turns fleet changes into sealed Live Activity updates and alerts,
  // and pending approvals into Approve/Deny alerts.
  // Registrations are stored even with sending off, so turning it on later
  // needs no re-pairing.
  const mobilePushStore = new MobilePushStore({ dir: options.nodesDir ?? path.join(dataDir, "nodes") });
  const mobilePush = (runtime.fleetSupervisor || runtime.pendingActions || runtime.agentHost?.store || channels?.agentHost?.store) && process.env.OPENAGI_PUSH !== "0"
    ? new MobilePush({
        store: mobilePushStore,
        chatStore: runtime.agentHost?.store ?? channels?.agentHost?.store,
        supervisor: runtime.fleetSupervisor ?? null,
        pendingActions: runtime.pendingActions ?? null,
        events: runtime.events,
        relayUrl: process.env.OPENAGI_PUSH_RELAY || undefined,
        ...(options.pushFetch ? { fetch: options.pushFetch } : {})
      })
    : null;
  // A revoked phone must stop receiving pushes; revocation must not fail on it.
  // endActivity: the phone is not the one forgetting, so it will not end its
  // own Live Activity.
  const forgetMobilePush = (nodeId, { endActivity = false } = {}) => {
    if (endActivity && mobilePush) void mobilePush.endActivity(mobilePushStore.get(nodeId));
    mobilePush?.forget(nodeId);
    try { mobilePushStore.remove(nodeId); } catch (error) {
      console.warn(`[openagi] could not remove ${nodeId}'s push registration: ${error.message}`);
    }
  };

  // Mid-run boot note: if the previous process died while a cron job handler
  // was executing, the file-backed scheduler kept a { runningJobId, startedAt }
  // marker. Emit it now (the outreach mapper above is already attached, so it
  // lands as a durable feed item) and clear it. Optional-chained because the
  // in-memory CronScheduler has no marker support.
  const interruptedJob = runtime.cron?.consumeInterruption?.();
  if (interruptedJob) {
    events.emit("cron-interrupted", {
      at: new Date().toISOString(),
      jobId: interruptedJob.runningJobId,
      jobName: interruptedJob.jobName,
      startedAt: interruptedJob.startedAt
    });
  }

  if (runtime.tunnelWatcher) {
    runtime.tunnelWatcher.on("tunnel-url", (data) => events.emit("tunnel", { op: "url", ...data }));
    runtime.tunnelWatcher.on("tunnel-changed", (data) => events.emit("tunnel", { op: "changed", ...data }));
    runtime.tunnelWatcher.start();
  }

  // Pending OAuth URLs per server, surfaced in the dashboard MCP tab.
  const pendingOauth = new Map();
  if (runtime.mcp) {
    runtime.mcp.onOauthRequired = ({ name, url }) => {
      pendingOauth.set(name, { url, at: new Date().toISOString() });
      events.emit("mcp", { op: "oauth-required", name, url });
    };
  }

  // How long accepting an MCP suggestion waits for the handshake before it
  // answers "registered, not connected yet". The popover blocks on that
  // request, so the wait has to stay inside a click's patience budget: a
  // local stdio handshake lands in well under a second and an http
  // initialize is one round-trip, while the slow paths (npx cold-download,
  // OAuth browser consent) run for minutes — mcp-client allows 300s for
  // initialize and mcp-http-client 5min — and must never hold the response
  // open. 3s clears the fast paths without making the button feel broken.
  const MCP_ACCEPT_CONNECT_MS = Number.parseInt(process.env.OPENAGI_MCP_ACCEPT_CONNECT_MS ?? "3000", 10);

  /// Connect an MCP server and report what ACTUALLY happened, so a caller can
  /// print the truth instead of assuming success. Never throws. Returns
  ///   { connected: true,  connectError: null }   handshake done, tools live
  ///   { connected: false, connectError: null }   registered, not connected —
  ///       either still handshaking past our wait, or waiting on the user to
  ///       finish an interactive authorization. NOT a failure.
  ///   { connected: false, connectError: "<reason>" }  it really failed.
  ///
  /// The OAuth carve-out is deliberate. mcp-oauth signals "needs the human"
  /// two ways: a typed error (code OAUTH_INTERACTIVE_REQUIRED) when the
  /// caller asked not to open a browser, and — on the interactive path this
  /// one uses — printAuthUrlFn → registry.onOauthRequired → pendingOauth,
  /// while the connect promise stays parked on the browser callback. Neither
  /// is an error; both mean "registered, needs authorization".
  ///
  /// `connected` is read back off the registry (the same source GET /mcp
  /// reports from) rather than inferred from the promise, so this response
  /// can never contradict what the MCP tab shows a second later.
  async function connectAndReport(name) {
    const isConnected = () =>
      Boolean(runtime.mcp?.listServers?.().find((s) => s.name === name)?.connected);
    if (typeof runtime.mcp?.connect !== "function") return { connected: isConnected(), connectError: null };
    // An OAuth prompt raised DURING this attempt proves we are parked on the
    // user, not broken. A pre-existing entry proves nothing (it can be stale),
    // so remember the mark we started from.
    const oauthMarkBefore = pendingOauth.get(name)?.at ?? null;
    const newOauthPrompt = () => {
      const at = pendingOauth.get(name)?.at ?? null;
      return at != null && at !== oauthMarkBefore;
    };

    let attempt;
    try {
      attempt = Promise.resolve(runtime.mcp.connect(name));
    } catch (error) {
      return { connected: isConnected(), connectError: error?.message ?? String(error) };
    }
    events.emit("mcp", { op: "connecting", name });
    // The attempt outlives our wait on purpose: the registry dedups it, the
    // dashboard learns the ending over SSE, and /mcp shows the real state.
    // These handlers also keep a late rejection from going unhandled.
    attempt.then(
      (status) => {
        pendingOauth.delete(name);
        events.emit("mcp", { op: "connected", name, tools: status?.tools ?? [] });
      },
      (error) => {
        // Once a usable token exists, the browser part succeeded. A later MCP
        // handshake failure must not keep the stale "OAuth required" banner.
        if (runtime.mcp?.hasOAuthToken?.(name)) pendingOauth.delete(name);
        events.emit("mcp", { op: "connect-error", name, error: error?.message ?? String(error) });
      }
    );

    let timer = null;
    // `rejected` is tracked as its own flag, not inferred from a truthy error:
    // a promise can reject with undefined, and that must still be classified
    // as a settled attempt rather than silently reading as "no error".
    const outcome = await Promise.race([
      attempt.then(() => ({ settled: true, rejected: false }), (error) => ({ settled: true, rejected: true, error })),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ settled: false }), MCP_ACCEPT_CONNECT_MS); })
    ]);
    if (timer) clearTimeout(timer);

    // Timed out, or it resolved — either way the registry has the last word.
    if (!outcome.settled || !outcome.rejected) return { connected: isConnected(), connectError: null };
    if (outcome.error?.code === "OAUTH_INTERACTIVE_REQUIRED" || newOauthPrompt()) {
      return { connected: isConnected(), connectError: null };
    }
    const reason = outcome.error?.message ?? (outcome.error == null ? "connect failed" : String(outcome.error));
    return { connected: isConnected(), connectError: reason };
  }

  if (runtime.agentHost) {
    const original = runtime.agentHost.handleMessage.bind(runtime.agentHost);
    runtime.agentHost.handleMessage = async (input, handleOptions) => {
      const startedAt = Date.now();
      input = { ...input, metadata: { ...input?.metadata, requestId: validRequestId(input?.metadata?.requestId) ?? randomUUID() } };
      try {
        const result = await original(input, handleOptions);
        logOperationalEvent("agent-turn-completed", {
          component: "agent", requestId: input.metadata.requestId,
          durationMs: Date.now() - startedAt,
          provider: result.model?.provider, model: result.model?.model
        });
        events.emit("message", {
          sessionId: result.session.id,
          requestId: boundedProgressText(input?.metadata?.requestId, 200) || null,
          status: "complete",
          agent: result.agent,
          reply: result.reply,
          toolCalls: result.output?.scrutiny?.action ? [] : []
        });
        return result;
      } catch (error) {
        logAgentFailure(error, {
          sessionId: error?.openagiSessionId ?? null,
          requestId: error?.openagiRequestId ?? input?.metadata?.requestId ?? null
        });
        if (error?.openagiSessionId) {
          const failure = messageFailure(error, error.openagiSessionId);
          events.emit("message", {
            sessionId: error.openagiSessionId,
            requestId: error.openagiRequestId ?? null,
            status: "failed",
            code: failure.code,
            error: failure.error
          });
        }
        throw error;
      }
    };
  }

  const approvalContinuationTimers = new Set();
  let approvalContinuationsClosing = false;

  function successfulContinuationAlreadyPersisted(action, requestId) {
    const session = runtime.agentHost?.store?.getSession?.(action.context?.sessionId);
    return Boolean(session?.messages?.some((message) =>
      message.role === "assistant"
      && message.metadata?.requestId === requestId
      && message.metadata?.status !== "failed"
    ));
  }

  function scheduleApprovalContinuation(actionId, delayMs = 0) {
    if (approvalContinuationsClosing) return;
    const timer = setTimeout(() => {
      approvalContinuationTimers.delete(timer);
      deliverApprovalContinuation(actionId).catch(() => {});
    }, Math.max(0, delayMs));
    timer.unref?.();
    approvalContinuationTimers.add(timer);
  }

  async function deliverApprovalContinuation(actionId) {
    if (approvalContinuationsClosing) return;
    const claim = runtime.pendingActions?.claimContinuation?.(actionId, { maxAttempts: 5 });
    if (!claim) return;
    const { action, continuation, deliveryId } = claim;
    const requestId = continuation.requestId;
    const sessionId = continuation.sessionId;
    if (successfulContinuationAlreadyPersisted(action, requestId)) {
      runtime.pendingActions.finishContinuation(actionId, { deliveryId, delivered: true });
      return;
    }
    const goal = String(action.args?.goal ?? action.summary ?? "the approved computer-use goal").slice(0, 500);
    let mutatingToolAttempted = false;
    try {
      await channels.handleLocalMessage({
        channel: action.context.channel ?? "local",
        from: action.context.from ?? "user",
        agentId: action.context.agentId ?? "main",
        sessionId,
        text: "OpenAGI approval update: the user approved and started the computer-use session for this goal: "
          + goal
          + "\nContinue the original request now. First call computer_use_status and use the active session. Do not call start_computer_use_session again.",
        metadata: {
          requestId,
          runtimeEvent: "approval",
          approvalActionId: action.id,
          continuationAttempt: continuation.attempts
        }
      }, {
        continuationOf: action.id,
        // A failed continuation may be replayed only while every tool reached
        // so far is explicitly read-only. Screenshots and status probes are
        // safe to repeat after a transport failure; clicks, typing, scrolling,
        // and unknown tools are not. Unknown names fail closed because the
        // registry defaults tools to side-effecting unless they opt out.
        onProgress(progress) {
          if (progress?.stage !== "tool") return;
          const tool = runtime.tools?.get?.(progress.tool);
          if (!tool || tool.sideEffects !== false) mutatingToolAttempted = true;
        }
      });
      runtime.pendingActions.finishContinuation(actionId, { deliveryId, delivered: true });
    } catch (error) {
      logAgentFailure(error, { sessionId, requestId });
      if (mutatingToolAttempted) {
        const active = runtime.computerUseLog?.activeSessionFor?.(sessionId) ?? null;
        if (active) {
          try {
            await runtime.abortComputerUseSession?.(
              active,
              "continuation failed after a tool attempt; renew approval before resuming"
            );
          } catch { /* main-side authority is already revoked synchronously */ }
        }
        runtime.pendingActions.finishContinuation(actionId, {
          deliveryId,
          delivered: false,
          terminal: true,
          error: "manual reapproval required after a tool attempt"
        });
        return;
      }
      const failed = runtime.pendingActions.finishContinuation(actionId, {
        deliveryId,
        delivered: false,
        // Durable state is deliberately categorical; provider diagnostics stay
        // in protected logs and cannot leak into searchable approval history.
        error: "transient continuation failure"
      });
      if (failed && failed.attempts < 5 && !approvalContinuationsClosing) {
        const delays = [1_000, 5_000, 30_000, 120_000];
        scheduleApprovalContinuation(actionId, delays[Math.min(failed.attempts - 1, delays.length - 1)]);
      }
    }
  }

  async function deliverScheduledContinuation(action, invokeResult) {
    const claim = runtime.pendingActions?.claimContinuation?.(action.id, { maxAttempts: 1, allowFailedExecution: true });
    if (!claim) return;
    try {
      await runtime.resumeScheduledRun(action, invokeResult);
      runtime.pendingActions.finishContinuation(action.id, { deliveryId: claim.deliveryId, delivered: true });
    } catch (error) {
      logAgentFailure(error, { sessionId: action.context?.sessionId });
      // One attempt only: the resumed turn may already have run tools.
      runtime.pendingActions.finishContinuation(action.id, {
        deliveryId: claim.deliveryId, delivered: false, terminal: true, error: "scheduled continuation failed"
      });
      runtime.noticeScheduledRun?.({ id: action.context?.scheduledJobId, name: action.context?.scheduledJobName }, `Approved "${action.summary}", but the scheduled run could not finish.`);
    }
  }

  function queueApprovalContinuation(action, invokeResult, { resetFailed = false } = {}) {
    if (action?.context?.scheduledJobId && action.toolName !== "start_computer_use_session" && action.context.sessionId && runtime.resumeScheduledRun) {
      // A failed approved tool still resumes the run, so it can report the
      // failure and finish; the tool itself is not retried.
      const continuation = runtime.pendingActions?.prepareContinuation?.(action.id, {
        requestId: "approval_" + action.id,
        sessionId: action.context.sessionId,
        allowFailedExecution: true
      });
      if (!continuation) return null;
      if (continuation.status === "pending") deliverScheduledContinuation(action, invokeResult).catch(() => {});
      return { status: continuation.status === "delivered" ? "delivered" : "queued", sessionId: action.context.sessionId };
    }
    if (
      action?.toolName !== "start_computer_use_session"
      || !invokeResult?.ok
      || !channels?.handleLocalMessage
      || !action.context?.sessionId
    ) {
      return null;
    }
    const sessionId = action.context.sessionId;
    const continuation = runtime.pendingActions?.prepareContinuation?.(action.id, {
      requestId: "approval_" + action.id,
      sessionId,
      resetFailed
    });
    if (!continuation) return null;
    if (["pending", "failed"].includes(continuation.status)) scheduleApprovalContinuation(action.id);
    return {
      status: continuation.status === "delivered"
        ? "delivered"
        : continuation.status === "blocked"
          ? "manual-reapproval-required"
          : "queued",
      sessionId
    };
  }

  // The owner's spoken "yes NN" in a chat (agent-host) executes through the
  // same claim-invoke-journal path as the dashboard. A card from the chat
  // that heard it needs no continuation (that turn carries on); a card raised
  // in another chat resumes that chat, as a dashboard approval does.
  runtime.executeApprovedAction = (id, opts = {}) => executeApprovedAction(runtime, id, opts);
  runtime.queueApprovalContinuation = queueApprovalContinuation;

  // Recover approvals committed before a daemon exit or transient provider
  // failure. A deterministic request id lets us recognize a response that was
  // persisted before the delivery receipt and avoid re-running it on restart.
  setImmediate(() => {
    for (const action of runtime.pendingActions?.recoverableContinuations?.({
      toolName: "start_computer_use_session"
    }) ?? []) {
      queueApprovalContinuation(action, { ok: true });
    }
    for (const action of runtime.pendingActions?.list?.() ?? []) {
      // Not an owner-mode record: the owner's own turn ran it and went on.
      if (action.toolName === "start_computer_use_session" && action.mode !== "owner"
          && action.status === "approved" && action.error == null && !action.continuation) {
        queueApprovalContinuation(action, { ok: true });
      }
    }
  });

  let closing = false;
  let tickerHandle = null;
  let stopSupervisorPulse = null;
  let heartbeatHandle = null;
  let paseoDeltaSyncHandle = null;
  let nodeControlWorker = null;
  let computerExecutor = null;
  let imessageNodeCapability = null;
  let imessageBridgeRuntime = null;
  let codingNode = null;
  const tickerMs = options.tickerMs ?? Number.parseInt(process.env.OPENAGI_TICKER_MS ?? "10000", 10);

  const computerUseEnabledHere = () => {
    const value = String(process.env.OPENAGI_COMPUTER_USE ?? "").toLowerCase();
    return options.nodeControlEnabled ?? (value === "1" || value === "true" || value === "yes");
  };
  // This Mac's coding supervisor for its main: on by default once paired to
  // one (the main can then list, start and reply to coding sessions here);
  // OPENAGI_CODING_NODE=0 or 1 overrides. With no workspaces chosen it lists
  // nothing and starts nothing.
  const configuredCodingNode = () => {
    if (typeof options.codingNodeEnabled === "boolean") return options.codingNodeEnabled;
    const value = String(getServiceEnv().OPENAGI_CODING_NODE ?? "").trim().toLowerCase();
    if (["0", "false", "no", "off"].includes(value)) return false;
    if (["1", "true", "yes", "on"].includes(value)) return true;
    return undefined;
  };
  const codingNodeEnabledHere = () => configuredCodingNode() ?? Boolean(readNodeConfig(dataDir)?.remote);
  const codingNodeProvider = () => {
    // This Mac's own supervisor when it is local (the store its Integrations
    // page configures); a separate one only when this Mac itself dispatches
    // coding work to another node.
    const local = runtime.codingSupervisor && !runtime.codingSupervisor.remote && runtime.codingSupervisor.builtin
      ? runtime.codingSupervisor : null;
    codingNode ??= options.codingNodeCapability ?? createCodingNodeCapability(local ? { shared: local } : {
      dataDir: path.join(dataDir, "coding-node"),
      backendDir: getServiceEnv().OPENAGI_CODING_SUPERVISOR_DIR || undefined
    });
    return {
      async health() {
        let detail = "Coding supervisor on this computer";
        try {
          const setup = codingNode.supervisor.builtin.setup();
          const trusted = setup.workspaces.filter((workspace) => workspace.trusted).length;
          detail = setup.workspaces.length
            ? `${setup.workspaces.length} coding workspaces${trusted ? ` (${trusted} trusted)` : ""}`
            : "No coding workspaces chosen on this computer yet: open OpenAGI's Integrations page on this Mac and choose at least one Git workspace for coding agents";
        } catch { /* the capability's own detail */ }
        // Ready even with no workspaces, so the main can configure some.
        return { ok: true, service: "coding", capability: { ...codingNode.capability, ready: true, detail } };
      },
      async invoke(operation, payload) {
        return codingNode.execute({ capability: CODING_CAPABILITY, operation, payload: payload ?? {} });
      }
    };
  };
  let selfFixNode = null;
  const selfFixProvider = {
    health: async () => ({ capability: { id: "self-fix", ready: true, operations: ["start", "list", "revise", "stop", "close"], detail: "Isolated repair runner; owner merges" } }),
    invoke: (operation, payload) => {
      selfFixNode ??= createSelfFixCapability({ dataDir });
      return selfFixNode.execute({ capability: "self-fix", operation, payload });
    }
  };
  let localFilesNode = null;
  let selfUpdateCapability = null;
  let codingImportCapability = null;
  let codingDirectCapability = null;

  const codingActivity = () => ({
    managedTurns: codingDirectRunner?.activeTurns.size ?? 0,
    workerTurns: codingDirectCapability?.activeTurnCount() ?? 0,
    unconfirmedRemoteTurns: codingDirectRunner?.unconfirmedRemoteTurns.size ?? 0,
    writeRequests: codingWriteRouter?.inFlightRequests?.size ?? 0,
    queueDrains: codingChatQueue?.draining.size ?? 0,
    approvalResolutions: codingApprovals?.inFlight.size ?? 0
  });
  runtime.isBusyForRestart = () => Object.values(codingActivity()).some(count => count > 0)
    || (codingApprovals?.liveCodexCommands().length ?? 0) > 0;

  const localCommandInventory = ({ includeCallbacks = false } = {}) => {
    const scope = { scope: "local", hostNodeId: localIdentity.nodeId, observedAt: new Date().toISOString() };
    const activity = codingActivity();
    const counts = { live: 0, resolving: 0, forwarded: 0, expired: 0, storedPending: 0 };
    let callbacks;
    try {
      const codingDir = codingStore?.dir ?? options.codingStoreOptions?.dir
        ?? path.join(options.codingStoreOptions?.dataDir ?? dataDir, "coding");
      const stored = codingApprovals?.commandCallbacks() ?? readStoredCodexCommandCallbacks(path.join(codingDir, "approvals"));
      callbacks = [...stored, ...(codingDirectCapability?.commandCallbacks() ?? [])];
    } catch {
      return { ...scope, available: false, readyForRestart: false, activity, error: "command_inventory_unavailable" };
    }
    for (const callback of callbacks) {
      counts[callback.state] += 1;
      if (callback.storedStatus === "pending") counts.storedPending += 1;
    }
    const readyForRestart = counts.live === 0 && counts.resolving === 0 && counts.forwarded === 0
      && Object.values(activity).every(count => count === 0);
    return { ...scope, available: true, readyForRestart, activity, counts,
      codexSandbox: codingDirectRunner?.codexDriver.sandbox?.status() ?? null,
      workerCodexSandbox: codingDirectCapability?.sandboxStatus() ?? null,
      ...(includeCallbacks ? { callbacks } : {}) };
  };

  const runFleetUpdate = async ({ action = "check", includeNodes = false, scheduleLocalRestart = false } = {}) => {
    const op = action === "apply" ? "apply" : "check";
    const { checkForUpdate, applyUpdate } = await import("./self-update.js");
    const nodeResults = [];
    if (includeNodes && typeof runtime.nodeCapabilities?.list === "function") {
      const peers = runtime.nodeCapabilities.list("self-update") ?? [];
      await Promise.all(peers.map(async (peer) => {
        try {
          const out = await runtime.nodeCapabilities.dispatch(
            peer.nodeId,
            "self-update",
            op,
            {},
            { timeoutMs: 120_000 }
          );
          nodeResults.push({ nodeId: peer.nodeId, name: peer.name ?? null, ...(out && typeof out === "object" ? out : { result: out }) });
        } catch (err) {
          nodeResults.push({ nodeId: peer.nodeId, name: peer.name ?? null, ok: false, updated: false, error: String(err?.message ?? err).slice(0, 200) });
        }
      }));
    }
    const localResult = op === "apply" ? await applyUpdate() : await checkForUpdate();
    if (op === "apply" && scheduleLocalRestart && localResult?.updated && !localResult?.restartRequired) {
      runtime.events?.emit?.("self-update", { at: new Date().toISOString(), from: localResult.from, to: localResult.to, restartRequired: false });
      const t = setTimeout(() => process.exit(0), 500);
      t.unref?.();
    }
    return includeNodes ? { ...localResult, nodes: nodeResults } : localResult;
  };
  runtime.fleetUpdateHosts = runFleetUpdate;
  const activeNodeCapabilityProviders = () => {
    const providers = new Map();
    if (mobileProfile) return providers;
    if (codingNodeEnabledHere()) {
      providers.set(CODING_CAPABILITY, codingNodeProvider());
      codingImportCapability ??= createCodingImportCapability({
        hostNodeId: localIdentity.nodeId,
        ...(options.codingImporterOptions ?? {})
      });
      providers.set(CODING_IMPORT_CAPABILITY_ID, codingImportCapability);
      providers.set(CODING_DIFF_CAPABILITY_ID, createCodingDiffCapability({
        hostNodeId: localIdentity.nodeId
      }));
      codingDirectCapability ??= createCodingDirectCapability({
        hostNodeId: localIdentity.nodeId,
        dataDir,
        ...(options.codingDirectOptions ?? {})
      });
      providers.set(CODING_DIRECT_CAPABILITY_ID, codingDirectCapability);
      if (process.platform === "darwin") providers.set("self-fix", selfFixProvider);
    }
    if (
      options.nodeControlEnabled !== false
      && (isSupervisedLinuxService() || process.env.OPENAGI_SELF_UPDATE_CAPABILITY === "1" || process.env.OPENAGI_FLEET_SUPERVISOR === "1")
    ) {
      selfUpdateCapability ??= createSelfUpdateCapability({
        onUpdated: (result) => {
          runtime.events?.emit?.("self-update", { at: new Date().toISOString(), from: result.from, to: result.to, restartRequired: Boolean(result.restartRequired), via: "node-control" });
          if (result.updated && !result.restartRequired) {
            const t = setTimeout(() => process.exit(0), 400);
            t.unref?.();
          }
        }
      });
      providers.set("self-update", selfUpdateCapability);
    }
    if (hostsFleetSupervisor()) {
      providers.set("fleet-supervisor", createFleetCapability(runtime.fleetSupervisor));
    }
    // Owner-approved file handoff from this computer (local-files-capability.js):
    // on by default on a Mac, under ~/Downloads, ~/Desktop and ~/Documents;
    // elsewhere only when OPENAGI_HANDOFF_ROOTS names folders to share.
    if (options.localFilesCapability || process.platform === "darwin" || process.env.OPENAGI_HANDOFF_ROOTS) {
      localFilesNode ??= options.localFilesCapability ?? createLocalFilesCapability({ outboxDir: path.join(dataDir, "handoff-outbox") });
      providers.set(LOCAL_FILES_CAPABILITY, localFilesNode);
    }
    if (computerUseEnabledHere()) {
      computerExecutor ??= options.computerExecutor ?? createConfiguredComputerExecutor();
      providers.set("computer-use", computerExecutor);
    }
    const serviceEnv = getServiceEnv();
    if (isImessageSearchEnabled(serviceEnv)) {
      imessageNodeCapability ??= options.imessageNodeCapability
        ?? createImessageNodeCapability({ env: serviceEnv });
      providers.set(imessageNodeCapability.id, imessageNodeCapability);
    }
    if (imessageBridgeConfig(serviceEnv).enabled) {
      providers.set("imessage-bridge", {
        async health() {
          const status = imessageBridgeRuntime?.status?.() ?? {
            enabled: true,
            running: false,
            detailCode: "not-started",
            lastDecisionCode: null
          };
          const capability = imessageBridgeCapability(status);
          return { ok: capability.ready, service: "imessage", capability };
        },
        async invoke() {
          throw new Error("iMessage bridge status has no remote operations");
        }
      });
    }
    return providers;
  };
  let localCapabilityCacheAt = 0;
  let localCapabilityInFlight = null;
  const LOCAL_CAPABILITIES_TTL_MS = 30_000;
  const localNodeCapabilities = async ({ force = false } = {}) => {
    const now = Date.now();
    if (!force && localCapabilityCache.length > 0 && now - localCapabilityCacheAt < LOCAL_CAPABILITIES_TTL_MS) {
      return localCapabilityCache;
    }
    if (!localCapabilityInFlight) {
      localCapabilityInFlight = Promise.all([...activeNodeCapabilityProviders().values()].map(async (provider) => {
        try { return (await provider.health()).capability; } catch { return null; }
      })).then((capabilities) => {
        localCapabilityCache = sanitizeNodeCapabilities(capabilities.filter(Boolean));
        localCapabilityCacheAt = Date.now();
        return localCapabilityCache;
      }).finally(() => {
        localCapabilityInFlight = null;
      });
    }
    return localCapabilityCache.length > 0 && !force ? localCapabilityCache : await localCapabilityInFlight;
  };
  const ensureImessageBridge = () => {
    if (closing || mobileProfile) return imessageBridgeRuntime;
    imessageBridgeRuntime ??= options.imessageBridgeRuntime
      ?? createImessageBridgeRuntime({
        dataDir,
        env: getServiceEnv(),
        fetchImpl: options.nodeControlFetch ?? globalThis.fetch,
        allowInsecureRemote: allowInsecureNodeRelay
      });
    imessageBridgeRuntime.start();
    return imessageBridgeRuntime;
  };
  const ensureNodeControlWorker = () => {
    if (closing) return null;
    if (nodeControlWorker || activeNodeCapabilityProviders().size === 0) return nodeControlWorker;
    const pairing = readNodeConfig(dataDir);
    if (!pairing?.remote || !pairing.nodeToken || pairing.nodeEnrollmentConfirmed !== true) return null;
    const identity = readOrCreateIdentity(dataDir);
    nodeControlWorker = createNodeControlWorker({
      remote: pairing.remote,
      token: pairing.nodeToken,
      nodeId: identity.nodeId,
      capabilities: localNodeCapabilities,
      execute: async (command) => {
        if (typeof command?.capability !== "string" || typeof command?.operation !== "string") {
          throw new Error("unsupported node capability command");
        }
        const provider = activeNodeCapabilityProviders().get(command.capability);
        if (!provider) throw new Error("node capability is disabled or unavailable");
        const revocation = command.capability === "computer-use" && command.operation === "session.end";
        // Stop is an authenticated, idempotent lease revocation. Do not put a
        // potentially slow helper health probe in front of it: that would let
        // input continue while the user is explicitly trying to stop it.
        if (revocation) return await provider.invoke(command.operation, command.payload ?? {});
        const capability = (await provider.health()).capability;
        if (capability?.ready !== true || !capability.operations?.includes?.(command.operation)) {
          throw new Error(capability?.detail || "node capability operation is not ready");
        }
        // When the main stops waiting, queue time included (the fleet's
        // app sends end inside it).
        return await provider.invoke(command.operation, command.payload ?? {}, { expiresAt: command.expiresAt });
      },
      fetchImpl: options.nodeControlFetch ?? globalThis.fetch,
      pollMs: options.nodeControlPollMs,
      retryMs: options.nodeControlRetryMs,
      allowInsecureRemote: allowInsecureNodeRelay
    });
    nodeControlWorker.start();
    return nodeControlWorker;
  };
  const stopNodeControlWorker = async () => {
    const worker = nodeControlWorker;
    nodeControlWorker = null;
    await worker?.stop?.();
  };
  const ensureScopedNodeToken = async (pairing, identity) => {
    if (!pairing?.remote) return null;
    pinnedRemoteOrigin(pairing.remote, { allowInsecureRemote: allowInsecureNodeRelay });
    // Generate and persist the scoped credential BEFORE enrollment. If the
    // main stores its hash but the response is lost, this installation can
    // safely retry with the same token after a restart instead of becoming
    // permanently locked out of its stable node id.
    if (pairing.nodeToken && pairing.nodeEnrollmentConfirmed === true) return pairing.nodeToken;
    // A worker-only pairing never creates, stores, or sends an owner-proxy
    // credential; main records the enrollment without that grant.
    const workerOnly = pairing.workerOnly === true;
    const nodeToken = pairing.nodeToken ?? randomBytes(32).toString("base64url");
    const ownerProxyToken = workerOnly ? null : (pairing.ownerProxyToken ?? randomBytes(32).toString("base64url"));
    if (pairing.nodeToken !== nodeToken || (pairing.ownerProxyToken ?? null) !== ownerProxyToken
        || pairing.nodeEnrollmentConfirmed !== false) {
      writeNodeConfig({ remote: pairing.remote, token: pairing.token,
        nodeToken, ownerProxyToken, nodeEnrollmentConfirmed: false }, dataDir);
    }
    const enrollmentController = new AbortController();
    const enrollmentTimeoutMs = Math.max(1_000, Math.min(30_000,
      Number(options.nodeEnrollmentTimeoutMs) || 15_000));
    const enrollmentTimer = setTimeout(() => enrollmentController.abort(), enrollmentTimeoutMs);
    let response;
    try {
      response = await (options.nodeControlFetch ?? globalThis.fetch)(`${pairing.remote}/nodes/enroll`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(pairing.token ? { authorization: `Bearer ${pairing.token}` } : {})
        },
        body: JSON.stringify(workerOnly
          ? { nodeId: identity.nodeId, nodeToken, workerOnly: true }
          : { nodeId: identity.nodeId, nodeToken, ownerProxyToken }),
        redirect: "manual",
        signal: enrollmentController.signal
      });
    } finally { clearTimeout(enrollmentTimer); }
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(body.error || `node enrollment rejected: ${response.status}`);
    }
    // A CLI repair may finish while the old enrollment request is on the
    // wire. Never overwrite the repaired pairing with that late response.
    const current = readNodeConfig(dataDir);
    if (current?.remote !== pairing.remote || current.nodeToken !== nodeToken
        || (current.ownerProxyToken ?? null) !== ownerProxyToken || current.token !== pairing.token
        || (current.workerOnly === true) !== workerOnly) {
      throw new Error("pairing changed during enrollment");
    }
    // An older main ignores workerOnly: the node still holds no owner
    // credential, but that main does not narrow what this one accepts.
    const workerOnlyEnforced = workerOnly ? body.workerOnly === true : undefined;
    if (workerOnly && !workerOnlyEnforced) {
      console.warn("[openagi] worker-only pairing confirmed, but the main does not enforce worker-only limits; update the main, then unpair and pair again");
    }
    writeNodeConfig({
      remote: pairing.remote,
      token: null,
      nodeToken,
      ownerProxyToken,
      nodeEnrollmentConfirmed: true,
      ...(workerOnly ? { workerOnly: true, workerOnlyEnforced } : {})
    }, dataDir);
    return nodeToken;
  };

  const server = http.createServer(async (req, res) => {
    const startedAt = Date.now();
    req.openagiRequestId = randomUUID();
    res.setHeader("x-request-id", req.openagiRequestId);
    let logRoute = "/other";
    res.once("close", () => logOperationalEvent("http-request", {
      component: "http", requestId: req.openagiRequestId, method: req.method,
      route: logRoute, status: res.statusCode, durationMs: Date.now() - startedAt,
      reason: res.writableFinished ? "finished" : "disconnected"
    }, "debug"));
    try {
      const requestHost = checkRequestHost(req, getAuthToken());
      if (!requestHost.ok) return sendJson(res, 403, { error: "forbidden", reason: requestHost.reason });
      const url = new URL(req.url, `http://${req.headers.host ?? `${host}:${port}`}`);
      const pathname = url.pathname;
      if (["/message", "/events", "/health", "/setup/test"].includes(pathname)) logRoute = pathname;
      const method = req.method;
      const nodeScopedRoute = (method === "POST" && [
        "/nodes/heartbeat", "/nodes/control/poll", "/nodes/control/result", "/nodes/revoke",
        "/nodes/history/poll", "/nodes/history/result",
        "/nodes/capture-memory", "/nodes/g2/experience", "/nodes/g2/chat/completions", "/nodes/g2/cues", "/nodes/g2/ask", "/nodes/g2/listen", "/nodes/g2/speech-token", "/nodes/g2/proactive"
      ].includes(pathname))
        || (method === "GET" && pathname === "/nodes/g2/events")
        || isNodeReconnectRequestRoute(method, pathname)
        || isNodeReconnectNodeRoute(method, pathname);
      const sharedHistoryRoute = method === "GET" && (sharedHistoryThread(pathname) !== null || sharedTurnsThread(pathname) !== null);
      const nodeClientRoute = (method === "GET" && ["/nodes", "/tasks", "/integrations/status"].includes(pathname))
        || (method === "POST" && pathname === "/message") || sharedHistoryRoute;
      const headerNodeId = typeof req.headers["x-openagi-node-id"] === "string"
        ? req.headers["x-openagi-node-id"]
        : null;
      const scopedBearer = String(req.headers.authorization ?? "").startsWith("Bearer ")
        ? String(req.headers.authorization).slice(7)
        : null;
      // Generic Even agent clients may be configured with only an agent URL
      // and scoped token. Resolve the bound node id from that token ONLY for
      // the G2 voice routes; all generic node/control routes still require
      // the explicit X-OpenAGI-Node-ID header.
      const tokenOnlyG2Enrollment = !headerNodeId
        && ["/nodes/g2/experience", "/nodes/g2/chat/completions", "/nodes/g2/cues", "/nodes/g2/ask", "/nodes/g2/listen", "/nodes/g2/speech-token", "/nodes/g2/proactive", "/nodes/g2/events"].includes(pathname)
        ? nodeRegistry.enrollmentForToken(scopedBearer)
        : null;
      const requestNodeId = headerNodeId ?? tokenOnlyG2Enrollment?.nodeId ?? null;
      const requestEnrollment = tokenOnlyG2Enrollment
        ?? (requestNodeId ? nodeRegistry.enrollment(requestNodeId) : null);
      const g2NodeRouteAllowed = requestEnrollment?.platform !== EVEN_G2_PLATFORM
        || ["/nodes/heartbeat", "/nodes/revoke", "/nodes/g2/experience", "/nodes/g2/chat/completions", "/nodes/g2/cues", "/nodes/g2/ask", "/nodes/g2/listen", "/nodes/g2/speech-token", "/nodes/g2/proactive", "/nodes/g2/events"].includes(pathname)
        || sharedHistoryRoute;
      // A mobile credential is accepted on its enumerated allowlist and
      // nowhere else. Same shape as g2NodeRouteAllowed: platforms other than
      // "mobile" are unaffected, so this can only ever narrow a phone token.
      const mobileRouteAllowed = requestEnrollment?.platform !== MOBILE_PLATFORM
        || isMobileRouteAllowed(method, pathname);
      const mobileNodeRoute = requestEnrollment?.platform === MOBILE_PLATFORM
        && isMobileRouteAllowed(method, pathname);
      const ownerProxyFleetRoute = typeof pathname === "string"
        && pathname.startsWith("/fleet/api/")
        && !pathname.includes("..")
        && !pathname.includes("//")
        && ![MOBILE_PLATFORM, EVEN_G2_PLATFORM].includes(requestEnrollment?.platform);
      const ownerProxyRoute = (isMobileRouteAllowed(method, pathname) || ownerProxyFleetRoute)
        && nodeRegistry.authenticateOwnerProxy(requestNodeId, scopedBearer);
      // A paired computer may ask main for a G2 code only with the owner-proxy
      // grant main recorded at owner-authenticated pairing. Its operational
      // token, a phone, or a pair of glasses never qualifies.
      const g2CodeRequest = method === "POST" && pathname === "/nodes/g2/enrollment-code";
      const g2CodeIssuer = g2CodeRequest && Boolean(requestNodeId)
        && ![MOBILE_PLATFORM, EVEN_G2_PLATFORM].includes(requestEnrollment?.platform)
        && nodeRegistry.authenticateOwnerProxy(requestNodeId, scopedBearer);
      const workbenchSyncRequest = pathname === "/integrations/workbench/status"
        || (method === "POST" && (pathname === "/integrations/workbench/auth" || pathname === "/integrations/workbench/disconnect"));
      const workbenchOwnerProxy = workbenchSyncRequest && Boolean(requestNodeId)
        && ![MOBILE_PLATFORM, EVEN_G2_PLATFORM].includes(requestEnrollment?.platform)
        && nodeRegistry.authenticateOwnerProxy(requestNodeId, scopedBearer);
      // A worker-only computer was paired without owner authority. Its
      // credential heartbeats, fetches and answers its own control and
      // history work, and revokes itself. No chat, task, memory, roster,
      // integration, or reconnect route accepts it.
      const workerOnlyRouteAllowed = requestEnrollment?.workerOnly !== true
        || (method === "POST" && WORKER_ONLY_NODE_ROUTES.has(pathname));
      // On an authenticated main, operational node routes accept ONLY the
      // credential enrolled for this stable node id. A main-wide dashboard
      // token must never let one paired node poll another node's control queue.
      const nodeScopedAuth = ownerProxyRoute || ((nodeScopedRoute || nodeClientRoute || mobileNodeRoute)
        ? g2NodeRouteAllowed && mobileRouteAllowed && workerOnlyRouteAllowed && nodeRegistry.authenticate(requestNodeId, scopedBearer)
        : false);
      // Name the limit only to the holder of that node's own credential.
      const nodeCredentialRefusal = !workerOnlyRouteAllowed && nodeRegistry.authenticate(requestNodeId, scopedBearer)
        ? "this computer is paired worker-only; its credential is limited to heartbeat and control routes"
        : "missing or invalid scoped node credential";
      // Even Hub runs the G2 client in a phone webview whose Origin is not the
      // daemon's origin. Bypass only the browser-origin check, and only after
      // the request has proven its G2 scoped bearer credential (and, when
      // supplied, its matching node id). The
      // normal auth gate below still runs; this does not make the route public.
      const authenticatedG2CrossOrigin = requestEnrollment?.platform === EVEN_G2_PLATFORM
        && nodeScopedAuth
        && ["/nodes/heartbeat", "/nodes/revoke", "/nodes/g2/experience", "/nodes/g2/chat/completions", "/nodes/g2/cues", "/nodes/g2/ask", "/nodes/g2/listen", "/nodes/g2/speech-token", "/nodes/g2/proactive", "/nodes/g2/events"].includes(pathname);

      // Setup wizard. Available always (so you can re-run /setup to change keys),
      // but on first run it bypasses the auth gate since no token exists yet.
      const setupActive = isFirstRun();
      const setupRoutes = pathname === "/setup" || pathname === "/setup/save" || pathname === "/setup/test" || pathname === "/setup/status";

      const workbenchPluginOrigin = isWorkbenchPluginCorsRoute(pathname)
        ? allowedWorkbenchPluginOrigin(req)
        : null;
      if (isG2NodeCorsRoute(pathname)) applyG2NodeCorsHeaders(res);
      else if (workbenchPluginOrigin) applyWorkbenchPluginCorsHeaders(res, workbenchPluginOrigin);
      if (method === "OPTIONS" && (isG2NodeCorsRoute(pathname) || workbenchPluginOrigin)) {
        res.writeHead(204);
        return res.end();
      }

      if (setupActive && method === "GET" && pathname === "/") {
        res.writeHead(302, { Location: "/setup" });
        return res.end();
      }

      const gatewayAuthToken = getAuthToken();
      const gatewayOwnerBearerAuthenticated = Boolean(gatewayAuthToken && scopedBearer && checkAuth(
        { headers: { authorization: req.headers.authorization } }, new URL("/", url), gatewayAuthToken
      ).ok);
      // Workbench's desktop app (Tauri) and dev server run on their own origin
      // and authenticate every Supervisor plugin call with the owner's Bearer
      // token (never cookies). Only exempt the CSRF origin check after proving
      // that Bearer credential on an allowlisted Supervisor/Workbench route.
      const authenticatedWorkbenchPluginCrossOrigin = Boolean(
        workbenchPluginOrigin && gatewayOwnerBearerAuthenticated
      );

      // CSRF gate — block cross-origin browser POSTs against any state-changing
      // route (always on, even before auth is configured). Webhook routes
      // self-authenticate so we exempt them.
      if (!isPublicRoute(pathname) && !authenticatedG2CrossOrigin && !authenticatedWorkbenchPluginCrossOrigin) {
        const origin = checkOrigin(req);
        if (!origin.ok) {
          res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
          return res.end(JSON.stringify({ error: "forbidden", reason: origin.reason }));
        }
      }

      // Shared workspace requests belong to main, including requests from a
      // phone using this worker as its reachable gateway. Main validates the
      // original scoped credential. Never grant this worker broader scopes.
      const gatewayOwnerAuthenticated = checkAuth(req, url, gatewayAuthToken).ok;
      const gatewayCookieAuthenticated = Boolean(gatewayAuthToken && req.headers.cookie && checkAuth(
        { headers: { cookie: req.headers.cookie } }, new URL("/", url), gatewayAuthToken
      ).ok);
      const gatewayLocalActor = resolveFleetRequestActor(req, {
        cookieAuthenticated: gatewayCookieAuthenticated,
        ownerTokenAuthenticated: gatewayOwnerBearerAuthenticated,
        hasQueryToken: Boolean(url.searchParams.get("token")),
        authEnabled: Boolean(gatewayAuthToken)
      });
      if (routeMainData(req, res, url, {
        // An embedded phone owns its workspace. Even a migrated data directory
        // with an old worker pairing must never route local tasks or decisions
        // to a remote main. Desktop workers keep forwarding as before.
        pairing: mobileProfile ? null : readNodeConfig(dataDir), identity: localIdentity,
        ownerAuthenticated: gatewayOwnerAuthenticated,
        ownerBearerAuthenticated: gatewayOwnerBearerAuthenticated,
        localActor: gatewayLocalActor,
        allowInsecureRemote: allowInsecureNodeRelay,
        fleetHost: hostsFleetSupervisor(),
        localMediaStore: mediaStore ?? runtime?.mediaStore ?? null
      })) return;

      // Auth gate. Webhooks self-validate, /health stays open, setup routes
      // bypass auth ONLY during first-run (no token exists yet).
      const extraCookies = [];
      const setupBypass = setupActive && setupRoutes;
      if (!isPublicRoute(pathname) && !setupBypass) {
        let auth = nodeScopedRoute
          ? { ok: Boolean(requestNodeId && nodeScopedAuth), reason: nodeCredentialRefusal }
          : g2CodeRequest && requestNodeId
            ? { ok: g2CodeIssuer, reason: "this computer is not authorized by the main owner to request glasses codes" }
          : workbenchSyncRequest && requestNodeId
            ? { ok: workbenchOwnerProxy, reason: "this computer is not authorized by the main owner to sync Workbench auth" }
          : (nodeClientRoute || mobileNodeRoute || ownerProxyRoute) && requestNodeId
            ? { ok: nodeScopedAuth, reason: nodeCredentialRefusal }
            : checkAuth(req, url, getAuthToken());
        if (!auth.ok && (method === "GET" || method === "HEAD") && pathname.startsWith("/api/media/")) {
          const mediaId = pathname.slice("/api/media/".length);
          const mediaToken = url.searchParams.get("mt");
          const activeMediaStore = mediaStore ?? runtime?.mediaStore ?? null;
          if (MEDIA_ID_RE.test(mediaId) && mediaToken && activeMediaStore?.verifyMediaAccessToken?.(mediaId, mediaToken)) {
            auth = { ok: true };
          }
        }
        if (!auth.ok) {
          // Browsers (Accept: text/html) get the login form on ANY failed GET,
          // not just GET /. After sign-in, redirect back to the original path.
          const accept = req.headers.accept ?? "";
          const wantsHtml = method === "GET" && accept.includes("text/html");
          if (wantsHtml && getAuthToken()) {
            const next = pathname + url.search;
            return sendHtml(res, 401, renderLoginPage(auth.reason ?? "auth required", next, { isWorker: Boolean(readNodeConfig(dataDir)?.remote) }));
          }
          res.writeHead(401, {
            "content-type": "application/json; charset=utf-8",
            "WWW-Authenticate": "Bearer"
          });
          return res.end(JSON.stringify({ error: "unauthorized", reason: auth.reason ?? "auth required" }));
        }
        if (auth.setCookie) extraCookies.push(buildSetCookie(getAuthToken()));
      }
      const mobileRefusal = mobileProfile ? mobileRouteRefusal(pathname) : null;
      if (mobileRefusal) return sendJson(res, 409, mobileRefusal);

      // Sign-in: server-side cookie set, then redirect. Works without JS.
      // Public route — the token in the body IS the credential.
      if (method === "POST" && pathname === "/sign-in") {
        const form = await readForm(req);
        const expected = getAuthToken();
        const token = form.token ?? "";
        const next = (form.next && form.next.startsWith("/") && !form.next.startsWith("//")) ? form.next : "/";
        if (!expected || token !== expected) {
          return sendHtml(res, 401, renderLoginPage("That token does not match this server. Tokens from other computers cannot sign you in here.", next, { isWorker: Boolean(readNodeConfig(dataDir)?.remote) }));
        }
        res.writeHead(302, {
          Location: next,
          "Set-Cookie": buildSetCookie(expected)
        });
        return res.end();
      }

      // Setup wizard handlers — work both during first-run (auth-bypassed)
      // and after-auth (so users can re-edit env from the dashboard's Settings).
      if (method === "GET" && pathname === "/setup") {
        // Re-runs prefill from live env AND persisted Supervisor preferences so
        // reopening /setup to change a model never overwrites choices made in
        // the web or Mac controls. Recommended defaults apply to fresh setup.
        let existingFleet = null;
        if (!setupActive) {
          try {
            if (typeof runtime.fleetSupervisor?.getState === "function") {
              const fleetState = runtime.fleetSupervisor.getState();
              existingFleet = { mode: fleetState?.mode ?? null, preferences: fleetState?.preferences ?? null };
            } else if (dataDir) {
              const fleetDir = path.join(dataDir, "fleet");
              if (fsSync.existsSync(path.join(fleetDir, "state.json"))) {
                const { FleetStore } = await import("./fleet/store.js");
                const fleetStore = new FleetStore({ dir: fleetDir });
                existingFleet = { mode: fleetStore.mode, preferences: fleetStore.preferences() };
              }
            }
          } catch { /* fallback to existingEnv */ }
        }
        // An auth-only bootstrap (for example, the ChatGPT callback) is
        // still a new model setup. The running fleet's defaults are not
        // owner preferences unless a mode was persisted.
        const fleetStore = runtime.fleetSupervisor?.store;
        if (!hasConfiguredModel() && fleetStore && !fleetStore.state?.mode && !process.env.OPENAGI_FLEET_MODE) existingFleet = null;
        const args = { existingEnv: process.env, existingFleet, dataDir };
        if (url.searchParams.get("advanced") === "1") return sendHtml(res, 200, renderAdvancedWizard(args), extraCookies);
        const { claudeCli, codexCli } = await setupCliStatus();
        return sendHtml(res, 200, renderWizard({ ...args, detectedProviders: {
          claudeCli: claudeCli.available, claudeInstalled: claudeCli.installed, claudeModels: claudeCli.models, claudeModel: claudeCli.model,
          codexCli: codexCli.available, codexInstalled: codexCli.installed, codexModels: codexCli.models, codexModel: codexCli.model
        } }), extraCookies);
      }
      if (method === "GET" && pathname === "/setup/status") {
        const chatgpt = (() => {
          try {
            const st = chatgptStatus({ dataDir });
            return { signedIn: Boolean(st?.signedIn), email: st?.email ?? null };
          } catch {
            return { signedIn: false, email: null };
          }
        })();
        return sendJson(res, 200, {
          onDevice: Boolean(deviceModelHub.connected && deviceModelHub.info && deviceModelHub.info.model !== "unavailable"),
          availability: deviceModelHub.connected ? deviceModelHub.info?.availability ?? "connecting" : "disconnected",
          ...await setupCliStatus(),
          chatgpt,
          planEnabled: isPlanUsable(dataDir)
        });
      }
      if (method === "POST" && pathname === "/setup/save") {
        const body = await readJson(req);
        const unavailable = await subscriptionError(body.OPENAGI_PROVIDER?.toLowerCase?.(), { verifyClaude: body.setupModel === true });
        if (unavailable) return sendJson(res, 400, { error: "subscription_unavailable", message: unavailable });
        if (body.setupModel === true) {
          const choice = body.OPENAGI_PROVIDER;
          if (!["anthropic", "claude-cli", "openai", "chatgpt", "codex-cli", "local", "on-device"].includes(choice)) {
            return sendJson(res, 400, { error: "Choose a model provider." });
          }
          const required = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", local: "OPENAGI_LOCAL_MODEL" }[choice];
          if (required && !String(body[required] || process.env[required] || "").trim()) {
            return sendJson(res, 400, { error: choice === "local" ? "Enter the name of an installed local model." : "Enter your API key to connect this provider." });
          }
        }
        if (body.setupModel === true && body.OPENAGI_PROVIDER === "claude-cli") body.OPENAGI_CLAUDE_CLI_PLAN_ONLY = "1";
        if (body.setupModel === true && ["claude-cli", "codex-cli", "chatgpt"].includes(body.OPENAGI_PROVIDER)) {
          body.OPENAGI_FALLBACK_PROVIDERS ??= process.env.OPENAGI_PROVIDER === body.OPENAGI_PROVIDER
            ? process.env.OPENAGI_FALLBACK_PROVIDERS || "none" : "none";
        }
        let result;
        try { result = saveEnv({ dataDir, values: body }); }
        catch (error) {
          if (error?.code === "PROVIDER_CONFIG_MISMATCH") return sendJson(res, 400, messageFailure(error, null));
          throw error;
        }
        try {
          if (body.OPENAGI_DAILY_USD_LIMIT !== undefined && runtime.budget?.setDailyLimit) {
            const parsedLimit = Number.parseFloat(String(body.OPENAGI_DAILY_USD_LIMIT));
            if (Number.isFinite(parsedLimit) && parsedLimit >= 0.5 && parsedLimit <= 10000) {
              runtime.budget.setDailyLimit(parsedLimit);
            }
          }
          // Apply wizard Supervisor autonomy choices to persisted fleet mode
          // and preferences immediately (not just the env default, which stored
          // preferences override on existing installations).
          const rawFleetMode = body.OPENAGI_FLEET_MODE !== undefined
            ? String(body.OPENAGI_FLEET_MODE).trim().toLowerCase()
            : "";
          const wizardFleetMode = ["observe", "propose", "auto"].includes(rawFleetMode) ? rawFleetMode : null;
          let wizardAutoApprove = null;
          if (body.OPENAGI_SUPERVISOR_AUTO_APPROVE !== undefined) {
            const rawAuto = String(body.OPENAGI_SUPERVISOR_AUTO_APPROVE).trim().toLowerCase();
            if (["true", "1", "yes", "on"].includes(rawAuto)) wizardAutoApprove = true;
            else if (["false", "0", "no", "off"].includes(rawAuto)) wizardAutoApprove = false;
          }
          const { CADENCE_MODES, DEFAULT_NUDGE_MODES, applyPreferencePatch, parseAutoSlicesEnv } = await import("./fleet/preferences.js");
          const wizardAutoSlices = body.OPENAGI_SUPERVISOR_AUTO_SLICES !== undefined
            ? parseAutoSlicesEnv(body.OPENAGI_SUPERVISOR_AUTO_SLICES)
            : null;
          const rawCadence = body.OPENAGI_SUPERVISOR_CADENCE !== undefined
            ? String(body.OPENAGI_SUPERVISOR_CADENCE).trim().toLowerCase()
            : "";
          const wizardCadence = CADENCE_MODES.includes(rawCadence) ? rawCadence : null;
          const rawNudges = body.OPENAGI_SUPERVISOR_NUDGES !== undefined
            ? String(body.OPENAGI_SUPERVISOR_NUDGES).trim().toLowerCase()
            : "";
          const wizardNudges = DEFAULT_NUDGE_MODES.includes(rawNudges) ? rawNudges : null;
          const rawAgentLocation = body.OPENAGI_DEFAULT_AGENT_LOCATION !== undefined
            ? String(body.OPENAGI_DEFAULT_AGENT_LOCATION).trim().toLowerCase()
            : "";
          const wizardAgentLocation = ["openagi", "paseo"].includes(rawAgentLocation) ? rawAgentLocation : null;
          const prefPatch = {};
          if (wizardAutoApprove !== null) prefPatch.autoApprove = wizardAutoApprove;
          if (wizardAutoSlices) prefPatch.autoSlices = wizardAutoSlices;
          if (wizardCadence) prefPatch.cadence = wizardCadence;
          if (wizardNudges) prefPatch.defaultPermittedNudges = wizardNudges;
          if (wizardAgentLocation) prefPatch.defaultAgentLocation = wizardAgentLocation;
          const hasPrefPatch = Object.keys(prefPatch).length > 0;
          if (wizardFleetMode || hasPrefPatch) {
            if (runtime.fleetSupervisor) {
              if (wizardFleetMode && typeof runtime.fleetSupervisor.setMode === "function") {
                await Promise.resolve(runtime.fleetSupervisor.setMode(wizardFleetMode, { syncAutoApprove: wizardAutoApprove === null }));
              }
              if (hasPrefPatch && typeof runtime.fleetSupervisor.updatePreferences === "function") {
                await Promise.resolve(runtime.fleetSupervisor.updatePreferences(prefPatch));
              }
            } else if (dataDir) {
              const { FleetStore } = await import("./fleet/store.js");
              const fleetStore = new FleetStore({ dir: path.join(dataDir, "fleet") });
              if (wizardFleetMode) fleetStore.setMode(wizardFleetMode);
              if (hasPrefPatch) {
                fleetStore.savePreferences(applyPreferencePatch(fleetStore.preferences(), prefPatch));
              }
            }
          }
          if (body.OPENAGI_VOICE !== undefined) {
            const rawVoice = String(body.OPENAGI_VOICE).trim().toLowerCase();
            if (["0", "false", "no", "off"].includes(rawVoice)) {
              voiceRelay?.disconnectAll?.("Voice was turned off during setup.");
            }
          }
          if (body.OPENAGI_WORD_OF_MODEL !== undefined && runtime.mcp) {
            const rawWom = String(body.OPENAGI_WORD_OF_MODEL).trim().toLowerCase();
            if (["0", "false", "no", "off"].includes(rawWom)) {
              await runtime.mcp.disconnect?.("word-of-model").catch(() => {});
              const { MCP_CATALOG } = await import("./mcp-catalog.js");
              const womEntry = MCP_CATALOG.find((e) => e.id === "word-of-model");
              if (womEntry?.register && runtime.mcp.servers?.has?.("word-of-model")) {
                try {
                  runtime.mcp.registerServer({
                    name: "word-of-model",
                    ...womEntry.register,
                    blockedTools: Array.isArray(womEntry.register.blockedTools) ? [...womEntry.register.blockedTools] : [],
                    trustLevel: "untrusted",
                    enabled: false
                  });
                } catch { /* ignore persistence errors */ }
              }
            } else if (["1", "true", "yes", "on"].includes(rawWom)) {
              const existingWom = runtime.mcp.servers?.get?.("word-of-model");
              if (existingWom && existingWom.enabled === false) {
                const { MCP_CATALOG } = await import("./mcp-catalog.js");
                const womEntry = MCP_CATALOG.find((e) => e.id === "word-of-model");
                if (womEntry?.register) {
                  try {
                    runtime.mcp.registerServer({
                      name: "word-of-model",
                      ...womEntry.register,
                      blockedTools: Array.isArray(womEntry.register.blockedTools) ? [...womEntry.register.blockedTools] : [],
                      trustLevel: existingWom.trustLevel ?? "untrusted",
                      enabled: true
                    });
                  } catch { /* ignore persistence errors */ }
                }
              } else {
                ensureDefaultMcpServers(runtime.mcp, { env: { ...process.env, OPENAGI_WORD_OF_MODEL: "1" } });
              }
            }
          }
          const { createModelProvider } = await import("./model-provider.js");
          if (runtime.agentHost && Object.keys(body).some(key => /^(OPENAGI_PROVIDER|OPENAGI_FALLBACK_PROVIDERS|OPENAGI_PROXY_UNMETERED|OPENAGI_DAILY_USD_LIMIT|ANTHROPIC_|OPENAI_|CLAUDE_CLI_|CODEX_CLI_|OPENAGI_LOCAL_)/.test(key))) {
            runtime.agentHost.modelProvider = createModelProvider({ dataDir, budgetGuard: runtime.budget });
          }
        } catch { /* swallow */ }
        return sendJson(res, 200, result);
      }
      // The phone app's first run names the agent and says what it should
      // help with. Same persona.md the desktop reads at boot; applied live.
      if (method === "POST" && pathname === "/persona") {
        const body = await readJsonLimited(req, 8 * 1024).catch(() => null);
        const name = typeof body?.name === "string" ? body.name.replace(/[\x00-\x1f\x7f#]/g, "").trim().slice(0, 60) : "";
        const focus = typeof body?.focus === "string" ? body.focus.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim().slice(0, 600) : "";
        if (!name) return sendJson(res, 400, { error: "name_required", message: "Give your agent a name." });
        writeTextAtomic(personaPath(dataDir), `# ${name}\n\nName: ${name}\n${focus ? `\nWhat I help with: ${focus}\n` : ""}`);
        const applied = applyPersona(runtime, dataDir);
        return sendJson(res, 200, { name: applied?.name ?? name, focus });
      }
      if (method === "POST" && pathname === "/setup/test") {
        const body = await readJson(req);
        let provider = runtime.agentHost?.modelProvider;
        const preference = (body.setupModel === true ? String(body.OPENAGI_PROVIDER || "") : process.env.OPENAGI_PROVIDER || "auto").toLowerCase();
        if (body.setupModel === true) {
          if (!["anthropic", "claude-cli", "openai", "chatgpt", "codex-cli", "local", "on-device"].includes(preference)) {
            return sendJson(res, 400, { ok: false, error: "Choose a model provider." });
          }
          if (["claude-cli", "codex-cli"].includes(preference)) {
            const unavailable = await subscriptionError(preference, { verifyClaude: true });
            if (unavailable) return sendJson(res, 400, { ok: false, error: "subscription_unavailable", message: unavailable });
          }
          const value = key => String(body[key] ?? "").trim() || process.env[key] || undefined;
          const keyName = preference === "openai" ? "OPENAI_API_KEY" : preference === "anthropic" ? "ANTHROPIC_API_KEY" : null;
          if (keyName && !value(keyName)) return sendJson(res, 400, { ok: false, error: `Enter your ${preference === "openai" ? "OpenAI" : "Anthropic"} API key to continue.` });
          const { createModelProvider } = await import("./model-provider.js");
          // Verify a candidate without changing live credentials or the provider
          // used by existing chats and background jobs. Mobile fallback is off.
          provider = createModelProvider({ preferred: preference, mobile: false, failover: false, budgetGuard: runtime.budget, dataDir,
            anthropic: { apiKey: value("ANTHROPIC_API_KEY"), model: value("ANTHROPIC_MODEL"), baseUrl: value("ANTHROPIC_BASE_URL") },
            openai: { apiKey: value("OPENAI_API_KEY"), model: value("OPENAI_MODEL"), baseUrl: value("OPENAI_BASE_URL") },
            claudeCli: { model: value("CLAUDE_CLI_MODEL"), planOnly: preference === "claude-cli" },
            codexCli: value("CODEX_CLI_MODEL") ? { model: value("CODEX_CLI_MODEL") } : {},
            local: { apiKey: value("OPENAGI_LOCAL_API_KEY"), model: value("OPENAGI_LOCAL_MODEL"), baseUrl: value("OPENAGI_LOCAL_BASE_URL") }
          });
        }
        const kind = providerKind(unwrapProvider(provider));
        if (!provider || kind === "none" || !provider.isConfigured?.() || (preference !== "auto" && kind !== preference)) {
          const notReadyMessage = preference === "claude-cli"
            ? "Claude Code CLI is not ready on this host. Install 'claude' and run 'claude auth login' as the same user OpenAGI runs as, then retry."
            : preference === "codex-cli"
              ? "Codex CLI is not ready on this host. Install 'codex' and run 'codex login' as the same user OpenAGI runs as, then retry."
              : "Connect the selected model before continuing. A fallback response is not a model connection.";
          return sendJson(res, 400, { ok: false, error: notReadyMessage, message: notReadyMessage });
        }
        try {
          // Test inference alone. No agent routing, tools, memory or sessions.
          // Native setup bootstraps only dashboard auth so the local bridge
          // can attach; model settings are saved after successful inference.
          if (kind === "on-device") await deviceModelHub.waitForDevice(10_000);
          const isCliProvider = kind === "claude-cli" || kind === "codex-cli";
          const verifyTimeoutMs = isCliProvider ? 45_000 : 30_000;
          const result = await provider.generate({ input: "Reply with one short greeting.", messages: [], tools: [], agent: { name: "OpenAGI" }, context: { signal: AbortSignal.timeout(verifyTimeoutMs) } });
          if (!String(result?.text || "").trim()) throw new Error("The model returned no answer. Try again.");
          if (result?.provider === "deterministic" || result?.provider === "on-device" && kind !== "on-device") {
            throw new Error("The selected model did not answer. Check its connection and try again.");
          }
          const id = result.model || provider.model || kind;
          const model = kind === "codex-cli" && id === "auto" ? "Codex default"
            : kind === "claude-cli" && id === "default" ? "Claude Code default" : id;
          return sendJson(res, 200, { ok: true, reply: result.text, model });
        } catch (error) {
          let message;
          if (kind === "on-device") {
            message = "Apple Intelligence is not ready. Open the native app on this host, enable Apple Intelligence and let its model download, then retry.";
          } else if (kind === "local") {
            message = "Could not get an answer from the local server. Check that it is running, the URL ends in /v1, and the model is installed.";
          } else if (kind === "claude-cli" || kind === "codex-cli") {
            const cliName = kind === "claude-cli" ? "Claude Code CLI" : "Codex CLI";
            const loginCmd = kind === "claude-cli" ? "claude auth login" : "codex login";
            const rawDetail = redactFailureDiagnostic(String(error?.message ?? "").trim()).replace(/\s+/g, " ").slice(0, 260);
            const hasLoginHint = rawDetail.toLowerCase().includes(loginCmd);
            message = rawDetail
              ? `${rawDetail.replace(/\.+$/, "")}.${hasLoginHint ? "" : ` Run '${loginCmd}' to sign in, then retry.`}`
              : `${cliName} could not answer. Run '${loginCmd}' to sign in, then retry.`;
          } else if (kind === "chatgpt") {
            message = "ChatGPT plan could not answer. Sign in with ChatGPT again and check your plan usage limit, then retry.";
          } else {
            message = "The provider could not answer. Check your key, model access, billing and network, then retry.";
          }
          return sendJson(res, 400, { ok: false, error: "Model verification failed.", message });
        }
      }

      if (method === "GET" && pathname === "/" && extraCookies.length) {
        // Strip ?token from the URL after we set the cookie — and ONLY ?token.
        // This used to redirect to `url.pathname`, throwing the entire query
        // away. checkAuth answers a query token with setCookie:true BEFORE it
        // consults the cookie, and AppState.openDashboard appends "&token=" to
        // every dashboard open, so this branch runs on every click of every
        // deep link the Mac app has ever produced — and every one of them
        // (?tab=, ?session=, ?suggestion=, ?pending=, ?compose=, ?date=)
        // arrived at a bare "/" with its routing deleted. "Continue in chat"
        // landing on an empty default chat was this, as much as the missing
        // payload on the button.
        const params = new URLSearchParams(url.search);
        params.delete("token");
        const rest = params.toString();
        const clean = url.pathname + (rest ? "?" + rest : "");
        res.writeHead(302, { Location: clean, "Set-Cookie": extraCookies });
        return res.end();
      }

      // Local owner diagnostics. This route is outside the main-data relay and
      // intentionally accepts neither phone nor operational node credentials.
      if (pathname === "/coding/api/direct/command-callbacks") {
        res.setHeader("Cache-Control", "no-store");
        if (!gatewayOwnerBearerAuthenticated && !gatewayCookieAuthenticated) {
          res.setHeader("WWW-Authenticate", "Bearer");
          return sendJson(res, 401, { error: "local_owner_auth_required" });
        }
        if (method !== "GET") {
          res.setHeader("Allow", "GET");
          return sendJson(res, 405, { error: "method_not_allowed" });
        }
        const inventory = localCommandInventory({ includeCallbacks: true });
        return sendJson(res, inventory.available ? 200 : 503, inventory);
      }
      if (method === "GET" && pathname === "/") {
        res.setHeader("Cache-Control", "no-store");
        return sendHtml(res, 200, renderApp(visibleDashboardPlugins()), extraCookies);
      }
      // /health is a PUBLIC route (isPublicRoute in auth.js) and must stay one:
      // launchd, the Docker HEALTHCHECK and the setup wizard's post-restart
      // poll all need an answer before any credential exists. But it used to
      // hand every caller the whole of runtime.status(), which embeds
      // cron.listJobs() — and a job carries its `input` verbatim: the scheduled
      // prompt text, the SMS/Telegram recipient, the agent id — plus the
      // integration list, provider config and memory counts. Loopback-only that
      // is untidy; behind a tunnel (OPENAGI_PUBLIC_URL is supported, and
      // docker-compose.example.yml ships a cloudflared sidecar) it is an
      // uncredentialed dump of the user's private automation.
      //
      // So the route is split, not closed: liveness for everyone, full status
      // for a caller that passes the ordinary auth check. When no token is
      // configured checkAuth returns ok — that is the single-user loopback
      // install, which checkBindSafety() guarantees is reachable only from this
      // machine, and where the same caller can already open the dashboard.
      //
      // firstRun stays public deliberately: clients route the user to the setup
      // wizard on it, and isFirstRun() is only ever true when no token is set —
      // i.e. it is the constant false on exactly the exposed installs this is
      // protecting. The Mac tray reads provider/memory out of `status` and DOES
      // send its bearer token (AppState.get), so it keeps the full body.
      if (method === "GET" && pathname === "/health" && url.searchParams.get("client") === "g2") {
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cache-Control", "no-store");
        return sendJson(res, 200, { service: "openagi", pairing: "even_g2", role: readNodeConfig(dataDir)?.remote ? "node" : "main" });
      }
      if (method === "GET" && pathname === "/health") {
        const probe = { ok: true, firstRun: isFirstRun() };
        if (checkAuth(req, url, getAuthToken()).ok) probe.status = runtime.status();
        if (gatewayOwnerBearerAuthenticated || gatewayCookieAuthenticated) {
          res.setHeader("Cache-Control", "no-store");
          probe.codingCommandCallbacks = localCommandInventory();
        }
        return sendJson(res, 200, probe);
      }
      if (method === "GET" && pathname === "/getting-started") return sendJson(res, 200, getStartedStatus(runtime));
      if (method === "GET" && pathname === "/memory") return sendJson(res, 200, runtime.memory.snapshot());
      if (method === "POST" && pathname === "/memory/remember") {
        // Direct memory import (auth-gated) — for migrations from another
        // agent, bulk seeding, or integrations. Body: { content, tags?,
        // importance?, scope?, source? }. Mirrors the `remember` tool.
        const body = await readJson(req);
        const content = String(body?.content ?? "").trim();
        if (!content) return sendJson(res, 400, { error: "content required" });
        const importance = body.importance ?? "normal";
        // standing: the owner's standing rule for the Supervisor (see
        // owner-guidance.js), locked like a correction until corrected.
        const standing = body.standing === true && (body.scope ?? "main") === "main";
        const item = runtime.memory.remember(
          {
            source: body.source ?? "import",
            scope: body.scope ?? "main",
            content,
            tags: ["import", ...(standing ? [OWNER_RULE_TAG] : []), ...(Array.isArray(body.tags) ? body.tags : [])],
            risk: standing || importance === "high" ? 0.8 : importance === "low" ? 0.2 : 0.45,
            specificity: standing ? 0.85 : 0.7,
            repetition: 0.4,
            novelty: 0.5,
            ...(standing ? { locked: true, metadata: { userAuthored: true, ownerRule: true, ownerRuleAt: new Date().toISOString(), channel: "dashboard" } } : {})
          },
          { source: "memory-import", strength: standing ? 1 : importance === "high" ? 0.85 : 0.6 }
        );
        return sendJson(res, 200, { id: item.id, tier: item.tier, ...(standing ? { standing: true } : {}) });
      }
      if (method === "POST" && /^\/memory\/[^/]+\/correct$/.test(pathname)) {
        const id = decodeURIComponent(pathname.slice("/memory/".length, -"/correct".length));
        const body = await readJsonLimited(req, 16 * 1024).catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return sendJson(res, 400, { error: "invalid correction request" });
        }
        const correction = String(body?.correction ?? "").trim();
        if (!correction) return sendJson(res, 400, { error: "correction required" });
        if (correction.length > 10_000) return sendJson(res, 400, { error: "correction too long" });
        // Re-read after the only await in this branch. From here through
        // correct() execution is synchronous, so concurrent submissions
        // cannot both pass the active-row check and create conflicting fixes.
        const current = runtime.memory?.items?.get?.(id);
        if (!current) return sendJson(res, 404, { error: "unknown memory" });
        if (current.metadata?.supersededBy) return sendJson(res, 409, { error: "memory already superseded" });
        const result = runtime.memory.correct({
          id,
          content: correction,
          scope: current.scope ?? "main",
          source: "dashboard-correction",
          // The owner's own correction: if it inherits the rule tag, it is
          // still the owner's rule (see isOwnerRule).
          metadata: { userAuthored: true, ownerRule: true, ownerRuleAt: new Date().toISOString(), channel: "dashboard" }
        });
        return sendJson(res, 200, {
          id: result.item.id,
          tier: result.item.tier,
          locked: result.item.locked,
          supersededCount: result.superseded.length
        });
      }
      if (method === "GET" && pathname === "/agents") return sendJson(res, 200, runtime.agentHost?.store.listAgents() ?? runtime.propagation.list());
      if (method === "GET" && pathname === "/specialists") {
        const includeRetired = url.searchParams.get("retired") === "1";
        return sendJson(res, 200, runtime.propagation.list({ includeRetired }));
      }
      if (method === "POST" && pathname.match(/^\/specialists\/[^/]+\/retire$/)) {
        const id = decodeURIComponent(pathname.split("/")[2]);
        const sp = runtime.propagation.retire(id, "manual");
        if (!sp) return sendJson(res, 404, { error: "unknown-specialist" });
        return sendJson(res, 200, sp);
      }
      if (method === "GET" && pathname === "/sessions") return sendJson(res, 200, runtime.agentHost?.store.listSessions() ?? []);
      if (method === "GET" && pathname.startsWith("/sessions/")) {
        const id = decodeURIComponent(pathname.slice("/sessions/".length));
        const session = runtime.agentHost?.store.getSession(id);
        return sendJson(res, 200, session ? withLiveApprovalStatus(session, runtime.pendingActions) : { error: "agent-host-disabled" });
      }
      if (method === "GET" && pathname === "/agent-host") return sendJson(res, 200, runtime.agentHost?.status() ?? { enabled: false });
      if (method === "POST" && /^\/nodes\/[^/]+\/revoke$/.test(pathname)) {
        const nodeId = decodeURIComponent(pathname.slice("/nodes/".length, -"/revoke".length));
        if (!nodeRegistry.isEnrolled(nodeId) && !nodeRegistry.list().some((entry) => entry.nodeId === nodeId)) {
          return sendJson(res, 404, { error: "unknown node" });
        }
        nodeControlBroker.removeNode(nodeId, "node credential was revoked by the main owner");
        historyBroker.removeNode(nodeId, "node credential was revoked by the main owner");
        nodeRegistry.revoke(nodeId);
        forgetMobilePush(nodeId, { endActivity: true });
        g2Requests?.sweep();
        return sendJson(res, 200, { ok: true, nodeId, revoked: true });
      }
      if (method === "POST" && pathname === "/nodes/enroll") {
        const body = await readJsonLimited(req, 16 * 1024);
        if (typeof body.nodeId !== "string" || !body.nodeId || typeof body.nodeToken !== "string") {
          return sendJson(res, 400, { error: "nodeId and nodeToken are required" });
        }
        try {
          // workerOnly: the computer asked to be paired without any owner
          // authority. The answer echoes it so the node knows this main
          // enforces the narrower credential.
          const workerOnly = body.workerOnly === true;
          const enrollment = nodeRegistry.enroll(body.nodeId, body.nodeToken, { ownerProxyToken: body.ownerProxyToken ?? null, workerOnly });
          return sendJson(res, 200, { nodeId: body.nodeId, enrolled: true, created: enrollment.created, ...(workerOnly ? { workerOnly: true } : {}) });
        } catch (error) {
          if (["NODE_ALREADY_ENROLLED", "WORKER_ONLY_NODE", "WORKER_ONLY_CONVERSION"].includes(error.code)) {
            return sendJson(res, 409, { error: error.message });
          }
          return sendJson(res, 400, { error: error.message });
        }
      }
      // Safe recovery for a node whose heartbeat reaches this main but whose
      // desktop owner-proxy grant is missing or stale. The request is created
      // with the target node's operational credential, and approval is only
      // accepted from an enrolled mobile owner device on this same main.
      if (isNodeReconnectRequestRoute(method, pathname)
          || isNodeReconnectNodeRoute(method, pathname)
          || isNodeReconnectMobileRoute(method, pathname)) {
        res.setHeader("cache-control", "no-store");
      }
      if (isNodeReconnectRequestRoute(method, pathname)) {
        const result = nodeReconnect.create(requestNodeId);
        if (!result.ok) {
          const status = result.code === "unknown_node" ? 404 : result.code === "worker_only_node" ? 403 : 409;
          return sendJson(res, status, { error: result.code, message: result.message });
        }
        return sendJson(res, result.created ? 201 : 200, result.request);
      }
      if (method === "GET" && pathname === "/nodes/reconnect/requests") {
        if (requestEnrollment?.platform !== MOBILE_PLATFORM) {
          return sendJson(res, 403, { error: "mobile_approval_required", message: "Reconnect requests are reviewed from an enrolled owner phone." });
        }
        return sendJson(res, 200, { requests: nodeReconnect.listForMobile() });
      }
      if (isNodeReconnectMobileRoute(method, pathname) && pathname !== "/nodes/reconnect/requests") {
        if (requestEnrollment?.platform !== MOBILE_PLATFORM) {
          return sendJson(res, 403, { error: "mobile_approval_required", message: "Approve this request from an enrolled owner phone." });
        }
        const id = reconnectRequestId(pathname);
        const result = pathname.endsWith("/approve")
          ? nodeReconnect.approve(id, requestNodeId)
          : nodeReconnect.deny(id, requestNodeId);
        if (!result.ok) {
          const status = result.code === "unknown_request" ? 404
            : result.code === "request_expired" ? 410
              : result.code === "mobile_approval_required" || result.code === "approver_must_differ" ? 403 : 409;
          return sendJson(res, status, { error: result.code, message: result.message });
        }
        // Deliberately omit any credential. The target must fetch it with its
        // own operational credential after the phone confirms approval.
        return sendJson(res, 200, result.request);
      }
      if (isNodeReconnectNodeRoute(method, pathname)) {
        const id = reconnectRequestId(pathname);
        const result = method === "GET"
          ? nodeReconnect.statusForNode(id, requestNodeId)
          : nodeReconnect.acknowledge(id, requestNodeId);
        if (!result.ok) {
          const status = result.code === "unknown_request" ? 404
            : result.code === "forbidden_node" ? 403
              : result.code === "request_expired" ? 410 : 409;
          return sendJson(res, status, { error: result.code, message: result.message });
        }
        return sendJson(res, 200, result.request);
      }
      if (method === "GET" && pathname === "/phone-pairing") {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        return sendHtml(res, 200, renderPhonePairingPage({ remote: readNodeConfig(dataDir)?.remote ?? null }));
      }
      if (method === "POST" && pathname === "/nodes/enrollment-code") {
        // The body is read before the remote check so the 409 can speak the
        // caller's language. Only a mobile caller sees new wording: every other
        // platform value — including an unknown one, which reached this 409
        // before the platform was ever inspected — keeps the G2 string a
        // shipped wearable already depends on.
        const body = await readJsonLimited(req, 4 * 1024).catch(() => ({}));
        const platform = body.platform;
        if (!mobileProfile && readNodeConfig(dataDir)?.remote) {
          return sendJson(res, 409, {
            error: platform === MOBILE_PLATFORM
              ? "phones must be enrolled on the main OpenAGI"
              : "Even G2 nodes must be enrolled on the main OpenAGI"
          });
        }
        if (!ENROLLABLE_PLATFORMS.has(platform)) {
          return sendJson(res, 400, { error: `platform must be one of ${[...ENROLLABLE_PLATFORMS].join(", ")}` });
        }
        const issued = nodeEnrollment.issue(platform);
        console.log(`[openagi] ${platformLabel(platform)} node enrollment code issued (valid 30 min, single use)`);
        return sendJson(res, 200, {
          ...issued,
          publicUrl: getPublicUrl(),
          ...(platform === EVEN_G2_PLATFORM
            ? { transcriptionConfigured: channels?.g2?.status?.().transcriptionConfigured === true }
            : {})
        });
      }
      if (g2CodeRequest) {
        res.setHeader("cache-control", "no-store");
        if (!mobileProfile && readNodeConfig(dataDir)?.remote) {
          return sendJson(res, 409, { error: "not_main", message: "This computer is not the main. Request the code from the main OpenAGI." });
        }
        const body = await readJsonLimited(req, 1024).catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length > 0) {
          return sendJson(res, 400, { error: "invalid_request", message: "This request takes no options." });
        }
        let origin;
        try {
          const configured = new URL(getPublicUrl());
          if (configured.protocol !== "https:" || configured.username || configured.password
              || configured.pathname !== "/" || configured.search || configured.hash) throw new Error("invalid");
          origin = configured.origin;
        } catch {
          return sendJson(res, 409, {
            error: "main_public_url_required",
            message: "Your main has no exact HTTPS public address, so glasses could not reach it. Set OPENAGI_PUBLIC_URL on the main, then try again."
          });
        }
        const issuedVia = requestNodeId ?? null;
        const issued = nodeEnrollment.issue(EVEN_G2_PLATFORM, { ttlMs: DELEGATED_ENROLLMENT_CODE_TTL_MS, issuedVia });
        const via = issuedVia ? nodeRegistry.enrollment(issuedVia)?.name ?? issuedVia : "the owner";
        console.log(`[openagi] Even G2 enrollment code issued for ${via} (valid 10 min, single use)`);
        return sendJson(res, 200, {
          code: issued.code,
          platform: EVEN_G2_PLATFORM,
          expiresAt: issued.expiresAt,
          publicUrl: origin,
          main: { name: localIdentity.name ?? null },
          transcriptionConfigured: channels?.g2?.status?.().transcriptionConfigured === true
        });
      }
      if (method === "POST" && pathname === "/nodes/g2/direct-token") {
        if (readNodeConfig(dataDir)?.remote) {
          return sendJson(res, 409, { error: "Even G2 agents must be added on the main OpenAGI" });
        }
        const body = await readJsonLimited(req, 4 * 1024).catch(() => ({}));
        if (!body || typeof body !== "object" || Array.isArray(body)
            || Object.keys(body).some((key) => key !== "name")) {
          return sendJson(res, 400, { error: "Only an optional agent name is supported" });
        }
        let agentUrl;
        try {
          const configured = new URL(getPublicUrl());
          if (configured.protocol !== "https:" || configured.username || configured.password
              || configured.pathname !== "/" || configured.search || configured.hash) throw new Error("invalid");
          agentUrl = configured.origin;
        } catch {
          return sendJson(res, 409, {
            error: "Set OPENAGI_PUBLIC_URL to the exact public HTTPS origin before creating a G2 agent token"
          });
        }
        const nodeId = randomUUID();
        const nodeToken = randomBytes(32).toString("base64url");
        const name = boundedG2NodeName(body.name || "Even G2 agent");
        nodeRegistry.enroll(nodeId, nodeToken, {
          platform: EVEN_G2_PLATFORM,
          name,
          capabilities: EVEN_G2_CAPABILITIES
        });
        const enrollment = nodeRegistry.enrollment(nodeId);
        res.setHeader("cache-control", "no-store");
        return sendJson(res, 201, {
          agentUrl,
          evenAiUrl: new URL("/nodes/g2/chat/completions", agentUrl).href,
          token: nodeToken,
          node: {
            id: nodeId,
            name,
            platform: EVEN_G2_PLATFORM,
            enrolledAt: enrollment.createdAt
          },
          capabilities: EVEN_G2_CAPABILITIES
        });
      }
      if (method === "POST" && pathname === "/nodes/enroll/prompt") {
        // Unauthenticated native-app nudge asking the Mac desktop (which holds
        // owner authority) to pop open its "Connect a phone" window. Never
        // returns a code, token, or secret, and still enforces browser CSRF
        // origin checks + a 15-second cooldown.
        const origin = checkOrigin(req);
        if (!origin.ok) {
          return sendJson(res, 403, { error: "forbidden", reason: origin.reason });
        }
        const nowMs = Date.now();
        const cooldownMs = 15_000;
        if (lastPairPromptAtMs > 0 && nowMs - lastPairPromptAtMs < cooldownMs) {
          const retryAfterSeconds = Math.max(1, Math.ceil((cooldownMs - (nowMs - lastPairPromptAtMs)) / 1000));
          return sendJson(res, 429, { error: "rate_limited", retryAfterSeconds });
        }
        const body = await readJsonLimited(req, 4 * 1024).catch(() => ({}));
        const rawName = typeof body?.deviceName === "string" ? body.deviceName : "";
        const deviceName = rawName.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60) || "iPhone";
        lastPairPromptAtMs = nowMs;
        events.emit("pair-phone-requested", {
          deviceName,
          requestedAt: new Date(nowMs).toISOString()
        });
        return sendJson(res, 200, { ok: true, prompted: true });
      }
      if (method === "POST" && pathname === "/nodes/enroll/exchange") {
        const body = await readJsonLimited(req, 16 * 1024).catch(() => ({}));
        const keys = Object.keys(body ?? {});
        if (keys.some((key) => !["code", "platform", "nodeId", "nodeToken", "name"].includes(key))) {
          return sendG2NodeJson(res, 400, { error: "enrollment contains unsupported fields" });
        }
        const code = typeof body.code === "string" ? body.code.trim() : "";
        const nodeId = typeof body.nodeId === "string" ? body.nodeId.trim() : "";
        const nodeToken = typeof body.nodeToken === "string" ? body.nodeToken : "";
        const platform = body.platform;
        if (!/^\d{6}$/.test(code)) {
          return sendG2NodeJson(res, 400, { error: "invalid_enrollment_code", message: "Enter the 6-digit code shown by OpenAGI." });
        }
        if (!ENROLLABLE_PLATFORMS.has(platform)) {
          return sendG2NodeJson(res, 400, { error: "invalid_platform", message: "This enrollment code is for a different device." });
        }
        // Bound the name only once the platform is known to be one we enroll,
        // so the bound applied is always the one that platform asked for.
        const name = nodeNameForPlatform(platform, body.name);
        if (!/^[a-zA-Z0-9:_-]{1,240}$/.test(nodeId)) {
          return sendG2NodeJson(res, 400, { error: "invalid_node_id", message: "The G2 node identity is malformed." });
        }
        if (!/^[a-zA-Z0-9_-]{43}$/.test(nodeToken)) {
          return sendG2NodeJson(res, 400, { error: "invalid_node_token", message: "The G2 credential is malformed." });
        }
        if (nodeRegistry.isEnrolled(nodeId)) {
          const enrollment = nodeRegistry.enrollment(nodeId);
          if (enrollment?.platform === platform && nodeRegistry.authenticate(nodeId, nodeToken)) {
            return sendG2NodeJson(res, 200, {
              node: { id: nodeId, name: enrollment.name ?? name, platform, enrolledAt: enrollment.createdAt },
              nodeToken,
              capabilities: capabilitiesForPlatform(platform),
              recovered: true
            });
          }
          return sendG2NodeJson(res, 409, { error: "node_already_enrolled", message: "Remove this G2 node in OpenAGI before pairing it again." });
        }
        const consumed = nodeEnrollment.consume(code, platform);
        if (!consumed.ok) {
          const locked = consumed.reason === "locked";
          return sendG2NodeJson(res, locked ? 429 : 401, {
            error: locked ? "enrollment_locked" : "invalid_enrollment_code",
            message: locked
              ? "Too many incorrect codes. Wait 15 minutes and generate a new one."
              : "That enrollment code is invalid or expired. Generate a new one in OpenAGI."
          });
        }
        nodeRegistry.enroll(nodeId, nodeToken, {
          platform,
          name,
          capabilities: capabilitiesForPlatform(platform),
          enrolledVia: consumed.issuedVia
        });
        const enrollment = nodeRegistry.enrollment(nodeId);
        return sendG2NodeJson(res, 200, {
          node: {
            id: nodeId,
            name,
            platform,
            enrolledAt: enrollment.createdAt
          },
          nodeToken,
          capabilities: capabilitiesForPlatform(platform)
        });
      }
      if (method === "POST" && pathname === "/nodes/heartbeat") {
        const body = await readJsonLimited(req, 128 * 1024).catch(() => ({}));
        if (body.nodeId !== requestNodeId) {
          return sendJson(res, 403, { error: "nodeId does not match scoped credential" });
        }
        // Any node enrolled with a platform (Even G2, mobile, or a future one)
        // already has a name, platform and capability set on file from
        // enrollment, so those win over whatever the body claims — see below.
        // A node enrolled through the bare /nodes/enroll pairing flow carries
        // no platform, so it has none of that on file and keeps using the
        // body's own values below, exactly as before this was generalized
        // from a G2-only check.
        const enrolledIdentity = requestEnrollment?.platform ? requestEnrollment : null;
        // Type-checked, not just truthy: a non-string name/nodeId previously
        // persisted and crashed NodeRegistry.list()'s name.localeCompare sort
        // with a TypeError, taking down GET /nodes with a 500 until the
        // poisoned entry aged out. An enrolled node's name is already on file
        // and is used regardless of what the body sends (see below), so the
        // body may omit "name" — but a name it DOES send still has to pass
        // this same check, and a caller with no enrolled name must supply a
        // valid one. role is restricted to exactly "node" — only this
        // instance's own self-entry may ever claim role "main"; nothing
        // arriving over the wire should be able to.
        if (typeof body.nodeId !== "string" || !body.nodeId) {
          return sendJson(res, 400, { error: "nodeId and name are required and must be non-empty strings" });
        }
        if (body.name !== undefined) {
          if (typeof body.name !== "string" || !body.name) {
            return sendJson(res, 400, { error: "nodeId and name are required and must be non-empty strings" });
          }
        } else if (!enrolledIdentity?.name) {
          return sendJson(res, 400, { error: "nodeId and name are required and must be non-empty strings" });
        }
        if (body.role !== "node") {
          return sendJson(res, 400, { error: 'role must be "node"' });
        }
        if (body.url !== undefined && body.url !== null && typeof body.url !== "string") {
          return sendJson(res, 400, { error: "url must be a string or null" });
        }
        for (const field of ["version", "build", "buildSource"]) {
          if (body[field] !== undefined && body[field] !== null && typeof body[field] !== "string") {
            return sendJson(res, 400, { error: `${field} must be a string or null` });
          }
        }
        if (body.capabilities !== undefined && !Array.isArray(body.capabilities)) {
          return sendJson(res, 400, { error: "capabilities must be an array" });
        }
        nodeRegistry.upsert({
          nodeId: body.nodeId, name: enrolledIdentity?.name ?? body.name, role: body.role,
          url: body.url ?? null, version: body.version ?? null,
          // A node reports its own build identity (git SHA or bundle build
          // number). Without it a roster can only show package.json versions,
          // which have drifted behind the release tags and so cannot answer
          // "is this node up to date" — the whole point of the column.
          build: body.build ?? null, buildSource: body.buildSource ?? null,
          platform: enrolledIdentity?.platform ?? null,
          capabilities: enrolledIdentity?.capabilities ?? sanitizeNodeCapabilities(body.capabilities)
        });
        return sendJson(res, 200, {
          ok: true,
          capabilities: enrolledIdentity?.capabilities ?? sanitizeNodeCapabilities(body.capabilities)
        });
      }
      if (method === "POST" && pathname === "/nodes/capture-memory") {
        const body = await readJsonLimited(req, 12 * 1024);
        const keys = Object.keys(body ?? {});
        if (keys.some((key) => !["content", "tags", "importance"].includes(key))) {
          return sendJson(res, 400, { error: "capture contains unsupported fields" });
        }
        const content = typeof body?.content === "string" ? body.content.trim() : "";
        if (!content || content.includes("\0") || Buffer.byteLength(content, "utf8") > 8 * 1024) {
          return sendJson(res, 400, { error: "content must be non-empty text of at most 8 KiB without NUL" });
        }
        const rawTags = body.tags ?? [];
        if (!Array.isArray(rawTags) || rawTags.length > 16
            || rawTags.some((tag) => typeof tag !== "string" || !tag.trim()
              || tag.includes("\0") || Buffer.byteLength(tag, "utf8") > 128)) {
          return sendJson(res, 400, { error: "tags must be at most 16 bounded non-empty strings" });
        }
        const importance = body.importance ?? "normal";
        if (!new Set(["low", "normal", "high"]).has(importance)) {
          return sendJson(res, 400, { error: "importance must be low, normal, or high" });
        }
        const tags = [...new Set(["imessage", "node-capture", ...rawTags.map((tag) => tag.trim())])];
        const item = runtime.memory.remember(
          {
            source: "imessage-bridge",
            scope: "main",
            content,
            tags,
            risk: importance === "high" ? 0.8 : importance === "low" ? 0.2 : 0.45,
            specificity: 0.7,
            repetition: 0.4,
            novelty: 0.5,
            metadata: { nodeId: requestNodeId }
          },
          { source: "imessage-bridge", strength: importance === "high" ? 0.85 : 0.6 }
        );
        return sendJson(res, 200, { id: item.id, tier: item.tier });
      }
      if (method === "POST" && pathname === "/nodes/revoke") {
        const body = await readJsonLimited(req, 4 * 1024).catch(() => ({}));
        if (body.nodeId !== requestNodeId) {
          return sendJson(res, 403, { error: "nodeId does not match scoped credential" });
        }
        nodeControlBroker.removeNode(requestNodeId, "node credential was revoked");
        historyBroker.removeNode(requestNodeId, "node credential was revoked");
        nodeRegistry.revoke(requestNodeId);
        forgetMobilePush(requestNodeId);
        g2Requests?.sweep();
        return sendJson(res, 200, { ok: true, revoked: true });
      }
      if (method === "POST" && (pathname === "/nodes/control/poll" || pathname === "/nodes/history/poll")) {
        const body = await readJsonLimited(req, 128 * 1024);
        if (typeof body.nodeId !== "string" || !body.nodeId) {
          return sendJson(res, 400, { error: "nodeId is required" });
        }
        if (body.nodeId !== requestNodeId) {
          return sendJson(res, 403, { error: "nodeId does not match scoped credential" });
        }
        const registered = nodeRegistry.list().find((entry) => entry.nodeId === body.nodeId);
        if (!registered || statusFor(registered.lastSeenAt) !== "online") {
          return sendJson(res, 409, { error: "node must heartbeat before polling for control work" });
        }
        const timeoutMs = Math.max(1, Math.min(25_000, Number(body.timeoutMs) || 20_000));
        const historyOnly = pathname === "/nodes/history/poll";
        const pollPromise = (historyOnly ? historyBroker : nodeControlBroker).poll(body.nodeId, body.capabilities, {
          timeoutMs,
          revocationsOnly: body.revocationsOnly === true
        });
        if (!historyOnly) codingChatQueue?.notifyHostOnline?.(body.nodeId);
        const command = await pollPromise;
        return sendJson(res, 200, { command, acceptsGzip: true });
      }
      if (method === "POST" && (pathname === "/nodes/control/result" || pathname === "/nodes/history/result")) {
        let body;
        try {
          body = await readJsonMaybeGzipLimited(req, MAX_NODE_RESULT_BYTES);
        } catch (error) {
          if (error?.message === "request body too large") return sendJson(res, 413, { error: "request body too large" });
          if (error?.code === "unsupported_encoding") return sendJson(res, 415, { error: "unsupported content-encoding" });
          return sendJson(res, 400, { error: "invalid control result payload" });
        }
        if (typeof body.nodeId !== "string" || typeof body.commandId !== "string") {
          return sendJson(res, 400, { error: "nodeId and commandId are required" });
        }
        if (body.nodeId !== requestNodeId) {
          return sendJson(res, 403, { error: "nodeId does not match scoped credential" });
        }
        const accepted = (pathname === "/nodes/history/result" ? historyBroker : nodeControlBroker).deliver(body.nodeId, body.commandId, {
          result: body.result,
          error: typeof body.error === "string" ? body.error.slice(0, 500) : null
        });
        return sendJson(res, accepted ? 200 : 409, accepted ? { ok: true } : { error: "unknown or mismatched command" });
      }
      if (method === "GET" && pathname === "/nodes") {
        const identity = readOrCreateIdentity(dataDir);
        const pairing = readNodeConfig(dataDir);
        const build = resolveBuildInfo({ packageVersion: PACKAGE_VERSION });
        const now = Date.now();
        const nowIso = new Date(now).toISOString();

        // Kick the service probes off BEFORE the first await below, so a
        // sleeping service host and a slow main are waited on concurrently
        // rather than one after the other. describe() is budget-bounded and never
        // rejects; the .catch is only there so a programming error in the
        // probe can never turn the whole topology view into a 500.
        const localServicesPromise = Promise.resolve()
          .then(() => serviceProbe.describe({ env: getServiceEnv(), now }))
          .catch(() => []);
        const localCapabilitiesPromise = localNodeCapabilities().catch(() => []);

        // Every roster row is rebuilt from primitive facts — a name, a
        // timestamp, a version. A `status` that arrived over the wire or came
        // back out of nodes/cache.json is deliberately DROPPED: a liveness
        // verdict is only true at the instant it was computed, and replaying a
        // cached one is how a machine last seen on Jul 19 was still being
        // reported "online" two weeks later. Callers pass status explicitly.
        // statusBasis separates what we just measured (this machine is
        // answering; the main accepted or refused a connection a moment ago)
        // from what we are only recalling (a sibling's heartbeat as recorded
        // in a cache we can no longer refresh). The UI must not present the
        // second kind as a current fact.
        const row = (entry, { self = false, status, statusAsOf, statusBasis = "measured" }) => ({
          nodeId: typeof entry.nodeId === "string" ? entry.nodeId : null,
          name: typeof entry.name === "string" && entry.name ? entry.name : null,
          role: entry.role === "main" ? "main" : "node",
          url: typeof entry.url === "string" ? entry.url : null,
          version: typeof entry.version === "string" ? entry.version : null,
          build: typeof entry.build === "string" ? entry.build : null,
          buildSource: typeof entry.buildSource === "string" ? entry.buildSource : null,
          platform: typeof entry.platform === "string" ? entry.platform : null,
          capabilities: sanitizeNodeCapabilities(entry.capabilities),
          lastSeenAt: typeof entry.lastSeenAt === "string" ? entry.lastSeenAt : null,
          status,
          statusAsOf: statusAsOf ?? null,
          statusBasis,
          self
        });
        // This machine is always part of its own topology, and it is the one
        // row we never have to guess at: it is answering this request, and we
        // read its build identity locally rather than from anyone's roster.
        const selfRow = (role) => row(
          {
            ...identity, role, url: getPublicUrl(),
            version: build.version, build: build.build, buildSource: build.buildSource,
            lastSeenAt: nowIso, capabilities: localCapabilities
          },
          { self: true, status: "online", statusAsOf: nowIso }
        );
        const hostLabel = (u) => { try { return new URL(u).host; } catch { return u; } };
        const reasonOf = (error) => String(
          error?.name === "AbortError" || error?.name === "TimeoutError"
            ? "no response within 5s"
            : (error?.message || error || "unknown error")
        ).slice(0, 200);

        const respond = (rows, rest) => {
          // Keep the first row for a given identity: mainRow and selfRow are
          // built from what we know locally, so they win over the copies of
          // themselves that a roster may also contain.
          const seen = new Set();
          const nodes = [];
          for (const r of rows) {
            const key = r.nodeId ?? `name:${r.name}`;
            if (seen.has(key)) continue;
            seen.add(key);
            nodes.push(r);
          }
          nodes.sort((a, b) => (
            a.role === b.role ? (a.name ?? "").localeCompare(b.name ?? "") : (a.role === "main" ? -1 : 1)
          ));
          const newestVersion = newestOf(nodes.filter((n) => !n.platform).map((n) => n.version));
          // A machine that was re-registered (identity.json regenerated after
          // a reinstall or a moved data dir) leaves an old row behind under
          // the same hostname. Dedupe can't merge them — the ids genuinely
          // differ — so label it rather than showing what looks like a second
          // machine that mysteriously went offline.
          const selfName = nodes.find((n) => n.self)?.name ?? null;
          for (const n of nodes) {
            n.staleRegistration = Boolean(!n.self && n.role !== "main" && selfName && n.name === selfName);
          }
          for (const n of nodes) {
            // Only claim "behind" when both versions actually parsed —
            // compareVersions returns null rather than pretending.
            n.behind = !n.platform && compareVersions(n.version, newestVersion) === -1;
            // Surfacing the EXISTING authenticated updater (bin/openagi.js ->
            // POST /control/update), not a new remote-execution channel: the
            // command runs from the operator's shell with their own token.
            //
            // A --remote target is only ever built from an address WE hold
            // locally (this machine, or the main in node.json). A sibling's
            // `url` arrives in its heartbeat, so a compromised node could set
            // it to a host it controls; printing "openagi update --remote
            // <that host> --token <your token>" would be a ready-made way to
            // get an operator to hand over their token. Those rows get no
            // command, and the UI tells the user to run it on the machine.
            if (n.self) n.updateCommand = "openagi update";
            else if (n.role === "main" && rest.pairedTo) n.updateCommand = `openagi update --remote ${rest.pairedTo}`;
            else n.updateCommand = null;
          }
          return sendJson(res, 200, {
            self: {
              nodeId: identity.nodeId,
              name: identity.name,
              role: rest.pairedTo ? "node" : "main",
              version: build.version,
              // package.json has drifted behind the git tags, so it is
              // reported separately instead of masquerading as the version.
              packageVersion: PACKAGE_VERSION,
              build: build.build,
              buildSource: build.buildSource,
              pairedTo: rest.pairedTo
            },
            nodes,
            newestVersion,
            updateCommand: "openagi update",
            ...rest,
            // Configured SERVICE endpoints — machines that do work for this
            // installation without being installs themselves. A separate key,
            // never mixed into `nodes`: an older client decodes `nodes` as
            // peers and would render a service as a permanently-unknown ghost
            // machine, whereas an unknown top-level key it simply ignores.
            // Always an array, so the shape never depends on configuration.
            services: Array.isArray(rest.services) ? rest.services : []
          });
        };

        const localCapabilities = await localCapabilitiesPromise;

        if (!pairing?.remote) {
          const registered = nodeRegistry.list({ now });
          const activeIds = new Set(registered.map((entry) => entry.nodeId));
          const waiting = nodeRegistry.listEnrollments()
            .filter((entry) => !activeIds.has(entry.nodeId))
            .map((entry) => ({ ...entry, role: "node", lastSeenAt: null }));
          const others = [...registered, ...waiting]
            .map((e) => row(e, { status: statusFor(e.lastSeenAt, now), statusAsOf: nowIso }));
          return respond([selfRow("main"), ...others], {
            pairedTo: null, stale: false, cachedAt: null, unreachableReason: null,
            services: await localServicesPromise
          });
        }
        if (pairing.workerOnly === true) {
          // The main's roster is owner data; a worker-only credential is not
          // offered it. Show the pairing itself, not a false outage.
          const mainRow = row({ role: "main", url: pairing.remote, lastSeenAt: null }, { status: "unknown", statusAsOf: nowIso });
          mainRow.name ??= hostLabel(pairing.remote);
          return respond([mainRow, selfRow("node")], {
            pairedTo: pairing.remote, workerOnly: true, stale: false, cachedAt: null, unreachableReason: null,
            services: await localServicesPromise
          });
        }
        try {
          pinnedRemoteOrigin(pairing.remote, { allowInsecureRemote: allowInsecureNodeRelay });
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 5000);
          let upstream;
          try {
            upstream = await fetch(`${pairing.remote}/nodes`, {
              headers: (pairing.nodeToken ?? pairing.token) ? {
                authorization: `Bearer ${pairing.nodeToken ?? pairing.token}`,
                ...(pairing.nodeToken ? { "x-openagi-node-id": identity.nodeId } : {})
              } : {},
              redirect: "manual",
              signal: ctrl.signal
            });
          } finally { clearTimeout(timer); }
          if (!upstream.ok) throw new Error(`main answered ${upstream.status}`);
          const upstreamJson = await upstream.json();
          const cached = { ...upstreamJson, cachedAt: nowIso };
          // Best-effort only: a fresh roster we already have in hand must
          // still be returned even if persisting it to disk fails (e.g. a
          // full disk, or a stale nodes/cache.json path that isn't a
          // directory) — caching is an optimization for the next request,
          // not a precondition for answering this one.
          try { writeJsonAtomic(nodesCachePath, cached); } catch { /* best-effort */ }
          // The main's own identity is upstream.self. Dropping it is why the
          // roster only ever contained this machine and the user could never
          // see the remote main it is paired to.
          const mainRow = row(
            { ...(upstreamJson?.self ?? {}), role: "main", url: pairing.remote, lastSeenAt: nowIso },
            { status: "online", statusAsOf: nowIso }
          );
          mainRow.name ??= hostLabel(pairing.remote);
          const siblings = (Array.isArray(upstreamJson?.nodes) ? upstreamJson.nodes : [])
            // Exactly one main exists and we synthesize it above from our own
            // pairing config; nothing arriving over the wire gets to claim it.
            .filter((e) => e && typeof e === "object" && e.role !== "main")
            .map((e) => row(e, { status: statusFor(e.lastSeenAt, now), statusAsOf: nowIso }));
          return respond([mainRow, selfRow("node"), ...siblings], {
            pairedTo: pairing.remote, stale: false, cachedAt: nowIso, unreachableReason: null,
            // The main carries its configured services onward. The user's
            // service node is wired up on the main and they are looking at
            // their laptop, so without this the machine stays invisible
            // exactly where they look for it. "reported" is the honest basis:
            // the main measured it a moment ago, we did not.
            services: mergeServices(
              await localServicesPromise,
              adoptRemoteServices(upstreamJson?.services, { originName: mainRow.name, basis: "reported" })
            )
          });
        } catch (error) {
          const cached = readJsonFile(nodesCachePath, null);
          const cachedAt = typeof cached?.cachedAt === "string" ? cached.cachedAt : null;
          // "unreachable" rather than "offline": we did not infer this from a
          // timestamp, we just tried to open a connection and it failed. The
          // main may be fine and the network may not be — say what we know.
          const mainRow = row(
            { ...(cached?.self ?? {}), role: "main", url: pairing.remote, lastSeenAt: cachedAt },
            { status: "unreachable", statusAsOf: nowIso }
          );
          mainRow.name ??= hostLabel(pairing.remote);
          const siblings = (Array.isArray(cached?.nodes) ? cached.nodes : [])
            .filter((e) => e && typeof e === "object" && e.role !== "main")
            // statusAsOf is the cache timestamp, not now: these rows are the
            // last thing we were told, and the UI says so.
            .map((e) => row(e, { status: statusFor(e.lastSeenAt, now), statusAsOf: cachedAt, statusBasis: "cached" }));
          return respond([mainRow, selfRow("node"), ...siblings], {
            pairedTo: pairing.remote, stale: true, cachedAt, unreachableReason: reasonOf(error),
            // Same rows, but we could not refresh them: "cached", so the age
            // the UI prints is the age of the main's probe, not of ours.
            services: mergeServices(
              await localServicesPromise,
              adoptRemoteServices(cached?.services, { originName: mainRow.name, basis: "cached" })
            )
          });
        }
      }
      if (method === "GET" && pathname === "/mobile/summary") {
        if (!runtime.tasks?.list) return sendJson(res, 503, { error: "no task store" });
        const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
        const payload = buildMobileSummary(runtime, {
          now: new Date(),
          taskLimit: Number.isFinite(rawLimit) ? rawLimit : undefined
        });
        const etag = summaryETag(payload);
        res.setHeader("cache-control", "no-store");
        res.setHeader("etag", etag);
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304);
          return res.end();
        }
        return sendJson(res, 200, payload);
      }
      // A paired phone's push registration. The phone's own credential only:
      // the owner token carries no phone to push to.
      if ((method === "POST" || method === "DELETE") && pathname === "/mobile/push") {
        if (requestEnrollment?.platform !== MOBILE_PLATFORM || !nodeScopedAuth) {
          return sendJson(res, 403, { error: "push registration is for paired phones" });
        }
        if (method === "DELETE") {
          forgetMobilePush(requestNodeId);
          return sendJson(res, 200, { ok: true });
        }
        const checked = validatePushRegistration(await readJsonLimited(req, 4 * 1024).catch(() => null));
        if (!checked.ok) return sendJson(res, 400, { error: checked.error });
        const record = mobilePushStore.put(requestNodeId, checked.value);
        mobilePush?.registrationChanged(requestNodeId);
        // renew: the relay refused this same pass; the phone should mint a new one.
        return sendJson(res, 200, { ok: true, renew: record.renew === true });
      }
      if (method === "GET" && pathname === "/mobile/push/status") {
        if (requestEnrollment?.platform !== MOBILE_PLATFORM || !nodeScopedAuth) {
          return sendJson(res, 403, { error: "push status is for paired phones" });
        }
        return sendJson(res, 200, { ...mobilePushStore.status(requestNodeId), sendingEnabled: Boolean(mobilePush) });
      }
      if (method === "GET" && pathname === "/mobile/capabilities") {
        res.setHeader("Cache-Control", "no-store");
        // catchUp: GET /fleet/api/catch-up; cardActGuards: card acts take an
        // idempotencyKey and the `expected` decision revision; outcomeAlerts:
        // a phone may register outcomes: true for verified-outcome alerts.
        return sendJson(res, 200, {
          protocol: 1,
          imageAttachments: true,
          maxImageAttachments: MAX_MESSAGE_IMAGES,
          maxImageMessageBodyBytes: MAX_IMAGE_MESSAGE_BODY,
          conversationCatalog: true,
          catchUp: true,
          cardActGuards: true,
          outcomeAlerts: true,
          threadLiveStream: true,
          replySpans: true
        });
      }
      if (method === "GET" && pathname === "/brief/today") {
        const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "5", 10);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(10, rawLimit)) : 5;
        // Pass the already-resolved dataDir (const at hosted-interface.js:50)
        // rather than letting the composer call the memoizing resolveDataDir().
        return sendJson(res, 200, composeBrief(runtime, { now: new Date(), limit, dataDir }));
      }
      // Searchable, cursor-paginated view of everything eligible for the
      // Quick Ask review queue. It deliberately shares daily-brief's
      // eligibility rules, so the footer count and this destination cannot
      // describe different sets of records.
      if (method === "GET" && pathname === "/review-queue") {
        try {
          return sendJson(res, 200, queryReviewQueue(runtime, {
            dataDir,
            q: url.searchParams.get("q"),
            kind: url.searchParams.get("kind"),
            cursor: url.searchParams.get("cursor"),
            limit: url.searchParams.get("limit"),
            sort: url.searchParams.get("sort")
          }));
        } catch (error) {
          if (error instanceof ReviewQueueQueryError) {
            return sendJson(res, error.statusCode, { error: error.message });
          }
          throw error;
        }
      }
      // "Not today" on a daily-plan focus row that maps to no task. The whole
      // decision — where the record lives, how it expires, what a key is — is
      // in daily-brief.js next to the composer that has to honour it; this is
      // only the transport. `key` is DATA (it is compared inside a per-day file
      // named for the clock), so there is no path built from it to guard here.
      if (method === "POST" && pathname === "/brief/focus/dismiss") {
        const body = await readJson(req);
        const result = dismissFocus(runtime, { key: body?.key, now: new Date(), dataDir });
        return sendJson(res, result.ok ? 200 : 400, result);
      }
      if (method === "GET" && pathname === "/channels") {
        const status = channels?.status() ?? { enabled: false };
        const pub = getPublicUrl();
        const base = pub ? pub.replace(/\/$/, "") : null;
        const bbSecret = options.buildBetterWebhookSecret ?? process.env.BUILDBETTER_WEBHOOK_SECRET ?? null;
        return sendJson(res, 200, {
          ...status,
          publicUrl: pub,
          // The URL to paste into BuildBetter's webhook config. Only useful
          // once a public URL + webhook secret are set; secret goes in the
          // query string so webhook UIs that only take a URL still work.
          buildBetterWebhook: base && bbSecret ? `${base}/webhooks/buildbetter?secret=${encodeURIComponent(bbSecret)}` : null,
          buildBetterWebhookReady: Boolean(base && bbSecret)
        });
      }
      if (method === "GET" && pathname === "/channels/telegram/pairing-code") {
        // Auth-gated like every non-public route (isPublicRoute does not list
        // it, so the global checkAuth gate above already ran). Issues a fresh
        // one-time code and prints it to the daemon log too, so a headless
        // install can pair straight from daemon.log/journald.
        if (!channels?.telegram?.pairing) return sendJson(res, 503, { error: "agent-host-disabled" });
        const issued = channels.telegram.pairing.generateCode();
        console.log(`[openagi] telegram pairing code ${issued.code} (valid 10 min, single use) — send "/pair ${issued.code}" to the bot`);
        return sendJson(res, 200, issued);
      }
      if (method === "GET" && pathname === "/connections") {
        res.setHeader("Cache-Control", "no-store");
        return sendHtml(res, 200, connectionsPage(), extraCookies);
      }
      if (await companionRoutes(req, res, url)) return;
      if (method === "GET" && pathname === "/tools") return sendJson(res, 200, runtime.tools.list());

      if (method === "GET" && pathname === "/events") return handleSse(req, res, sseClients);

      // Shared device threads: owner, paired phones and paired G2s only. A
      // generic node credential reaches this route through nodeClientRoute,
      // so its platform is checked here.
      if (sharedHistoryRoute) {
        res.setHeader("Cache-Control", "no-store");
        if (requestNodeId && !ownerProxyRoute && ![MOBILE_PLATFORM, EVEN_G2_PLATFORM].includes(requestEnrollment?.platform)) return sendJson(res, 403, { error: "forbidden_node" });
        if (requestEnrollment?.platform === EVEN_G2_PLATFORM && url.searchParams.get("conversationId") && url.searchParams.get("conversationId") !== "main") return sendJson(res, 403, { error: "forbidden_node" });
        const store = runtime.agentHost?.store ?? channels?.agentHost?.store;
        if (!store) return sendJson(res, 503, { error: "agent-host-disabled" });
        const turnsThread = sharedTurnsThread(pathname);
        if (turnsThread) {
          // How each turn a client named stands, so a client reconnecting
          // with sends it never heard back about resends only the ones main
          // never took, one at a time, instead of all of them.
          const ids = [...new Set(String(url.searchParams.get("ids") ?? "").split(",").filter(Boolean))];
          if (ids.length < 1 || ids.length > 50 || ids.some((id) => !CLIENT_TURN_ID.test(id))) {
            return sendJson(res, 400, { error: "invalid_ids", message: "ids must list 1 to 50 turn ids." });
          }
          const conversationId = url.searchParams.get("conversationId") ?? "main";
          try {
            const sessionId = sharedSessionId(turnsThread, conversationId);
            return sendJson(res, 200, {
              thread: turnsThread, conversationId,
              active: liveTurns.list(sessionId),
              turns: turnStates({ store, liveTurns, queue: conversationQueue, sessionId, requestIds: ids })
            });
          } catch (error) {
            if (error instanceof SharedConversationError) return sendJson(res, error.status, { error: error.code, message: error.message });
            throw error;
          }
        }
        const rawLimit = url.searchParams.get("limit");
        const limit = rawLimit === null ? undefined : /^\d{1,3}$/.test(rawLimit) ? Number(rawLimit) : NaN;
        try {
          const historyActor = requestNodeId ? `node:${requestNodeId}` : "owner";
          return sendJson(res, 200, sharedThreadHistory(store, sharedHistoryThread(pathname), { before: url.searchParams.get("before") || undefined, limit, conversationId: url.searchParams.get("conversationId") ?? "main", threadRootId: url.searchParams.get("threadRootId") || undefined, liveTurns,
            pendingActions: runtime.pendingActions,
            fleetStore: runtime.fleetSupervisor?.store ?? null,
            fleetState: typeof runtime.fleetSupervisor?.getState === "function"
              ? runtime.fleetSupervisor.getState()
              : (runtime.fleetSupervisor?.state ?? null),
            queue: { snapshot: (sessionId) => conversationQueue.snapshot(sessionId, historyActor) } }));
        } catch (error) {
          if (error instanceof SharedConversationError) return sendJson(res, error.status, { error: error.code, message: error.message });
          throw error;
        }
      }
      if ((method === "GET" || method === "POST") && pathname === "/conversations/supervisor/reasoning-effort") {
        res.setHeader("Cache-Control", "no-store");
        if (requestNodeId && !ownerProxyRoute && requestEnrollment?.platform !== MOBILE_PLATFORM) {
          return sendJson(res, 403, { error: "forbidden_node" });
        }
        const store = runtime.agentHost?.store ?? channels?.agentHost?.store;
        const provider = runtime.agentHost?.modelProvider ?? channels?.agentHost?.modelProvider ?? null;
        if (!store) return sendJson(res, 503, { error: "agent-host-disabled" });
        if (method === "GET") {
          try {
            const conversationId = url.searchParams.get("conversationId") ?? "main";
            const sessionId = sharedSessionId("supervisor", conversationId);
            return sendJson(res, 200, describeSessionReasoningEffort({ store, provider, sessionId }));
          } catch (error) {
            if (error instanceof SharedConversationError) return sendJson(res, error.status, { error: error.code, message: error.message });
            throw error;
          }
        }
        const body = await readJsonLimited(req, 8 * 1024);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return sendJson(res, 400, { error: "Send a JSON object with { effort } (string or null to reset)." });
        }
        try {
          const conversationId = typeof body.conversationId === "string" ? body.conversationId : (url.searchParams.get("conversationId") ?? "main");
          const sessionId = sharedSessionId("supervisor", conversationId);
          let nextEffort;
          if (body.effort === null || body.effort === undefined || body.effort === "") {
            nextEffort = null;
          } else if (typeof body.effort === "string") {
            const trimmed = body.effort.trim();
            nextEffort = (!trimmed || /^(?:default|reset|clear|auto)$/i.test(trimmed)) ? null : trimmed;
          } else {
            return sendJson(res, 400, { error: "effort must be a string or null to reset." });
          }
          const result = applySessionReasoningEffort({
            store,
            provider,
            sessionId,
            effort: nextEffort,
            setBy: requestNodeId ? `owner:node:${requestNodeId}` : "owner"
          });
          return sendJson(res, 200, result);
        } catch (error) {
          if (error instanceof SharedConversationError) return sendJson(res, error.status, { error: error.code, message: error.message });
          return sendJson(res, 400, { error: String(error?.message ?? "Could not update reasoning effort.").slice(0, 240) });
        }
      }
      if (method === "POST" && pathname === "/conversations/supervisor/append") {
        res.setHeader("Cache-Control", "no-store");
        if (requestNodeId && !ownerProxyRoute && requestEnrollment?.platform !== MOBILE_PLATFORM) {
          return sendJson(res, 403, { error: "forbidden_node" });
        }
        const store = runtime.agentHost?.store ?? channels?.agentHost?.store;
        if (!store) return sendJson(res, 503, { error: "agent-host-disabled" });
        const body = await readJsonLimited(req, 64 * 1024);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return sendJson(res, 400, { error: "invalid_messages" });
        }
        try {
          const conversationId = typeof body.conversationId === "string" ? body.conversationId : "main";
          const rawMessages = Array.isArray(body.messages) ? body.messages : body.messages;
          // A node asking what this hub keeps of a check-in, before it
          // writes one. Nothing is appended. (A hub from before this answer
          // existed refuses an empty append, which the node reads as "no".)
          if (body.probe === true && Array.isArray(rawMessages) && rawMessages.length === 0) {
            return sendJson(res, 200, { ok: true, thread: "supervisor", conversationId, appended: [], keeps: [...CHECKIN_MARKS_KEPT] });
          }
          let filteredMessages = rawMessages;
          let suppressedCount = 0;
          let deferredCount = 0;
          let proactiveEvaluatedCount = 0;
          let lastSuppressReason = null;
          let alreadyPostedCount = 0;
          if (conversationId === "main" && Array.isArray(rawMessages)) {
            const sourceName = typeof body.sourceName === "string" ? body.sourceName : null;
            const sourceNodeId = typeof body.sourceNodeId === "string" ? body.sourceNodeId : null;
            const nonProactive = [];
            const appendedAll = [];
            let lastAppendPayload = null;
            for (const item of rawMessages) {
              const text = typeof item?.text === "string" ? item.text : (typeof item?.content === "string" ? item.content : "");
              const isProactive = item?.role === "assistant" && (item?.proactive === true || isProactiveSupervisorText(text));
              if (!isProactive) {
                nonProactive.push(item);
                continue;
              }
              proactiveEvaluatedCount += 1;
              if (nonProactive.length > 0) {
                const resPart = appendSharedThreadMessages(store, "supervisor", {
                  conversationId,
                  messages: nonProactive.splice(0, nonProactive.length),
                  sourceName,
                  sourceNodeId
                });
                lastAppendPayload = resPart;
                if (Array.isArray(resPart?.appended)) appendedAll.push(...resPart.appended);
              }
              const verdict = await hubProactiveGuard.evaluate({
                text,
                kind: item?.proactiveMeta?.kind ?? "proactive_supervisor_delta",
                decisionKeys: Array.isArray(item?.proactiveMeta?.decisionKeys) ? item.proactiveMeta.decisionKeys : [],
                decisionTokens: Array.isArray(item?.proactiveMeta?.decisionTokens) ? item.proactiveMeta.decisionTokens : [],
                decisionKinds: Array.isArray(item?.proactiveMeta?.decisionKinds) ? item.proactiveMeta.decisionKinds : [],
                alreadyAgentReviewed: item?.proactiveMeta?.agentReviewed === true,
                persist: async (finalText, { agentReviewed }) => {
                  const explicitCards = normalizeDecisionCards(item?.decisionCards);
                  const finalCards = explicitCards.length
                    ? explicitCards
                    : synthesizeDecisionCardsFromProactiveText(finalText, {
                        messageId: item?.id ?? null,
                        targetThreadKey: item?.proactiveMeta?.threadKey ?? null
                      });
                  const resPart = appendSharedThreadMessages(store, "supervisor", {
                    conversationId,
                    messages: [{
                      ...item,
                      text: finalText,
                      ...(finalCards.length ? { decisionCards: finalCards } : {}),
                      proactive: true,
                      proactiveMeta: {
                        ...(item?.proactiveMeta && typeof item.proactiveMeta === "object" ? item.proactiveMeta : {}),
                        agentReviewed: agentReviewed === true
                      }
                    }],
                    sourceName,
                    sourceNodeId
                  });
                  return resPart;
                }
              });
              if (!verdict.send) {
                if (verdict.error) throw verdict.error;
                suppressedCount += 1;
                if (verdict.deferred === true) deferredCount += 1;
                if (verdict.alreadyPosted === true) alreadyPostedCount += 1;
                lastSuppressReason = verdict.reason ?? "suppressed";
                continue;
              }
              if (verdict.persistResult) {
                lastAppendPayload = verdict.persistResult;
                if (Array.isArray(verdict.persistResult?.appended)) appendedAll.push(...verdict.persistResult.appended);
              }
            }
            if (nonProactive.length > 0) {
              const resPart = appendSharedThreadMessages(store, "supervisor", {
                conversationId,
                messages: nonProactive,
                sourceName,
                sourceNodeId
              });
              lastAppendPayload = resPart;
              if (Array.isArray(resPart?.appended)) appendedAll.push(...resPart.appended);
            }
            if (!lastAppendPayload && suppressedCount > 0) {
              return sendJson(res, 200, {
                ok: true,
                thread: "supervisor",
                conversationId,
                appended: [],
                suppressed: true,
                deferred: deferredCount > 0 && deferredCount === suppressedCount,
                // Not sent because the same check-in is already in this chat
                // (a node may then record its decisions as shown).
                ...(alreadyPostedCount === suppressedCount ? { alreadyPosted: true } : {}),
                reason: lastSuppressReason,
                proactiveGuarded: true
              });
            }
            if (lastAppendPayload) {
              return sendJson(res, 200, {
                ...lastAppendPayload,
                appended: appendedAll,
                ...(proactiveEvaluatedCount > 0 ? { proactiveGuarded: true } : {})
              });
            }
          }
          return sendJson(res, 200, appendSharedThreadMessages(store, "supervisor", {
            conversationId,
            messages: filteredMessages,
            sourceName: typeof body.sourceName === "string" ? body.sourceName : null,
            sourceNodeId: typeof body.sourceNodeId === "string" ? body.sourceNodeId : null
          }));
        } catch (error) {
          if (error instanceof SharedConversationError) return sendJson(res, error.status, { error: error.code, message: error.message });
          throw error;
        }
      }
      // The hub's conversation queue (conversation-queue.js): read it, edit
      // or hold an item, remove one, or send one now. Same callers as the
      // interrupt route. POST .../queue (adding) is handled with /message.
      const queueRoute = sharedQueueRoute(pathname);
      if (queueRoute && !(method === "POST" && queueRoute.requestId === null)) {
        res.setHeader("Cache-Control", "no-store");
        if (requestNodeId && !ownerProxyRoute && requestEnrollment?.platform !== MOBILE_PLATFORM) {
          return sendJson(res, 403, { error: "forbidden_node" });
        }
        const store = runtime.agentHost?.store ?? channels?.agentHost?.store;
        if (!store || !channels) return sendJson(res, 503, { error: "agent-host-disabled" });
        const actorKey = requestNodeId ? `node:${requestNodeId}` : "owner";
        const actor = { key: actorKey, name: requestNodeId ? boundedMobileNodeName(requestEnrollment?.name) : "Mac" };
        try {
          const conversationId = url.searchParams.get("conversationId") ?? "main";
          if (method === "GET" && !queueRoute.requestId) {
            const sessionId = sharedSessionId(queueRoute.thread, conversationId);
            return sendJson(res, 200, { thread: queueRoute.thread, conversationId, ...conversationQueue.snapshot(sessionId, actorKey) });
          }
          if (!queueRoute.requestId) return sendJson(res, 405, { error: "method_not_allowed" });
          if (method === "PATCH" && !queueRoute.sendNow && !queueRoute.runParallel) {
            const body = await readJsonLimited(req, 96 * 1024).catch(() => null);
            if (!body || typeof body !== "object" || Array.isArray(body)
                || Object.keys(body).some((key) => !["text", "hold", "baseRevision", "conversationId", "replySpans"].includes(key))
                || (body.text !== undefined && typeof body.text !== "string")
                || (body.hold !== undefined && typeof body.hold !== "boolean")
                || (body.baseRevision !== undefined && !Number.isSafeInteger(body.baseRevision))) {
              return sendJson(res, 400, { error: "invalid_queue_edit" });
            }
            const sessionId = sharedSessionId(queueRoute.thread, body.conversationId ?? conversationId);
            if (body.replySpans !== undefined) {
              const sess = store.getSession(sessionId);
              const pool = [
                ...(sess?.messages ?? []),
                ...(sess?.metadata?.historyArchived === true && typeof store.archivedMessages === "function" ? store.archivedMessages(sessionId) : [])
              ];
              const validatedSpans = validateReplySpans(body.replySpans, pool);
              if (!validatedSpans.ok) {
                return sendJson(res, 400, { error: "invalid_reply_span", message: validatedSpans.error });
              }
              body.replySpans = validatedSpans.spans;
            }
            const item = conversationQueue.update(sessionId, queueRoute.requestId, actor, body);
            const saved = conversationQueue.find(sessionId, queueRoute.requestId);
            const intake = body.text !== undefined && saved && directiveIntakes.get(saved.body);
            if (intake && (await intake).failed) {
              return sendJson(res, 503, { error: "directive_unconfirmed", message: "Edit saved; Supervisor did not confirm the control." });
            }
            return sendJson(res, 200, { item, queue: conversationQueue.snapshot(sessionId, actorKey) });
          }
          if (method === "DELETE" && !queueRoute.sendNow && !queueRoute.runParallel) {
            const sessionId = sharedSessionId(queueRoute.thread, conversationId);
            const raw = url.searchParams.get("baseRevision");
            if (raw !== null && !/^\d{1,9}$/.test(raw)) return sendJson(res, 400, { error: "invalid_queue_edit" });
            conversationQueue.remove(sessionId, queueRoute.requestId, actor, { baseRevision: raw === null ? undefined : Number(raw) });
            return sendJson(res, 200, { removed: queueRoute.requestId, queue: conversationQueue.snapshot(sessionId, actorKey) });
          }
          if (method === "POST" && queueRoute.sendNow) {
            const sessionId = sharedSessionId(queueRoute.thread, conversationId);
            const { outcome, item } = await sendQueuedNext(sessionId, queueRoute.requestId, actor);
            return sendJson(res, 200, { ...outcome, item, queue: conversationQueue.snapshot(sessionId, actorKey) });
          }
          if (method === "POST" && queueRoute.runParallel) {
            const sessionId = sharedSessionId(queueRoute.thread, conversationId);
            const alreadySent = Boolean(storedTurn(store, sessionId, queueRoute.requestId));
            const item = conversationQueue.runInParallel(sessionId, queueRoute.requestId, actor, { alreadySent });
            const lane = item.lane ?? "parallel";
            return sendJson(res, 200, {
              status: "running",
              parallel: lane === "parallel",
              lane,
              requestId: queueRoute.requestId,
              item,
              queue: conversationQueue.snapshot(sessionId, actorKey)
            });
          }
          return sendJson(res, 405, { error: "method_not_allowed" });
        } catch (error) {
          if (error instanceof QueueError) {
            return sendJson(res, error.status, {
              error: error.code,
              message: error.message,
              ...(error.requestId ? { requestId: error.requestId } : {}),
              ...(error.item ? { item: error.item } : {}),
              ...(Number.isFinite(error.maxParallel) ? { maxParallel: error.maxParallel } : {}),
              ...(Number.isFinite(error.activeParallel) ? { activeParallel: error.activeParallel } : {})
            });
          }
          if (error instanceof SharedConversationError) return sendJson(res, error.status, { error: error.code, message: error.message });
          throw error;
        }
      }
      // Stop a running turn in a shared thread so the owner's next message
      // goes first (message-turns.js interruptTurn). Same callers as the
      // thread's history, minus G2. The answer says whether the turn has
      // actually stopped; a tool already running finishes and is not undone.
      if (method === "POST" && sharedInterruptThread(pathname) !== null) {
        res.setHeader("Cache-Control", "no-store");
        if (requestNodeId && !ownerProxyRoute && requestEnrollment?.platform !== MOBILE_PLATFORM) {
          return sendJson(res, 403, { error: "forbidden_node" });
        }
        const store = runtime.agentHost?.store ?? channels?.agentHost?.store;
        if (!store || !channels) return sendJson(res, 503, { error: "agent-host-disabled" });
        const body = await readJsonLimited(req, 1024).catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body)
            || Object.keys(body).some((key) => !["requestId", "conversationId"].includes(key))
            || typeof body.requestId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(body.requestId)) {
          return sendJson(res, 400, { error: "invalid_interrupt", message: "Send the requestId of the turn to stop." });
        }
        try {
          const sessionId = sharedSessionId(sharedInterruptThread(pathname), body.conversationId ?? "main");
          const outcome = await interruptTurn({ liveTurns, store, sessionId, requestId: body.requestId, settleMs: interruptSettleMs });
          // A queued message that left the hub's queue without running has no
          // records; the queue remembers how it ended.
          const gone = outcome.status === "not_found" ? conversationQueue.tombstoneFor(sessionId, body.requestId) : null;
          if (gone) return sendJson(res, 200, gone.outcome === "stopped" ? { status: "interrupted", requestId: body.requestId } : { status: "finished", outcome: gone.outcome, requestId: body.requestId });
          return sendJson(res, 200, outcome);
        } catch (error) {
          if (error instanceof SharedConversationError) return sendJson(res, error.status, { error: error.code, message: error.message });
          throw error;
        }
      }
      if (pathname === "/conversations" && ["GET", "POST"].includes(method)) {
        res.setHeader("Cache-Control", "no-store");
        if (requestNodeId && !ownerProxyRoute && requestEnrollment?.platform !== MOBILE_PLATFORM) return sendJson(res, 403, { error: "forbidden_node" });
        const store = runtime.agentHost?.store ?? channels?.agentHost?.store;
        if (!store) return sendJson(res, 503, { error: "agent-host-disabled" });
        try {
          if (method === "GET") return sendJson(res, 200, sharedConversations(store));
          const body = await readJsonLimited(req, 1024);
          if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !["thread", "sourceId"].includes(key))) return sendJson(res, 400, { error: "invalid_conversation" });
          return sendJson(res, 201, createSharedConversation(store, body));
        } catch (error) {
          if (error instanceof SharedConversationError) return sendJson(res, error.status, { error: error.code, message: error.message });
          throw error;
        }
      }
      if (method === "GET" && pathname === "/lifelog/moments") {
        res.setHeader("Cache-Control", "no-store");
        try {
          const devices = nodeRegistry.listEnrollments().filter(n => n.platform === EVEN_G2_PLATFORM).map(n => ({ nodeId: n.nodeId, name: n.name }));
          return sendJson(res, 200, lifelogMoments(g2Proactive, devices, parseLifelogMomentsQuery(url.searchParams)));
        } catch (error) {
          if (error instanceof SharedConversationError) return sendJson(res, error.status, { error: error.code, message: error.message });
          throw error;
        }
      }

      if (method === "POST" && pathname === "/ingest") {
        const body = await readJson(req);
        const outputs = runtime.processIntegrationEvent(body.source ?? "abi", body.payload ?? body);
        return sendJson(res, 200, { outputs });
      }

      if (method === "GET" && pathname === "/g2/lifelog") {
        res.setHeader("Cache-Control", "no-store"); return sendHtml(res, 200, lifelogPage);
      }
      if (method === "GET" && pathname === "/g2/connect") {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        const pairedRemote = mobileProfile ? null : readNodeConfig(dataDir)?.remote;
        let mainOrigin = null;
        if (pairedRemote) {
          try { mainOrigin = pinnedRemoteOrigin(pairedRemote, { allowInsecureRemote: allowInsecureNodeRelay }); }
          catch { mainOrigin = String(pairedRemote); }
        }
        return sendHtml(res, 200, renderG2ConnectPage({ mainOrigin }));
      }
      if (method === "GET" && pathname === "/nodes/g2/events") {
        if (!nodeScopedAuth || requestEnrollment?.platform !== EVEN_G2_PLATFORM) return sendG2NodeJson(res, 403, { error: "forbidden_node" });
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no"
        });
        res.flushHeaders?.();
        const sendEvent = (event, payload) => {
          if (res.writableEnded || res.destroyed) return;
          try { res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`); } catch { /* closing */ }
        };
        try {
          const n = g2Proactive.node(requestNodeId);
          sendEvent("snapshot", { items: g2Proactive.feed(n), quiet: g2Proactive.quiet(n) });
        } catch {
          sendEvent("snapshot", { items: [], quiet: false });
        }
        const buses = [...new Set([runtime?.events, events].filter(Boolean))];
        let debounceTimer = null;
        let lastReason = "fleet";
        let closed = false;
        const scheduleUpdate = (reason) => {
          if (closed) return;
          lastReason = reason;
          if (debounceTimer) return;
          debounceTimer = setTimeout(() => {
            debounceTimer = null;
            sendEvent("update", { reason: lastReason, at: Date.now() });
          }, 250);
          debounceTimer.unref?.();
        };
        const onFleet = () => scheduleUpdate("fleet");
        const onOutreach = () => scheduleUpdate("outreach");
        for (const bus of buses) {
          bus.on?.("fleet", onFleet);
          bus.on?.("outreach", onOutreach);
        }
        const keepalive = setInterval(() => {
          if (res.writableEnded || res.destroyed) return;
          try { res.write(": keepalive\n\n"); } catch { /* closing */ }
        }, 25_000);
        keepalive.unref?.();
        const cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(keepalive);
          if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
          for (const bus of buses) {
            try { bus.off?.("fleet", onFleet); } catch { /* ignore */ }
            try { bus.off?.("outreach", onOutreach); } catch { /* ignore */ }
          }
        };
        req.once("close", cleanup);
        res.once("close", cleanup);
        return;
      }
      if (method === "GET" && pathname === "/g2/proactive") {
        res.setHeader("Cache-Control", "no-store"); return sendHtml(res, 200, g2ProactivePage);
      }
      if (method === "POST" && ["/nodes/g2/proactive", "/g2/proactive"].includes(pathname)) {
        res.setHeader("Cache-Control", "no-store");
        const scoped = pathname.startsWith("/nodes/");
        if (scoped && (!nodeScopedAuth || requestEnrollment?.platform !== EVEN_G2_PLATFORM)) return sendG2NodeJson(res, 403, { error: "forbidden_node" });
        try {
          const body = await readJsonLimited(req, 16 * 1024);
          if (!body || typeof body !== "object" || Array.isArray(body)) return sendG2NodeJson(res, 400, { error: "Invalid request" });
          if (!scoped && body.op === "devices") return sendJson(res, 200, { nodes: nodeRegistry.listEnrollments().filter(n => n.platform === EVEN_G2_PLATFORM).map(n => ({ nodeId: n.nodeId, name: n.name })) });
          if (scoped && Object.hasOwn(body, "nodeId")) return sendG2NodeJson(res, 400, { error: "Cannot select another node" });
          if (scoped && typeof body.op === "string" && body.op.startsWith("lifelog-") && body.op !== "lifelog-export")
            return sendG2NodeJson(res, 403, { error: "Lifelog changes and screen context are owner-only" });
          const nodeId = scoped ? requestNodeId : body.nodeId;
          if (typeof nodeId !== "string" || nodeRegistry.enrollment(nodeId)?.platform !== EVEN_G2_PLATFORM) return sendG2NodeJson(res, 403, { error: "forbidden_node" });
          if (body.op === "lifelog-context") {
            if (scoped) return sendG2NodeJson(res, 403, { error: "Screen context is owner-only" });
            return sendJson(res, 200, await g2Proactive.screenContext(nodeId, body.id));
          }
          if (body.op === "answer") return sendG2NodeJson(res, 200, await g2Proactive.answerFleet(nodeId, body));
          if (body.op === "act-card") return sendG2NodeJson(res, 200, await g2Proactive.actFleetCard(nodeId, body));
          if (body.op === "fleet-status") return sendG2NodeJson(res, 200, g2Proactive.fleetStatus());
          return sendG2NodeJson(res, 200, g2Proactive.dispatch(nodeId, body));
        } catch (error) { return sendG2NodeJson(res, [400, 403, 404, 409, 429, 503].includes(error.status) ? error.status : 500, { error: error.status ? error.message : "Could not update proactive inbox" }); }
      }
      if (method === "POST" && pathname === "/nodes/g2/experience") {
        if (!nodeScopedAuth || requestEnrollment?.platform !== EVEN_G2_PLATFORM) return sendG2NodeJson(res, 403, { error: "forbidden_node" });
        if (!g2Requests) return sendG2NodeJson(res, 503, { error: channels?.g2 ? "request_storage_unavailable" : "agent-host-disabled" });
        try {
          const body = await readJsonLimited(req, 1536 * 1024);
          const fields = { capabilities: ["op"], submit: ["op", "id", "question", "thread"], get: ["op", "id"], cancel: ["op", "id"],
            history: ["op", "continuation", "offset", "query", "thread", "before", "limit"] };
          if (!body || typeof body !== "object" || Array.isArray(body) || !Object.hasOwn(fields, body.op)
            || Object.keys(body).some(k => !fields[body.op].includes(k))) return sendG2NodeJson(res, 400, { error: "unsupported_experience_fields" });
          if (body.op === "capabilities") return sendG2NodeJson(res, 200, {
            protocol: 1, recovery: true, history: true, liveEvents: true, mainRole: readNodeConfig(dataDir)?.remote ? "node" : "main",
            speech: channels.g2.status(), recoveryHours: 24, voice: voiceEnabled(),
            computer: "Requires a connected computer and explicit approval on main.",
            coding: "Only sessions shared by connected coding hosts are accessible; listing does not grant control."
          });
          if (body.op === "history") return sendG2NodeJson(res, 200, channels.g2.history(requestNodeId, body));
          if (body.op === "submit") {
            // thread may sit beside the question or inside it; both mean the
            // same shared device thread and must agree.
            let question = body.question;
            if (body.thread !== undefined) {
              if (!question || typeof question !== "object" || Array.isArray(question)
                || (question.thread !== undefined && question.thread !== body.thread)) return sendG2NodeJson(res, 400, { error: "unsupported_experience_fields" });
              question = { ...question, thread: body.thread };
            }
            return sendG2NodeJson(res, 202, g2Requests.submit(requestNodeId, body.id, question));
          }
          return sendG2NodeJson(res, 200, g2Requests[body.op](requestNodeId, body.id));
        } catch (error) { return sendG2NodeError(res, error); }
      }
      if (method === "POST" && ["/nodes/g2/chat/completions", "/nodes/g2/cues"].includes(pathname)) {
        if (!nodeScopedAuth || requestEnrollment?.platform !== EVEN_G2_PLATFORM) return sendG2NodeJson(res, 403, { error: "forbidden_node" });
        if (!evenAIAgent) return sendG2NodeJson(res, 503, { error: "agent-host-disabled" });
        try {
          const body = await readJsonLimited(req, 24 * 1024);
          if (pathname.endsWith("/chat/completions")) return sendG2NodeJson(res, 200, await evenAIAgent.complete(body, requestNodeId));
          const consent = g2Proactive.dispatch(requestNodeId, { op: "settings" }).consent;
          if (!consent || consent.id !== body?.consentId) return sendG2NodeJson(res, 403, { error: "Start consented lifelog before live cues" });
          const controller = new AbortController();
          res.once("close", () => { if (!res.writableEnded) controller.abort(); });
          const result = await g2LiveCues.suggest(body, requestNodeId, AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]));
          const current = g2Proactive.dispatch(requestNodeId, { op: "settings" }).consent;
          if (!nodeRegistry.authenticate(requestNodeId, scopedBearer) || current?.id !== consent.id) return sendG2NodeJson(res, 403, { error: "Live cue consent ended" });
          return sendG2NodeJson(res, 200, result);
        } catch (error) { return sendG2NodeError(res, error); }
      }
      if (method === "POST" && pathname === "/nodes/g2/ask") {
        if (!channels?.g2) return sendG2NodeJson(res, 503, { error: "agent-host-disabled" });
        try {
          const body = await readJsonLimited(req, 1536 * 1024);
          if (!body || typeof body !== "object" || Array.isArray(body)
              || Object.keys(body).some((key) => !["audioBase64", "text", "conversationId", "language"].includes(key))) {
            return sendG2NodeJson(res, 400, { error: "G2 request contains unsupported fields" });
          }
          if (String(req.headers.accept ?? "").includes("application/x-ndjson")) {
            res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store", "X-Accel-Buffering": "no", "Access-Control-Allow-Origin": "*" });
            const emit = (event) => {
              if (res.writableLength > 1024 * 1024) { res.destroy(); return; }
              if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(event) + "\n");
            };
            const keepalive = setInterval(() => emit({ type: "heartbeat" }), 10_000);
            const controller = new AbortController();
            const cleanup = () => clearInterval(keepalive);
            res.once("close", () => { cleanup(); if (!res.writableEnded) controller.abort(); });
            try {
              const result = await channels.g2.ask(body, requestNodeId, {
                signal: controller.signal,
                onProgress: (progress) => emit({ type: "progress", stage: progress.stage, ...(typeof progress.tool === "string" ? { tool: progress.tool.slice(0, 100) } : {}), ...(progress.question ? { question: progress.question } : {}) }),
                onTextDelta: (delta) => emit({ type: "delta", text: delta.text ?? "", reset: delta.reset === true })
              });
              emit({ type: "result", ...result });
            } catch (error) {
              emit({ type: "error", message: error instanceof G2ChannelError ? error.message : "The agent could not complete this question." });
            } finally { cleanup(); res.end(); }
            return;
          }
          const result = await channels.g2.ask(body, requestNodeId);
          return sendG2NodeJson(res, 200, result);
        } catch (error) {
          return sendG2NodeError(res, error);
        }
      }

      if (method === "POST" && pathname === "/nodes/g2/speech-token") {
        res.setHeader("Cache-Control", "no-store");
        // Require node auth even on an unauthenticated local main or with an owner token.
        if (!nodeScopedAuth || requestEnrollment?.platform !== EVEN_G2_PLATFORM) return sendG2NodeJson(res, 403, { error: "forbidden_node" });
        if (!channels?.g2) return sendG2NodeJson(res, 503, { error: "agent-host-disabled" });
        try {
          const body = await readJsonLimited(req, 1024);
          if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => key !== "model")) {
            return sendG2NodeJson(res, 400, { error: "unsupported_speech_fields" });
          }
          return sendG2NodeJson(res, 200, await channels.g2.speechToken(body, requestNodeId));
        } catch (error) { return sendG2NodeError(res, error); }
      }

      if (method === "POST" && pathname === "/nodes/g2/listen") {
        if (!channels?.g2) return sendG2NodeJson(res, 503, { error: "agent-host-disabled" });
        try {
          const body = await readJsonLimited(req, 1536 * 1024);
          if (!body || typeof body !== "object" || Array.isArray(body)
              || Object.keys(body).some((key) => ![
                "audioBase64", "conversationId", "language", "wakePhrase", "triggerMode", "forceAnswer", "transcribeOnly"
              ].includes(key))) {
            return sendG2NodeJson(res, 400, { error: "G2 listening request contains unsupported fields" });
          }
          const result = await channels.g2.listen(body, requestNodeId);
          return sendG2NodeJson(res, 200, result);
        } catch (error) {
          return sendG2NodeError(res, error);
        }
      }

      // POST /conversations/:thread/queue: a busy client adds a message to the
      // hub's queue without holding a stream open. Same checks and binding
      // as /message; answered as soon as the message is durably queued.
      const enqueueRoute = method === "POST" && sharedQueueRoute(pathname)?.requestId === null ? sharedQueueRoute(pathname) : null;
      if (method === "POST" && (pathname === "/message" || enqueueRoute)) {
        if (!channels) return sendJson(res, 503, { error: "agent-host-disabled" });
        let sendNext = false;
        if (typeof req.headers["x-openagi-timezone"] === "string") {
          runtime.budget?.adoptClientTimeZone?.(req.headers["x-openagi-timezone"]);
        }
        let body = await readJsonLimited(req, MAX_IMAGE_MESSAGE_BODY);
        let parallelPreference = null;
        if (body && typeof body === "object" && !Array.isArray(body)) {
          if (body.parallel !== undefined && typeof body.parallel !== "boolean") {
            return sendJson(res, 400, { error: "invalid_parallel_option", message: "parallel must be true or false." });
          }
          if (body.busyBehavior !== undefined
              && (typeof body.busyBehavior !== "string" || !["parallel", "queue", "auto"].includes(body.busyBehavior))) {
            return sendJson(res, 400, { error: "invalid_busy_behavior", message: 'busyBehavior must be "parallel", "queue", or "auto".' });
          }
          if (body.parallel === true) parallelPreference = true;
          else if (body.parallel === false) parallelPreference = false;
          else if (body.busyBehavior === "parallel") parallelPreference = true;
          else if (body.busyBehavior === "queue") parallelPreference = false;
          delete body.parallel;
          delete body.busyBehavior;
        }
        if (enqueueRoute) {
          if (!body || typeof body !== "object" || Array.isArray(body)) return sendJson(res, 400, { error: "message must be an object" });
          if (typeof body.requestId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(body.requestId)) {
            return sendJson(res, 400, { error: "invalid_request_id", message: "A queued message needs its requestId (8-128 letters, digits, _ or -)." });
          }
          if (requestNodeId && !ownerProxyRoute && requestEnrollment?.platform !== MOBILE_PLATFORM) return sendJson(res, 403, { error: "forbidden_node" });
          if (body.next !== undefined && typeof body.next !== "boolean") return sendJson(res, 400, { error: "invalid_queue_message", message: "next must be true or false." });
          // "Send anyway": queue it, put it next and stop what runs now, in
          // one request (a retry with the same id does the same, once).
          sendNext = body.next === true;
          delete body.next;
          body.thread = enqueueRoute.thread;
        }
        const rawFrom = typeof body?.from === "string" ? body.from.slice(0, 120) : null;
        let clientTurnId = null;
        try {
          if (body && typeof body === "object" && !Array.isArray(body)) {
            const images = normalizeMessageImages(body.attachments);
            if (images.length) {
              body.attachments = images;
              if (typeof body.text === "string" && !body.text.trim()) body.text = "Please describe the attached images.";
            }
          }
        } catch (error) { return sendJson(res, 400, { error: "invalid_images", message: error.message }); }
        if (requestNodeId) {
          const allowed = new Set(["text", "from", "sessionId", "thread", "conversationId", "attachments", "focusedCardId", "focusedThreadKey", "requestId", "replyToMessageId", "threadRootId", "inThreadOnly", "replySpans"]);
          if (!body || typeof body !== "object" || Array.isArray(body)
              || Object.keys(body).some((key) => !allowed.has(key))) {
            return sendJson(res, 400, { error: "node message contains unsupported fields" });
          }
          if (body.focusedCardId !== undefined && (typeof body.focusedCardId !== "string" || !/^[A-Za-z0-9:_-]{1,120}$/.test(body.focusedCardId))) {
            return sendJson(res, 400, { error: "focusedCardId must be a valid card id" });
          }
          if (body.focusedThreadKey !== undefined && !isThreadKey(body.focusedThreadKey)) {
            return sendJson(res, 400, { error: "focusedThreadKey must be a coding thread key" });
          }
          if (body.replyToMessageId !== undefined && (typeof body.replyToMessageId !== "string" || !/^[\w-]{1,200}$/.test(body.replyToMessageId))) {
            return sendJson(res, 400, { error: "replyToMessageId must be a valid message id" });
          }
          if (body.threadRootId !== undefined && (typeof body.threadRootId !== "string" || !/^[\w-]{1,200}$/.test(body.threadRootId))) {
            return sendJson(res, 400, { error: "threadRootId must be a valid message id" });
          }
          if (body.inThreadOnly !== undefined && typeof body.inThreadOnly !== "boolean") {
            return sendJson(res, 400, { error: "inThreadOnly must be a boolean" });
          }
          // The client's own name for this turn: sending it again (after a
          // dropped stream) attaches to or replays the turn, never reruns it.
          if (body.requestId !== undefined && (typeof body.requestId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(body.requestId))) {
            return sendJson(res, 400, { error: "requestId must be 8-128 letters, digits, _ or -" });
          }
          clientTurnId = typeof body.requestId === "string" ? body.requestId : null;
          if (typeof body.text !== "string" || !body.text.trim()
              || body.text.includes("\0") || Buffer.byteLength(body.text, "utf8") > 64 * 1024) {
            return sendJson(res, 400, { error: "node message text must be non-empty and at most 64 KiB" });
          }
          for (const field of ["from", "sessionId"]) {
            if (body[field] !== undefined && (typeof body[field] !== "string"
                || !body[field] || body[field].includes("\0")
                || Buffer.byteLength(body[field], "utf8") > 500)) {
              return sendJson(res, 400, { error: `${field} must be bounded non-empty text` });
            }
          }
          // A node credential proves only which installation sent the
          // message. It does not grant authority to impersonate an owner chat
          // or select an existing session. Keep the caller's bounded `from`
          // value solely as a conversation discriminator (the iMessage bridge
          // uses one per sender/group), then bind both provenance and the
          // durable session to the authenticated node id. Hashing the two
          // components separately makes the namespace unambiguous even when a
          // custom node id or conversation contains `:`. A supplied sessionId
          // is deliberately ignored, so a leaked owner session id can never
          // inherit that chat's approved computer-use lease.
          if (body.thread !== undefined) {
            if (!isSharedThread(body.thread)) return sendJson(res, 400, { error: 'thread must be "agent" or "supervisor"' });
            // Shared threads are for paired devices (phones here; a G2 joins
            // through /nodes/g2/experience). Generic nodes, such as the
            // iMessage bridge, stay in their own node-scoped conversations.
            if (requestEnrollment?.platform !== MOBILE_PLATFORM && !ownerProxyRoute) return sendJson(res, 403, { error: "shared threads are for paired phones and owner proxies" });
            const sharedSourceName = ownerProxyRoute
              ? (typeof requestEnrollment?.name === "string" && requestEnrollment.name.trim() ? boundedMobileNodeName(requestEnrollment.name) : "Mac")
              : boundedMobileNodeName(requestEnrollment?.name);
            try { body = bindSharedThreadMessage(body, requestNodeId, sharedSourceName); }
            catch (error) {
              if (error instanceof SharedConversationError) return sendJson(res, error.status, { error: error.code, message: error.message });
              throw error;
            }
          } else {
            if (body.conversationId !== undefined) return sendJson(res, 400, { error: "conversationId requires a thread" });
            body = bindScopedNodeMessage(body, requestNodeId);
          }
        }
        // An owner UI such as Paseo joins the same named shared thread as
        // paired devices. Resolve its identity here, never in the client.
        if (!requestNodeId && body?.thread !== undefined) {
          // The owner's Mac names its turns as phones do, so it can follow,
          // replay and interrupt them in the shared thread. Owner UIs that
          // already sent some other value keep working: it is ignored.
          const ownerTurnId = typeof body.requestId === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(body.requestId) ? body.requestId : null;
          if (ownerTurnId) clientTurnId = ownerTurnId;
          try {
            const safeFocusedCardId = typeof body.focusedCardId === "string" && /^[A-Za-z0-9:_-]{1,120}$/.test(body.focusedCardId)
              ? body.focusedCardId
              : undefined;
            const safeFocusedThreadKey = isThreadKey(body.focusedThreadKey) ? body.focusedThreadKey : undefined;
            const safeReplyToMessageId = typeof body.replyToMessageId === "string" && /^[\w-]{1,200}$/.test(body.replyToMessageId)
              ? body.replyToMessageId
              : undefined;
            const safeThreadRootId = typeof body.threadRootId === "string" && /^[\w-]{1,200}$/.test(body.threadRootId)
              ? body.threadRootId
              : undefined;
            const safeInThreadOnly = body.inThreadOnly === true;
            const rawOwnerReplySpans = body.replySpans;
            const ownerBody = { ...body };
            delete ownerBody.requestId;
            delete ownerBody.focusedThreadKey;
            delete ownerBody.replyToMessageId;
            delete ownerBody.threadRootId;
            delete ownerBody.inThreadOnly;
            delete ownerBody.replySpans;
            body = {
              ...ownerBody,
              sessionId: sharedSessionId(body.thread, body.conversationId ?? "main"),
              metadata: {
                ...body.metadata, thread: body.thread,
                ...(safeFocusedCardId ? { focusedCardId: safeFocusedCardId } : {}),
                ...(safeFocusedThreadKey ? { focusedThreadKey: safeFocusedThreadKey } : {}),
                ...(safeReplyToMessageId ? { replyToMessageId: safeReplyToMessageId } : {}),
                ...(safeThreadRootId ? { threadRootId: safeThreadRootId } : {}),
                ...(safeInThreadOnly ? { inThreadOnly: true } : {}),
                ...(rawOwnerReplySpans !== undefined ? { replySpans: rawOwnerReplySpans } : {}),
                ...(ownerTurnId ? { requestId: ownerTurnId } : {})
              }
            };
          } catch (error) {
            if (error instanceof SharedConversationError) return sendJson(res, error.status, { error: error.code, message: error.message });
            throw error;
          }
        }
        // `ephemeral` (no session/memory/task) is an INTERNAL flag for the
        // setup-test path only — never let a public /message caller set it to
        // evade persistence.
        if (body && typeof body === "object") delete body.ephemeral;
        if (!body || typeof body !== "object" || Array.isArray(body)) return sendJson(res, 400, { error: "message must be an object" });
        // Validate PR 4 structured replySpans against messages in this exact session.
        if (body.metadata?.replySpans !== undefined || body.replySpans !== undefined) {
          const rawSpans = body.metadata?.replySpans !== undefined ? body.metadata.replySpans : body.replySpans;
          delete body.replySpans;
          const spanStore = runtime.agentHost?.store ?? channels?.agentHost?.store;
          const spanSessionId = typeof body.sessionId === "string" ? body.sessionId : null;
          const sess = spanStore && spanSessionId ? spanStore.getSession(spanSessionId) : null;
          const pool = [
            ...(sess?.messages ?? []),
            ...(sess?.metadata?.historyArchived === true && typeof spanStore?.archivedMessages === "function" ? spanStore.archivedMessages(spanSessionId) : [])
          ];
          const validatedSpans = validateReplySpans(rawSpans, pool);
          if (!validatedSpans.ok) {
            return sendJson(res, 400, { error: "invalid_reply_span", message: validatedSpans.error });
          }
          if (validatedSpans.spans.length > 0) {
            body.metadata = { ...body.metadata, replySpans: validatedSpans.spans };
            // Direct structured routing ONLY when span explicitly carries BOTH
            // questionId and itemId plus an answer; existing Hard Red Line guards
            // inside answerQuestionItems continue to apply unchanged.
            const byQuestion = groupStructuredReplySpanAnswers(validatedSpans.spans);
            if (byQuestion.size > 0 && typeof runtime.fleetSupervisor?.answerQuestionItems === "function") {
              for (const [questionId, itemAnswers] of byQuestion.entries()) {
                try {
                  await runtime.fleetSupervisor.answerQuestionItems(questionId, {
                    items: itemAnswers,
                    source: requestNodeId ? "phone" : "mac"
                  });
                } catch {
                  // Leave normal chat turn to surface any refusal/error transparently.
                }
              }
            }
          } else if (body.metadata) {
            delete body.metadata.replySpans;
          }
        }
        req.openagiRequestId = validRequestId(body.metadata?.requestId) ?? req.openagiRequestId;
        if (!enqueueRoute && !clientTurnId && parallelPreference !== null
            && typeof body.sessionId === "string" && sharedThreadForSession(body.sessionId) === "supervisor") {
          const generatedId = /^[A-Za-z0-9_-]{8,128}$/.test(String(req.openagiRequestId ?? ""))
            ? String(req.openagiRequestId)
            : `turn_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
          clientTurnId = generatedId;
          req.openagiRequestId = generatedId;
        }
        body.metadata = { ...body.metadata, requestId: req.openagiRequestId };
        res.setHeader("x-request-id", req.openagiRequestId);
        // Who is speaking, proven by the transport auth above, never by the
        // body: the owner's own credential (bearer, cookie, query token or a
        // tokenless loopback install) or a paired phone's node credential.
        // Any other node speaks for someone else. So does a relay that holds
        // the owner's credential but forwards other people's text: the
        // iMessage bridge aimed at its own local daemon ("imessage:<handle>"),
        // and any other namespaced sender ("telegram:", "outreach:", "node:").
        // (A node's own body was rebound to "node:<id>" above; its credential
        // decides.)
        const principal = !requestNodeId
          ? (relayedSender(body?.from) ? null : ownerPrincipal(body?.channel === "overlay" ? "overlay" : "owner"))
          : ownerProxyRoute ? ownerPrincipal("owner", requestNodeId)
            : requestEnrollment?.platform === MOBILE_PLATFORM ? ownerPrincipal("phone", requestNodeId) : null;
        // Opt-in streaming keeps the existing JSON contract untouched. The
        // same auth and Origin gates above protect both forms; this is a direct
        // response stream, not a broadcast that another signed-in client can
        // accidentally observe.
        // A turn the client named: run it once. A repeat of the id while it
        // runs follows that run (progress and its final reply); a repeat
        // after it ended replays how it ended. Neither reaches the model.
        let runTurn = (hooks) => channels.handleLocalMessage(body, { ...hooks, principal });
        if (enqueueRoute && !(clientTurnId && typeof body.sessionId === "string")) {
          return sendJson(res, 400, { error: "invalid_queue_message", message: "Queue a message in a shared thread with its requestId." });
        }
        if (clientTurnId && typeof body.sessionId === "string") {
          const sessionId = body.sessionId;
          // Shared device threads queue on the hub (conversation-queue.js).
          const shared = sharedThreadForSession(sessionId) !== null;
          const digest = shared ? submissionDigest({
            text: body.text,
            attachments: body.attachments,
            focusedCardId: body.metadata?.focusedCardId ?? null,
            focusedThreadKey: body.metadata?.focusedThreadKey ?? null,
            replySpans: body.metadata?.replySpans ?? null
          }) : null;
          const queued = shared ? conversationQueue.find(sessionId, clientTurnId) : null;
          if (queued && queued.digest !== digest) {
            return sendJson(res, 409, { error: "request_conflict", message: "This message id already belongs to a different message." });
          }
          const live = liveTurns.get(sessionId, clientTurnId);
          const turnStore = runtime.agentHost?.store ?? channels?.agentHost?.store;
          // A turn the owner stopped before it ever ran has no records yet,
          // and a message removed from the queue never had any: replay how it
          // ended, never run the replaced or removed message.
          const gone = !live && shared ? conversationQueue.tombstoneFor(sessionId, clientTurnId) : null;
          const stored = live ? null : (storedTurn(turnStore, sessionId, clientTurnId)
            ?? liveTurns.stoppedTurn(turnStore, sessionId, clientTurnId)
            ?? (gone ? { status: "failed", sessionId, messageCount: 0, code: gone.outcome, message: { content: gone.message } } : null));
          const actorKey = requestNodeId ? `node:${requestNodeId}` : "owner";
          const queueActor = { key: actorKey, name: requestNodeId ? boundedMobileNodeName(requestEnrollment?.name) : "Mac" };
          if (enqueueRoute) {
            if (live || stored) {
              const again = sendNext && queued?.state === "queued"
                ? await sendQueuedNext(sessionId, clientTurnId, queueActor).catch(() => null) : null;
              let promoted = null;
              if (!again && parallelPreference === true && queued?.state === "queued" && sharedThreadForSession(sessionId) === "supervisor") {
                try { promoted = conversationQueue.runInParallel(sessionId, clientTurnId, queueActor); } catch { /* leave queued if at capacity */ }
              }
              const currentItem = promoted ?? (queued ? conversationQueue.project(sessionId, queued, actorKey) : null);
              const launchedParallel = currentItem?.state === "running" && currentItem?.lane === "parallel";
              return sendJson(res, 202, {
                requestId: clientTurnId,
                duplicate: true,
                parallel: launchedParallel,
                ...(launchedParallel ? { status: "running", lane: "parallel", item: currentItem } : {}),
                ...(stored ? { outcome: stored.status === "complete" ? "complete" : stored.code ?? stored.status } : {}),
                ...(again ? { sendNow: again.outcome } : {}),
                queue: conversationQueue.snapshot(sessionId, actorKey)
              });
            }
          }
          if (shared && !live && !stored) {
            let submitted;
            const threadName = sharedThreadForSession(sessionId);
            try {
              submitted = conversationQueue.submit({
                sessionId, requestId: clientTurnId, thread: threadName,
                conversationId: sharedConversationForSession(sessionId) ?? "main",
                text: body.text, body, digest,
                parallel: threadName === "supervisor" ? parallelPreference : null,
                source: requestNodeId
                  ? { device: ownerProxyRoute ? "owner" : "phone", key: actorKey, nodeId: requestNodeId, name: String(body.metadata?.sourceName ?? (ownerProxyRoute ? "Mac" : "Phone")).slice(0, 80) }
                  : { device: "owner", key: actorKey, nodeId: null, name: rawFrom === "mac-supervisor" ? "Mac" : "Owner" },
                principalSpec: principal ? { via: principal.via, nodeId: principal.nodeId ?? null } : null
              });
            } catch (error) {
              if (error instanceof QueueError) return sendJson(res, error.status, { error: error.code, message: error.message });
              throw error;
            }
            const intake = directiveIntakes.get(submitted.item.body);
            if (intake && (await intake).failed) {
              return sendJson(res, 503, { error: "directive_unconfirmed", requestId: clientTurnId, message: "Message queued; Supervisor did not confirm the control." });
            }
            const launchedParallel = submitted.parallel === true;
            if (enqueueRoute) {
              const next = sendNext ? await sendQueuedNext(sessionId, clientTurnId, queueActor).catch(() => null) : null;
              return sendJson(res, 202, {
                requestId: clientTurnId,
                duplicate: false,
                parallel: launchedParallel,
                ...(launchedParallel ? { status: "running", lane: "parallel", item: conversationQueue.project(sessionId, submitted.item, actorKey) } : {}),
                ...(next ? { sendNow: next.outcome } : {}),
                queue: conversationQueue.snapshot(sessionId, actorKey)
              });
            }
            if (launchedParallel && !acceptsEventStream(req)) {
              return sendJson(res, 202, {
                ok: true,
                status: "running",
                parallel: true,
                lane: "parallel",
                requestId: clientTurnId,
                item: conversationQueue.project(sessionId, submitted.item, actorKey),
                queue: conversationQueue.snapshot(sessionId, actorKey)
              });
            }
            const turn = submitted.turn;
            runTurn = (hooks) => {
              const off = liveTurns.subscribe(turn, (kind, data) => {
                if (kind === "progress") hooks.onProgress?.(data);
                else hooks.onTextDelta?.(data);
              });
              // A session frame tells reconnecting clients that history
              // contains the message. An immediately dispatched primary
              // still has to pass routing before AgentHost persists it.
              hooks.onProgress?.(submitted.item.state === "running" && !launchedParallel
                ? { stage: "queued", sessionId }
                : { stage: launchedParallel ? "parallel" : "queued", session: { id: sessionId } });
              return turn.promise
                .then((result) => (launchedParallel && result && typeof result === "object"
                  ? { ...result, parallel: true, lane: "parallel", requestId: clientTurnId, queue: conversationQueue.snapshot(sessionId, actorKey) }
                  : result))
                .finally(off);
            };
          } else if (live) {
            if (parallelPreference === true && queued?.state === "running" && queued?.lane === "parallel" && !acceptsEventStream(req)) {
              return sendJson(res, 202, {
                ok: true,
                status: "running",
                parallel: true,
                lane: "parallel",
                duplicate: true,
                requestId: clientTurnId,
                item: conversationQueue.project(sessionId, queued, actorKey),
                queue: conversationQueue.snapshot(sessionId, actorKey)
              });
            }
            // A turn still waiting in the queue has sent no text yet, so a
            // client attaching now can follow its text from the start.
            const fromStart = live.stage === "queued";
            runTurn = (hooks) => {
              const off = liveTurns.subscribe(live, (kind, data) => {
                if (kind === "progress") hooks.onProgress?.(data);
                else if (fromStart) hooks.onTextDelta?.(data);
              });
              hooks.onProgress?.(queued?.lane === "primary" && !storedTurn(turnStore, sessionId, clientTurnId)
                ? { stage: live.stage, sessionId }
                : { stage: live.stage, session: { id: sessionId } });
              return live.promise.finally(off);
            };
          } else if (stored) {
            runTurn = async (hooks) => {
              hooks.onProgress?.({ stage: "replayed", session: { id: sessionId, messageCount: stored.messageCount } });
              if (stored.status === "complete") return replayedResult(stored);
              throw replayedFailure(stored, clientTurnId);
            };
          } else {
            const fresh = runTurn;
            runTurn = (hooks) => liveTurns.run(sessionId, clientTurnId, fresh, (kind, data) => {
              if (kind === "progress") hooks.onProgress?.(data);
              else hooks.onTextDelta?.(data);
            }).promise;
          }
        }
        if (acceptsEventStream(req)) {
          return streamLocalMessage(res, channels, body, principal, runTurn);
        }
        // Chat must return a structured error, not a generic 500: the
        // dashboard needs to distinguish "budget cap hit" / "provider auth
        // failed" / "network blip" to show something actionable.
        try {
          const result = await runTurn({});
          return sendJson(res, 200, result);
        } catch (error) {
          if (!error?.openagiReplayed) logAgentFailure(error, { sessionId: error?.openagiSessionId, requestId: req.openagiRequestId });
          return sendJson(res, 500, messageFailure(error, error?.openagiSessionId ?? null, req.openagiRequestId));
        }
      }

      if (method === "POST" && pathname === "/channels/telegram/webhook") {
        if (!channels) return sendJson(res, 503, { error: "agent-host-disabled" });
        const tg = verifyTelegramSecret({
          headerValue: req.headers["x-telegram-bot-api-secret-token"],
          expected: getTelegramSecret()
        });
        if (!tg.ok) return sendJson(res, 401, { error: "unauthorized", reason: tg.reason });
        const body = await readJson(req);
        await channels.handleTelegramWebhook(body);
        // The reply goes back through the Bot API. Never echo the turn result
        // (reply, memory hits) to the HTTP caller.
        return sendJson(res, 200, { ok: true });
      }

      if (method === "POST" && pathname === "/webhooks/buildbetter") {
        // Near-real-time push: BuildBetter pings here when a call finishes /
        // an extraction lands, and we trigger a sync immediately instead of
        // waiting for the 15-min poll. Fails closed without a configured
        // secret. The payload itself is advisory — we re-pull via the API
        // (which dedupes), so a spoofed body can't inject tasks.
        const expected = options.buildBetterWebhookSecret ?? process.env.BUILDBETTER_WEBHOOK_SECRET ?? null;
        const bb = verifyBuildBetterWebhook({
          headerValue: req.headers["x-buildbetter-webhook-secret"],
          queryValue: url.searchParams.get("secret"),
          expected
        });
        if (!bb.ok) return sendJson(res, 401, { error: "unauthorized", reason: bb.reason });
        await readJson(req).catch(() => ({})); // drain body; we don't trust it for ingestion
        const source = runtime.buildBetterTaskSource;
        // The source is always registered (so a mid-session MCP login works
        // without restart), so also check it's actually configured — otherwise
        // a sync would no-op. Returning 503 (not a false 202) lets BuildBetter
        // retry the delivery once credentials land.
        if (!source?.triggerSync || !source.isConfigured?.()) {
          return sendJson(res, 503, { error: "buildbetter source not configured" });
        }
        // Don't block the webhook response on the full sync — ack fast,
        // sync in the background (BuildBetter expects a quick 200).
        source.triggerSync().then(
          (r) => runtime.events?.emit?.("integration-sync", { source: "buildbetter", trigger: "webhook", ...r }),
          (err) => runtime.events?.emit?.("integration-sync", { source: "buildbetter", trigger: "webhook", error: err?.message })
        );
        return sendJson(res, 202, { accepted: true });
      }

      const pairedChatBudget = (status) => {
        if (!status || (!requestNodeId && req.headers["x-openagi-main-hop"] !== "1")) return status;
        const provider = unwrapProvider(runtime.agentHost?.modelProvider);
        const plan = ["codex-cli", "chatgpt"].includes(provider?.name);
        return { ...status, apiBudgetExceeded: status.exceeded, appliesToChat: !plan, exceeded: !plan && status.exceeded };
      };
      if (method === "GET" && pathname === "/budget") {
        if (typeof req.headers["x-openagi-timezone"] === "string") {
          runtime.budget?.adoptClientTimeZone?.(req.headers["x-openagi-timezone"]);
        }
        return sendJson(res, 200, pairedChatBudget(runtime.budget?.status?.()) ?? { error: "no-budget" });
      }
      if (method === "POST" && pathname === "/budget") {
        if (!runtime.budget) return sendJson(res, 503, { error: "no-budget" });
        if (typeof req.headers["x-openagi-timezone"] === "string") {
          runtime.budget?.adoptClientTimeZone?.(req.headers["x-openagi-timezone"]);
        }
        const body = await readJsonLimited(req, 4 * 1024).catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return sendJson(res, 400, { error: "invalid_body", message: "Expected a JSON budget update." });
        }
        const allowedKeys = new Set(["dailyUsdLimit", "addUsdToday", "resetTodayBonus", "timeZone"]);
        if (Object.keys(body).some((k) => !allowedKeys.has(k))) {
          return sendJson(res, 400, { error: "unsupported_fields", message: "Unsupported budget fields." });
        }
        const hasLimit = body.dailyUsdLimit !== undefined && body.dailyUsdLimit !== null;
        const hasBonus = body.addUsdToday !== undefined && body.addUsdToday !== null;
        const hasReset = body.resetTodayBonus === true;
        const hasTimeZone = typeof body.timeZone === "string" && body.timeZone.trim().length > 0;
        if (!hasLimit && !hasBonus && !hasReset && !hasTimeZone) {
          return sendJson(res, 400, { error: "empty_update", message: "Provide dailyUsdLimit, addUsdToday, or timeZone." });
        }
        try {
          if (hasLimit) {
            const parsed = Number(body.dailyUsdLimit);
            if (!Number.isFinite(parsed) || parsed < 0.5 || parsed > 10000) {
              return sendJson(res, 400, { error: "invalid_budget", message: "Daily budget limit must be between $0.50 and $10,000." });
            }
          }
          if (hasBonus) {
            const parsedBonus = Number(body.addUsdToday);
            if (!Number.isFinite(parsedBonus) || parsedBonus <= 0 || parsedBonus > 10000) {
              return sendJson(res, 400, { error: "invalid_budget", message: "Added budget must be between $0.01 and $10,000." });
            }
          }
          // The live update stands even if `.env` can't be written, but the
          // caller must learn it will not survive a restart (a lowered cap
          // would otherwise silently revert to the old, higher one).
          const notPersisted = [];
          let persistenceError = null;
          const persistEnv = async (key, value) => {
            try {
              const { saveEnv } = await import("./setup-wizard.js");
              saveEnv({ dataDir, values: { [key]: value } });
            } catch (error) {
              notPersisted.push(key);
              persistenceError ??= String(error?.message ?? error);
            }
          };
          if (hasTimeZone && typeof runtime.budget.setTimeZone === "function") {
            runtime.budget.setTimeZone(body.timeZone.trim());
            process.env.OPENAGI_TIMEZONE = runtime.budget.timeZone;
            await persistEnv("OPENAGI_TIMEZONE", runtime.budget.timeZone);
          }
          if (hasLimit) {
            runtime.budget.setDailyLimit(Number(body.dailyUsdLimit));
            process.env.OPENAGI_DAILY_USD_LIMIT = String(runtime.budget.dailyUsdLimit);
            await persistEnv("OPENAGI_DAILY_USD_LIMIT", String(runtime.budget.dailyUsdLimit));
          }
          if (hasReset && typeof runtime.budget.clearBonusToday === "function") {
            runtime.budget.clearBonusToday();
          }
          if (hasBonus) {
            runtime.budget.addBonusToday(Number(body.addUsdToday));
          }
          const ledgerStatus = runtime.budget.status();
          runtime.events?.emit?.("budget-updated", ledgerStatus);
          const updated = pairedChatBudget(ledgerStatus);
          if (notPersisted.length > 0) {
            return sendJson(res, 200, {
              ...updated,
              persisted: false,
              notPersisted,
              persistenceError,
              warning: "Applied for now, but not saved: the previous setting returns when OpenAGI restarts."
            });
          }
          return sendJson(res, 200, (hasLimit || hasTimeZone) ? { ...updated, persisted: true } : updated);
        } catch (error) {
          return sendJson(res, 400, { error: "invalid_budget", message: String(error?.message ?? "Invalid budget update.") });
        }
      }
      if (method === "GET" && pathname === "/budget/ledger") {
        const ledger = runtime.budget?.ledger;
        if (!ledger) return sendJson(res, 200, { error: "no-ledger" });
        // Cap at the ledger's retention window so the reported `days` always
        // matches the data actually returned (query/analytics clamp the same way).
        const maxDays = ledger.retentionDays ?? 30;
        const requested = Math.max(1, Number.parseInt(url.searchParams.get("days") ?? "30", 10) || 30);
        const days = Math.min(maxDays, requested);
        return sendJson(res, 200, { days, requestedDays: requested, retentionDays: maxDays, entries: ledger.query({ days }), analytics: ledger.analytics({ days }) });
      }

      // ─── Ambient capture / observations ─────────────────────────────────
      if (method === "POST" && pathname === "/observations") {
        const body = await readJson(req);
        const observations = Array.isArray(body) ? body : (Array.isArray(body.observations) ? body.observations : [body]);
        const sourceMachineId = (!Array.isArray(body) && typeof body.sourceMachineId === "string" && body.sourceMachineId) ? body.sourceMachineId : null;
        try {
          const result = await runtime.observations.record(observations, { sourceMachineId });
          return sendJson(res, 200, result);
        } catch (error) {
          return sendJson(res, 500, { error: error.message });
        }
      }
      if (method === "GET" && pathname === "/observations/search") {
        const query = url.searchParams.get("q") ?? null;
        const since = url.searchParams.get("since") ?? null;
        const until = url.searchParams.get("until") ?? null;
        const app = url.searchParams.get("app") ?? null;
        const machine = url.searchParams.get("machine") ?? null;
        const kinds = url.searchParams.get("kinds")?.split(",").map((kind) => kind.trim()).filter(Boolean) ?? null;
        const parsedLimit = Number.parseInt(url.searchParams.get("limit") ?? "25", 10);
        // Search includes private OCR rows and may merge two large source
        // tables for Computer History. Keep an authenticated-but-compromised
        // client from turning an arbitrary limit into an unbounded allocation.
        const limit = Math.max(1, Math.min(5_000, Number.isFinite(parsedLimit) ? parsedLimit : 25));
        const offset = Math.max(0, Math.min(1_000_000, Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0));
        const results = await runtime.observations.search({ query, since, until, app, machine, kinds, limit, offset });
        return sendJson(res, 200, results);
      }
      if (method === "GET" && pathname === "/observations/timeline") {
        const since = url.searchParams.get("since") ?? null;
        return sendJson(res, 200, await runtime.observations.timelineByHour({ since }));
      }
      if (method === "GET" && pathname === "/observations/stats") {
        return sendJson(res, 200, await runtime.observations.stats());
      }
      // Retention, routed through observation-retention.js so the HTTP surface
      // gets the same cutoffs, counts and refusals as the scheduled job.
      //
      // This used to call runtime.observations.prune(body) directly, whose
      // defaults are { olderThanDays: 90, framesOlderThanDays: 7 } — so an
      // empty POST silently deleted three weeks of frame OCR that the 28-day
      // pattern miner still reads, with no preview, no counts and no undo.
      // Now: DRY RUN unless the caller explicitly says { "apply": true }.
      if (method === "POST" && pathname === "/observations/prune") {
        const body = (await readJson(req).catch(() => ({}))) ?? {};
        const { pruneObservations } = await import("./observation-retention.js");
        const result = await pruneObservations(runtime.observations, {
          dryRun: body.apply !== true,
          ...(body.policy ? { policy: body.policy } : {}),
          ...(body.reclaim ? { reclaim: body.reclaim } : {}),
          logger: (line) => console.log(`[openagi] ${line}`)
        });
        return sendJson(res, 200, result);
      }

      // Sign in with ChatGPT (src/chatgpt-auth.js). The browser callback is
      // public (see isPublicRoute); start/status/signout need the owner or
      // the phone node.
      if (pathname.startsWith("/auth/") && await handleChatGPTAuthRoute({
        method, pathname, url, req, res, dataDir, sendJson, readJson,
        onSignedIn: () => rebuildModelProvider()
      })) return;
      // Offline copy of this agent for the phone
      // (docs/superpowers/specs/2026-10-16-openagi-phone-workspace-design.md).
      // On the Mac: a phone pulls a snapshot and sends back what it did
      // offline, as additions only. On the phone: the app (owner token)
      // imports the snapshot and reads what to send back.
      if (["/mobile/mirror", "/mobile/offline-import", "/mirror/import", "/mirror/offline", "/mirror/offline/sent"].includes(pathname)) {
        const mirror = await import("./mirror.js");
        try {
          if (method === "GET" && pathname === "/mobile/mirror") {
            const snapshot = mirror.buildMirrorSnapshot(runtime, { dataDir });
            const etag = snapshot?.source?.cursor
              ? `W/"mirror-${snapshot.source.cursor}"`
              : `W/"mirror-${snapshot?.version ?? 0}-${(snapshot?.memories?.length ?? 0)}-${(snapshot?.tasks?.length ?? 0)}"`;
            const inm = String(req.headers["if-none-match"] ?? "");
            if (inm && inm.split(",").map((s) => s.trim()).some((tag) => tag === etag || tag === "*")) {
              res.writeHead(304, { ETag: etag, Vary: "Accept-Encoding" });
              return res.end();
            }
            res.setHeader("ETag", etag);
            res.setHeader("Vary", "Accept-Encoding");
            return sendJson(res, 200, snapshot);
          }
          if (method === "POST" && pathname === "/mobile/offline-import") {
            const body = await readJsonLimited(req, MIRROR_BODY_LIMIT);
            const fromNodeId = mobileNodeRoute && nodeScopedAuth ? requestNodeId : "owner";
            return sendJson(res, 200, mirror.importOfflineWork(runtime, body, { dataDir, fromNodeId }));
          }
          if (method === "POST" && pathname === "/mirror/import") {
            return sendJson(res, 200, mirror.importMirrorSnapshot(runtime, await readJsonLimited(req, MIRROR_BODY_LIMIT), { dataDir }));
          }
          if (method === "GET" && pathname === "/mirror/offline") return sendJson(res, 200, mirror.listOfflineWork(runtime, { dataDir }));
          if (method === "POST" && pathname === "/mirror/offline/sent") {
            return sendJson(res, 200, mirror.markOfflineWorkSent(runtime, { dataDir, work: await readJsonLimited(req, MIRROR_BODY_LIMIT) }));
          }
        } catch (error) {
          if (error?.message === "request body too large") return sendJson(res, 413, { error: "mirror_too_large" });
          if (error?.status) return sendJson(res, error.status, { error: error.code ?? "mirror_error", message: error.message });
          throw error;
        }
      }
      // The phone app's workspace screens: instructions, skills, and what's
      // scheduled. Owner token or a mobile node.
      if (pathname === "/workspace/persona" && method === "GET") {
        let markdown = "";
        try { markdown = fsSync.readFileSync(personaPath(dataDir), "utf8"); } catch { /* none yet */ }
        return sendJson(res, 200, { markdown, name: runtime.agentHost?.store?.getAgent?.("main")?.name ?? null });
      }
      if (pathname === "/workspace/persona" && method === "PUT") {
        const body = await readJsonLimited(req, 64 * 1024).catch(() => null);
        const markdown = typeof body?.markdown === "string" ? body.markdown.replace(/\r\n/g, "\n").trim() : "";
        if (!markdown) return sendJson(res, 400, { error: "markdown_required" });
        if (markdown.length > 40_000) return sendJson(res, 413, { error: "too_long" });
        writeTextAtomic(personaPath(dataDir), `${markdown}\n`);
        const applied = applyPersona(runtime, dataDir);
        return sendJson(res, 200, { markdown, name: applied?.name ?? null });
      }
      if (pathname === "/workspace/skills" && method === "GET") {
        return sendJson(res, 200, { skills: listSkills(runtime.skills, dataDir) });
      }
      const skillMatch = /^\/workspace\/skills\/([a-z0-9][a-z0-9-]{0,62})$/.exec(pathname);
      if (skillMatch && ["GET", "PUT", "DELETE"].includes(method)) {
        const name = skillMatch[1];
        try {
          if (method === "GET") {
            const skill = readSkill(runtime.skills, dataDir, name);
            return skill ? sendJson(res, 200, skill) : sendJson(res, 404, { error: "not_found" });
          }
          if (method === "PUT") {
            const body = await readJsonLimited(req, 64 * 1024).catch(() => null);
            if (!body) return sendJson(res, 400, { error: "invalid_body" });
            const existing = runtime.skills?.skills?.get?.(name);
            if (existing && !readSkill(runtime.skills, dataDir, name)?.editable) return sendJson(res, 409, { error: "built_in", message: "Built-in skills can't be changed. Save it under a new name." });
            writeSkill(dataDir, name, { description: body.description, instructions: body.instructions });
            runtime.skills?.reload?.();
            return sendJson(res, 200, readSkill(runtime.skills, dataDir, name));
          }
          const removed = deleteSkill(runtime.skills, dataDir, name);
          runtime.skills?.reload?.();
          return sendJson(res, removed ? 200 : 404, { deleted: removed });
        } catch (error) {
          return sendJson(res, error.status ?? 500, { error: "skill_error", message: error.message });
        }
      }
      if (pathname === "/workspace/integrations" && method === "GET") {
        return sendJson(res, 200, { integrations: taskIntegrationSettings(runtime) });
      }
      const taskIntegrationMatch = /^\/workspace\/integrations\/(linear|buildbetter)(\/sync)?$/.exec(pathname);
      if (taskIntegrationMatch) {
        const [, id, sync] = taskIntegrationMatch;
        if (sync && method === "POST") return sendJson(res, 200, await syncTaskIntegration(runtime, id));
        if (!sync && ["PUT", "DELETE"].includes(method)) {
          const body = method === "DELETE" ? {} : await readJsonLimited(req, 2048).catch(() => null);
          if (!body || Object.keys(body).some(key => key !== "apiKey")) return sendJson(res, 400, { error: "invalid_body" });
          try {
            if (!updateTaskIntegration(runtime, dataDir, id, method === "DELETE" ? null : body.apiKey)) {
              return sendJson(res, 409, { error: "integration_unavailable" });
            }
          } catch (error) {
            return sendJson(res, error.status ?? 400, { error: "invalid_key" });
          }
          return sendJson(res, 200, { integrations: taskIntegrationSettings(runtime) });
        }
        return sendJson(res, 405, { error: "method_not_allowed" });
      }
      if (pathname === "/workspace/jobs" && method === "GET") {
        const jobs = runtime.cron.listJobs().map((job) => ({
          id: job.id, name: job.name, enabled: job.enabled !== false, dailyAt: job.dailyAt ?? null,
          intervalMs: job.intervalMs ?? null, nextRunAt: job.nextRunAt ?? null, lastRunAt: job.lastRunAt ?? null,
          lastStatus: job.lastStatus ?? job.lastResult?.status ?? null
        }));
        return sendJson(res, 200, { jobs });
      }
      const jobMatch = /^\/workspace\/jobs\/([A-Za-z0-9_.:-]{1,120})$/.exec(pathname);
      if (jobMatch && method === "POST") {
        const body = await readJsonLimited(req, 4 * 1024).catch(() => null);
        if (typeof body?.enabled !== "boolean") return sendJson(res, 400, { error: "enabled_required" });
        // Jobs the phone profile turns off can't run on a phone.
        if (body.enabled && mobileProfile && mobileDisabledCronJobs().has(jobMatch[1])) {
          return sendJson(res, 409, { error: "not_available_on_phone", message: "This job needs a Mac." });
        }
        try {
          // enableJob (not updateJob) recomputes nextRunAt, so turning a job
          // back on schedules its next run instead of firing it at once.
          const job = runtime.cron.enableJob(jobMatch[1], body.enabled);
          return sendJson(res, 200, { id: job.id, enabled: job.enabled !== false });
        } catch (error) {
          return sendJson(res, 404, { error: "not_found", message: error.message });
        }
      }
      // Model settings for the phone app and the desktop: which providers
      // are configured (never the keys), the preference, and the active
      // model. POST sets or clears keys and the preference, applied live.
      if (pathname === "/settings/models" && (method === "GET" || method === "POST")) {
        const { saveEnv } = await import("./setup-wizard.js");
        if (method === "POST") {
          const body = await readJsonLimited(req, 16 * 1024).catch(() => null);
          if (!body || typeof body !== "object") return sendJson(res, 400, { error: "invalid_body" });
          const preference = body.preference === undefined ? undefined : String(body.preference).toLowerCase();
          if (preference === "on-device" && !mobileProfile && process.platform !== "darwin") {
            return sendJson(res, 400, { error: "invalid_preference", message: "The on-device model requires the native Mac or phone app." });
          }
          if (preference !== undefined && !MODEL_PREFERENCES.includes(preference)) {
            return sendJson(res, 400, { error: "invalid_preference", allowed: MODEL_PREFERENCES });
          }
          if (body.modelSource !== undefined) {
            if (!["openai", "anthropic"].includes(preference) ||
                Object.keys(body).some(k => !["preference", "modelSource", preference + "Model"].includes(k))) {
              return sendJson(res, 400, { error: "invalid_selection" });
            }
            const catalog = await providerCatalog(preference);
            if (catalog.source !== body.modelSource || !catalog.models.includes(body[preference + "Model"])) {
              return sendJson(res, 409, { error: "catalog_changed", message: "Refresh models on the hub before switching." });
            }
          }
          const fallback = body.apiFallback;
          if (fallback !== undefined) {
            if (!["none", "openai", "anthropic"].includes(fallback) ||
                Object.keys(body).some(k => !["apiFallback", "preference"].includes(k))) {
              return sendJson(res, 400, { error: "invalid_fallback" });
            }
            const current = modelSettings();
            if (!["claude-cli", "codex-cli", "chatgpt"].includes(preference) || current.preference !== preference ||
                current.active.provider !== preference) return sendJson(res, 409, { error: "plan_changed" });
            if (fallback !== "none" && !current.providers[fallback].configured) {
              return sendJson(res, 400, { error: "fallback_unconfigured", message: "Configure the API key first." });
            }
            saveEnv({ dataDir, values: { OPENAGI_FALLBACK_PROVIDERS: fallback } });
            await rebuildModelProvider();
            const cli = await setupCliStatus();
            const saved = modelSettings();
            const expected = fallback === "none" ? [] : [fallback];
            if (saved.active.provider !== preference || JSON.stringify(saved.active.fallbacks) !== JSON.stringify(expected)) {
              saveEnv({ dataDir, values: { OPENAGI_FALLBACK_PROVIDERS: "none" } });
              await rebuildModelProvider();
              return sendJson(res, 409, { error: "fallback_not_applied" });
            }
            return sendJson(res, 200, { ...saved, providers: { ...saved.providers, ...cli } });
          }
          const unavailable = await subscriptionError(preference, { verifyClaude: body.claudeCliModel !== undefined });
          if (unavailable) return sendJson(res, 400, { error: "subscription_unavailable", message: unavailable });
          const values = {};
          const take = (field, key, max) => {
            if (typeof body[field] !== "string") return;
            const v = body[field].trim();
            if (v.length > max || /\s/.test(v)) throw Object.assign(new Error(field), { status: 400 });
            if (v) values[key] = v;
          };
          try {
            take("anthropicKey", "ANTHROPIC_API_KEY", 400);
            take("openaiKey", "OPENAI_API_KEY", 400);
            take("anthropicModel", "ANTHROPIC_MODEL", 120);
            take("openaiModel", "OPENAI_MODEL", 120);
            take("claudeCliModel", "CLAUDE_CLI_MODEL", 120);
            take("codexCliModel", "CODEX_CLI_MODEL", 120);
          } catch (error) {
            return sendJson(res, 400, { error: "invalid_field", field: error.message });
          }
          if (preference) values.OPENAGI_PROVIDER = preference;
          if (preference === "claude-cli" && values.CLAUDE_CLI_MODEL) values.OPENAGI_CLAUDE_CLI_PLAN_ONLY = "1";
          const CLEARABLE = {
            anthropicKey: "ANTHROPIC_API_KEY",
            openaiKey: "OPENAI_API_KEY",
            anthropicModel: "ANTHROPIC_MODEL",
            openaiModel: "OPENAI_MODEL",
            claudeCliModel: "CLAUDE_CLI_MODEL",
            codexCliModel: "CODEX_CLI_MODEL"
          };
          const clear = (Array.isArray(body.clear) ? body.clear : []).map((name) => CLEARABLE[name]).filter(Boolean);
          saveEnv({ dataDir, values, clear });
          await rebuildModelProvider();
        }
        const settings = modelSettings();
        // Only an explicit catalog refresh launches capability probes. Routine
        // status polling and key saves must not start CLIs or contact vendors.
        const discover = method === "GET" && url.searchParams.get("catalog") === "1";
        const withTimeout = (promise, fallback, ms = 4_500) => {
          let timer;
          return Promise.race([
            Promise.resolve(promise).catch(() => fallback),
            new Promise((resolve) => {
              timer = setTimeout(() => resolve(fallback), ms);
              timer.unref?.();
            })
          ]).finally(() => clearTimeout(timer));
        };
        const emptyCli = {
          claudeCli: { available: false, installed: false, signedIn: false, models: [], model: process.env.CLAUDE_CLI_MODEL?.trim() || "default" },
          codexCli: { available: false, installed: false, signedIn: false, models: [], model: process.env.CODEX_CLI_MODEL?.trim() || "auto" }
        };
        const [cli, openai, anthropic, agy] = await Promise.all([
          withTimeout(setupCliStatus(), emptyCli),
          discover && withTimeout(providerCatalog("openai"), { source: "api", models: [], issue: "unavailable" }),
          discover && withTimeout(providerCatalog("anthropic"), { source: "api", models: [], issue: "unavailable" }),
          discover && withTimeout(localModels("agy"), [])
        ]);
        if (discover) {
          Object.assign(settings.providers.openai, openai);
          Object.assign(settings.providers.anthropic, anthropic);
          settings.providers.antigravityCli = { available: !!agy.length, models: agy };
          await Promise.all(["claude", "codex"].map(async kind => {
            const status = cli[kind + "Cli"];
            if (!status.available) return;
            const live = await withTimeout(localModels(kind, { subscription: true }), []);
            if (live.length) {
              const defaults = status.models.filter(m => ["auto", "default"].includes(m.id));
              status.models = [...new Map([...defaults, ...live].map(m => [m.id, m])).values()];
            }
          }));
        }
        return sendJson(res, 200, { ...settings, providers: { ...settings.providers, ...cli } });
      }
      // Re-run the newer-model check now (same as the daily job).
      if (method === "POST" && pathname === "/settings/models/upgrades/check") {
        const { checkModelUpgrades } = await import("./model-upgrades.js");
        const result = await checkModelUpgrades({ dataDir, outreach: runtime.outreachConfig?.enabled ? runtime.outreach : null });
        return sendJson(res, 200, { checkedAt: result.checkedAt, checked: result.checked, errors: result.errors, suggestions: result.suggestions });
      }
      // A one-line round trip through the active model, so the settings
      // screen can say "works" or show why not.
      if (method === "POST" && pathname === "/settings/models/test") {
        const provider = unwrapProvider(runtime.agentHost?.modelProvider);
        const kind = providerKind(provider);
        if (!provider || kind === "none") return sendJson(res, 503, { ok: false, error: "no_model" });
        const preference = (process.env.OPENAGI_PROVIDER ?? "auto").toLowerCase();
        if (preference !== "auto" && preference !== kind) {
          return sendJson(res, 200, { ok: false, error: "provider_mismatch", message: "The selected provider is not active on the hub." });
        }
        const started = Date.now();
        const controller = new AbortController();
        let timer;
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error("Model verification timed out."));
            controller.abort();
          }, options.modelProbeTimeoutMs ?? 30_000);
        });
        try {
          const result = await Promise.race([
            provider.generate({ input: "Reply with exactly: OK", messages: [], tools: [], agent: { name: "OpenAGI" }, context: { signal: controller.signal } }),
            deadline
          ]);
          const text = String(result?.text ?? "").trim();
          if (!text || result.provider !== kind || result.stoppedAtProviderFailure) {
            return sendJson(res, 200, { ok: false, error: "verification_failed", message: "The selected provider did not answer." });
          }
          return sendJson(res, 200, { ok: true, provider: kind, model: result.model ?? provider.model ?? null, text: text.slice(0, 200), ms: Date.now() - started });
        } catch (error) {
          const failure = publicAgentFailure(error);
          return sendJson(res, 200, { ok: false, error: failure.code, message: failure.error });
        } finally {
          clearTimeout(timer);
        }
      }
      if (method === "GET" && pathname === "/admin/provider") {
        const provider = runtime.agentHost?.modelProvider;
        const inner = unwrapProvider(provider);
          const claudeCliReady = claudeCliStatus().available;
          const codexCliReady = codexCliStatus().available;
          const chatgptReady = (() => {
            try {
              const st = chatgptStatus({ dataDir });
              return Boolean(st?.signedIn && st?.planEnabled);
            } catch {
              return false;
            }
          })();
          const localReady = Boolean(String(process.env.OPENAGI_LOCAL_MODEL ?? "").trim());
          return sendJson(res, 200, {
          current: inner?.constructor?.name ?? null,
          model: provider?.model ?? null,
          configured: Boolean(provider?.isConfigured?.() && providerKind(inner) !== "none"
            && (providerKind(inner) !== "on-device" || deviceModelHub.connected && deviceModelHub.info?.model !== "unavailable")),
          preference: process.env.OPENAGI_PROVIDER ?? "auto",
          available: {
            anthropic: Boolean(process.env.ANTHROPIC_API_KEY),
            claudeCli: claudeCliReady,
            "claude-cli": claudeCliReady,
            openai: Boolean(process.env.OPENAI_API_KEY),
            codexCli: codexCliReady,
            "codex-cli": codexCliReady,
            chatgpt: chatgptReady,
            local: localReady
          }
        });
      }
      if (method === "POST" && pathname === "/admin/provider") {
        const body = await readJson(req);
        const choice = String(body.preference ?? "").toLowerCase();
        if (!["auto", "anthropic", "claude-cli", "openai", "chatgpt", "codex-cli", "local"].includes(choice)) {
          return sendJson(res, 400, { error: "preference must be one of: auto, anthropic, claude-cli, openai, chatgpt, codex-cli, local" });
        }
        const unavailable = await subscriptionError(choice);
        if (unavailable) return sendJson(res, 400, { error: "subscription_unavailable", message: unavailable });
        const { saveEnv } = await import("./setup-wizard.js");
        saveEnv({ dataDir, values: { OPENAGI_PROVIDER: choice } });
        await rebuildModelProvider();
        return sendJson(res, 200, {
          preference: choice,
          current: unwrapProvider(runtime.agentHost?.modelProvider)?.constructor?.name ?? null,
          model: runtime.agentHost?.modelProvider?.model ?? null
        });
      }
      if (method === "GET" && pathname === "/audit") return sendJson(res, 200, runtime.introspector?.audit?.() ?? null);

      if (method === "GET" && pathname === "/scrutiny/weights") {
        const weights = {};
        if (runtime.scrutiny?.judges) {
          for (const [name, judge] of Object.entries(runtime.scrutiny.judges)) {
            weights[name] = { weights: judge.weights, thresholds: judge.thresholds };
          }
        } else if (runtime.scrutiny?.weights) {
          weights.single = { weights: runtime.scrutiny.weights, thresholds: runtime.scrutiny.thresholds };
        }
        return sendJson(res, 200, { weights, fitter: runtime.scrutinyFitter?.status?.() ?? null });
      }
      if (method === "GET" && pathname === "/scrutiny/pending") {
        return sendJson(res, 200, runtime.scrutinyFitter?.pending ?? null);
      }
      if (method === "POST" && pathname.match(/^\/scrutiny\/pending\/\d+\/apply$/)) {
        const cycle = Number.parseInt(pathname.split("/")[3], 10);
        const result = runtime.scrutinyFitter?.applyPending(cycle);
        if (!result) return sendJson(res, 404, { error: "no pending proposal for cycle" });
        return sendJson(res, 200, result);
      }
      if (method === "POST" && pathname === "/scrutiny/fit") {
        return sendJson(res, 200, runtime.scrutinyFitter?.fit() ?? { error: "no fitter" });
      }
      if (method === "GET" && pathname === "/learning/organ") {
        if (typeof runtime.modelClient?.telemetry === "function") {
          return sendJson(res, 200, await runtime.modelClient.telemetry());
        }
        return sendJson(res, 200, {
          ok: true,
          enabled: Boolean(runtime.modelClient?.enabled?.()),
          backend: runtime.modelClient?.enabled?.() ? "legacy-local-model" : "none"
        });
      }

      if (method === "GET" && pathname === "/outcomes") {
        const limit = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
        const kind = url.searchParams.get("kind");
        const window = Number.parseInt(url.searchParams.get("windowDays") ?? "7", 10);
        return sendJson(res, 200, {
          aggregate: runtime.outcomes?.aggregate(window) ?? null,
          recent: runtime.outcomes?.recent(limit, kind) ?? []
        });
      }

      const outcomeFeedbackMatch = pathname.match(/^\/outcomes\/([^/]+)\/feedback$/);
      if (method === "POST" && outcomeFeedbackMatch) {
        let outcomeId;
        try { outcomeId = decodeURIComponent(outcomeFeedbackMatch[1]); }
        catch { return sendJson(res, 400, { error: "invalid outcome id" }); }
        const body = await readJsonLimited(req, 16 * 1024).catch(() => null);
        if (!body) return sendJson(res, 400, { error: "invalid feedback body" });
        const qualityScore = Number(body.qualityScore);
        if (!Number.isFinite(qualityScore) || qualityScore < 0 || qualityScore > 1) {
          return sendJson(res, 400, { error: "qualityScore must be between 0 and 1" });
        }
        const note = typeof body.note === "string" ? body.note.trim() : null;
        if (note && note.length > 2000) return sendJson(res, 400, { error: "feedback note is too long" });
        const result = runtime.outcomes?.rate?.(outcomeId, qualityScore, note || null);
        if (!result) return sendJson(res, 404, { error: "outcome not found" });
        return sendJson(res, 200, {
          id: result.id,
          resolved: result.resolved,
          qualityScore: result.qualityScore,
          source: result.source,
          resolvedAt: result.resolvedAt
        });
      }

      if (method === "POST" && pathname === "/feedback") {
        const body = await readJson(req);
        const result = runtime.outcomes?.feedback(body.refId, body.qualityScore, body.note);
        if (!result) return sendJson(res, 404, { error: "no outcome found for refId" });
        return sendJson(res, 200, result);
      }

      if (method === "GET" && pathname === "/cron") return sendJson(res, 200, runtime.cron.listJobs());
      if (method === "POST" && pathname === "/cron") {
        const body = await readJson(req);
        let days;
        try { days = parseScheduleDays(body.days); } catch (error) { return sendJson(res, 400, { error: error.message }); }
        // A client that saves a built-in Supervisor review row back keeps it
        // that review: its own task name (which older code skips) and kind,
        // never an ordinary scheduled prompt.
        const savesCheckinJob = body.id === CHECKIN_JOB_ID;
        const savesStallReviewJob = body.id === STALL_REVIEW_JOB_ID;
        const job = runtime.cron.addJob({
          id: body.id,
          name: body.name ?? "manual-prompt",
          enabled: body.enabled ?? true,
          task: savesCheckinJob ? CHECKIN_JOB_TASK : savesStallReviewJob ? STALL_REVIEW_JOB_TASK : body.task ?? "prompt",
          replace: true,
          input: {
            ...(body.input ?? {
              prompt: body.prompt ?? "(empty)",
              channel: body.channel ?? "local",
              target: body.target ?? null,
              agentId: body.agentId ?? "main",
              sessionId: body.sessionId
            }),
            ...(savesCheckinJob ? { kind: CHECKIN_JOB_KIND } : {}),
            ...(savesStallReviewJob ? { kind: STALL_REVIEW_JOB_KIND } : {}),
            oneShot: Boolean(body.delaySeconds),
            // This route is owner-authenticated, so the schedule is the
            // owner's, whichever input shape the client posted.
            createdBy: "owner"
          },
          intervalMs: body.intervalSeconds ? body.intervalSeconds * 1000 : body.intervalMs,
          dailyAt: body.dailyAt,
          days,
          // Per-job override of the 10-minute default (see TIMEOUT_MS). For the
          // rare job that legitimately runs longer than every other job should
          // be allowed to.
          timeoutMs: body.timeoutSeconds ? body.timeoutSeconds * 1000 : body.timeoutMs,
          nextRunAt: body.delaySeconds ? new Date(Date.now() + body.delaySeconds * 1000).toISOString() : body.nextRunAt
        });
        events.emit("cron", { op: "add", job });
        return sendJson(res, 200, job);
      }
      if (method === "DELETE" && pathname.startsWith("/cron/")) {
        const id = decodeURIComponent(pathname.slice("/cron/".length));
        // Built in: a removed row comes back enabled, with the default
        // prompt, at the next start. Pausing is what stops it.
        if (id === CHECKIN_JOB_ID) {
          return sendJson(res, 409, { removed: false, error: "built-in-job", message: `"${CHECKIN_JOB_NAME}" is built in and cannot be removed. Pause it, or turn check-ins off.` });
        }
        if (id === STALL_REVIEW_JOB_ID) {
          return sendJson(res, 409, { removed: false, error: "built-in-job", message: `"${STALL_REVIEW_JOB_NAME}" is built in and cannot be removed. Pause it, or turn the stalled-session review off.` });
        }
        const removed = runtime.cron.removeJob(id);
        events.emit("cron", { op: "remove", id });
        return sendJson(res, 200, { removed });
      }
      // Recent runs, so a client that got a 202 can poll for the outcome.
      // Declared before the /cron/:id routes: "runs" is a reserved job id here.
      if (method === "GET" && pathname === "/cron/runs") {
        const limit = Math.min(Number.parseInt(url.searchParams.get("limit") ?? "20", 10) || 20, 100);
        return sendJson(res, 200, { running: runtime.cron.listRunning(), runs: runtime.cron.listRuns(limit) });
      }
      if (method === "GET" && pathname.match(/^\/cron\/runs\/[^/]+$/)) {
        const runId = decodeURIComponent(pathname.split("/")[3]);
        const run = runtime.cron.getRun(runId);
        if (!run) return sendJson(res, 404, { error: "unknown-run", runId });
        return sendJson(res, 200, run);
      }

      // Manual "Run now". This route MUST answer promptly with a real
      // outcome — it ran, it was accepted (poll for the result), or it was
      // refused. It previously awaited the handler with no timeout and only
      // answered when it settled, so a wedged handler left the user staring
      // at a button that did nothing, forever, with no feedback.
      if (method === "POST" && pathname.match(/^\/cron\/[^/]+\/run$/)) {
        const id = decodeURIComponent(pathname.split("/")[2]);
        // Inbox cleanup is main-backed on workers; ordinary cron runs are local.
        const pollPath = (runId) => `/cron/runs/${encodeURIComponent(runId)}`
          + (id === "backlog-triage" ? "?source=main" : "");
        const job = runtime.cron.listJobs().find((j) => j.id === id);
        if (!job) return sendJson(res, 404, { error: "unknown-job" });
        // Optional { input: {...} } overrides the job's input for this run only
        // (for example { "input": { "apply": true } } on grounded-backfill).
        // The stored job is unchanged; no body means a normal run.
        let runInput = null;
        try {
          const body = await readJsonLimited(req, 64 * 1024);
          if (body && typeof body.input === "object" && body.input !== null && !Array.isArray(body.input)) runInput = body.input;
        } catch {
          return sendJson(res, 400, { error: "invalid JSON body" });
        }

        // Grace window: a job that finishes fast returns its result inline
        // (what the dashboard wants); anything slower gets a 202 + runId. The
        // connection is never held longer than this, whatever the handler does.
        const requested = Number.parseInt(url.searchParams.get("wait") ?? "", 10);
        const graceMs = Math.min(Number.isFinite(requested) && requested >= 0 ? requested : 1500, 10_000);

        const started = runtime.cron.runJobNow((j) => runtime.runJobTask(runInput ? { ...j, input: { ...(j.input ?? {}), ...runInput } } : j), id, {
          source: "manual",
          onTimeout: (timedOutJob, timeoutMs) => {
            events.emit("cron-job-timeout", {
              at: new Date().toISOString(),
              jobId: timedOutJob.id,
              jobName: timedOutJob.name,
              source: "manual",
              timeoutMs
            });
          }
        });

        if (!started.started) {
          // Refused, with the reason and since when — never a silent stall.
          if (started.reason === "already-running") {
            return sendJson(res, 409, {
              status: "already-running",
              jobId: id,
              runId: started.running?.runId ?? null,
              startedAt: started.running?.startedAt ?? null,
              source: started.running?.source ?? null,
              poll: started.running?.runId ? pollPath(started.running.runId) : null,
              message: "This job is already running. Wait for it to finish — running it twice concurrently is not safe."
            });
          }
          return sendJson(res, 404, { error: started.reason ?? "unknown-job", jobId: id });
        }

        let graceTimer = null;
        const settled = await Promise.race([
          started.promise,
          new Promise((resolve) => { graceTimer = setTimeout(() => resolve(null), graceMs); })
        ]);
        if (graceTimer) clearTimeout(graceTimer);

        if (!settled) {
          const pending = runtime.cron.getRun(started.runId);
          events.emit("cron", { op: "run-accepted", id, runId: started.runId });
          return sendJson(res, 202, {
            status: "accepted",
            jobId: id,
            runId: started.runId,
            startedAt: pending?.startedAt ?? null,
            timeoutMs: pending?.timeoutMs ?? null,
            poll: pollPath(started.runId),
            message: `Still running after ${graceMs}ms — poll the run for the outcome.`
          });
        }
        // Compact payload deliberately: the full handler result is fetched by
        // the caller from /cron/runs/:runId, not broadcast to every SSE client.
        events.emit("cron", { op: "run", id, runId: settled.runId, status: settled.status, durationMs: settled.durationMs });
        const status = settled.status === "ok" ? "ran" : settled.status;
        return sendJson(res, 200, {
          status,
          jobId: id,
          runId: settled.runId,
          durationMs: settled.durationMs,
          error: settled.error,
          result: settled.result
        });
      }

      if (method === "GET" && pathname === "/skills") return sendJson(res, 200, runtime.skills?.list() ?? []);
      if (method === "GET" && pathname === "/skills/suggested") return sendJson(res, 200, runtime.patternMiner?.list() ?? []);
      if (method === "POST" && pathname.match(/^\/skills\/replay\/[^/]+$/)) {
        const skill = decodeURIComponent(pathname.split("/")[3]);
        const body = await readJson(req).catch(() => ({}));
        try {
          const result = await runtime.skillReplay.run({ skill, dryRun: body.dryRun, confirm: body.confirm ?? "first-run" });
          return sendJson(res, 200, result);
        } catch (error) {
          return sendJson(res, 400, { error: error.message });
        }
      }
      if (method === "POST" && pathname.match(/^\/skills\/replay-result\/[^/]+$/)) {
        const jobId = decodeURIComponent(pathname.split("/")[3]);
        const body = await readJson(req).catch(() => ({}));
        const result = runtime.skillReplay.resolveJob(jobId, body);
        if (!result) return sendJson(res, 404, { error: "unknown job" });
        return sendJson(res, 200, { ok: true });
      }
      if (method === "GET" && pathname === "/skills/replay-jobs") {
        return sendJson(res, 200, runtime.skillReplay.list({ status: url.searchParams.get("status") }));
      }
      if (method === "POST" && pathname === "/integrations/connect-mcp") {
        // One-click register + connect for catalog entries. Used by the
        // unified Integrations tab so the user doesn't have to fill in
        // the MCP register form for known servers.
        //
        // Body: { catalogId, apiKey? } — apiKey is required when the
        // catalog entry has apiKeyEnvVar AND that env var isn't already
        // populated. We persist the key to .env (under the entry's
        // declared apiKeyEnvVar) so it survives restart, then register
        // the MCP with `${VAR}` indirection — never with a literal.
        const body = await readJson(req).catch(() => ({}));
        const catalogId = body.catalogId;
        if (!catalogId) return sendJson(res, 400, { error: "catalogId required" });
        const { MCP_CATALOG } = await import("./mcp-catalog.js");
        const entry = MCP_CATALOG.find((e) => e.id === catalogId);
        if (!entry) return sendJson(res, 404, { error: "not in catalog" });
        if (!entry.register) return sendJson(res, 400, { error: "catalog entry has no register info" });
        try {
          // API-key path: any catalog entry that declares apiKeyEnvVar
          // needs that env var populated before we register, regardless
          // of transport. http+bearer points spec.apiKey at the var;
          // stdio entries already reference it in their args/env block,
          // so we just need it on disk + in the registry's allowlist.
          if (entry.apiKeyEnvVar) {
            const incoming = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
            const existing = process.env[entry.apiKeyEnvVar] ?? "";
            if (incoming) {
              const { saveEnv } = await import("./setup-wizard.js");
              const dataDir = resolveDataDir();
              saveEnv({ dataDir, values: { [entry.apiKeyEnvVar]: incoming } });
            } else if (!existing) {
              return sendJson(res, 400, {
                error: `apiKey required (catalog entry '${entry.id}' uses ${entry.apiKeyEnvVar} which isn't set yet)`,
                apiKeyEnvVar: entry.apiKeyEnvVar
              });
            }
            runtime.mcp.allowEnvKey?.(entry.apiKeyEnvVar);
          }
          const spec = { name: entry.id, ...entry.register };
          if (entry.register.auth === "bearer" && entry.apiKeyEnvVar) {
            spec.apiKey = `\${${entry.apiKeyEnvVar}}`;
          }
          if (Array.isArray(entry.register.blockedTools) && entry.register.blockedTools.length > 0) {
            spec.blockedTools = [...entry.register.blockedTools];
          }
          const server = runtime.mcp.registerServer(spec);
          if (runtime.mcp?.connect) {
            runtime.mcp.connect(server.name).catch(() => { /* OAuth path surfaces via SSE */ });
          }
          return sendJson(res, 200, {
            name: server.name,
            transport: server.transport,
            auth: server.auth,
            blockedTools: server.blockedTools ?? []
          });
        } catch (error) {
          return sendJson(res, 400, { error: error.message });
        }
      }
      if (method === "GET" && pathname === "/pending-actions") {
        const status = url.searchParams.get("status") || undefined;
        const surface = url.searchParams.get("surface") || String(req.headers["x-openagi-surface"] ?? "");
        let actions = runtime.pendingActions?.list({ status }) ?? [];
        if (surface === "overlay") {
          const cutoff = Date.now() - 2 * 60 * 60 * 1000;
          actions = actions.filter((a) => {
            if (a?.mode !== "chat") return true;
            const raised = Date.parse(a.raisedAt || a.createdAt || "");
            return Number.isFinite(raised) && raised >= cutoff;
          });
        }
        return sendJson(res, 200, {
          actions
        });
      }
      if (pathname === "/coding-agents" || pathname.startsWith("/coding-agents/")) {
        const result = await codingSupervisorRoute(runtime, method, pathname, url, () => readJsonLimited(req, 24 * 1024));
        return sendJson(res, result.status, result.body);
      }
      if (method === "GET" && pathname === "/fleet") {
        // Pass extraCookies so /fleet?token= signs in like the dashboard does.
        res.setHeader("Cache-Control", "no-store");
        return sendHtml(res, 200, renderFleetPage(visibleDashboardPlugins()), extraCookies);
      }
      if (method === "GET" && pathname === "/fleet/analytics") {
        res.setHeader("Cache-Control", "no-store");
        return sendHtml(res, 200, renderAnalyticsPage(visibleDashboardPlugins()), extraCookies);
      }
      if (pathname === "/goals" && (method === "GET" || method === "POST")) {
        res.setHeader("Cache-Control", "no-store");
        if (method === "GET") {
          const activeWork = typeof runtime.fleetSupervisor?.getActiveWork === "function"
            ? await Promise.resolve(runtime.fleetSupervisor.getActiveWork({ includeSnoozed: true, includeDone: url.searchParams.get("includeDone") === "true" })).catch(() => null)
            : null;
          const taskGoals = typeof runtime.tasks?.listGoals === "function"
            ? runtime.tasks.listGoals({}).map((g) => ({ ...g, progress: runtime.tasks.goalProgress?.(g.id) ?? null }))
            : [];
          return sendJson(res, 200, {
            activeWork,
            taskGoals
          });
        }
        const body = await readJsonLimited(req, 32 * 1024).catch(() => null);
        if (!body || typeof body.goal !== "string" || !body.goal.trim()) {
          return sendJson(res, 400, { error: "invalid_goal", message: "Provide { goal, doneCriteria, project?, cadence? }." });
        }
        const doneCriteria = typeof body.doneCriteria === "string" && body.doneCriteria.trim()
          ? body.doneCriteria.trim()
          : `Verify ${body.goal.trim().slice(0, 120)}`;
        const tracked = typeof runtime.fleetSupervisor?.trackWork === "function"
          ? await runtime.fleetSupervisor.trackWork({
              project: body.project ?? "General",
              theme: body.theme ?? null,
              customer: body.customer ?? null,
              goal: body.goal.trim(),
              doneCriteria,
              cadence: body.cadence ?? "daily",
              permittedNudges: body.permittedNudges ?? "resume_owner",
              threadKey: body.threadKey ?? null,
              prRef: body.prRef ?? null,
              linkedSkill: body.linkedSkill ?? null,
              cursor: body.cursor ?? null
            })
          : null;
        return sendJson(res, 200, { ok: true, tracked });
      }
      const resolveRequestActor = () => {
        const authToken = getAuthToken();
        const hasQueryToken = Boolean(url.searchParams.get("token"));
        const cookieAuthenticated = Boolean(
          authToken
          && req.headers.cookie
          && checkAuth({ headers: { cookie: req.headers.cookie } }, new URL("/", url), authToken).ok
        );
        const ownerTokenAuthenticated = Boolean(
          authToken
          && scopedBearer
          && checkAuth({ headers: { authorization: req.headers.authorization } }, new URL("/", url), authToken).ok
        );
        const ownerProxyAuthenticated = Boolean(ownerProxyRoute && requestNodeId);
        const mobileOwnerAuthenticated = Boolean(mobileNodeRoute && nodeScopedAuth && requestNodeId);
        return resolveFleetRequestActor(req, {
          cookieAuthenticated,
          ownerTokenAuthenticated,
          mobileOwnerAuthenticated,
          ownerProxyAuthenticated,
          hasQueryToken,
          requestNodeId,
          authEnabled: Boolean(authToken)
        });
      };
      if ((method === "GET" || method === "HEAD") && pathname.startsWith("/api/media/")) {
        const mediaId = pathname.slice("/api/media/".length);
        if (!MEDIA_ID_RE.test(mediaId)) {
          if (method === "HEAD") {
            res.writeHead(404, { "content-length": "0" });
            res.end();
            return;
          }
          return sendJson(res, 404, { error: "media_not_found" });
        }
        const activeMediaStore = mediaStore ?? runtime?.mediaStore ?? null;
        let streamInfo = activeMediaStore?.getStreamMeta?.(mediaId) ?? null;
        if (!streamInfo && typeof activeMediaStore?.getStreamMeta !== "function") {
          const legacyItem = activeMediaStore?.get?.(mediaId) ?? null;
          if (legacyItem?.buffer && legacyItem?.meta) {
            streamInfo = { filePath: null, buffer: legacyItem.buffer, meta: legacyItem.meta };
          }
        }
        if (!streamInfo?.meta || (!streamInfo.filePath && !streamInfo.buffer)) {
          if (method === "HEAD") {
            res.writeHead(404, { "content-length": "0" });
            res.end();
            return;
          }
          return sendJson(res, 404, { error: "media_not_found" });
        }
        const { meta } = streamInfo;
        const total = Number.isSafeInteger(meta.bytes) ? meta.bytes : (streamInfo.buffer?.length ?? 0);
        const isHtml = String(meta.mimeType ?? "").toLowerCase().startsWith("text/html");
        const baseHeaders = {
          "content-type": meta.mimeType,
          "accept-ranges": "bytes",
          "cache-control": "private, max-age=86400",
          "x-content-type-options": "nosniff",
          etag: `"${mediaId}"`,
          ...(isHtml ? { "content-security-policy": "sandbox allow-scripts allow-same-origin" } : {})
        };
        const rawRange = typeof req.headers.range === "string" ? req.headers.range.trim() : "";
        let start = 0;
        let end = total > 0 ? total - 1 : 0;
        let statusCode = 200;
        if (rawRange) {
          const m = /^bytes=(\d*)-(\d*)$/i.exec(rawRange);
          let rangeValid = Boolean(m && total > 0 && !(m[1] === "" && m[2] === ""));
          if (rangeValid && m[1] === "") {
            const suffixLen = Number(m[2]);
            if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) {
              rangeValid = false;
            } else {
              start = Math.max(0, total - suffixLen);
              end = total - 1;
            }
          } else if (rangeValid) {
            start = Number(m[1]);
            end = m[2] === "" ? total - 1 : Number(m[2]);
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= total || end < start) {
              rangeValid = false;
            } else if (end >= total) {
              end = total - 1;
            }
          }
          if (!rangeValid) {
            res.writeHead(416, {
              ...baseHeaders,
              "content-range": `bytes */${total}`,
              "content-length": "0"
            });
            res.end();
            return;
          }
          statusCode = 206;
        }
        const contentLength = total === 0 ? 0 : (end - start + 1);
        const responseHeaders = statusCode === 206
          ? { ...baseHeaders, "content-range": `bytes ${start}-${end}/${total}`, "content-length": String(contentLength) }
          : { ...baseHeaders, "content-length": String(total) };
        res.writeHead(statusCode, responseHeaders);
        if (method === "HEAD" || total === 0) {
          res.end();
          return;
        }
        if (streamInfo.filePath) {
          const stream = fsSync.createReadStream(streamInfo.filePath, { start, end });
          res.on("close", () => stream.destroy());
          stream.on("error", () => {
            if (!res.headersSent) {
              sendJson(res, 500, { error: "media_read_failed" });
            } else {
              res.destroy();
            }
          });
          stream.pipe(res);
          return;
        }
        res.end(statusCode === 206 ? streamInfo.buffer.subarray(start, end + 1) : streamInfo.buffer);
        return;
      }
      if (pathname.startsWith("/coding/api/")) {
        res.setHeader("Cache-Control", "no-store");
        if (pathname.startsWith("/coding/api/browser/")) {
          const upstream = getBrowserUpstream();
          if (upstream) {
            try {
              const targetUrl = `${upstream.origin}${req.url}`;
              const headers = {};
              if (req.headers["content-type"]) headers["content-type"] = req.headers["content-type"];
              if (req.headers.accept) headers.accept = req.headers.accept;
              if (upstream.token) headers.authorization = `Bearer ${upstream.token}`;
              let bodyBuf = undefined;
              if (method !== "GET" && method !== "HEAD") {
                const chunks = [];
                let total = 0;
                for await (const chunk of req) {
                  total += chunk.length;
                  if (total > 256 * 1024) {
                    return sendJson(res, 413, { error: "Request body too large." });
                  }
                  chunks.push(chunk);
                }
                bodyBuf = chunks.length ? Buffer.concat(chunks) : undefined;
              }
              const upstreamRes = await fetch(targetUrl, {
                method,
                headers,
                body: bodyBuf,
                redirect: "manual"
              });
              const outBuf = Buffer.from(await upstreamRes.arrayBuffer());
              const outHeaders = { "cache-control": "no-store" };
              const ct = upstreamRes.headers.get("content-type");
              if (ct) outHeaders["content-type"] = ct;
              res.writeHead(upstreamRes.status, outHeaders);
              res.end(outBuf);
              return;
            } catch (err) {
              return sendJson(res, 502, { error: "upstream_browser_unreachable", detail: String(err?.message ?? "fetch failed").slice(0, 120) });
            }
          }
        }
        const codingActor = resolveRequestActor();
        const codingPrincipalSpec = (mobileNodeRoute && nodeScopedAuth && requestNodeId)
          ? { via: "phone", nodeId: requestNodeId }
          : ((ownerProxyRoute && requestNodeId)
              ? { via: "owner", nodeId: requestNodeId }
              : { via: "owner", nodeId: null });
        const result = await codingRoute(method, pathname, url, () => readJsonLimited(req, 256 * 1024), {
          actor: codingActor.by,
          principal: codingPrincipalSpec,
          headers: req.headers
        });
        if (result && result.rawBody !== undefined) {
          res.writeHead(result.status ?? 200, result.headers ?? { "cache-control": "no-store" });
          res.end(result.rawBody);
          return;
        }
        return sendJson(res, result.status, result.body);
      }
      if (pathname === "/api/plugins" || pathname.startsWith("/api/plugins/")) {
        res.setHeader("Cache-Control", "no-store");
        if (method === "POST") {
          if (requestNodeId || req.headers["x-openagi-agent-id"] || req.headers["x-openagi-session"]
              || req.headers["x-openagi-main-hop"] || url.searchParams.has("token")
              || (gatewayAuthToken && !gatewayCookieAuthenticated && !gatewayOwnerBearerAuthenticated)) {
            return sendJson(res, 403, { error: "Change plugins from the owner dashboard." });
          }
          if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
            return sendJson(res, 415, { error: "Use application/json." });
          }
        }
        const pluginActor = resolveRequestActor();
        try {
          const result = await pluginRoute(method, pathname, url, () => readJsonLimited(req, 1024).catch(() => null), {
            actor: pluginActor.by, actorVia: pluginActor.via
          });
          return sendJson(res, result.status, result.body);
        } catch (error) {
          logOperationalEvent("dashboard-plugin-error", { component: "http", reason: error?.code ?? error?.name ?? "error" }, "warn");
          return sendJson(res, 503, { error: "Dashboard plugins are temporarily unavailable." });
        }
      }
      if (pathname === "/fleet/api/accountability") {
        res.setHeader("Cache-Control", "no-store");
        if (method !== "GET") return sendJson(res, 405, { error: "Use GET." });
        return sendJson(res, 200, readAccountabilityReport(dataDir));
      }
      const threadLiveMatch = method === "GET"
        ? /^\/fleet\/api\/threads\/([^/]+)\/live$/.exec(pathname)
        : null;
      if (threadLiveMatch) {
        let threadKey = "";
        try {
          threadKey = decodeURIComponent(threadLiveMatch[1]).trim();
        } catch {
          return sendJson(res, 400, { error: "Invalid thread key." });
        }
        const validThreadRe = new RegExp(`^(?:${THREAD_KIND_PATTERN}):[A-Za-z0-9_.-]{1,120}$`);
        if (!validThreadRe.test(threadKey)) {
          return sendJson(res, 400, { error: "Pass a valid thread key from the fleet state." });
        }
        const supervisor = runtime.fleetSupervisor;
        if (!supervisor || (typeof supervisor.threadDetail !== "function" && typeof supervisor.threadConversation !== "function")) {
          return sendJson(res, 503, { error: "Thread live stream is not available." });
        }
        const rawAfterSeq = url.searchParams.get("afterSeq");
        const afterSeq = (rawAfterSeq !== null && rawAfterSeq !== "" && /^\d+$/.test(rawAfterSeq))
          ? Number(rawAfterSeq)
          : null;
        const rawLimit = url.searchParams.get("limit");
        const limit = (rawLimit !== null && rawLimit !== "" && /^\d+$/.test(rawLimit))
          ? Math.min(200, Math.max(1, Number(rawLimit)))
          : 40;

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no"
        });
        res.flushHeaders?.();

        let closed = false;
        const writeEvent = (eventName, payload) => {
          if (closed || res.writableEnded || res.destroyed) return;
          try {
            res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
          } catch {
            cleanup();
          }
        };

        // Resolve coding:<chatId> <-> paseo:<externalId> provenance aliases so
        // subscribers receive live coding-event frames under either key.
        const codingStore = runtime.codingStore ?? runtime.getCodingStore?.() ?? null;
        const matchChatIds = new Set();
        const matchExternalIds = new Set();
        const matchThreadKeys = new Set([threadKey]);
        if (threadKey.startsWith("coding:")) {
          const cid = threadKey.slice("coding:".length);
          matchChatIds.add(cid);
          const ext = codingStore?.getChat?.(cid)?.executionBinding?.externalRef;
          if (ext) {
            matchExternalIds.add(String(ext));
            matchThreadKeys.add(`paseo:${ext}`);
          }
        } else if (threadKey.startsWith("paseo:")) {
          const ext = threadKey.slice("paseo:".length);
          matchExternalIds.add(ext);
          const cid = codingStore?.resolveProvenance?.("paseo", undefined, ext) ?? null;
          if (cid) {
            matchChatIds.add(String(cid));
            matchThreadKeys.add(`coding:${cid}`);
          }
        }

        let lastSentSeq = afterSeq;
        const seenIds = new Set();
        let lastStatus = null;
        let pollTimer = null;
        let heartbeatTimer = null;
        let pollInFlight = false;

        const recordSeen = (msg) => {
          if (!msg || typeof msg !== "object") return false;
          if (Number.isInteger(msg.seq)) {
            if (lastSentSeq !== null && msg.seq <= lastSentSeq) return false;
            lastSentSeq = msg.seq;
          }
          if (msg.id) {
            if (seenIds.has(msg.id)) return false;
            seenIds.add(msg.id);
            if (seenIds.size > 600) {
              const first = seenIds.values().next().value;
              if (first !== undefined) seenIds.delete(first);
            }
          }
          return true;
        };

        const matchesCodingEvent = (data) => {
          if (!data || typeof data !== "object") return false;
          if (data.threadKey && matchThreadKeys.has(String(data.threadKey))) return true;
          if (data.chatId && matchChatIds.has(String(data.chatId))) return true;
          if (data.externalId && matchExternalIds.has(String(data.externalId))) return true;
          return false;
        };

        const onCodingEvent = (data) => {
          if (!matchesCodingEvent(data)) return;
          const ts = data.ts ?? new Date().toISOString();
          if (data.type === "delta" || data.op === "delta") {
            const text = typeof data.text === "string"
              ? data.text
              : (typeof data.delta === "string" ? data.delta : (typeof data.delta?.text === "string" ? data.delta.text : ""));
            if (text) writeEvent("delta", { threadKey, text, ts });
            return;
          }
          if (data.type === "thinking") {
            const text = typeof data.text === "string" ? data.text : "";
            if (text.trim()) writeEvent("thinking", { threadKey, text, ts });
            return;
          }
          if (data.type === "tool_step") {
            writeEvent("tool_step", {
              threadKey,
              toolName: data.toolName ?? "tool",
              target: data.target ?? "",
              status: data.status ?? "running",
              callId: data.callId ?? null,
              ts
            });
            return;
          }
          if (data.type === "message" && data.event && typeof data.event === "object") {
            const ev = data.event;
            const msg = {
              id: Number.isInteger(ev.seq) ? `seq:${ev.seq}` : String(ev.eventId ?? ev.id ?? `evt:${Date.now()}`),
              ...(Number.isInteger(ev.seq) ? { seq: ev.seq } : {}),
              role: ev.role === "user" ? "user" : "assistant",
              text: String(ev.text ?? ""),
              at: ev.ts ?? ev.at ?? ts
            };
            if (msg.text && recordSeen(msg)) {
              writeEvent("message", { threadKey, message: msg });
            }
            return;
          }
          if (data.op === "turn_settled" || data.type === "state") {
            const status = data.status ?? (data.op === "turn_settled" ? "idle" : null);
            if (status) {
              lastStatus = status;
              writeEvent("state", { threadKey, status, activeTurn: data.activeTurn ?? null, ts });
            }
          }
        };

        let paseoLiveUnsub = null;
        let remoteLiveStop = false;
        let remoteFallbackActive = false;
        const cleanup = () => {
          if (closed) return;
          closed = true;
          remoteLiveStop = true;
          try { paseoLiveUnsub?.(); } catch { /* ignore */ }
          paseoLiveUnsub = null;
          (runtime.events ?? events).off("coding-event", onCodingEvent);
          if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
          if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
        };
        req.on("close", cleanup);
        res.on("close", cleanup);

        // Emit initial snapshot (filtered by afterSeq when reconnecting).
        try {
          const detail = typeof supervisor.threadDetail === "function"
            ? await supervisor.threadDetail(threadKey, { limit })
            : null;
          const conv = detail?.conversation?.messages
            ? detail.conversation
            : (typeof supervisor.threadConversation === "function"
                ? await supervisor.threadConversation(threadKey, { limit, timeoutMs: 8_000 })
                : null);
          const allMsgs = Array.isArray(conv?.messages) ? conv.messages : [];
          const msgs = afterSeq !== null
            ? allMsgs.filter((m) => !Number.isInteger(m?.seq) || m.seq > afterSeq)
            : allMsgs;
          for (const m of allMsgs) {
            if (Number.isInteger(m?.seq) && (lastSentSeq === null || m.seq > lastSentSeq)) {
              lastSentSeq = m.seq;
            }
            if (m?.id) seenIds.add(m.id);
          }
          lastStatus = detail?.status ?? detail?.state ?? null;
          writeEvent("snapshot", {
            threadKey,
            status: lastStatus,
            activeTurn: detail?.activeTurn ?? null,
            messages: msgs,
            hasOlder: Boolean(conv?.hasOlder),
            oldestMessageId: conv?.oldestMessageId ?? null,
            ts: new Date().toISOString()
          });
        } catch {
          writeEvent("snapshot", {
            threadKey,
            status: null,
            messages: [],
            hasOlder: false,
            oldestMessageId: null,
            ts: new Date().toISOString()
          });
        }

        if (closed) return;
        (runtime.events ?? events).on("coding-event", onCodingEvent);

        const isPaseoThread = Boolean(parsePaseoThreadKey(threadKey));
        if (isPaseoThread && !supervisor.isRemote && supervisor.config?.paseo?.enabled) {
          const liveHub = options.paseoLiveHub ?? defaultPaseoLiveHub;
          const sub = liveHub.subscribe(
            threadKey,
            { config: supervisor.config, factory: options.paseoLiveFactory ?? null },
            (evName, data) => {
              if (closed) return;
              if (evName === "state" && data?.status) lastStatus = data.status;
              if (evName === "message" && data?.message && !recordSeen(data.message)) return;
              writeEvent(evName, { threadKey, ...data });
            }
          );
          paseoLiveUnsub = sub.unsubscribe;
        } else if (isPaseoThread && supervisor.isRemote && typeof supervisor.pollThreadLiveEvents === "function") {
          void (async () => {
            let remoteCursor = 0;
            while (!closed && !remoteLiveStop) {
              try {
                const res = await supervisor.pollThreadLiveEvents(threadKey, { after: remoteCursor, waitMs: 12_000 });
                if (closed || remoteLiveStop) break;
                if (res?.unsupported === true) {
                  remoteFallbackActive = true;
                  break;
                }
                if (Number.isInteger(res?.cursor) && res.cursor > remoteCursor) {
                  remoteCursor = res.cursor;
                }
                const evs = Array.isArray(res?.events) ? res.events : [];
                for (const ev of evs) {
                  if (!ev?.event) continue;
                  const payload = ev.data ?? {};
                  if (ev.event === "state" && payload.status) lastStatus = payload.status;
                  if (ev.event === "message" && payload.message && !recordSeen(payload.message)) continue;
                  writeEvent(ev.event, { threadKey, ...payload });
                }
                if (evs.length === 0) {
                  await new Promise((r) => setTimeout(r, 100));
                }
              } catch {
                if (closed || remoteLiveStop) break;
                remoteFallbackActive = true;
                await new Promise((r) => setTimeout(r, 1_500));
              }
            }
          })();
        }

        // Event-driven updates + low-frequency fallback poll for remote/non-coding
        // threads instead of hitting getState()/Paseo WS every 2.5s unconditionally.
        let lastLiveRefreshAt = Date.now();
        const runThreadPoll = async () => {
          if (closed || pollInFlight) return;
          if (matchChatIds.size > 0 && !supervisor.isRemote) return;
          if (isPaseoThread && supervisor.isRemote && !remoteFallbackActive) return;
          if (paseoLiveUnsub) return;
          pollInFlight = true;
          try {
            const detail = typeof supervisor.threadDetail === "function"
              ? await supervisor.threadDetail(threadKey, { limit })
              : null;
            const conv = detail?.conversation?.messages
              ? detail.conversation
              : (typeof supervisor.threadConversation === "function"
                  ? await supervisor.threadConversation(threadKey, { limit, timeoutMs: 6_000 })
                  : null);
            lastLiveRefreshAt = Date.now();
            const nextStatus = detail?.status ?? detail?.state ?? null;
            if (nextStatus && nextStatus !== lastStatus) {
              lastStatus = nextStatus;
              writeEvent("state", { threadKey, status: nextStatus, activeTurn: detail?.activeTurn ?? null, ts: new Date().toISOString() });
            }
            for (const m of Array.isArray(conv?.messages) ? conv.messages : []) {
              if (recordSeen(m)) {
                writeEvent("message", { threadKey, message: m });
              }
            }
          } catch {
            // Transient poll failure: keep stream open and retry next tick.
          } finally {
            pollInFlight = false;
          }
        };
        const onFleetLiveEvent = () => {
          if (closed || (matchChatIds.size > 0 && !supervisor.isRemote)) return;
          if (Date.now() - lastLiveRefreshAt < 2_500) return;
          void runThreadPoll();
        };
        (runtime.events ?? events).on("fleet", onFleetLiveEvent);
        req.once("close", () => {
          try { (runtime.events ?? events).off?.("fleet", onFleetLiveEvent); } catch { /* ignore */ }
        });
        if (matchChatIds.size === 0 || typeof supervisor.threadConversation === "function") {
          pollTimer = setInterval(() => {
            if (closed || Date.now() - lastLiveRefreshAt < 14_000) return;
            void runThreadPoll();
          }, 15_000);
          pollTimer.unref?.();
        }

        heartbeatTimer = setInterval(() => {
          writeEvent("heartbeat", { threadKey, ts: new Date().toISOString() });
        }, 15_000);
        heartbeatTimer.unref?.();
        return;
      }
      if (pathname.startsWith("/fleet/api/")) {
        res.setHeader("Cache-Control", "no-store");
        const acceptsImages = method === "POST" && (
          pathname === "/fleet/api/send"
          || pathname === "/fleet/api/handoff-files"
          || pathname === "/fleet/api/sessions/start"
          || pathname === "/fleet/api/dispatch"
          || /^\/fleet\/api\/cards\/[^/]+\/act$/.test(pathname)
        );
        const bodyLimit = acceptsImages ? MAX_IMAGE_MESSAGE_BODY : 32 * 1024;
        const fleetActor = resolveRequestActor();
        const result = await fleetRoute(method, pathname, url, () => readJsonLimited(req, bodyLimit), {
          actor: fleetActor.by,
          actorVia: fleetActor.via
        });
        return sendJson(res, result.status, result.body);
      }
      if (pathname.startsWith("/integrations/vocaleo/")) {
        res.setHeader("Cache-Control", "no-store");
        const result = await vocaleoRoute(method, pathname, () => readJsonLimited(req, 4 * 1024));
        return sendJson(res, result.status, result.body);
      }
      if (pathname.startsWith("/integrations/workbench/")) {
        res.setHeader("Cache-Control", "no-store");
        let parsedBody = null;
        const readBodyOnce = async () => {
          if (parsedBody === null) parsedBody = await readJsonLimited(req, 16 * 1024);
          return parsedBody;
        };
        const result = await workbenchRoute(method, pathname, readBodyOnce);
        if (!result) return sendJson(res, 404, { error: "Unknown Workbench route." });
        let body = result.body;
        // When a paired desktop worker (e.g. spencer-mac) receives fresh Workbench
        // desktop auth from its local Workbench plugin, best-effort forward it to
        // the paired main hub using the desktop owner-proxy grant so the main
        // OpenAGI hub stays authenticated to Workbench too.
        if (
          method === "POST"
          && (pathname === "/integrations/workbench/auth" || pathname === "/integrations/workbench/disconnect")
          && result.status === 200
          && !mobileProfile
          && !req.headers["x-openagi-main-hop"]
        ) {
          const pairing = readNodeConfig(dataDir);
          if (pairing?.remote && pairing.nodeEnrollmentConfirmed === true && pairing.ownerProxyToken && localIdentity?.nodeId) {
            try {
              const origin = pinnedRemoteOrigin(pairing.remote, { allowInsecureRemote: allowInsecureNodeRelay });
              const fwd = await fetch(`${origin}${pathname}`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  authorization: `Bearer ${pairing.ownerProxyToken}`,
                  "x-openagi-node-id": localIdentity.nodeId,
                  "x-openagi-main-hop": "1"
                },
                body: JSON.stringify(parsedBody ?? {}),
                signal: AbortSignal.timeout(8000)
              });
              body = { ...body, forwardedToMain: { ok: fwd.ok, status: fwd.status } };
            } catch (err) {
              body = { ...body, forwardedToMain: { ok: false, error: err?.message || "forward failed" } };
            }
          }
        }
        return sendJson(res, result.status, body);
      }
      if (method === "GET" && pathname === "/outreach/feed") {
        const since = Number(url.searchParams.get("since") ?? 0);
        const items = runtime.outreach?.since(since) ?? [];
        return sendJson(res, 200, { items, cursor: runtime.outreach?.nextSeq ? runtime.outreach.nextSeq - 1 : since });
      }
      if (method === "GET" && pathname === "/outreach/digest") {
        const digest = runtime.outreach?.list().find((i) => i.type === "digest") ?? null;
        return sendJson(res, 200, { digest });
      }
      if (method === "GET" && pathname === "/outreach/config") {
        const c = runtime.outreachConfig;
        const fleet = runtime.fleetSupervisor;
        const now = new Date(proactiveNow());
        const timeZone = options.proactiveTimeZone ?? resolveQuietTimeZone(runtime, fleet?.config);
        const quietNow = isQuietHour(now, c?.quietHours, timeZone)
          || isQuietHour(now, fleet?.proactiveQuietHours ?? fleet?.config?.notify?.quietHours ?? fleet?.config?.limits?.quietHours, timeZone);
        return sendJson(res, 200, c
          ? { enabled: c.enabled, destination: c.destination, cadenceHours: c.cadenceHours, quietHours: c.quietHours, stalledDays: c.stalledDays, quietNow }
          : { enabled: false, quietNow });
      }
      if (method === "POST" && pathname.startsWith("/outreach/") && pathname.endsWith("/act")) {
        const id = decodeURIComponent(pathname.slice("/outreach/".length, -"/act".length));
        const item = runtime.outreach?.get(id);
        if (!item) return sendJson(res, 404, { error: "unknown outreach item" });
        if (item.status === "acted" || item.status === "dismissed") {
          return sendJson(res, 200, { item });
        }
        const body = await readJson(req).catch(() => ({}));
        const action = String(body.action ?? "");
        const fleetDismissId = action === "dismiss" && item.sourceRef?.kind === "fleet" ? item.sourceRef.id : null;
        if (fleetDismissId) runtime.fleetSupervisor?.beginOutreachDecision?.(fleetDismissId);
        try {
          const applied = await applyOutreachAction(runtime, item, action, body.note, { actor: resolveRequestActor() });
          if (applied?.pendingAction) {
            queueApprovalContinuation(applied.pendingAction, applied.invokeResult);
          }
          hubProactiveGuard.noteOwnerActivity(proactiveNow());
          if (applied?.nonResolving) return sendJson(res, 200, { item: runtime.outreach.get(id), plan: applied.plan, nonResolving: true });
          const status = action === "dismiss" ? "dismissed" : "acted";
          const updated = runtime.outreach.resolve(id, { action, by: "user", note: body.note ?? null }, { status });
          return sendJson(res, 200, { item: updated });
        } catch (error) {
          if (error?.code === "OUTREACH_ACTION_CONFLICT") {
            return sendJson(res, 409, { item: runtime.outreach.get(id), error: error.message });
          }
          if (action === "dismiss" && item.sourceRef?.kind === "fleet") {
            // The selected computer did not confirm dismissal. Keep the
            // question actionable in outreach and the G2 approvals feed.
            return sendJson(res, 503, { item: runtime.outreach.get(id), error: error.message });
          }
          const updated = runtime.outreach.resolve(id, { action, by: "user" }, { status: "error", error: error.message });
          return sendJson(res, 400, { item: updated, error: error.message });
        } finally {
          if (fleetDismissId) runtime.fleetSupervisor?.finishOutreachDecision?.(fleetDismissId);
        }
      }
      if (method === "POST" && pathname.startsWith("/outreach/") && pathname.endsWith("/feedback")) {
        const id = decodeURIComponent(pathname.slice("/outreach/".length, -"/feedback".length));
        const item = runtime.outreach?.get(id);
        if (!item) return sendJson(res, 404, { error: "unknown outreach item" });
        if (item.status === "acted" || item.status === "dismissed") {
          return sendJson(res, 200, { item });
        }
        const body = await readJson(req).catch(() => ({}));
        const verdict = String(body.verdict ?? "");
        if (verdict !== "up" && verdict !== "down") {
          return sendJson(res, 400, { error: "verdict must be 'up' or 'down'" });
        }
        try {
          await applyOutreachFeedback(runtime, item, verdict, body.note ?? null);
          const updated = runtime.outreach.resolve(id, { action: verdict, by: "user", note: body.note ?? null }, { status: "acted" });
          return sendJson(res, 200, { item: updated });
        } catch (error) {
          const updated = runtime.outreach.resolve(id, { action: verdict, by: "user" }, { status: "error", error: error.message });
          return sendJson(res, 400, { item: updated, error: error.message });
        }
      }
      if (method === "POST" && pathname.startsWith("/outreach/") && pathname.endsWith("/reply")) {
        const id = decodeURIComponent(pathname.slice("/outreach/".length, -"/reply".length));
        const item = runtime.outreach?.get(id);
        if (!item) return sendJson(res, 404, { error: "unknown outreach item" });
        if (!channels) return sendJson(res, 503, { error: "agent-host-disabled" });
        const body = await readJson(req);
        if (item.outcomeId && runtime.outcomes?.resolve) {
          try {
            runtime.outcomes.resolve(item.outcomeId, inferToneScore(String(body.text ?? "")), "user-followup", "tone of outreach reply");
          } catch { /* best effort */ }
        }
        const forward = `Re: "${item.title}" (${item.type}, actions: ${item.actions.join("/")}).\nUser says: ${body.text ?? ""}\nInterpret intent and take the appropriate action.`;
        const turn = await channels.handleLocalMessage({ text: forward, from: `outreach:${id}` });
        return sendJson(res, 200, { reply: turn.reply ?? null });
      }
      if (method === "POST" && pathname.startsWith("/pending-actions/") && pathname.endsWith("/approve")) {
        const id = decodeURIComponent(pathname.slice("/pending-actions/".length, -"/approve".length));
        const executed = await executeApprovedAction(runtime, id, {
          decidedBy: "user",
          continuation: queueApprovalContinuation,
          actor: resolveRequestActor()
        });
        return sendJson(res, executed.status, executed.body);
      }
      if (method === "POST" && pathname.startsWith("/pending-actions/") && pathname.endsWith("/deny")) {
        const id = decodeURIComponent(pathname.slice("/pending-actions/".length, -"/deny".length));
        const action = runtime.pendingActions?.get(id);
        if (!action) return sendJson(res, 404, { error: "unknown pending action" });
        if (action.status !== "pending") return sendJson(res, 409, { error: `action already ${action.status}` });
        const body = await readJson(req).catch(() => ({}));
        const decided = runtime.pendingActions.decide(id, {
          decision: "deny",
          decidedBy: "user",
          error: body.reason ?? "denied by user"
        });
        if (decided?.status !== "denied") {
          return sendJson(res, 409, { error: `action already ${decided?.status ?? "claimed"}` });
        }
        return sendJson(res, 200, { id, status: "denied" });
      }
      if (method === "POST" && pathname === "/pending-actions/dismiss-all") {
        if (requestNodeId && !ownerProxyRoute && requestEnrollment?.platform !== MOBILE_PLATFORM) {
          return sendJson(res, 403, { error: "forbidden_node" });
        }
        const body = await readJson(req).catch(() => ({}));
        const modeFilter = typeof body?.mode === "string" && body.mode ? body.mode : null;
        const olderThanMs = Number.isFinite(Number(body?.olderThanMs)) && Number(body.olderThanMs) > 0
          ? Number(body.olderThanMs)
          : null;
        const nowMs = Date.now();
        const reason = typeof body?.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 200) : "dismissed all by user";
        const pending = runtime.pendingActions?.list({ status: "pending" }) ?? [];
        let dismissedCount = 0;
        for (const action of pending) {
          if (modeFilter && action.mode !== modeFilter) continue;
          if (olderThanMs !== null) {
            const ageMs = nowMs - Date.parse(action.raisedAt || action.createdAt || "");
            if (!Number.isFinite(ageMs) || ageMs < olderThanMs) continue;
          }
          const decided = runtime.pendingActions.decide(action.id, {
            decision: "deny",
            decidedBy: "user",
            error: reason
          });
          if (decided?.status === "denied") dismissedCount += 1;
        }
        return sendJson(res, 200, { ok: true, dismissedCount });
      }
      if (method === "GET" && pathname === "/computer-use/log") {
        if (!runtime.computerUseLog) return sendJson(res, 503, { error: "no computer-use log" });
        const { computerUseReadiness } = await import("./integrations/computer-use.js");
        const limit = Number(url.searchParams.get("limit") ?? 100);
        const sessions = runtime.computerUseLog.listSessions();
        const actions = runtime.computerUseLog.listActions({ limit });
        const readiness = await computerUseReadiness({
          toolsRegistered: runtime.tools?.has?.("start_computer_use_session") ?? false,
          runtime
        });
        return sendJson(res, 200, {
          enabled: readiness.enabled,
          readiness,
          stats: runtime.computerUseLog.stats(),
          sessions,
          actions
        });
      }
      if (method === "POST" && pathname === "/computer-use/toggle") {
        // Flip OPENAGI_COMPUTER_USE on or off without a daemon restart.
        // Persists to .openagi/.env, mutates process.env, then registers
        // or unregisters the tools dynamically against the live registry.
        // Off-flip ends any active session so the agent doesn't reference
        // a tool that no longer exists on its next turn.
        const body = await readJson(req).catch(() => ({}));
        const enable = Boolean(body.enable);
        const { saveEnv } = await import("./setup-wizard.js");
        const { registerComputerUseTools, unregisterComputerUseTools } = await import("./integrations/computer-use.js");
        // saveEnv writes only allowlisted keys; OPENAGI_COMPUTER_USE has
        // to be in WIZARD_FIELDS (added in this commit) for the write to
        // land in .env. Use the interface's captured dataDir rather than
        // resolving it again: explicit per-instance overrides are authoritative
        // and resolveDataDir() memoizes globally within the process.
        if (enable) {
          saveEnv({ dataDir, values: { OPENAGI_COMPUTER_USE: "1" } });
          process.env.OPENAGI_COMPUTER_USE = "1";
        } else {
          saveEnv({ dataDir, values: {}, clear: ["OPENAGI_COMPUTER_USE"] });
          // saveEnv's clear path also strips process.env, but be explicit:
          delete process.env.OPENAGI_COMPUTER_USE;
        }
        if (enable) {
          registerComputerUseTools(runtime.tools, runtime);
          ensureNodeControlWorker();
        } else {
          // Close any active session before removing tools.
          const active = runtime.computerUseLog?.listSessions?.({ status: "active" }) ?? [];
          for (const s of active) {
            if (runtime.abortComputerUseSession) await runtime.abortComputerUseSession(s, "disabled via toggle");
            else runtime.computerUseLog.endSession(s.id, { reason: "disabled via toggle", status: "aborted" });
          }
          await computerExecutor?.close?.();
          unregisterComputerUseTools(runtime.tools);
          if (activeNodeCapabilityProviders().size === 0) await stopNodeControlWorker();
        }
        return sendJson(res, 200, { enabled: enable, tools: enable ? "registered" : "unregistered" });
      }
      const voiceStatusPayload = () => {
        const cap = voiceDailyCapUsd();
        const openaiConfigured = Boolean(String(process.env.OPENAI_API_KEY ?? "").trim());
        const enabled = voiceEnabled();
        return {
          ok: true,
          enabled,
          model: voiceModel(),
          dailyCapUsd: Number.isFinite(cap) ? cap : null,
          openaiConfigured,
          activeSessions: voiceRelay?.active?.()?.length ?? 0,
          sharedAcrossNodes: true,
          warning: enabled && !openaiConfigured
            ? "Voice is enabled, but OPENAI_API_KEY is not configured on the hub yet."
            : null
        };
      };
      if (method === "GET" && pathname === "/voice/status") {
        return sendJson(res, 200, voiceStatusPayload());
      }
      if (method === "POST" && pathname === "/voice/toggle") {
        // Flip OPENAGI_VOICE on or off on the hub without a daemon restart.
        // Shared across every paired Mac, phone, and G2 device via routeMainData.
        const forwardedActor = String(req.headers["x-openagi-forwarded-actor"] ?? "").trim();
        if (req.headers["x-openagi-agent-id"] || req.headers["x-openagi-session"] || /^(?:agent|session):/i.test(forwardedActor)) {
          return sendJson(res, 403, { error: "owner_only", message: "Only the owner can change hub voice settings." });
        }
        const body = await readJsonLimited(req, 4 * 1024).catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.enable !== "boolean") {
          return sendJson(res, 400, { error: "invalid_body", message: "Expected { enable: boolean }." });
        }
        const enable = body.enable;
        const { saveEnv } = await import("./setup-wizard.js");
        if (enable) {
          saveEnv({ dataDir, values: { OPENAGI_VOICE: "1" } });
          process.env.OPENAGI_VOICE = "1";
        } else {
          saveEnv({ dataDir, values: {}, clear: ["OPENAGI_VOICE"] });
          delete process.env.OPENAGI_VOICE;
          voiceRelay?.disconnectAll?.("Voice was turned off on the hub.");
        }
        return sendJson(res, 200, voiceStatusPayload());
      }
      if (method === "POST" && pathname.startsWith("/computer-use/sessions/") && pathname.endsWith("/abort")) {
        const id = decodeURIComponent(pathname.slice("/computer-use/sessions/".length, -"/abort".length));
        const existing = runtime.computerUseLog?.getSession?.(id);
        if (!existing) return sendJson(res, 404, { error: "unknown session" });
        if (runtime.abortComputerUseSession) await runtime.abortComputerUseSession(existing, "aborted via dashboard");
        else runtime.computerUseLog?.endSession(id, { reason: "aborted via dashboard", status: "aborted" });
        const session = runtime.computerUseLog?.getSession?.(id);
        if (!session) return sendJson(res, 404, { error: "unknown session" });
        return sendJson(res, 200, { id, status: session.status });
      }
      if (method === "POST" && pathname === "/control/restart") {
        // Bounce the daemon so .env changes pick up. The Mac app's
        // DaemonController has a terminationHandler that respawns after a
        // short backoff; bare-metal `npm run serve` users will need to
        // re-launch manually. The endpoint returns 202 immediately, then
        // schedules the exit so the response can flush.
        sendJson(res, 202, { restarting: true });
        setTimeout(() => process.exit(0), 200);
        return;
      }
      if (method === "GET" && pathname === "/control/update") {
        const includeNodes = url.searchParams.get("all") === "1" || url.searchParams.get("all") === "true";
        return sendJson(res, 200, await runFleetUpdate({ action: "check", includeNodes }));
      }
      if (method === "POST" && pathname === "/control/update") {
        // Self-update: fast-forward the checkout, reinstall deps if needed,
        // then exit(0) so the supervisor (systemd Restart=always / launchd
        // KeepAlive / Mac DaemonController) respawns with the new code.
        // Pass ?all=1 or { includeNodes: true } to also fan out updates to
        // every online enrolled Linux worker node before restarting Main.
        const body = await readJsonLimited(req, 8 * 1024).catch(() => ({}));
        const includeNodes = url.searchParams.get("all") === "1"
          || url.searchParams.get("all") === "true"
          || body?.includeNodes === true
          || body?.all === true;
        const result = await runFleetUpdate({ action: "apply", includeNodes });
        const willRestart = result.updated && !result.restartRequired;
        sendJson(res, willRestart ? 202 : 200, result);
        if (result.updated) {
          runtime.events?.emit?.("self-update", { at: new Date().toISOString(), from: result.from, to: result.to, restartRequired: Boolean(result.restartRequired) });
          if (willRestart) setTimeout(() => process.exit(0), 300); // respawn with new code
        }
        return;
      }
      if (method === "GET" && pathname === "/integrations/status") {
        // Unified integrations view. Every source/channel/MCP catalog
        // entry shows up here, with whichever paths apply (API key vs.
        // MCP) so the user has ONE place to configure everything.
        const { MCP_CATALOG, CATEGORIES } = await import("./mcp-catalog.js");
        const registeredMcps = runtime.mcp?.listServers?.() ?? [];
        const mcpStatus = (id) => {
          const wanted = String(id).toLowerCase();
          const compact = wanted.replace(/-/g, "");
          const server = registeredMcps.find((candidate) => {
            const name = String(candidate.name ?? "").toLowerCase();
            return name === wanted || name === compact;
          });
          const registered = Boolean(server);
          const authenticated = server?.auth === "oauth"
            ? Boolean(runtime.mcp.hasOAuthToken?.(server.name))
            : registered;
          return {
            registered,
            connected: Boolean(server?.connected),
            authenticated,
            configured: Boolean(server?.connected),
            mcpName: server?.name ?? null
          };
        };
        const integrations = [
          { id: "google", name: "Gmail & Google Calendar", description: "Read mail and events; authorize drafts, sends and invitations.", paths: [{ kind: "connection", label: "Google OAuth", configured: Boolean(runtime.google?.status().configured), detail: "Connect your account and manage its consent in Connections." }] },
          { id: "sendblue", name: "Partner messaging", description: "Dedicated agent iMessage/SMS number with separate partner and group memory.", paths: [{ kind: "connection", label: "Sendblue", configured: Boolean(channels?.sendblue?.status().configured), detail: "Configure the number, webhook and approved contacts in Connections." }] },
          ...["linq", "twilio", "telnyx", "surge"].map(id => ({ id, name: `${id[0].toUpperCase()}${id.slice(1)} partner messaging`, description: "Dedicated agent number with isolated partner conversations.", paths: [{ kind: "connection", label: id, configured: Boolean(channels?.[id]?.status().configured), detail: "Configure credentials, signed webhook and approved contacts in Connections." }] })),
          { id: "pebble-index", name: "Pebble Index", description: "Signed voice capture with dynamic auto-routing to memory, notes, tasks, and agents.", paths: [{ kind: "connection", label: "Index 01 webhook", configured: Boolean(process.env.PEBBLE_WEBHOOK_SECRET || runtime.pebblePeri?.status?.("")?.configured), detail: "Configure the signed transcription webhook in Connections." }] },
          {
            id: "linear",
            name: "Linear",
            description: "Sync your assigned issues as tasks; let the agent search/create issues from chat.",
            paths: [
              {
                kind: "api",
                label: "Direct API (auto-poll)",
                configured: Boolean(runtime.linearTaskSource?.isConfigured?.()),
                envKeys: ["LINEAR_API_KEY"],
                lastSyncedAt: runtime.linearTaskSource?.lastSyncedAt ?? null,
                lastSync: runtime.linearTaskSource?.lastSyncResult ?? null,
                feeds: "tasks",
                detail: "Polls every 5 min. Assigned issues become tasks. Lin priority maps to bucket+priority."
              },
              {
                kind: "mcp",
                label: "MCP (on-demand)",
                catalogId: "linear",
                ...mcpStatus("linear")
              }
            ]
          },
          {
            id: "buildbetter",
            name: "BuildBetter",
            description: "Pull call action items / commitments / follow-ups as tasks. On-demand call search via MCP.",
            paths: [
              {
                kind: "api",
                label: "Direct API (auto-poll)",
                configured: Boolean(runtime.buildBetterTaskSource?.isConfigured?.()),
                envKeys: ["BUILDBETTER_API_KEY", "BUILDBETTER_USER_EMAIL", "BUILDBETTER_USER_NAME"],
                lastSyncedAt: runtime.buildBetterTaskSource?.lastSyncedAt ?? null,
                lastSync: runtime.buildBetterTaskSource?.lastSyncResult ?? null,
                feeds: "tasks",
                detail: "Polls every 15 min. action_item / commitment / follow_up extractions become tasks."
              },
              {
                kind: "mcp",
                label: "MCP (on-demand)",
                catalogId: "buildbetter",
                ...mcpStatus("buildbetter")
              }
            ]
          },
          {
            id: "rize",
            name: "Rize.io",
            description: "Time-tracking. Lets the agent answer 'what did I work on today?' and surface productivity patterns.",
            paths: [
              {
                kind: "api",
                label: "Direct API (agent tools)",
                configured: Boolean(process.env.RIZE_API_KEY),
                envKeys: ["RIZE_API_KEY"],
                feeds: "agent-tools",
                detail: "Adds rize_today_summary / rize_query / rize_recent_sessions agent tools."
              },
              {
                kind: "mcp",
                label: "MCP (on-demand)",
                catalogId: "rize",
                ...mcpStatus("rize")
              }
            ]
          },
          {
            id: "remarkable",
            name: "reMarkable",
            description: "Pull notes + handwritten content from your reMarkable tablet, plus parse task checkboxes.",
            paths: [
              {
                kind: "folder",
                label: "Inbox folder (Dropbox sync)",
                configured: true,
                feeds: "tasks",
                detail: "Drop .md/.txt files into ~/Library/Application Support/OpenAGI/inbox/ — sweeps every 30s for - [ ] checkboxes + TODO: lines. reMarkable → Dropbox sync → this folder is the canonical path. Also works for Obsidian/Bear."
              },
              {
                kind: "mcp",
                label: "reMarkable MCP",
                catalogId: "remarkable",
                ...mcpStatus("remarkable")
              }
            ]
          },
          {
            id: "imessage",
            name: "iMessage",
            description: "Read-only local Messages access for task inbox, paired-node conversations, and explicitly enabled history search. macOS only · requires Full Disk Access · opt-in.",
            paths: [
              (() => {
                const s = runtime.imessagePoller?.status?.() ?? null;
                return {
                  kind: "api",
                  label: "Local SQLite poll",
                  configured: Boolean(s?.enabled && s?.readable && s?.selfHandle),
                  envKeys: ["IMESSAGE_ENABLED", "IMESSAGE_SELF_HANDLE", "IMESSAGE_INTERVAL_MS", "IMESSAGE_MODE"],
                  lastSyncedAt: s?.lastSyncedAt ?? null,
                  feeds: "tasks",
                  detail: !s
                    ? "Module not initialized."
                    : !s.enabled
                      ? "Disabled. Set IMESSAGE_ENABLED=1 + IMESSAGE_SELF_HANDLE in .env to turn on."
                      : !s.readable && s.dbExists
                        ? "⚠ Cannot read chat.db — grant Full Disk Access in System Settings → Privacy & Security → Full Disk Access, then restart the daemon."
                        : !s.selfHandle
                          ? "Set IMESSAGE_SELF_HANDLE to the iCloud email or phone you text yourself from."
                          : `Reading from ${s.selfHandle}. Last imported ROWID: ${s.lastImportedRowid ?? 0}.`
                };
              })(),
              (() => {
                const s = imessageBridgeRuntime?.status?.() ?? {
                  enabled: false, running: false, detailCode: "disabled", lastSuccessAt: null
                };
                return {
                  kind: "channel",
                  label: "Paired-node conversation bridge",
                  configured: Boolean(s.enabled && s.running && s.detailCode === "ready"),
                  envKeys: ["OPENAGI_IMESSAGE_BRIDGE", "IMESSAGE_RESPOND", "IMESSAGE_TRIGGER", "IMESSAGE_ALLOW", "IMESSAGE_ALLOW_CHAT", "IMESSAGE_CAPTURE"],
                  lastSyncedAt: s.lastSuccessAt ?? null,
                  feeds: "messages",
                  detail: !s.enabled
                    ? "Disabled. Set OPENAGI_IMESSAGE_BRIDGE=1; the safe default requires a self-handle/allowlist plus the ‘openagi’ trigger and captures no ambient messages."
                    : s.detailCode === "full-disk-access-required"
                      ? "Full Disk Access is required for the signed OpenAGI app; restart OpenAGI after granting it."
                      : s.detailCode === "ready" && s.lastDecisionCode === "trigger-mismatch"
                        ? "Running, but the most recent eligible message did not contain the configured trigger word."
                      : s.detailCode === "ready" && s.lastDecisionCode === "not-allowed"
                        ? "Running, but the most recent message was not in the configured sender or chat allowlist."
                      : s.detailCode === "ready" && s.lastDecisionCode === "responses-disabled"
                        ? "Running in capture-only mode; automatic replies are disabled."
                      : s.detailCode === "ready" && s.lastDecisionCode === "reply-error"
                        ? "Running, but the most recent attempted reply failed. Check main/provider health and Messages Automation permission."
                      : s.detailCode === "ready"
                        ? "Running under the signed OpenAGI daemon identity with scoped node authentication."
                        : `Bridge ${s.running ? "is running" : "is stopped"}; status: ${s.detailCode}.`
                };
              })(),
              (() => {
                const enabled = isImessageSearchEnabled(getServiceEnv());
                const capability = localCapabilityCache.find((item) => item.id === "imessage-search");
                return {
                  kind: "node-capability",
                  label: "Paired-node history search",
                  configured: Boolean(enabled && capability?.ready),
                  envKeys: ["OPENAGI_IMESSAGE_SEARCH"],
                  feeds: "agent-tools",
                  detail: !enabled
                    ? "Disabled. Enable explicitly to let the main ask this node for bounded read-only message searches."
                    : capability?.ready
                      ? "Ready and advertised through the authenticated outbound node relay."
                      : `Enabled but not ready${capability?.detail ? `: ${capability.detail}` : "."}`
                };
              })()
            ]
          },
          {
            id: "telegram",
            name: "Telegram",
            kind: "channel",
            description: "Bot conversations. Webhook or long-polling.",
            paths: [
              {
                kind: "api",
                label: "Bot token",
                configured: Boolean(process.env.TELEGRAM_BOT_TOKEN),
                envKeys: ["TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET", "TELEGRAM_POLLING"]
              }
            ]
          },
        ];
        // Featured integrations (BuildBetter, Linear, Rize, …) are ALSO listed
        // in the browse catalog below — intentionally a duplicate, flagged so
        // the UI can say "this is the MCP version of an integration you also
        // have a non-MCP (API) path for above".
        const featuredIds = new Set(integrations.map((i) => i.id));
        const catalog = MCP_CATALOG
          .map((entry) => ({
            id: entry.id,
            name: entry.name,
            description: entry.description,
            category: entry.category,
            authType: entry.authType,
            defaultSelected: Boolean(entry.defaultSelected),
            status: entry.status,
            apiKeyEnvVar: entry.apiKeyEnvVar ?? null,
            apiKeyHelp: entry.apiKeyHelp ?? null,
            apiKeyConfigured: entry.apiKeyEnvVar ? Boolean(process.env[entry.apiKeyEnvVar]) : true,
            connectable: entry.status === "available" && Boolean(entry.register),
            ...mcpStatus(entry.id),
            featured: featuredIds.has(entry.id)
          }));
        return sendJson(res, 200, { integrations, catalog, categories: CATEGORIES });
      }
      if (method === "GET" && pathname === "/tasks") {
        if (!runtime.tasks?.list) return sendJson(res, 503, { error: "no task store" });
        const queue = url.searchParams.get("queue") || undefined;
        const bucket = url.searchParams.get("bucket") || undefined;
        const status = url.searchParams.get("status") || undefined;
        const limit = url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : undefined;
        const rawTasks = runtime.tasks.list({ queue, bucket, status, limit });
        const userTasks = rawTasks.filter((t) => t.queue === "user");
        const triagedMap = new Map(
          (await classifyUserTasks(userTasks)).map((t) => [t.id, { triageCategory: t.triageCategory, triageReason: t.triageReason }])
        );
        const tasks = rawTasks.map((t) => triagedMap.has(t.id) ? { ...t, ...triagedMap.get(t.id) } : t);
        return sendJson(res, 200, {
          tasks,
          stats: runtime.tasks.stats()
        });
      }
      if (method === "POST" && pathname === "/tasks") {
        if (!runtime.tasks?.add) return sendJson(res, 503, { error: "no task store" });
        const body = await readJson(req);
        try {
          const task = runtime.tasks.add(body, { source: body.source ?? "manual", queue: body.queue ?? "user" });
          return sendJson(res, 200, task);
        } catch (error) { return sendJson(res, 400, { error: error.message }); }
      }
      // Literal sub-resources of /tasks must be matched before the `:id`
      // pattern below, or the pattern claims them first and answers "unknown
      // task" for a route that exists. /tasks/clarifications was reachable
      // from the allowlist and from the CLI, and 404d for every caller —
      // the mobile Inbox surfaced it as "this item is gone".
      if (method === "GET" && pathname === "/tasks/clarifications") {
        if (!runtime.clarifications?.list) return sendJson(res, 503, { error: "no clarification store" });
        const status = url.searchParams.get("status");
        return sendJson(res, 200, runtime.clarifications.list({ status: status === "null" ? null : (status ?? "pending") }));
      }
      if (method === "GET" && pathname === "/tasks/agent-cleanup") {
        if (!runtime.tasks?.staleAgentTasks) return sendJson(res, 503, { error: "no task store" });
        const maxAgeDays = Math.max(1, Math.min(365, Number(url.searchParams.get("maxAgeDays")) || 7));
        const tasks = runtime.tasks.staleAgentTasks({ maxAgeDays });
        return sendJson(res, 200, { count: tasks.length, maxAgeDays, tasks });
      }
      if (method === "POST" && pathname === "/tasks/agent-cleanup") {
        if (!runtime.tasks?.clearAgentTasks) return sendJson(res, 503, { error: "no task store" });
        const body = await readJson(req);
        if (body?.confirmed !== true) {
          return sendJson(res, 403, { error: "An explicit owner confirmation is required." });
        }
        const ids = Array.isArray(body?.ids) ? body.ids : [];
        const result = runtime.tasks.clearAgentTasks(ids, { reason: body?.reason ?? "owner_cleanup_review" });
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (method === "GET" && pathname.match(/^\/tasks\/[^/]+$/)) {
        if (!runtime.tasks?.get) return sendJson(res, 503, { error: "no task store" });
        const id = decodeURIComponent(pathname.split("/")[2]);
        const task = runtime.tasks.get(id);
        return task ? sendJson(res, 200, task) : sendJson(res, 404, { error: "unknown task" });
      }
      if (method === "PATCH" && pathname.match(/^\/tasks\/[^/]+$/)) {
        if (!runtime.tasks?.update) return sendJson(res, 503, { error: "no task store" });
        const id = decodeURIComponent(pathname.split("/")[2]);
        const body = await readJson(req);
        const task = runtime.tasks.update(id, body);
        return task ? sendJson(res, 200, task) : sendJson(res, 404, { error: "unknown task" });
      }
      if (method === "POST" && pathname.match(/^\/tasks\/[^/]+\/complete$/)) {
        const id = decodeURIComponent(pathname.split("/")[2]);
        const body = await readJson(req).catch(() => ({}));
        const summaryArg = body.resultSummary !== undefined ? body.resultSummary : body.summary;
        const task = runtime.tasks.complete(
          id,
          body.completedVia ?? "manual",
          summaryArg !== undefined ? { resultSummary: summaryArg } : {}
        );
        return task ? sendJson(res, 200, task) : sendJson(res, 404, { error: "unknown task" });
      }
      if (method === "DELETE" && pathname.match(/^\/tasks\/[^/]+$/)) {
        const id = decodeURIComponent(pathname.split("/")[2]);
        const ok = runtime.tasks.remove(id);
        return sendJson(res, ok ? 200 : 404, { ok, id });
      }
      // The undo for "stop asking" (POST /drafts/:id/stop-asking). Retiring a
      // task is allowed to be one tap precisely BECAUSE this exists: nothing was
      // deleted, so putting it back is a status change plus a note.
      //
      // It returns to "pending", not to sourceMeta.retired.fromStatus, and that
      // is deliberate. "Un-retire" means "you may work this again", and pending
      // is the only status the agent queue serves (agentPickNext filters on it);
      // restoring an in_progress task to in_progress would produce a task that
      // is un-retired and still invisible to the queue — the wedged state
      // task-store's whole lease design exists to prevent. The status it was
      // stopped from is preserved in the history entry, so nothing is lost.
      if (method === "POST" && pathname.match(/^\/tasks\/[^/]+\/unretire$/)) {
        if (!runtime.tasks?.get || !runtime.tasks?.update) return sendJson(res, 503, { error: "no task store" });
        const id = decodeURIComponent(pathname.split("/")[2]);
        const task = runtime.tasks.get(id);
        if (!task) return sendJson(res, 404, { error: "unknown task" });
        const retired = task.sourceMeta?.retired ?? null;
        if (!retired) return sendJson(res, 409, { error: "task was not retired" });
        const meta = { ...(task.sourceMeta ?? {}) };
        // Move the record into history rather than dropping it: `retired` has
        // to mean "is retired right now" for this route and the UI to be able to
        // tell, and the audit trail has to survive the undo. Both, not either.
        const history = Array.isArray(meta.retiredHistory) ? [...meta.retiredHistory] : [];
        history.push({ ...retired, revertedAt: new Date().toISOString(), revertedBy: "user" });
        delete meta.retired;
        meta.retiredHistory = history;
        const next = runtime.tasks.update(id, { status: "pending", sourceMeta: meta });
        return next ? sendJson(res, 200, next) : sendJson(res, 404, { error: "unknown task" });
      }
      // Clarification queue — the "ask me" loop. ids are looked up in an
      // in-memory Map (never a filesystem path), so the strict-id concern
      // from suggestion routes doesn't apply here.
      if (method === "GET" && pathname === "/tasks/reconciliation/calibration") {
        // Transparency: how the auto-complete threshold has self-tuned from
        // the user's clarification answers, per evidence-source combo.
        const { buildReconciliationCalibration } = await import("./reconciliation-calibration.js");
        const outcomes = runtime.outcomes?.recent?.(200, "clarification-answered") ?? [];
        return sendJson(res, 200, buildReconciliationCalibration(outcomes).summary);
      }
      if (method === "POST" && pathname.match(/^\/tasks\/clarifications\/[^/]+\/answer$/)) {
        if (!runtime.clarifications?.answer) return sendJson(res, 503, { error: "no clarification store" });
        const id = decodeURIComponent(pathname.split("/")[3]);
        const body = await readJson(req).catch(() => ({}));
        try {
          const result = runtime.clarifications.answer(id, body.answer);
          return result ? sendJson(res, 200, result) : sendJson(res, 404, { error: "unknown or already-resolved clarification" });
        } catch (error) { return sendJson(res, 400, { error: error.message }); }
      }
      // Drafts review queue — agent-produced artifacts awaiting approval.
      // ids are Map keys, never fs paths → no traversal surface.
      if (method === "GET" && pathname === "/drafts") {
        if (!runtime.drafts?.list) return sendJson(res, 503, { error: "no draft store" });
        const status = url.searchParams.get("status");
        return sendJson(res, 200, runtime.drafts.list({ status: status === "null" ? null : (status ?? "pending") }));
      }
      if (method === "PATCH" && pathname.match(/^\/drafts\/[^/]+$/)) {
        if (!runtime.drafts?.edit) return sendJson(res, 503, { error: "no draft store" });
        const id = decodeURIComponent(pathname.split("/")[2]);
        const body = await readJson(req).catch(() => null);
        if (!checkDraftBodyRevision(res, runtime.drafts.get?.(id), body)) return;
        const draft = runtime.drafts.edit(id, body);
        return draft ? sendJson(res, 200, draft) : sendJson(res, 404, { error: "unknown or already-resolved draft" });
      }
      if (method === "POST" && pathname.match(/^\/drafts\/[^/]+\/(approve|discard)$/)) {
        if (!runtime.drafts) return sendJson(res, 503, { error: "no draft store" });
        const parts = pathname.split("/");
        const id = decodeURIComponent(parts[2]);
        const action = parts[3];
        const body = await readJsonLimited(req, 4096).catch(() => null);
        if (!checkDraftBodyRevision(res, runtime.drafts.get?.(id), body)) return;
        const draft = action === "approve" ? runtime.drafts.approve(id) : runtime.drafts.discard(id);
        return draft ? sendJson(res, 200, draft) : sendJson(res, 404, { error: "unknown or already-resolved draft" });
      }
      // "Stop asking" — discard this draft AND retire the task that generates
      // it. The /discard route above is deliberately the OTHER choice: it
      // resolves the artifact and leaves the task alone, which task-store reads
      // as "not this one, try again" (OPEN_DRAFT_STATUSES in task-store.js), so
      // the next autopilot pulse drafts it again. That is a real and often
      // correct behaviour, and it is also why the user's discards kept coming
      // back — measured on their install: 69 of 97 pending drafts belonged to a
      // task that already had one, and task_7d758c61ed194ddb had produced four.
      // Rather than guess which one a discard meant, both are offered.
      //
      // Returns BOTH halves of what happened, because they can differ: the
      // draft is always resolvable, the retirement can be skipped (no task, an
      // already-completed task) or fail, and the client must not report "won't
      // ask again" unless a task was actually retired.
      if (method === "POST" && pathname.match(/^\/drafts\/[^/]+\/stop-asking$/)) {
        if (!runtime.drafts?.get || !runtime.drafts?.discard) return sendJson(res, 503, { error: "no draft store" });
        const id = decodeURIComponent(pathname.split("/")[2]);
        const body = await readJsonLimited(req, 4096).catch(() => null);
        // Read BEFORE discarding: discard() returns null for an already-resolved
        // draft, and the taskId on the stored record is the only way to know
        // what to retire in that case. A second client discarding the same row
        // must not cost the user their "stop asking".
        const existing = runtime.drafts.get(id);
        if (!existing) return sendJson(res, 404, { error: "unknown draft" });
        if (!checkDraftBodyRevision(res, existing, body)) return;
        const resolved = runtime.drafts.discard(id);
        const retirement = retireGeneratingTask(runtime, existing.taskId ?? null, { draftId: id });
        return sendJson(res, 200, {
          draft: resolved ?? existing,
          // Whether THIS call resolved the draft. false means it was already
          // resolved (approved/sent/discarded) before we got here.
          discarded: Boolean(resolved),
          ...retirement
        });
      }
      if (method === "POST" && pathname.match(/^\/drafts\/[^/]+\/send$/)) {
        // Explicit user-initiated send: route the draft body through a REAL
        // outbound transport (telegram). This is the only path that
        // transmits externally; it's a deliberate dashboard action, not the
        // agent. We only mark the draft "sent" if delivery actually confirms.
        if (!runtime.drafts?.get) return sendJson(res, 503, { error: "no draft store" });
        if (!runtime.channels?.deliver) return sendJson(res, 503, { error: "no outbound channels" });
        const id = decodeURIComponent(pathname.split("/")[2]);
        const body = await readJson(req).catch(() => null);
        const draft = runtime.drafts.get(id);
        if (!draft) return sendJson(res, 404, { error: "unknown draft" });
        if (draft.status === "sent") return sendJson(res, 409, { error: "draft already sent" });
        if (draft.status === "discarded") return sendJson(res, 409, { error: "draft was discarded" });
        if (!checkDraftBodyRevision(res, draft, body)) return;
        const channel = body.channel;
        const target = body.target ?? draft.recipient;
        if (channel !== "telegram") {
          return sendJson(res, 400, { error: "send requires channel 'telegram' (email has no native transport — copy the approved draft into your mail client)" });
        }
        if (!target) return sendJson(res, 400, { error: "no target/recipient for this send" });
        let result;
        try {
          result = await runtime.channels.deliver({ channel, target, text: draft.body, refId: draft.id });
        } catch (error) { return sendJson(res, 502, { error: error.message }); }
        if (result?.delivered === false) {
          return sendJson(res, 502, { error: result.reason ?? "delivery failed", result });
        }
        const sent = runtime.drafts.markSent(id, { channel, target, result });
        return sendJson(res, 200, { sent, result });
      }
      if (method === "POST" && pathname.match(/^\/tasks\/clarifications\/[^/]+\/dismiss$/)) {
        if (!runtime.clarifications?.dismiss) return sendJson(res, 503, { error: "no clarification store" });
        const id = decodeURIComponent(pathname.split("/")[3]);
        const item = runtime.clarifications.dismiss(id);
        return item ? sendJson(res, 200, item) : sendJson(res, 404, { error: "unknown or already-resolved clarification" });
      }
      if (method === "GET" && pathname === "/proactive/suggestions") {
        // Story 4: merge observer suggestions + miner candidates. Both go
        // through the unified envelope so the dashboard renders them with
        // the same card shape; source badge tells them apart.
        const { listAllSuggestions } = await import("./suggestion-feed.js");
        const status = url.searchParams.get("status");
        const id = url.searchParams.get("id");
        const category = url.searchParams.get("category");
        const view = url.searchParams.get("view");
        const requestedLimit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
        let suggestions = listAllSuggestions(runtime, {
          status: status === "null" ? null : (status ?? "pending")
        });
        if (id) suggestions = suggestions.filter((item) => item.id === id);
        if (category) suggestions = suggestions.filter((item) => item.category === category);
        if (Number.isFinite(requestedLimit)) {
          suggestions = suggestions.slice(0, Math.max(1, Math.min(500, requestedLimit)));
        }
        if (view === "summary") {
          const summarizeApps = (values) => (Array.isArray(values) ? values : [])
            .slice(0, 32)
            .map((item) => typeof item === "string"
              ? item.slice(0, 200)
              : (typeof item?.app === "string" ? { app: item.app.slice(0, 200) } : null))
            .filter(Boolean);
          suggestions = suggestions.map((item) => ({
            id: item.id,
            proposedAt: item.proposedAt ?? null,
            category: item.category ?? null,
            title: String(item.title ?? "").slice(0, 240),
            rationale: String(item.rationale ?? "").slice(0, 1_000),
            status: item.status ?? null,
            source: item.source ?? null,
            context: { apps: summarizeApps(item.context?.apps) },
            sequence: { apps: summarizeApps(item.sequence?.apps) },
            proposal: { description: String(item.proposal?.description ?? "").slice(0, 1_000) }
          }));
        }
        return sendJson(res, 200, suggestions);
      }
      if (method === "POST" && pathname === "/proactive/observe") {
        if (!runtime.proactiveObserver?.observe) return sendJson(res, 503, { error: "no observer" });
        try {
          const result = await runtime.proactiveObserver.observe({ force: true });
          return sendJson(res, 200, result);
        } catch (error) { return sendJson(res, 500, { error: error.message }); }
      }
      if (method === "POST" && pathname.match(/^\/proactive\/suggestions\/[^/]+\/(accept|reject|dismiss)$/)) {
        const parts = pathname.split("/");
        const id = decodeURIComponent(parts[3]);
        const action = parts[4];
        const status = action === "accept" ? "accepted" : action === "reject" ? "rejected" : "dismissed";
        // Story 4: status writes go through the unified feed so they
        // land in the right source file (observer OR miner). Same id
        // namespace; resolveSuggestion locates the file by id.
        const { findSuggestion, resolveSuggestion } = await import("./suggestion-feed.js");

        // reject / dismiss have no materialization step — the status write IS
        // the whole action, so they resolve straight away.
        if (status !== "accepted") {
          const resolved = resolveSuggestion(runtime, id, status);
          if (!resolved) return sendJson(res, 404, { error: "unknown suggestion" });
          // Let any open dashboard refresh its Suggestions tab live.
          events.emit("suggestion-resolved", { id, status, category: resolved.category ?? null });
          return sendJson(res, 200, resolved);
        }

        // Accept is transactional from the user's point of view: materialize
        // FIRST, record "accepted" only once the side effect actually landed.
        // Writing accepted up front and failing afterwards stranded the
        // suggestion — gone from the pending queue, nothing created, and no
        // way for the user to retry the thing they just said yes to.
        const candidate = findSuggestion(runtime, id);
        if (!candidate) return sendJson(res, 404, { error: "unknown suggestion" });

        // commit(): record the accept, then answer with the RESOLVED envelope
        // so status/resolvedAt in the body match what's on disk.
        const commit = (extra) => {
          // Null only if the record vanished between read and write; the side
          // effect still landed, so report it rather than 404 the user.
          const accepted = resolveSuggestion(runtime, id, "accepted") ?? { ...candidate, status: "accepted" };
          events.emit("suggestion-resolved", { id, status: "accepted", category: accepted.category ?? null });
          return sendJson(res, 200, { ...accepted, ...extra });
        };
        // fail(): nothing was written, so the suggestion is still pending and
        // the user can retry it from the same queue. The body keeps the exact
        // *Error field the Mac client and the dashboard key their message off.
        const fail = (extra) => sendJson(res, 200, { ...candidate, ...extra });

        // For MCP suggestions, accepting auto-registers + connects the server.
        if (candidate.category === "mcp" && candidate.mcpRegister && runtime.mcp?.registerServer) {
          const reg = candidate.mcpRegister;
          const name = candidate.mcpId ?? candidate.title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
          try {
            runtime.mcp.registerServer({ name, ...reg });
          } catch (error) {
            return fail({ registerError: error.message });
          }
          // The server IS registered now, so a connect failure must not undo
          // the accept. But it must not be reported as a connection either:
          // this used to fire-and-forget connect() with a swallowed rejection
          // and answer { registered }, which every client rendered as
          // "Connected <name>" — including for a server that could never be
          // reached. Wait (briefly) for the real outcome and say which of the
          // three it was: connected / registered-but-not-connected /
          // registered-but-connect-failed.
          const outcome = await connectAndReport(name);
          return commit({ registered: name, ...outcome });
        }
        // For task suggestions, accepting creates the task in the right
        // queue + bucket — through the same materializer the observer's
        // OPENAGI_AUTO_TASKS=1 path uses, so dedup (by suggestionId) and the
        // draft-only guardrails for agent-queue tasks apply identically.
        if (candidate.category === "task" && runtime.tasks?.add) {
          const { materializeTaskFromSuggestion } = await import("./proactive-observer.js");
          const task = materializeTaskFromSuggestion(runtime, candidate);
          if (!task) return fail({ taskCreateError: "could not create task" });
          return commit({ taskId: task.id });
        }
        // Story 1 + 6: accepting a skill suggestion materializes it into
        // a real SKILL.md file under the user skills dir. Dispatches by
        // source: observer suggestions use createSkillFromSuggestion
        // (Story 1 shape — flat title + draftBody), miner candidates use
        // createSkillFromCandidate (Story 6 shape — proposal.body +
        // sequence stats + scheduleHint). Both write to the same dir.
        if (candidate.category === "skill" && runtime.skills?.reload) {
          let result;
          try {
            const { createSkillFromSuggestion, createSkillFromCandidate } = await import("./skill-materialize.js");
            const isMined = candidate.source === "pattern-miner" || candidate.source === "session-miner";
            result = isMined
              ? createSkillFromCandidate({ runtime, candidate })
              : createSkillFromSuggestion({ runtime, suggestion: candidate });
            runtime.skills.reload();
          } catch (error) {
            return fail({ skillCreateError: error.message });
          }
          return commit({
            skillSlug: result.slug,
            skillPath: result.path,
            scheduleHint: result.scheduleHint ?? null,
            triggerHint: result.triggerHint ?? null,
            // When the candidate had a scheduleHint, the dashboard
            // asks the user whether to also create a cron job.
            requiresScheduleConfirm: Boolean(result.scheduleHint)
          });
        }
        // "knowledge" suggestions are things the observer learned about the
        // user. Accepting one used to be a no-op that still marked it
        // accepted — a Yes button that did nothing. Persist it into the same
        // memory store the `remember` tool writes to and hand back memoryId
        // so the client can say what actually happened.
        if (candidate.category === "knowledge") {
          if (!runtime.memory?.remember) return fail({ memoryCreateError: "no memory system", error: "no memory system" });
          const content = [candidate.title, candidate.rationale].filter(Boolean).join(" — ").trim();
          if (!content) return fail({ memoryCreateError: "suggestion has no title or rationale to remember", error: "suggestion has no title or rationale to remember" });
          let item;
          try {
            item = runtime.memory.remember(
              {
                source: candidate.source ?? "proactive-observer",
                scope: "main",
                content,
                tags: ["knowledge", "proactive-suggestion"],
                risk: 0.45,
                specificity: 0.7,
                repetition: 0.4,
                novelty: 0.6,
                metadata: { suggestionId: candidate.id, suggestionSource: candidate.source ?? null }
              },
              { source: "proactive-suggestion", strength: 0.7 }
            );
          } catch (error) {
            // `error` duplicates the message because the Mac client's outcome
            // reader keys off a fixed list that predates memoryCreateError.
            return fail({ memoryCreateError: error.message, error: error.message });
          }
          return commit({ memoryId: item.id, memoryTier: item.tier });
        }
        return commit({});
      }
      if (method === "POST" && pathname.match(/^\/skills\/[^/]+\/schedule$/)) {
        // Story 6: follow-up after accepting a miner candidate with
        // scheduleHint. User confirms (or skips) creating a cron job
        // that fires the new skill at the hinted time.
        const slug = decodeURIComponent(pathname.split("/")[2]);
        const body = await readJson(req).catch(() => ({}));
        if (!body.dailyAt) return sendJson(res, 400, { error: "dailyAt required, e.g. \"09:00\"" });
        if (!runtime.cron?.addJob) return sendJson(res, 503, { error: "no cron scheduler" });
        const job = runtime.cron.addJob({
          id: `skill-cron-${slug}`,
          name: `Auto-fire skill: ${slug}`,
          enabled: true,
          task: "prompt",
          dailyAt: body.dailyAt,
          input: { prompt: `Run the "${slug}" skill.`, channel: "local", target: null }
        });
        return sendJson(res, 200, { slug, jobId: job.id, dailyAt: body.dailyAt });
      }
      if (method === "GET" && pathname === "/proactive/preferences") {
        if (!runtime.suggestionFeedback) return sendJson(res, 503, { error: "no feedback module" });
        return sendJson(res, 200, {
          preferences: runtime.suggestionFeedback.readPreferences(),
          stats: runtime.suggestionFeedback.computeStats(),
          summary: runtime.suggestionFeedback.preferenceSummary(),
          multipliers: runtime.suggestionFeedback.categoryMultipliers()
        });
      }
      if (method === "POST" && pathname === "/proactive/preferences/mute") {
        if (!runtime.suggestionFeedback) return sendJson(res, 503, { error: "no feedback module" });
        const body = await readJson(req).catch(() => ({}));
        if (!body.category) return sendJson(res, 400, { error: "category required" });
        const muted = body.muted !== false;
        const prefs = runtime.suggestionFeedback.setMuted(body.category, muted);
        return sendJson(res, 200, { preferences: prefs });
      }
      if (method === "GET" && pathname.startsWith("/proactive/suggestions/") && pathname.endsWith("/outcome")) {
        // Story 2: did the thing this suggestion proposed actually pan out?
        // Returns the suggestion record + a summary of every outcome that
        // carried sourceSuggestionId === id (skill runs, task completions).
        const id = decodeURIComponent(pathname.slice("/proactive/suggestions/".length, -"/outcome".length));
        const all = runtime.proactiveObserver?.list?.() ?? [];
        const suggestion = (Array.isArray(all) ? all : []).find((s) => s.id === id);
        if (!suggestion) return sendJson(res, 404, { error: "unknown suggestion" });
        return sendJson(res, 200, {
          suggestion,
          outcomes: runtime.outcomes?.bySuggestion?.(id) ?? [],
          summary: runtime.outcomes?.aggregateBySuggestion?.(id) ?? null
        });
      }
      if (method === "GET" && pathname === "/recap/daily") {
        // Story 7: "what did I get done today" endpoint. Pulls the
        // structured recap; ?date=YYYY-MM-DD for past days.
        const { computeDailyRecap, renderDailyRecapMarkdown } = await import("./daily-recap.js");
        const dateParam = url.searchParams.get("date");
        const date = dateParam ? new Date(dateParam + "T12:00:00") : new Date();
        const recap = computeDailyRecap(runtime, { date });
        return sendJson(res, 200, {
          recap,
          markdown: renderDailyRecapMarkdown(recap)
        });
      }
      if (method === "GET" && pathname === "/plan/daily") {
        // Morning planner: forward-looking "what should I do today."
        // Read-only: never queues actions as a side effect (the cron does
        // that). We attach the REAL status of any actions the cron already
        // queued for this day so the dashboard shows drafted vs pending.
        const { computeDailyPlan, renderDailyPlanMarkdown, listQueuedPlanActions } = await import("./daily-planner.js");
        const dateParam = url.searchParams.get("date");
        const date = dateParam ? new Date(dateParam + "T12:00:00") : new Date();
        // ?llm=0 skips the model: the phone app refreshes its plan
        // notification often, and each synthesis would run the phone's model.
        const plan = await computeDailyPlan(runtime, { date, useLLM: url.searchParams.get("llm") !== "0" });
        plan.queuedActions = listQueuedPlanActions(runtime, plan.dateISO);
        return sendJson(res, 200, { plan, markdown: renderDailyPlanMarkdown(plan) });
      }
      if (method === "GET" && pathname === "/observations/recent-context") {
        if (!runtime.observations?.getRecentContext) return sendJson(res, 503, { error: "no observation store" });
        const minutes = Math.max(1, Math.min(60, Number(url.searchParams.get("minutes") ?? 10)));
        const ctx = await runtime.observations.getRecentContext({ minutes, maxChars: 1500, maxSnippets: 6 });
        return sendJson(res, 200, ctx);
      }
      if (method === "POST" && pathname === "/skills/mine") {
        // "Mine now" runs both miners so the user gets both activity-pattern
        // and chat-session candidates without having to know which is which.
        try {
          const [patternResult, sessionResult] = await Promise.all([
            runtime.patternMiner.mine().catch((err) => ({ error: err.message })),
            runtime.sessionMiner.mine().catch((err) => ({ error: err.message }))
          ]);
          runtime.events?.emit?.("miner-result", { source: "pattern-miner", manual: true, ...patternResult });
          runtime.events?.emit?.("miner-result", { source: "session-miner", manual: true, ...sessionResult });
          return sendJson(res, 200, { pattern: patternResult, session: sessionResult });
        } catch (error) { return sendJson(res, 500, { error: error.message }); }
      }
      if (method === "POST" && pathname.match(/^\/skills\/suggested\/[^/]+\/accept$/)) {
        const id = decodeURIComponent(pathname.split("/")[3]);
        try { return sendJson(res, 200, runtime.patternMiner.accept(id)); }
        catch (error) { return sendJson(res, 400, { error: error.message }); }
      }
      if (method === "POST" && pathname.match(/^\/skills\/suggested\/[^/]+\/reject$/)) {
        const id = decodeURIComponent(pathname.split("/")[3]);
        const body = await readJson(req).catch(() => ({}));
        const r = runtime.patternMiner.reject(id, body.reason);
        if (!r) return sendJson(res, 404, { error: "unknown candidate" });
        return sendJson(res, 200, r);
      }
      if (method === "POST" && pathname === "/skills/reload") {
        runtime.skills?.reload();
        return sendJson(res, 200, runtime.skills?.list() ?? []);
      }
      if (method === "POST" && pathname.match(/^\/skills\/[^/]+\/run$/)) {
        const name = decodeURIComponent(pathname.split("/")[2]);
        const body = await readJson(req);
        try {
          const result = await runtime.skills.run(name, { input: body.input ?? "", args: body.args ?? {} }, body.context ?? {});
          return sendJson(res, 200, result);
        } catch (error) {
          return sendJson(res, 400, { error: error.message });
        }
      }

      if (method === "GET" && pathname === "/mcp") {
        const servers = runtime.mcp.listServers().map((s) => ({
          ...s,
          connecting: runtime.mcp.isConnecting?.(s.name) ?? false,
          authenticated: s.auth === "oauth" ? Boolean(runtime.mcp.hasOAuthToken?.(s.name)) : null,
          // The authorization page may already have returned while the MCP
          // initialize request is still settling. Token presence is the
          // authoritative signal that login finished; don't render an old URL
          // as if the user still needs to authorize.
          pendingAuthUrl: runtime.mcp.hasOAuthToken?.(s.name)
            ? null
            : (pendingOauth.get(s.name)?.url ?? null)
        }));
        return sendJson(res, 200, servers);
      }
      if (method === "GET" && pathname === "/mcp/tools") return sendJson(res, 200, runtime.mcp.listTools());
      if (method === "GET" && pathname === "/mcp/scope") {
        return sendJson(res, 200, runtime.mcp.hostContext?.() ?? { role: "standalone" });
      }
      if (method === "POST" && pathname.match(/^\/mcp\/connect\/[^/]+$/)) {
        const name = decodeURIComponent(pathname.split("/")[3]);
        // Fire-and-forget so the OAuth dance doesn't block the HTTP response.
        // Dashboard polls /mcp and listens for SSE 'mcp' events to learn when
        // it's done (or if an OAuth URL needs to be opened).
        //
        // Always call connect(): the registry dedups in-flight attempts itself,
        // and a manual (interactive) connect made while a silent boot reconnect
        // is in flight must chain an interactive attempt after it — the silent
        // attempt can't open a browser and fails OAUTH_INTERACTIVE_REQUIRED,
        // which used to leave the Connect click doing nothing.
        runtime.mcp.connect(name)
          .then((status) => {
            pendingOauth.delete(name);
            events.emit("mcp", { op: "connected", name, tools: status?.tools ?? [] });
          })
          .catch((error) => {
            if (runtime.mcp.hasOAuthToken?.(name)) pendingOauth.delete(name);
            events.emit("mcp", { op: "connect-error", name, error: error.message });
          });
        events.emit("mcp", { op: "connecting", name });
        return sendJson(res, 202, { name, status: "connecting" });
      }
      if (method === "POST" && pathname.match(/^\/mcp\/clear-auth\/[^/]+$/)) {
        const name = decodeURIComponent(pathname.split("/")[3]);
        // SEC-3: the [^/]+ in the route above does NOT mean "one path segment".
        // url.pathname keeps percent-encoding, so "..%2F..%2F..%2Fvictim"
        // matches it, and decodeURIComponent then hands path.join a traversal —
        // which this handler used to unlinkSync. Validate the decoded name as a
        // single file stem (LABEL_SEGMENT, because real server names contain
        // spaces: the live install has "buildbetter staging.json") and assert
        // the resolved path is inside <dataDir>/mcp/auth before deleting.
        const authPath = safeJoinOrNull(
          path.join(dataDir, "mcp", "auth"),
          `${name}.json`,
          { pattern: LABEL_SEGMENT, label: "MCP server name" }
        );
        if (!authPath) return sendJson(res, 400, { error: "invalid MCP server name" });
        pendingOauth.delete(name);
        // "Forget login" is stronger than a transport disconnect: close the
        // active client, cancel any in-flight callback/handshake, invalidate
        // stale completions, unregister tools, and only then delete the cache.
        try {
          const forgotten = await runtime.mcp.forgetOAuth?.(name);
          if (!forgotten) return sendJson(res, 404, { error: "unknown OAuth MCP server" });
        } catch (error) {
          return sendJson(res, 500, { error: `could not forget OAuth login: ${error.message}` });
        }
        events.emit("mcp", { op: "oauth-forgotten", name });
        return sendJson(res, 200, { ok: true, disconnected: true, authenticated: false });
      }
      if (method === "POST" && pathname.match(/^\/mcp\/disconnect\/[^/]+$/)) {
        const name = decodeURIComponent(pathname.split("/")[3]);
        await runtime.mcp.disconnect(name);
        events.emit("mcp", { op: "disconnect", name });
        return sendJson(res, 200, { ok: true });
      }
      if (method === "POST" && pathname === "/mcp/connect-all") {
        const results = await runtime.mcp.connectAll();
        events.emit("mcp", { op: "connect-all", results });
        return sendJson(res, 200, results);
      }
      if (method === "POST" && pathname === "/mcp/call") {
        const body = await readJson(req);
        try {
          const result = await runtime.mcp.callTool(body.server, body.tool, body.args ?? {});
          return sendJson(res, 200, result);
        } catch (error) {
          return sendJson(res, 400, { error: error.message });
        }
      }
      if (method === "POST" && pathname === "/mcp/register") {
        const body = await readJson(req);
        // SEC-5: registering an MCP server spawns a process or hands a remote
        // host a live channel into this agent, which is why the agent-facing
        // register_mcp_server tool is `needsConfirmation: true`. This route
        // used to register straight away, so the one path a prompt-injected
        // page or an unauthenticated caller could reach was also the one path
        // with no human in the loop. Same queue, same approval card, same
        // executor as the tool.
        if (!runtime.pendingActions || !runtime.tools?.invoke) {
          return sendJson(res, 503, {
            error: "approval queue unavailable — refusing to register an MCP server unattended"
          });
        }
        // Fail closed BEFORE queueing: never ask a human to approve a spec the
        // registry would reject anyway (an approval prompt is a bad place to
        // learn your argv is malformed, and it trains people to click through).
        const inferredTransport = body?.transport ?? (body?.url ? "http" : body?.command ? "stdio" : null);
        if (inferredTransport === "stdio") {
          try {
            assertSafeStdioSpec(body);
          } catch (error) {
            return sendJson(res, 400, { error: error.message });
          }
        }
        const action = runtime.pendingActions.enqueue({
          toolName: "register_mcp_server",
          args: body,
          context: { source: "http", route: "/mcp/register" },
          summary: summarizeRegisterMcpServer(body ?? {}),
          reason: "MCP registration requested over HTTP"
        });
        // register_mcp_server's handler forwards a fixed subset of the spec, so
        // say plainly which keys will not survive approval rather than dropping
        // them silently (clientSecret/env/headers/cwd today — they have to be
        // set in mcp.json/.env until the tool's schema carries them).
        const CARRIED = new Set(["name", "transport", "command", "args", "url", "auth", "apiKey", "clientId", "scope", "trustLevel"]);
        const dropped = Object.keys(body ?? {}).filter((k) => !CARRIED.has(k));
        return sendJson(res, 202, {
          status: "awaiting_confirmation",
          actionId: action.id,
          summary: action.summary,
          droppedFields: dropped,
          message: "Queued for approval — approve it in the dashboard's Approvals card, or POST /pending-actions/<id>/approve."
        });
      }

      if (method === "POST" && pathname === "/tick") {
        const body = await readJson(req);
        const results = await runtime.tick(body.now ? new Date(body.now) : new Date());
        return sendJson(res, 200, { results });
      }

      return sendJson(res, 404, { error: "not-found" });
    } catch (error) {
      if (error?.openagiSessionId) {
        logAgentFailure(error, {
          sessionId: error.openagiSessionId,
          requestId: error.openagiRequestId ?? null
        });
        return sendJson(res, 500, messageFailure(error, error.openagiSessionId));
      }
      // Log so we can diagnose 500s instead of swallowing them.
      const logLine = `[${new Date().toISOString()}] 500 ${req.method} ${req.url} — ${error.message}\n${error.stack ?? ""}\n`;
      try { process.stderr.write(logLine); } catch { /* ignore */ }
      return sendJson(res, 500, { error: error.message, route: req.url });
    }
  });

  mediaServerRef = server;
  // WSS /nodes/voice (off unless OPENAGI_VOICE=1): owner, phone and G2 voice
  // into one Realtime session per device; the OpenAI key stays here.
  // Paired workers transparently proxy /nodes/voice to main so one hub toggle
  // and OpenAI key serve every paired device.
  const voiceSessions = options.voiceSessionFactory ?? createVoiceSessionFactory({ runtime });
  const voiceRelay = attachVoiceRelay({
    nodeRegistry,
    getAuthToken,
    getMainPairing: () => (mobileProfile ? null : readNodeConfig(dataDir)),
    allowInsecureRemote: allowInsecureNodeRelay,
    createSession: (params, io) => voiceSessions.create(params, io)
  });
  // WS /device/model: the phone app's native model bridge (phone-only mode).
  const deviceModelRelay = attachDeviceModelRelay({ getAuthToken });
  // WSS /coding/api/browser/sessions/:id/stream: live browser takeover & Private Login screencast/input relay.
  const codingBrowserRelay = attachCodingBrowserRelay({
    getBroker: () => getCodingBrowserBroker(),
    nodeRegistry,
    getAuthToken,
    upstream: () => {
      const up = getBrowserUpstream();
      return up ? { baseUrl: up.origin, token: up.token } : null;
    }
  });
  const speechRelay = attachG2SpeechRelay(server, { nodeRegistry, getChannel: () => channels?.g2, upgrades: mobileProfile ? [...mobileRefusedUpgrades(), deviceModelRelay, codingBrowserRelay] : [voiceRelay, deviceModelRelay, codingBrowserRelay] });
  const app = {
    runtime,
    channels,
    events,
    server,
    resolveTailscaleMediaBaseUrl,
    // Test seam: inject a fake agent host so /outreach/:id/reply and the
    // /channels/* routes can be exercised without a real model. The route
    // handlers close over the `channels` variable, so reassigning it here
    // takes effect immediately.
    __setChannels(c) { channels = c; },
    get __heartbeatHandle() { return heartbeatHandle ?? undefined; },
    listen() {
      return new Promise((resolve) => {
        server.listen(port, host, () => {
          channels?.start();
          if (!mobileProfile) runtime.codingSupervisor?.start?.();
          runtime.fleetSupervisor?.start?.();
          if (!mobileProfile) stopSupervisorPulse = startSupervisorPulse(runtime.fleetSupervisor, dataDir);
          mobilePush?.start();
          if (tickerMs > 0) {
            tickerHandle = setInterval(() => {
              runtime.tick().catch(() => { /* swallow */ });
              try {
                runtime.outcomes?.resolveSweep({ agentStore: runtime.agentHost?.store ?? null });
              } catch { /* swallow */ }
            }, tickerMs);
          }
          const pairing = readNodeConfig(dataDir);
          if (pairing?.remote) {
            const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000;
            const heartbeatBuild = resolveBuildInfo({ packageVersion: PACKAGE_VERSION });
            let heartbeatFailStreak = 0;
            let heartbeatPending = false;
            const sendHeartbeat = async () => {
              if (closing || heartbeatPending) return;
              heartbeatPending = true;
              try {
                // A failed enrollment must not keep re-saving stale tokens
                // over a repair. Never switch the running worker to a new hub.
                const saved = readNodeConfig(dataDir);
                if (saved?.remote !== pairing.remote) return;
                const identity = readOrCreateIdentity(dataDir);
                const scopedToken = await ensureScopedNodeToken(saved, identity);
                if (closing) return;
                const capabilities = await localNodeCapabilities({ force: true }).catch(() => []);
                if (closing) return;
                const ctrl = new AbortController();
                const heartbeatTimeoutMs = Math.max(1_000, Math.min(30_000,
                  Number(options.heartbeatTimeoutMs) || 20_000));
                const timer = setTimeout(() => ctrl.abort(), heartbeatTimeoutMs);
                try {
                  const res = await (options.nodeControlFetch ?? globalThis.fetch)(`${pairing.remote}/nodes/heartbeat`, {
                    method: "POST",
                    headers: {
                      "content-type": "application/json",
                      "x-openagi-node-id": identity.nodeId,
                      ...(scopedToken ? { authorization: `Bearer ${scopedToken}` } : {})
                    },
                    body: JSON.stringify({
                      nodeId: identity.nodeId, name: identity.name, role: "node",
                      url: options.publicUrl ?? process.env.OPENAGI_PUBLIC_URL ?? null,
                      // Report the resolved build identity, not just
                      // package.json — the main's roster can only tell the
                      // user which machines are behind if the nodes say what
                      // they are actually running.
                      version: heartbeatBuild.version ?? PACKAGE_VERSION,
                      build: heartbeatBuild.build,
                      buildSource: heartbeatBuild.buildSource,
                      capabilities
                    }),
                    redirect: "manual",
                    signal: ctrl.signal
                  });
                  if (!res.ok) throw new Error(`heartbeat rejected: ${res.status}`);
                } finally { clearTimeout(timer); }
                // Do not advance the private message cursor until scoped node
                // enrollment and a live main heartbeat both succeed. Starting
                // earlier could consume a message that cannot yet be relayed.
                ensureImessageBridge();
                if (heartbeatFailStreak > 0) {
                  console.warn("[openagi] heartbeat to main recovered");
                }
                heartbeatFailStreak = 0;
                ensureNodeControlWorker();
              } catch (error) {
                heartbeatFailStreak += 1;
                if (heartbeatFailStreak === 1) {
                  console.warn(`[openagi] heartbeat to main failing (${error.message}) - will keep retrying`);
                }
              } finally {
                heartbeatPending = false;
              }
            };
            // Check in as soon as the listener is ready. Waiting one full
            // interval made a freshly-started node invisible for 30 seconds
            // (or longer when a custom interval was configured).
            sendHeartbeat().catch(() => {});
            heartbeatHandle = setInterval(() => { sendHeartbeat().catch(() => {}); }, heartbeatIntervalMs);
            ensureNodeControlWorker();
          } else {
            // A standalone/main Mac can bridge to its own authenticated local
            // daemon as soon as that daemon is listening.
            ensureImessageBridge();
          }
          // Connect configured Paseo stream bridge immediately on startup (with bounded
          // retry if Paseo starts after OpenAGI) so live deltas and permission cards
          // surface without waiting for a write.
          if (options.codingPaseoAutoConnect !== false) {
            getCodingPaseoBridge()?.startAutoConnect?.({
              ...(Number.isFinite(options.codingPaseoRetryDelayMs) ? { retryDelayMs: options.codingPaseoRetryDelayMs } : {})
            });
          }
          // Periodic lightweight coding delta-sync across Paseo and standalone local
          // harnesses (Claude Code, Codex, Conductor, Antigravity), keeping active
          // sessions fresh in CodingStore without manual re-import.
          const paseoDeltaSyncEnabled = process.env.NODE_ENV !== "test" && shouldAutoImportHistory({
            paired: Boolean(pairing?.remote),
            codingNode: configuredCodingNode() === true,
            fleetHost: getServiceEnv().OPENAGI_FLEET_SUPERVISOR === "1" && !getServiceEnv().OPENAGI_FLEET_NODE,
            enabled: options.codingPaseoDeltaSync,
            disabled: process.env.OPENAGI_DISABLE_PASEO_DELTA_SYNC === "1"
          });
          if (paseoDeltaSyncEnabled) {
            const homeDir = os.homedir();
            const paseoHomeDir = process.env.PASEO_HOME || path.join(homeDir, ".paseo");
            const claudeHomeDir = process.env.CLAUDE_CONFIG_DIR || path.join(homeDir, ".claude");
            const codexHomeDir = process.env.CODEX_HOME || path.join(homeDir, ".codex");
            const antigravityDir = process.env.ANTIGRAVITY_DIR || process.env.ANTIGRAVITY_HOME || path.join(homeDir, ".gemini", "antigravity-cli");
            const deltaSources = Array.isArray(options.codingDeltaSyncSources) && options.codingDeltaSyncSources.length > 0
              ? options.codingDeltaSyncSources
              : ["paseo", "claude", "codex", "conductor", "antigravity"];
            const sourceRootPresent = (src) => {
              try {
                if (src === "paseo") return fsSync.existsSync(path.join(paseoHomeDir, "agents"));
                if (src === "claude") return fsSync.existsSync(path.join(claudeHomeDir, "projects")) || fsSync.existsSync(path.join(claudeHomeDir, "sessions"));
                if (src === "codex") return fsSync.existsSync(path.join(codexHomeDir, "sessions")) || fsSync.existsSync(path.join(codexHomeDir, "state_5.sqlite"));
                if (src === "conductor") {
                  return fsSync.existsSync(path.join(homeDir, "conductor"))
                    || fsSync.existsSync(path.join(homeDir, ".conductor"))
                    || fsSync.existsSync(path.join(homeDir, "Library", "Application Support", "com.conductor.app"));
                }
                if (src === "antigravity") {
                  return fsSync.existsSync(antigravityDir)
                    || fsSync.existsSync(path.join(homeDir, ".gemini", "antigravity"));
                }
                return false;
              } catch {
                return false;
              }
            };
            let deltaSyncInFlight = false;
            const runPaseoDeltaSync = async () => {
              if (closing || deltaSyncInFlight) return;
              const activeSources = deltaSources.filter(sourceRootPresent);
              if (activeSources.length === 0) return;
              const storeNow = runtime.getCodingStore?.();
              if (!storeNow) return;
              deltaSyncInFlight = true;
              try {
                // History sync never transfers execution or schedule ownership.
                await syncCodingHistory({
                  store: storeNow, hostNodeId: localIdentity?.nodeId ?? "local", sources: activeSources
                });
              } catch (error) {
                if (error?.code !== "import_busy") console.warn("[openagi] coding history sync failed; retrying from the previous checkpoint");
              } finally {
                deltaSyncInFlight = false;
              }
            };
            const deltaIntervalMs = Math.max(30_000, Number(options.codingPaseoDeltaSyncIntervalMs) || 90_000);
            paseoDeltaSyncHandle = setInterval(() => { runPaseoDeltaSync().catch(() => {}); }, deltaIntervalMs);
            paseoDeltaSyncHandle.unref?.();
          }
          // Resume durable coding chat queues persisted prior to restart (marking
          // previously in-flight items interrupted_by_restart without replaying,
          // preserving interruption blocks, and draining safely unstarted queued items).
          try {
            const codingQueuesDir = path.join(dataDir, "coding", "queues");
            if (fsSync.existsSync(codingQueuesDir) && fsSync.readdirSync(codingQueuesDir).some((n) => n.endsWith(".json"))) {
              getCodingChatQueue();
            }
          } catch { /* ignore */ }
          const address = server.address();
          const actualPort = typeof address === "object" && address ? address.port : port;
          mediaListeningPort = actualPort;
          resolve({ host, port: actualPort, url: `http://${host}:${actualPort}` });
        });
      });
    },
    close() {
      conversationQueue.close();
      closing = true;
      for (const unobserve of unobserveSharedThreads) unobserve();
      g2Requests?.close();
      clearInterval(g2RetentionTimer);
      g2Proactive.close();
      return new Promise((resolve, reject) => {
        speechRelay.close();
        voiceRelay.close();
        deviceModelRelay.close();
        stopSignedOutListener();
        approvalContinuationsClosing = true;
        for (const timer of approvalContinuationTimers) clearTimeout(timer);
        approvalContinuationTimers.clear();
        if (tickerHandle) clearInterval(tickerHandle);
        if (heartbeatHandle) clearInterval(heartbeatHandle);
        if (paseoDeltaSyncHandle) clearInterval(paseoDeltaSyncHandle);
        for (const client of sseClients) try { client.end(); } catch { /* ignore */ }
        sseClients.clear();
        const channelsStopped = channels?.stop?.();
        runtime.codingSupervisor?.stop?.();
        codingNode?.stop?.();
        selfFixNode?.stop?.();
        stopSupervisorPulse?.();
        runtime.fleetSupervisor?.stop?.();
        mobilePush?.stop();
        imessageBridgeRuntime?.stop?.();
        runtime.tunnelWatcher?.stop?.();
        runtime.mcp?.disconnectAll?.().catch(() => {});
        Promise.resolve(channelsStopped)
          .then(() => computerExecutor?.close?.())
          .catch(() => {})
          .then(() => Promise.allSettled([
            Promise.resolve(codingChatQueue?.close?.()),
            Promise.resolve(codingDirectRunner?.close?.()),
            Promise.resolve(codingDirectCapability?.close?.()),
            Promise.resolve(codingBrowserRelay?.close?.()),
            Promise.resolve(codingBrowserBroker?.close?.())
          ]))
          .catch(() => {})
          .then(() => codingPaseoBridge?.close?.())
          .catch(() => {})
          .then(() => codingStore?.close?.())
          .catch(() => {})
          .then(() => stopNodeControlWorker())
          .catch(() => {})
          .finally(() => {
            nodeControlBroker.close();
            historyBroker.close();
            server.close((error) => (error ? reject(error) : resolve()));
          });
      });
    }
  };

  return app;
}

function handleSse(req, res, clients) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive"
  });
  res.write(`event: hello\ndata: ${JSON.stringify({ at: new Date().toISOString() })}\n\n`);
  clients.add(res);
  logOperationalEvent("sse-open", { component: "http", requestId: req.openagiRequestId, route: "/events", subscribers: clients.size }, "debug");
  const heartbeat = setInterval(() => {
    try { res.write(": ping\n\n"); } catch { /* dropped */ }
  }, 15000);
  req.on("close", () => {
    clearInterval(heartbeat);
    clients.delete(res);
    logOperationalEvent("sse-close", { component: "http", requestId: req.openagiRequestId, route: "/events", subscribers: clients.size, reason: "client-close" }, "debug");
  });
}

function acceptsEventStream(req) {
  return String(req.headers.accept ?? "")
    .split(",")
    .some((part) => part.trim().toLowerCase().split(";")[0] === "text/event-stream");
}

// The shared device thread version of bindScopedNodeMessage. The session id
// is main's fixed id for the thread, never the caller's sessionId or `from`,
// so the same lease guarantee holds: no owner chat can be addressed and no
// owner-approved computer-use lease is inherited.
function bindSharedThreadMessage(body, requestNodeId, sourceName) {
  const conversationNamespace = createHash("sha256").update(`thread:${body.thread}`, "utf8").digest("base64url");
  const focusedCardId = typeof body.focusedCardId === "string" && /^[A-Za-z0-9:_-]{1,120}$/.test(body.focusedCardId)
    ? body.focusedCardId
    : undefined;
  const focusedThreadKey = isThreadKey(body.focusedThreadKey) ? body.focusedThreadKey : undefined;
  const replyToMessageId = typeof body.replyToMessageId === "string" && /^[\w-]{1,200}$/.test(body.replyToMessageId)
    ? body.replyToMessageId
    : undefined;
  const threadRootId = typeof body.threadRootId === "string" && /^[\w-]{1,200}$/.test(body.threadRootId)
    ? body.threadRootId
    : undefined;
  const inThreadOnly = body.inThreadOnly === true;
  const rawReplySpans = body.replySpans;
  return {
    text: body.text,
    ...(body.attachments?.length ? { attachments: body.attachments } : {}),
    channel: "node",
    from: `node:${requestNodeId}:${conversationNamespace}`,
    agentId: "main",
    sessionId: sharedSessionId(body.thread, body.conversationId ?? "main"),
    metadata: {
      sourceNodeId: requestNodeId, sourceName, thread: body.thread,
      ...(focusedCardId ? { focusedCardId } : {}),
      ...(focusedThreadKey ? { focusedThreadKey } : {}),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(threadRootId ? { threadRootId } : {}),
      ...(inThreadOnly ? { inThreadOnly: true } : {}),
      ...(rawReplySpans !== undefined ? { replySpans: rawReplySpans } : {}),
      ...(typeof body.requestId === "string" ? { requestId: body.requestId } : {})
    }
  };
}

function bindScopedNodeMessage(body, requestNodeId) {
  const conversation = body.from ?? "cli";
  const nodeNamespace = createHash("sha256").update(requestNodeId, "utf8").digest("base64url");
  const conversationNamespace = createHash("sha256").update(conversation, "utf8").digest("base64url");
  return {
    text: body.text,
    ...(body.attachments?.length ? { attachments: body.attachments } : {}),
    channel: "node",
    from: `node:${requestNodeId}:${conversationNamespace}`,
    agentId: "main",
    sessionId: `node:${nodeNamespace}:${conversationNamespace}:main`,
    metadata: { sourceNodeId: requestNodeId, ...(typeof body.requestId === "string" ? { requestId: body.requestId } : {}) }
  };
}

// Stream lifecycle for POST /message + Accept: text/event-stream:
//   status    { stage, at, ...safe progress fields }
//   session   { id, messageCount, agent } once the user turn is persisted
//   heartbeat { at, stage, sessionId } every 15s while work is outstanding
//   delta     { text, reset, at, provider, model, hop, sessionId, requestId }
//             visible assistant text only; reset replaces an earlier tool hop
//   final     the exact object returned by the legacy JSON endpoint
//   failure   { code, error, sessionId } for a terminal provider/agent error
//
// Delta frames are private to this direct authenticated response. They are not
// broadcast on /events or persisted as partial messages; the final durable
// assistant record remains authoritative and a disconnected client recovers it
// from the named session. Provider adapters expose text only, never reasoning,
// tool arguments or tool results.
// A "<namespace>:<id>" sender is a relay of someone else's words (the iMessage
// bridge, Telegram, outreach, a node). Owner clients send plain names
// ("user", "cli", "browser", "mobile-supervisor") or none.
/// Where this runtime's MCP registry sits. Host and counts only: never a
/// token, node id, or the main's credentials.
export function mcpHostContext({ pairing = null, nodeRegistry = null } = {}) {
  if (pairing?.remote) {
    let main = null;
    try { main = new URL(pairing.remote).host; } catch { main = null; }
    return { role: "node", main };
  }
  let pairedNodes = 0;
  try { pairedNodes = nodeRegistry?.list?.().length ?? 0; } catch { pairedNodes = 0; }
  return pairedNodes > 0 ? { role: "main", pairedNodes } : { role: "standalone" };
}

export function createDefaultParallelClassifier({ runtime = null, env = process.env, fetchImpl = globalThis.fetch } = {}) {
  return async ({ candidate, running }) => {
    if (env?.OPENAGI_PARALLEL_LANES === "0" || env?.NODE_TEST_CONTEXT) {
      return { parallel: false, reason: null };
    }
    const fleetDecisions = runtime?.fleetSupervisor?.config?.decisions ?? null;
    const apiKey = decisionsKey(fleetDecisions, env);
    if (!apiKey) {
      return { parallel: false, reason: null };
    }
    const url = String(fleetDecisions?.url ?? env?.OPENAGI_DECISIONS_URL ?? "").trim() || undefined;
    const model = String(fleetDecisions?.model ?? env?.OPENAGI_DECISIONS_MODEL ?? "").trim() || undefined;
    const res = await classifyParallelTurnWithDecisions({
      candidate,
      running,
      apiKey,
      ...(url ? { url } : {}),
      ...(model ? { model } : {}),
      fetchImpl
    });
    return { parallel: res.parallel === true, reason: res.reason ?? null };
  };
}

export function relayedSender(from) {
  return typeof from === "string" && /^[a-z][a-z0-9_-]*:/i.test(from.trim());
}

async function streamLocalMessage(res, channels, body, principal = null,
  runTurn = (hooks) => channels.handleLocalMessage(body, { ...hooks, principal })) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no"
  });
  res.flushHeaders?.();

  let connected = true;
  let stage = "queued";
  let sessionId = boundedProgressText(body?.sessionId, 500) || null;
  const requestId = boundedProgressText(body?.metadata?.requestId, 200) || null;
  logOperationalEvent("sse-open", { component: "http", requestId, route: "/message" }, "debug");
  const write = (event, data) => {
    if (!connected || res.destroyed || res.writableEnded) return false;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch {
      connected = false;
      return false;
    }
  };

  write("status", { stage, at: new Date().toISOString(), ...(sessionId ? { sessionId } : {}), ...(requestId ? { requestId } : {}) });
  const heartbeat = setInterval(() => {
    write("heartbeat", { at: new Date().toISOString(), stage, sessionId, ...(requestId ? { requestId } : {}) });
  }, 15_000);
  res.on("close", () => {
    connected = false;
    clearInterval(heartbeat);
    logOperationalEvent("sse-close", { component: "http", requestId, route: "/message", reason: res.writableFinished ? "finished" : "disconnected" }, "debug");
  });

  const onProgress = (raw) => {
    const progress = normalizeMessageProgress(raw);
    stage = progress.stage;
    if (progress.session?.id) {
      sessionId = progress.session.id;
      write("session", {
        id: progress.session.id,
        messageCount: progress.session.messageCount,
        agent: progress.agent ?? null,
        ...(requestId ? { requestId } : {})
      });
    } else if (progress.sessionId) {
      sessionId = progress.sessionId;
    }
    write("status", { ...progress, ...(requestId ? { requestId } : {}) });
  };

  const onTextDelta = (raw) => {
    const delta = normalizeMessageTextDelta(raw);
    if (!delta) return;
    if (delta.sessionId) sessionId = delta.sessionId;
    write("delta", {
      ...delta,
      ...(sessionId && !delta.sessionId ? { sessionId } : {}),
      ...(requestId ? { requestId } : {})
    });
  };

  try {
    const result = await runTurn({ onProgress, onTextDelta });
    sessionId = boundedProgressText(result?.session?.id, 500) || sessionId;
    write("final", result);
  } catch (error) {
    if (!error?.openagiReplayed) logAgentFailure(error, { sessionId: error?.openagiSessionId ?? sessionId, requestId });
    write("failure", { ...messageFailure(error, error?.openagiSessionId ?? sessionId), ...(requestId ? { requestId } : {}) });
  } finally {
    clearInterval(heartbeat);
    if (connected && !res.writableEnded) res.end();
  }
}

function normalizeMessageTextDelta(raw) {
  if (typeof raw?.text !== "string" || raw.text.length === 0) return null;
  const delta = {
    // Do not trim: leading/trailing spaces are real model output tokens.
    text: raw.text.slice(0, 64_000),
    reset: raw.reset === true,
    at: boundedProgressText(raw?.at, 50) || new Date().toISOString()
  };
  for (const key of ["provider", "model"]) {
    const value = boundedProgressText(raw?.[key], 300);
    if (value) delta[key] = value;
  }
  const deltaSessionId = boundedProgressText(raw?.sessionId, 500);
  if (deltaSessionId) delta.sessionId = deltaSessionId;
  if (Number.isFinite(raw?.hop)) delta.hop = raw.hop;
  return delta;
}

function normalizeMessageProgress(raw) {
  const stage = boundedProgressText(raw?.stage, 40) || "thinking";
  const progress = {
    stage,
    at: boundedProgressText(raw?.at, 50) || new Date().toISOString()
  };
  const sessionId = boundedProgressText(raw?.sessionId, 500);
  if (sessionId) progress.sessionId = sessionId;
  const sessionRecordId = boundedProgressText(raw?.session?.id, 500);
  if (sessionRecordId) {
    progress.session = {
      id: sessionRecordId,
      messageCount: Number.isFinite(raw?.session?.messageCount) ? raw.session.messageCount : null
    };
  }
  const agentId = boundedProgressText(raw?.agent?.id, 300);
  if (agentId) {
    progress.agent = {
      id: agentId,
      name: boundedProgressText(raw?.agent?.name, 300) || agentId,
      role: boundedProgressText(raw?.agent?.role, 100) || null
    };
  }
  for (const key of ["provider", "model", "tool"]) {
    const value = boundedProgressText(raw?.[key], 300);
    if (value) progress[key] = value;
  }
  if (Number.isFinite(raw?.hop)) progress.hop = raw.hop;
  if (Number.isFinite(raw?.maxToolHops)) progress.maxToolHops = raw.maxToolHops;
  const code = boundedProgressText(raw?.code, 100);
  if (code) progress.code = code;
  return progress;
}

function boundedProgressText(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function messageFailure(error, sessionId = null, requestId = null) {
  // A replayed failure already carries its public code and text.
  if (error?.openagiReplayed) {
    return { code: error.code, error: error.message, sessionId: sessionId || null, ...(requestId ? { requestId } : {}), replayed: true };
  }
  return publicAgentFailure(error, sessionId, requestId);
}

// SEC-4: every HTML response this daemon serves gets a per-response nonce and
// a CSP built around it.
//
// Why nonce and not 'unsafe-inline': the payloads that reach this page arrive
// through prompt injection (OCR'd screen text, iMessage bodies, fetched pages)
// and land in the DOM via innerHTML. innerHTML never runs a <script> tag, so
// the vector is an event-handler ATTRIBUTE — onmouseover=, onerror=. A
// nonce-based script-src blocks inline handlers; 'unsafe-inline' explicitly
// permits them, which would make the header decorative.
//
// style-src deliberately keeps 'unsafe-inline'. The dashboard is built out of
// hundreds of style="" attributes plus one inline <style> block, and a nonce
// cannot cover an attribute — a nonce in style-src would silently disable
// 'unsafe-inline' and render the whole UI unstyled. Inline CSS cannot execute
// script in any browser this ships to; the escaping fixes are what stop the
// style="position:fixed;inset:0" overlay trick.
//
// The nonce is stamped onto the templates' own <script> tags here rather than
// in each template, so renderApp, renderLoginPage and the setup wizard are all
// covered without three copies of the same knowledge. Only our own HTML ever
// reaches this function.
const CSP_DIRECTIVES = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "object-src 'none'"
];

function sendHtml(res, status, value, cookies = []) {
  const nonce = randomBytes(18).toString("base64");
  const html = String(value).replace(/<script(?=[\s>])/gi, `<script nonce="${nonce}"`);
  const headers = {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    "content-security-policy": [`script-src 'nonce-${nonce}'`, ...CSP_DIRECTIVES].join("; "),
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer"
  };
  if (cookies.length) headers["Set-Cookie"] = cookies;
  res.writeHead(status, headers);
  res.end(html);
}

// A reviewer can have the same draft open on two devices. An older client
// may omit the revision; a supplied precondition must match before any write.
function checkDraftBodyRevision(res, draft, body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    sendJson(res, 400, { error: "expected a draft review object" });
    return false;
  }
  if (body.expectedBodyRevision === undefined) return true;
  const expected = body.expectedBodyRevision;
  if (!Number.isSafeInteger(expected) || expected < 0) {
    sendJson(res, 400, { error: "invalid draft body revision" });
    return false;
  }
  if (!draft || draft.bodyRevision !== expected) {
    sendJson(res, 409, { error: "draft body changed since it was displayed" });
    return false;
  }
  return true;
}

function sendJson(res, status, value) {
  const raw = JSON.stringify(value, null, 2);
  const req = res.req;
  const acceptEncoding = String(req?.headers?.["accept-encoding"] ?? "");
  if (raw.length > 16_384 && /\bgzip\b/i.test(acceptEncoding)) {
    const compressed = zlib.gzipSync(Buffer.from(raw, "utf8"));
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-encoding": "gzip",
      "vary": "Accept-Encoding",
      "content-length": compressed.byteLength
    });
    res.end(compressed);
    return;
  }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(raw) });
  res.end(raw);
}

function isG2NodeCorsRoute(pathname) {
  return [
    "/nodes/enroll/exchange",
    "/nodes/heartbeat",
    "/nodes/revoke",
    "/nodes/g2/chat/completions", "/nodes/g2/cues", "/nodes/g2/ask",
    "/nodes/g2/experience",
    "/nodes/g2/listen",
    "/nodes/g2/speech-token",
    "/nodes/g2/proactive",
    "/nodes/g2/events"
  ].includes(pathname);
}

function applyG2NodeCorsHeaders(res) {
  const headers = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Authorization, Content-Type, X-OpenAGI-Node-ID",
    "access-control-max-age": "600",
    "cache-control": "no-store",
    "vary": "Origin"
  };
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
}

const WORKBENCH_TAURI_ORIGINS = new Set([
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost"
]);

export function isWorkbenchPluginCorsRoute(pathname) {
  return (
    pathname === "/events" ||
    pathname === "/message" ||
    pathname === "/tasks" ||
    pathname.startsWith("/tasks/") ||
    pathname === "/settings/models" ||
    pathname === "/coding/api/search" ||
    /^\/coding\/api\/chats\/[^/]+\/(?:events|reply)$/.test(pathname) ||
    pathname === "/integrations/workbench/status" ||
    pathname === "/integrations/workbench/auth" ||
    pathname.startsWith("/fleet/api/") ||
    pathname.startsWith("/conversations/supervisor/")
  );
}

export function allowedWorkbenchPluginOrigin(req, extraOriginsEnv = process.env.OPENAGI_WORKBENCH_CORS_ORIGINS) {
  const raw = typeof req?.headers?.origin === "string" ? req.headers.origin.trim() : "";
  if (!raw) return null;
  if (WORKBENCH_TAURI_ORIGINS.has(raw)) return raw;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")
  ) {
    return parsed.origin;
  }
  if (typeof extraOriginsEnv === "string" && extraOriginsEnv.trim()) {
    for (const entry of extraOriginsEnv.split(",")) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      try {
        if (new URL(trimmed).origin === parsed.origin) return parsed.origin;
      } catch {
        // Ignore malformed entries
      }
    }
  }
  return null;
}

function applyWorkbenchPluginCorsHeaders(res, origin) {
  const headers = {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": "Authorization, Content-Type, X-OpenAGI-Client",
    "access-control-max-age": "600",
    "vary": "Origin"
  };
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
}

function sendG2NodeJson(res, status, value) {
  return sendJson(res, status, value);
}

function sendG2NodeError(res, error) {
  if (error instanceof G2ChannelError || error instanceof SharedConversationError) {
    return sendG2NodeJson(res, error.status, { error: error.code, message: error.message });
  }
  if (error?.message === "request body too large") {
    return sendG2NodeJson(res, 413, { error: "audio_too_large", message: "Keep G2 questions under 30 seconds." });
  }
  return sendG2NodeJson(res, 500, { error: "g2_request_failed", message: "OpenAGI could not complete the G2 request." });
}

function boundedG2NodeName(value) {
  const name = typeof value === "string"
    ? value.trim().replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 80)
    : "";
  return name || "Even G2";
}

// Cross-platform enrollment dispatch. This lives at the router rather than in
// mobile-node.js on purpose: it answers "which platform's rule applies", so
// putting it in the mobile module would make that module import the G2's
// platform, capabilities and name bound — G2 logic in the file that exists to
// hold mobile logic. Module scope, not per-request: every value closed over is
// a static import.
const ENROLLABLE_PLATFORMS = new Set([EVEN_G2_PLATFORM, MOBILE_PLATFORM]);

const capabilitiesForPlatform = (platform) =>
  platform === MOBILE_PLATFORM ? MOBILE_CAPABILITIES : EVEN_G2_CAPABILITIES;

const nodeNameForPlatform = (platform, value) =>
  platform === MOBILE_PLATFORM ? boundedMobileNodeName(value) : boundedG2NodeName(value);

// Operator-facing display form. The G2's log line read "Even G2" before phones
// existed and still must.
const platformLabel = (platform) => (platform === MOBILE_PLATFORM ? "Phone" : "Even G2");

// Task statuses a "stop asking" may retire FROM. Mirrors the allowlist in
// daily-brief.js, and the reason both exist is the "completed" case: flipping a
// completed task to cancelled would erase a real outcome the user earned in
// order to silence a row, so the composer never offers the button and the route
// refuses it even if something else asks.
const RETIRABLE_TASK_STATUSES = new Set(["pending", "in_progress", "blocked"]);

/// Retire the task that generates a draft, so it can never draft again.
///
/// HOW, and why this shape. task-store has no cancel()/retire() of its own —
/// verified by reading it — so this composes the primitives it does have:
/// status "cancelled" (a STATUSES member, and the one state agentPickNext's
/// `status === "pending"` filter and sweepStuckTasks' terminal check both
/// exclude, so a cancelled task is unreachable by every path that could
/// re-draft it) plus a sourceMeta stamp, which is where that store already
/// keeps agentLease / agentStall / agentReconcile / awaitingReview.
///
/// That choice is what buys the two properties this has to have:
///   - AUDIT TRAIL. update() appends the whole patch to tasks/<queue>.jsonl and
///     re-snapshots, so who/why/when/from-what lands in the same append-only
///     log as every other status change on that task — nothing bespoke to go
///     looking for later. An outcome is recorded alongside it (kind
///     "task-retired", low quality score) because "the agent made work I did
///     not want" is exactly the signal the outcome store exists to hold, and
///     complete() records the positive half the same way.
///   - REVERSIBLE. Nothing is deleted: the task keeps its id, title, body,
///     history and queue, and POST /tasks/:id/unretire puts it straight back
///     into the queue. `retired` is what makes the state legible to that route.
///
/// Never throws: the draft half of "stop asking" has already happened by the
/// time this runs, so a failure here is reported, not raised.
function retireGeneratingTask(runtime, taskId, { draftId = null, by = "user", reason = "stop-asking" } = {}) {
  if (!taskId) return { retired: null, retireSkipped: "no-generating-task" };
  if (typeof runtime.tasks?.get !== "function" || typeof runtime.tasks?.update !== "function") {
    return { retired: null, retireSkipped: "no-task-store" };
  }
  let task;
  try { task = runtime.tasks.get(taskId); } catch (error) { return { retired: null, retireError: error.message }; }
  if (!task) return { retired: null, retireSkipped: "task-not-found" };
  // Already cancelled counts as retired: the user's goal is the END STATE, and
  // reporting "couldn't stop it" about a task that is already stopped would be
  // false in the direction that matters.
  if (task.status === "cancelled") return { retired: task, retireSkipped: "already-retired" };
  if (!RETIRABLE_TASK_STATUSES.has(task.status ?? "pending")) {
    return { retired: null, retireSkipped: `not-retirable:${task.status}` };
  }
  const meta = { ...(task.sourceMeta ?? {}) };
  // The claim and the review are both over. Leaving these behind would keep the
  // task advertising a lease nobody holds and a review nobody owes.
  delete meta.agentLease;
  delete meta.awaitingReview;
  meta.retired = {
    at: new Date().toISOString(),
    by,
    reason,
    draftId,
    // What to put it back to, and what it looked like when it was stopped.
    fromStatus: task.status ?? null,
    fromBucket: task.bucket ?? null
  };
  let retired;
  try {
    retired = runtime.tasks.update(taskId, { status: "cancelled", sourceMeta: meta });
  } catch (error) {
    return { retired: null, retireError: error.message };
  }
  if (!retired) return { retired: null, retireSkipped: "task-not-found" };
  recordRetirementOutcome(runtime, retired, { draftId, by, reason });
  return { retired };
}

/// The learning half of the audit trail. Best-effort by construction: the
/// retirement is already committed to the task log when this runs, and a broken
/// outcome store must not turn a decision the user made into an error they see.
function recordRetirementOutcome(runtime, task, { draftId, by, reason }) {
  if (!runtime.outcomes?.record) return;
  try {
    const outcome = runtime.outcomes.record({
      kind: "task-retired",
      refId: task.id,
      metadata: {
        task: task.id,
        title: task.title,
        draftId,
        by,
        reason,
        // Lineage back to the proactive suggestion that materialized this task,
        // the same field complete() reports on — so "this proposal led to N
        // completed tasks" can finally be read against "…and N the user shut off".
        sourceSuggestionId: task.sourceMeta?.suggestionId ?? null
      }
    });
    // The lowest score any completed path assigns is 0.7 (auto-completed from
    // observed activity). "The user told this task to stop" is the opposite
    // signal and has to score below everything the positive path can produce.
    runtime.outcomes.resolve?.(outcome.id, 0.05, "task-retired");
  } catch { /* audit is a side effect; it never undoes the user's decision */ }
}

// Map an outreach action to the real action on the underlying source. Throws
// on a failed delegation so the route can mark the item status:"error".
async function applyOutreachAction(runtime, item, action, note, { actor = null } = {}) {
  if (action === "dismiss") {
    if (item.sourceRef?.kind === "fleet") {
      if (!runtime.fleetSupervisor) throw new Error("Fleet supervisor unavailable");
      await runtime.fleetSupervisor.dismissQuestion(item.sourceRef.id);
    }
    return;
  }
  if (action === "up" || action === "down") return applyOutreachFeedback(runtime, item, action, note);
  const ref = item.sourceRef ?? {};
  switch (ref.kind) {
    case "draft":
      if (action === "approve") { if (!runtime.drafts?.approve(ref.id)) throw new Error("draft not approvable"); return; }
      if (action === "edit") return;
      throw new Error(`unsupported draft action: ${action}`);
    case "task":
      // TaskStore has no dedicated cancel(); update(id,{status:"cancelled"})
      // is the canonical cancel path (returns the task, or null if unknown).
      if (action === "close") { if (!runtime.tasks?.update(ref.id, { status: "cancelled" })) throw new Error("task not cancellable"); return; }
      if (action === "keep" || action === "snooze") return;
      throw new Error(`unsupported task action: ${action}`);
    case "pending-action":
      if (action === "do") {
        let a = runtime.pendingActions?.get(ref.id);
        if (!a) throw new Error("pending action gone");
        if (["reply_to_coding_agent", "start_coding_agent"].includes(a.toolName)) {
          throw outreachActionConflict("Open Approvals to review the complete coding instruction before sending.");
        }
        if (a.status !== "pending") {
          throw outreachActionConflict(`pending action already ${a.status}`);
        }
        const executed = await executeApprovedAction(runtime, ref.id, { decidedBy: "user", actor });
        if (!executed.invokeResult) throw outreachActionConflict(`pending ${executed.body?.error ?? "action already claimed"}`);
        a = executed.action;
        const r = executed.invokeResult;
        if (!r.ok) throw new Error(r.error ?? "approved tool execution failed");
        return { pendingAction: a, invokeResult: r };
      }
      throw new Error(`unsupported pending-action action: ${action}`);
    case "suggestion":
      if (action === "accept") return;
      throw new Error(`unsupported suggestion action: ${action}`);
    case "clarification":
      if (!runtime.clarifications?.answer) throw new Error("no clarification store");
      if (!runtime.clarifications.answer(ref.id, action)) throw new Error("clarification not answerable");
      return;
    case "fleet": {
      // "merge" on a PR's merge card is its Merge button: the owner's tap
      // runs the card's guarded Merge (live checks first; one attempt per PR
      // across cards) and its outcome comes back, never a silent close.
      if (OUTREACH_MERGE_RE.test(String(action ?? "")) && actor?.by === "owner" && typeof runtime.fleetSupervisor?.actCard === "function") {
        const question = (runtime.fleetSupervisor.getState?.().questions ?? []).find((q) => q?.id === ref.id) ?? null;
        if (question?.kind === "ready" && question.prRef) {
          const merged = await runtime.fleetSupervisor.actCard(ref.id, { op: "merge", actor: actor.by, actorVia: actor.via ?? null });
          if (!merged) {
            throw outreachActionConflict(runtime.fleetSupervisor.closedCardDetail?.(ref.id)?.detail ?? "This card is no longer open; nothing was merged.");
          }
          if (merged.ok === false) throw outreachActionConflict(merged.detail ?? `Not merged: ${question.prRef}.`);
          return;
        }
      }
      // Recorded as whoever the server verified this request came from: a
      // client it could not verify as the owner is not kept as the owner's answer.
      const r = await runtime.fleetSupervisor?.answerQuestion(ref.id, action, {
        ...(action === "Answer question" ? { clarification: note } : {}),
        actor: answerActorForInitiator(actor?.by, actor?.via)
      });
      if (!r) throw new Error("fleet question not answerable");
      if (r.nonResolving && r.plan) return { nonResolving: true, plan: r.plan };
      // Blocked, failed, or "open thread": the agent has no answer yet, so
      // the item stays actionable.
      if (r.question?.status === "open" || ["refused", "ambiguous"].includes(r.delivery?.outcome)) throw outreachActionConflict(r.delivery?.detail ?? "fleet answer not delivered; the question is still open");
      return;
    }
    case "skill-candidate": {
      if (action !== "accept") throw new Error(`unsupported skill-candidate action: ${action}`);
      const { findSuggestion, resolveSuggestion } = await import("./suggestion-feed.js");
      const candidate = findSuggestion(runtime, ref.id);
      if (!candidate) throw new Error("skill candidate gone");
      if (candidate.status === "accepted") return;
      const { createSkillFromCandidate } = await import("./skill-materialize.js");
      createSkillFromCandidate({ runtime, candidate });
      resolveSuggestion(runtime, ref.id, "accepted");
      runtime.skills?.reload?.();
      runtime.events?.emit?.("suggestion-resolved", { id: ref.id, status: "accepted", category: "skill" });
      return;
    }
    default:
      // No handler for this item kind — do NOT silently succeed. A silent
      // return here is indistinguishable from a real successful action in
      // the outreach history (the caller marks the item "acted" either way).
      throw new Error(`no handler for outreach item kind "${ref.kind}" with action "${action}"`);
  }
}

const OUTREACH_MERGE_RE = /^\s*(?:merge|merge now|merge pr|merge it|ship|ship it)\s*$/i;

function outreachActionConflict(message) {
  const error = new Error(message);
  error.code = "OUTREACH_ACTION_CONFLICT";
  return error;
}

async function applyOutreachFeedback(runtime, item, verdict, note = null) {
  const score = verdict === "up" ? 0.9 : 0.15;
  const resolutionNote = note ?? `outreach thumbs-${verdict} on "${item.title}"`;
  let resolved = null;
  if (item.outcomeId && runtime.outcomes?.resolve) {
    resolved = runtime.outcomes.resolve(item.outcomeId, score, "explicit-rating", resolutionNote);
  }
  if (!resolved && runtime.outcomes?.record) {
    const fresh = runtime.outcomes.record({
      kind: "explicit-feedback",
      refId: item.id,
      metadata: { outreachType: item.type, sourceRef: item.sourceRef ?? null, verdict }
    });
    resolved = runtime.outcomes.resolve(fresh.id, score, "explicit-rating", resolutionNote);
  }
  if (item.sourceRef?.kind === "suggestion" && runtime.proactiveObserver?.resolve) {
    // The observer's resolve grades the suggestion itself (accepted / rejected).
    runtime.proactiveObserver.resolve(item.sourceRef.id, verdict === "up" ? "accepted" : "rejected", resolutionNote);
  } else if (item.sourceRef?.kind === "draft") {
    runtime.grounded?.onRated?.(runtime.outcomes?.byWorkRef?.("work-draft", item.sourceRef.id), verdict);
  } else {
    runtime.grounded?.onRated?.(resolved, verdict);
  }
  return resolved;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch (error) { reject(error); }
    });
    req.on("error", reject);
  });
}

const MODEL_PREFERENCES = ["auto", "anthropic", "claude-cli", "openai", "chatgpt", "codex-cli", "on-device", "local"];
const MIRROR_BODY_LIMIT = 28 * 1024 * 1024;

function unwrapProvider(provider) {
  let current = provider;
  for (let depth = 0; depth < 6 && current?.primary; depth += 1) current = current.primary;
  return current;
}

function providerKind(provider) {
  const inner = unwrapProvider(provider);
  const name = inner?.constructor?.name ?? "";
  if (name === "AnthropicProvider") return "anthropic";
  if (name === "ClaudeCliProvider") return "claude-cli";
  if (name === "OpenAIResponsesProvider") return "openai";
  if (name === "CodexCliProvider") return "codex-cli";
  if (name === "LocalModelProvider") return "local";
  if (name === "OnDeviceModelProvider") return "on-device";
  if (name === "ChatGPTPlanProvider") return "chatgpt";
  if (name === "DeterministicModelProvider") return "none";
  return name || null;
}

function readJsonLimited(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        fail(new Error("request body too large"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch (error) { reject(error); }
    });
    req.on("error", fail);
  });
}

export function readJsonMaybeGzipLimited(req, maxBytes) {
  const encoding = String(req.headers?.["content-encoding"] ?? "").trim().toLowerCase();
  if (!encoding || encoding === "identity") {
    return readJsonLimited(req, maxBytes);
  }
  if (encoding !== "gzip") {
    req.resume?.();
    return Promise.reject(Object.assign(new Error("unsupported content-encoding"), { code: "unsupported_encoding" }));
  }
  return new Promise((resolve, reject) => {
    const gunzip = zlib.createGunzip();
    const chunks = [];
    let compressedBytes = 0;
    let decompressedBytes = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      gunzip.destroy();
      req.resume?.();
      reject(error);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      compressedBytes += chunk.length;
      if (compressedBytes > maxBytes) {
        fail(new Error("request body too large"));
        return;
      }
      gunzip.write(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      gunzip.end();
    });
    req.on("error", (error) => fail(Object.assign(error, { code: error?.code ?? "invalid_json_or_gzip" })));
    gunzip.on("data", (chunk) => {
      if (settled) return;
      decompressedBytes += chunk.length;
      if (decompressedBytes > maxBytes) {
        fail(new Error("request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    gunzip.on("end", () => {
      if (settled) return;
      settled = true;
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch (error) { reject(Object.assign(error, { code: "invalid_json_or_gzip" })); }
    });
    gunzip.on("error", (error) => fail(Object.assign(error, { code: "invalid_json_or_gzip" })));
  });
}

function readForm(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const params = new URLSearchParams(text);
      resolve(Object.fromEntries(params.entries()));
    });
    req.on("error", reject);
  });
}

// A reply's metadata.pendingApprovals is the record of the code cards that
// turn raised. Stamp each with the card's current state on the way out (a
// copy; the stored session is untouched) so the chat shows Approve / Deny
// only while the card can still be decided. A card the store no longer has
// reads "unknown" and gets no buttons.
export function withLiveApprovalStatus(session, store) {
  if (!Array.isArray(session?.messages) || !session.messages.some((m) => Array.isArray(m?.metadata?.pendingApprovals))) return session;
  return {
    ...session,
    messages: session.messages.map((message) => {
      const cards = message?.metadata?.pendingApprovals;
      if (!Array.isArray(cards)) return message;
      return {
        ...message,
        metadata: {
          ...message.metadata,
          pendingApprovals: cards.map((card) => {
            const action = typeof card?.id === "string" ? store?.get?.(card.id) ?? null : null;
            // A card the owner's later instruction ran is closed as denied
            // "superseded": it did run, so it must not read "Nothing was run."
            const status = !action ? "unknown"
              : action.status === "approved" && action.error != null ? "failed"
              : action.status === "denied" && /^superseded\b/.test(String(action.error ?? "")) ? "superseded"
              : action.status;
            return { ...card, status, ...(action?.expiresAt ? { expiresAt: action.expiresAt } : {}) };
          })
        }
      };
    })
  };
}

function renderApp(enabledPlugins = []) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>OpenAGI</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font: 14px/1.45 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
      height: 100vh;
      overflow: hidden;
    }
    .app { display: grid; grid-template-rows: 48px 1fr; height: 100vh; }
    header {
      display: flex; align-items: center; gap: 16px;
      padding: 0 16px;
      background: var(--panel);
      border-bottom: 1px solid var(--line);
    }
    header h1 { font-size: 14px; font-weight: 700; margin: 0; letter-spacing: 0.02em; }
    header .status { color: var(--muted); font-size: 12px; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; min-width: 0; }
    header .status .status-pill { white-space: nowrap; padding: 2px 8px; border-radius: 10px; background: var(--bg); border: 1px solid var(--line); }
    .body { display: grid; grid-template-columns: 280px 1fr; min-height: 0; }
    .body.no-sidebar { grid-template-columns: minmax(0, 1fr); }
    main, .pane, .card { min-width: 0; overflow-wrap: anywhere; }
    #codingDetail pre { overflow-wrap: anywhere; }
    #codingList ~ section, #codingList { min-width: 0; }
    .sidebar {
      background: var(--panel);
      border-right: 1px solid var(--line);
      display: flex; flex-direction: column; min-height: 0;
    }
    .sidebar header.sub { height: 40px; padding: 0 12px; border-bottom: 1px solid var(--line); display: flex; align-items: center; justify-content: space-between; }
    .sidebar h2 { margin: 0; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
    .sidebar .add { background: var(--accent-soft); color: var(--accent); border: 1px solid var(--line); border-radius: 4px; padding: 2px 8px; font-size: 12px; cursor: pointer; }
    .sidebar ul { list-style: none; margin: 0; padding: 4px; overflow: auto; flex: 1; }
    .sidebar li {
      padding: 8px 10px; border-radius: 6px; cursor: pointer; margin-bottom: 2px;
      display: flex; flex-direction: column; gap: 2px;
    }
    .sidebar li:hover { background: var(--panel-2); }
    .sidebar li.active { background: var(--panel-2); border: 1px solid var(--line); }
    .sidebar li .title { color: var(--text); font-weight: 600; font-size: 13px; }
    .sidebar li .preview { color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

    .main { display: flex; flex-direction: column; min-height: 0; }
    .thread { flex: 1; overflow: auto; padding: 16px 20px; display: flex; flex-direction: column; gap: 12px; }
    .msg { max-width: 720px; padding: 10px 12px; border-radius: 10px; line-height: 1.5; word-wrap: break-word; }
    .msg.user { background: var(--user); align-self: flex-end; white-space: pre-wrap; }
    .msg.assistant { background: var(--assistant); border: 1px solid var(--line); align-self: flex-start; }
    .msg.runtime { max-width: 680px; align-self: center; background: var(--accent-bg); border: 1px solid var(--accent); color: var(--text); }
    .msg .meta { color: var(--muted); font-size: 11px; margin-bottom: 4px; }
    .msg .body { display: block; }
    .msg .body p { margin: 0 0 8px; }
    .msg .body p:last-child { margin-bottom: 0; }
    .msg .body h2, .msg .body h3, .msg .body h4, .msg .body h5, .msg .body h6 { margin: 12px 0 6px; line-height: 1.25; }
    .msg .body h2 { font-size: 18px; }
    .msg .body h3 { font-size: 16px; }
    .msg .body h4 { font-size: 14px; color: var(--accent); }
    .msg .body h5, .msg .body h6 { font-size: 13px; color: var(--accent); }
    .msg .body ul, .msg .body ol { margin: 6px 0 8px; padding-left: 22px; }
    .msg .body li { margin: 2px 0; }
    .msg .body blockquote { margin: 6px 0; padding: 4px 12px; border-left: 3px solid var(--accent); color: var(--muted); }
    .msg .body blockquote p { margin: 0; }
    .msg .body a { color: var(--accent); }
    .msg .body code.md-inline { background: var(--bg); padding: 1px 5px; border-radius: 3px; font: 12px ui-monospace, Menlo, monospace; border: 1px solid var(--line); }
    .msg .body pre.md-code { margin: 8px 0; padding: 10px 12px; background: var(--bg); border: 1px solid var(--line); border-radius: 6px; overflow-x: auto; }
    .msg .body pre.md-code code { font: 12px/1.5 ui-monospace, Menlo, monospace; }
    .msg .body strong { font-weight: 700; }
    .msg .body .md-table-wrap { max-width: 100%; margin: 8px 0 12px; overflow-x: auto; border: 1px solid var(--line); border-radius: 6px; }
    .msg .body table.md-table { width: 100%; border-collapse: collapse; font-size: 13px; line-height: 1.4; }
    .msg .body table.md-table th, .msg .body table.md-table td { padding: 7px 9px; border-right: 1px solid var(--line); border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
    .msg .body table.md-table th:last-child, .msg .body table.md-table td:last-child { border-right: 0; }
    .msg .body table.md-table tbody tr:last-child td { border-bottom: 0; }
    .msg .body table.md-table th { background: var(--panel-2); font-weight: 700; white-space: nowrap; }
    .msg .body table.md-table tbody tr:nth-child(even) { background: rgba(255,255,255,0.025); }
    .msg .body table.md-table .md-align-center { text-align: center; }
    .msg .body table.md-table .md-align-right { text-align: right; }
    .msg .body hr { border: 0; border-top: 1px solid var(--line); margin: 12px 0; }
    .msg .md-media-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; margin-top: 10px; }
    .msg .md-media-figure { margin: 8px 0; padding: 6px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); display: inline-block; max-width: 100%; }
    .msg .md-media-grid .md-media-figure { margin: 0; display: block; }
    .msg .md-media-link { display: block; text-decoration: none; }
    .msg .md-media-img { display: block; max-width: 100%; max-height: 420px; width: auto; height: auto; border-radius: 6px; object-fit: contain; }
    .msg .md-media-caption { margin-top: 5px; font-size: 12px; color: var(--muted); word-break: break-word; }
    .composer { border-top: 1px solid var(--line); padding: 12px 16px; background: var(--panel); display: flex; gap: 8px; align-items: flex-end; }
    .composer textarea {
      flex: 1; min-height: 38px; max-height: 200px; resize: none;
      background: var(--bg); color: var(--text); border: 1px solid var(--line);
      border-radius: 8px; padding: 9px 12px; font: inherit; outline: none;
    }
    .composer textarea:focus { border-color: var(--accent); }
    .composer button {
      background: var(--accent); color: #002219; border: 0;
      padding: 9px 14px; border-radius: 8px; font-weight: 700; cursor: pointer;
    }
    .composer button:disabled { opacity: 0.5; cursor: not-allowed; }

    .pane { flex: 1; overflow: auto; padding: 24px 32px 60px; }
    .pane > * { max-width: 1180px; margin-left: auto; margin-right: auto; }
    .pane h2 { margin: 0 0 14px; font-size: 20px; letter-spacing: -0.01em; }
    .pane h3 { margin: 22px 0 8px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); font-weight: 600; }
    .pane > .row, .pane > .grid { max-width: 1180px; margin-left: auto; margin-right: auto; }
    .pane pre { max-height: 320px; overflow: auto; }
    .grid { display: grid; gap: 10px; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); }
    .grid.two { grid-template-columns: repeat(auto-fill, minmax(360px, 1fr)); }
    .grid.stats { grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 12px; }
    .card { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 14px; }
    .card .name { font-weight: 700; }
    .card .desc { color: var(--muted); font-size: 12px; margin-top: 4px; line-height: 1.5; }
    .card .stat-value { font-size: 22px; font-weight: 700; margin-top: 4px; }
    .muted { color: var(--muted); }

    /* Memory tab */
    .tier-pills { display: flex; gap: 4px; }
    .tier-pills button { background: var(--panel); color: var(--muted); border: 1px solid var(--line); padding: 6px 14px; border-radius: 18px; font: inherit; font-size: 12px; cursor: pointer; }
    .tier-pills button .count { color: var(--muted); margin-left: 6px; font-size: 11px; }
    .tier-pills button:hover { color: var(--text); border-color: #3a4a42; }
    .tier-pills button.active { background: var(--accent-soft); color: var(--accent); border-color: var(--accent); }
    .tier-pills button.active .count { color: var(--accent); }
    .mem-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 12px; max-width: 1180px; margin: 0 auto; }
    .mem-card { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 8px; min-height: 140px; }
    .mem-card.tier-short { border-left: 3px solid #6fe1b1; }
    .mem-card.tier-medium { border-left: 3px solid #f0b454; }
    .mem-card.tier-long { border-left: 3px solid #a98ef5; }
    .mem-head { display: flex; gap: 5px; flex-wrap: wrap; align-items: center; }
    .mem-head .badge.tier-short { background: rgba(111,225,177,0.12); color: #6fe1b1; border-color: rgba(111,225,177,0.3); }
    .mem-head .badge.tier-medium { background: rgba(240,180,84,0.12); color: #f0b454; border-color: rgba(240,180,84,0.3); }
    .mem-head .badge.tier-long { background: rgba(169,142,245,0.12); color: #a98ef5; border-color: rgba(169,142,245,0.3); }
    .mem-age { color: var(--muted); font-size: 11px; margin-left: auto; }
    .mem-content { font-size: 13px; line-height: 1.5; max-height: 8.4em; overflow: hidden; position: relative; word-break: break-word; }
    .mem-content::after { content: ""; position: absolute; bottom: 0; left: 0; right: 0; height: 1.6em; background: linear-gradient(transparent, var(--panel)); pointer-events: none; }
    .mem-tags { display: flex; gap: 4px; flex-wrap: wrap; }
    .mem-actions { display: flex; gap: 8px; align-items: center; margin-top: auto; }
    .mem-actions button { background: transparent; color: var(--accent); border: 1px solid var(--line); border-radius: 6px; padding: 5px 9px; cursor: pointer; font: inherit; font-size: 11px; }
    .mem-actions button:hover { border-color: var(--accent); }
    .mem-correction { display: grid; gap: 7px; border-top: 1px solid var(--line); padding-top: 8px; }
    .mem-correction[hidden] { display: none; }
    .mem-correction textarea { min-height: 74px; resize: vertical; font-size: 12px; line-height: 1.4; }
    .mem-correction .row button { font-size: 11px; padding: 5px 9px; }
    .chip { background: var(--bg); color: var(--muted); padding: 2px 8px; border-radius: 10px; font-size: 11px; border: 1px solid var(--line); white-space: nowrap; }

    /* OAuth banner */
    .warn-banner { border-color: var(--warn); background: rgba(240,180,84,0.08); margin: 12px 0; }
    .btn-primary { background: var(--accent); color: #002219; padding: 8px 14px; border-radius: 6px; font-weight: 700; text-decoration: none; display: inline-block; }
    .btn-primary:hover { opacity: 0.9; }
    .row { display: flex; gap: 8px; align-items: center; }
    .row.between { justify-content: space-between; }
    .row > .grow { flex: 1; }
    .badge { font-size: 11px; padding: 2px 6px; border-radius: 4px; background: var(--panel-2); color: var(--muted); border: 1px solid var(--line); }
    .badge.ok { color: var(--accent); }
    .badge.warn { color: var(--warn); }
    .badge.err { color: var(--err); }
    .badge.mcp { background: rgba(96,165,250,.16); color: #7fb3ff; border-color: rgba(96,165,250,.35); }
    .badge.muted { opacity: .65; }
    pre { margin: 0; white-space: pre-wrap; word-break: break-word; font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--text); }
    input, select, textarea {
      background: var(--bg); color: var(--text); border: 1px solid var(--line);
      border-radius: 6px; padding: 6px 10px; font: inherit; outline: none;
    }
    input:focus, textarea:focus, select:focus { border-color: var(--accent); }
    button.secondary { background: var(--panel-2); color: var(--text); border: 1px solid var(--line); padding: 6px 10px; border-radius: 6px; cursor: pointer; }
    button.secondary:hover { border-color: var(--accent); color: var(--accent); }
    .form { display: grid; gap: 8px; }
    .form label { font-size: 12px; color: var(--muted); display: block; margin-bottom: 2px; }
    .ok { color: var(--accent); }
    .err { color: var(--err); }
    .empty { color: var(--muted); padding: 16px; text-align: center; }

    ${supervisorActivityStyles}

    /* Computer history — a quiet, scan-first timeline based on the native
       desktop history pattern. Capture controls stay honest: this web surface
       can verify received observations, while pause/privacy remain owned by
       the Mac app that performs capture. */
    .history-page { padding-top: var(--space-6); }
    .history-page-header { margin-bottom: var(--space-5); }
    .history-page-header h2 {
      margin: 0; font-size: 28px; line-height: 1.2; font-weight: 650;
      letter-spacing: -0.025em;
    }
    .history-page-subtitle {
      margin: var(--space-2) 0 0; max-width: 680px;
      color: var(--muted-foreground); font-size: var(--font-size-sm);
    }
    .history-status-card {
      background: var(--card); border: 1px solid var(--border);
      border-radius: var(--radius-lg); overflow: hidden;
    }
    .history-status-row {
      display: flex; align-items: center; gap: var(--space-4);
      padding: var(--space-4) var(--space-5);
    }
    .history-status-row + .history-status-row { border-top: 1px solid var(--border); }
    .history-status-copy { flex: 1; min-width: 0; }
    .history-status-title {
      display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap;
      font-weight: 650; font-size: var(--font-size-base);
    }
    .history-status-description {
      margin: var(--space-1) 0 0; color: var(--muted-foreground);
      font-size: var(--font-size-sm); line-height: 1.5;
    }
    .history-status-pill {
      display: inline-flex; align-items: center; border-radius: 999px;
      border: 1px solid var(--border); background: var(--muted-bg);
      color: var(--muted-foreground); padding: 3px 9px;
      font-size: var(--font-size-xs); font-weight: 600; white-space: nowrap;
    }
    .history-status-pill.receiving {
      color: var(--accent-foreground); background: var(--accent-bg);
      border-color: rgba(111,225,177,.28);
    }
    .history-status-pill.problem {
      color: var(--warn); background: rgba(240,180,84,.08);
      border-color: rgba(240,180,84,.3);
    }
    .history-control-help {
      margin: 0 var(--space-5) var(--space-4); padding: 10px 12px;
      border-radius: var(--radius); border: 1px solid var(--border);
      background: var(--muted-bg); color: var(--muted-foreground);
      font-size: var(--font-size-sm); line-height: 1.5;
    }
    .history-control-help[hidden] { display: none; }
    .history-section { margin-top: 36px; }
    .history-section-header {
      display: flex; align-items: flex-end; justify-content: space-between;
      gap: var(--space-4); margin-bottom: var(--space-4);
    }
    .history-section-heading { min-width: 0; }
    .history-section-heading h3 {
      margin: 0; color: var(--foreground); font-size: 20px; line-height: 1.25;
      text-transform: none; letter-spacing: -0.015em; font-weight: 650;
    }
    .history-section-meta {
      margin-top: 3px; color: var(--muted-foreground);
      font-size: var(--font-size-xs);
    }
    .history-filters {
      display: grid; grid-template-columns: minmax(220px, 1fr) 170px;
      gap: var(--space-2); margin-bottom: var(--space-4);
    }
    .history-filter-label {
      position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
      overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
    }
    .history-days {
      background: var(--card); border: 1px solid var(--border);
      border-radius: var(--radius-lg); overflow: hidden;
    }
    .history-day { padding: var(--space-4) var(--space-5); }
    .history-day + .history-day { border-top: 1px solid var(--border); }
    .history-day > summary, .history-hour > summary {
      list-style: none; cursor: pointer; user-select: none;
    }
    .history-day > summary::-webkit-details-marker,
    .history-hour > summary::-webkit-details-marker { display: none; }
    .history-day-summary {
      display: flex; align-items: center; justify-content: space-between;
      gap: var(--space-3); color: var(--foreground);
    }
    .history-day-title {
      margin: 0; font-size: var(--font-size-base); font-weight: 650;
    }
    .history-day-meta, .history-hour-meta {
      color: var(--muted-foreground); font-size: var(--font-size-xs);
      font-weight: 500;
    }
    .history-disclosure::before {
      content: "›"; display: inline-block; margin-right: 8px;
      color: var(--muted-foreground); transform: rotate(0deg);
      transition: transform .14s ease;
    }
    details[open] > summary .history-disclosure::before { transform: rotate(90deg); }
    .history-hours { margin-top: var(--space-4); }
    .history-hour {
      position: relative; margin-left: 88px; padding-left: var(--space-4);
      border-left: 1px solid var(--border);
    }
    .history-hour + .history-hour { padding-top: var(--space-4); }
    .history-hour-summary {
      position: relative; display: flex; align-items: baseline;
      justify-content: space-between; gap: var(--space-3);
      padding: 0 0 var(--space-3);
    }
    .history-hour-summary::before {
      content: ""; position: absolute; left: calc(-1 * var(--space-4) - 4px);
      top: 7px; width: 7px; height: 7px; border-radius: 50%;
      background: var(--muted-foreground); box-shadow: 0 0 0 4px var(--card);
    }
    .history-hour-title {
      color: var(--foreground); font-size: var(--font-size-sm); font-weight: 650;
    }
    .history-hour-entries { margin-left: calc(-88px - var(--space-4)); }
    .history-entry {
      display: grid; grid-template-columns: 88px minmax(0, 1fr);
      gap: var(--space-4);
    }
    .history-entry-time {
      padding-top: 2px; color: var(--muted-foreground);
      font-size: var(--font-size-xs); text-align: right; white-space: nowrap;
    }
    .history-entry-body {
      position: relative; min-width: 0; border-left: 1px solid var(--border);
      padding: 0 0 var(--space-5) var(--space-4);
    }
    .history-entry-body::before {
      content: ""; position: absolute; left: -4px; top: 7px;
      width: 7px; height: 7px; border-radius: 50%;
      background: var(--border-strong); box-shadow: 0 0 0 4px var(--card);
    }
    .history-entry-title {
      margin: 0; color: var(--foreground); font-size: var(--font-size-base);
      font-weight: 600; line-height: 1.4; overflow-wrap: anywhere;
    }
    .history-entry-summary {
      margin: var(--space-1) 0 0; color: var(--muted-foreground);
      font-size: var(--font-size-sm); line-height: 1.55; overflow-wrap: anywhere;
    }
    .history-apps {
      display: flex; flex-wrap: wrap; gap: 6px; margin-top: var(--space-2);
    }
    .history-app-icon {
      display: inline-grid; place-items: center; width: 28px; height: 28px;
      border-radius: 7px; border: 1px solid rgba(255,255,255,.12);
      color: #fff; background: linear-gradient(145deg, #50545c, #25272b);
      box-shadow: inset 0 1px 0 rgba(255,255,255,.12), 0 1px 2px rgba(0,0,0,.2);
      font-size: 10px; font-weight: 750; letter-spacing: -.02em;
    }
    .history-app-icon.tone-blue { background: linear-gradient(145deg, #5b9cff, #315ccf); }
    .history-app-icon.tone-purple { background: linear-gradient(145deg, #9b7cff, #5d3fb4); }
    .history-app-icon.tone-green { background: linear-gradient(145deg, #59ce8f, #188151); }
    .history-app-icon.tone-orange { background: linear-gradient(145deg, #ffac5c, #c35c24); }
    .history-app-icon.tone-dark { background: linear-gradient(145deg, #474b54, #17181b); }
    .history-app-more {
      display: inline-grid; place-items: center; min-width: 28px; height: 28px;
      padding: 0 7px; border-radius: 7px; border: 1px solid var(--border);
      color: var(--muted-foreground); background: var(--background);
      font-size: 10px; font-weight: 650;
    }
    .history-skill-card {
      margin-top: var(--space-4); padding: var(--space-4);
      border: 1px solid var(--border); border-radius: var(--radius-lg);
      background: linear-gradient(145deg, rgba(255,255,255,.035), rgba(255,255,255,.015));
    }
    .history-skill-kicker {
      margin: 0; color: var(--foreground); font-size: var(--font-size-sm);
      font-weight: 650;
    }
    .history-skill-description {
      margin: var(--space-2) 0 0; color: var(--muted-foreground);
      font-size: var(--font-size-sm); line-height: 1.5;
    }
    .history-skill-create {
      margin-top: var(--space-2); padding: 0; border: 0; background: transparent;
      color: var(--accent); font: inherit; font-size: var(--font-size-sm);
      font-weight: 600; text-align: left; cursor: pointer;
    }
    .history-skill-create:hover { text-decoration: underline; }
    .history-skill-create:disabled { opacity: .6; cursor: wait; text-decoration: none; }
    .history-evidence {
      display: inline-flex; align-items: center; gap: 5px;
      margin-top: var(--space-2); color: var(--muted-foreground);
      font-size: var(--font-size-xs);
    }
    .history-evidence::before { content: "▣"; color: var(--accent); }
    .history-state {
      padding: 56px var(--space-5); text-align: center;
      color: var(--muted-foreground); font-size: var(--font-size-sm);
    }
    .history-state strong {
      display: block; margin-bottom: var(--space-1);
      color: var(--foreground); font-size: var(--font-size-base);
    }
    .history-state .ui-btn { margin-top: var(--space-3); }
    .history-load-more { display: flex; justify-content: center; margin-top: var(--space-4); }
    .history-load-more[hidden] { display: none; }
    @media (max-width: 720px) {
      .history-page { padding: var(--space-5) var(--space-4) 48px; }
      .history-page-header h2 { font-size: 24px; }
      .history-status-row { align-items: flex-start; flex-wrap: wrap; padding: var(--space-4); }
      .history-status-row .ui-btn { width: 100%; }
      .history-control-help { margin-left: var(--space-4); margin-right: var(--space-4); }
      .history-section-header { align-items: stretch; flex-direction: column; }
      .history-section-header .ui-btn { width: 100%; }
      .history-filters { grid-template-columns: 1fr; }
      .history-day { padding-left: var(--space-4); padding-right: var(--space-4); }
      .history-day-summary { align-items: flex-start; flex-direction: column; gap: 2px; }
      .history-hour { margin-left: 66px; padding-left: var(--space-3); }
      .history-hour-entries { margin-left: calc(-66px - var(--space-3)); }
      .history-entry { grid-template-columns: 66px minmax(0, 1fr); gap: var(--space-2); }
      .history-entry-body { padding-left: var(--space-3); }
    }

    /* ─── Primitive components (shadcn-style, vanilla CSS) ───────────────
       Every new feature should compose these instead of inline styles. */

    .ui-section { margin-top: var(--space-5); }
    .ui-section:first-child { margin-top: 0; }
    .ui-section-header { display: flex; align-items: center; gap: var(--space-2); margin-bottom: var(--space-3); }
    .ui-section-header h3 { margin: 0; font-size: var(--font-size-base); font-weight: 600; }
    .ui-section-header .ui-section-meta { color: var(--muted-foreground); font-weight: 400; font-size: var(--font-size-sm); }

    .ui-card {
      background: var(--card);
      color: var(--card-foreground);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: var(--space-3) var(--space-4);
    }
    .ui-card.ui-card-elev { box-shadow: var(--shadow-sm); }

    .ui-empty {
      color: var(--muted-foreground);
      background: var(--muted-bg);
      border: 1px dashed var(--border);
      border-radius: var(--radius);
      padding: var(--space-4);
      text-align: center;
      font-size: var(--font-size-sm);
    }

    .ui-btn {
      display: inline-flex; align-items: center; gap: var(--space-2); justify-content: center;
      background: var(--primary); color: var(--primary-foreground);
      border: 1px solid transparent; border-radius: var(--radius-sm);
      padding: 6px 12px; font-size: var(--font-size-sm); font-weight: 600;
      cursor: pointer; transition: opacity .12s ease, background .12s ease;
      font-family: inherit;
    }
    .ui-btn:hover:not(:disabled) { opacity: 0.9; }
    .ui-btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .ui-btn:focus-visible { outline: 2px solid var(--ring); outline-offset: 1px; }
    .ui-btn-secondary {
      background: var(--secondary); color: var(--secondary-foreground);
      border: 1px solid var(--border);
    }
    .ui-btn-secondary:hover:not(:disabled) { background: var(--card); }
    .ui-btn-ghost {
      background: transparent; color: var(--foreground);
      border: 1px solid transparent;
    }
    .ui-btn-ghost:hover:not(:disabled) { background: var(--muted-bg); }
    .ui-btn-destructive {
      background: var(--destructive); color: var(--destructive-foreground);
    }
    .ui-btn-sm { padding: 3px 9px; font-size: var(--font-size-xs); }

    .ui-input, .ui-textarea, .ui-select {
      background: var(--input); color: var(--foreground);
      border: 1px solid var(--border); border-radius: var(--radius-sm);
      padding: 6px 10px; font-size: var(--font-size-sm); font-family: inherit;
      width: 100%; outline: none;
    }
    .ui-input:focus, .ui-textarea:focus, .ui-select:focus { border-color: var(--primary); box-shadow: 0 0 0 2px var(--ring); }
    .ui-textarea { resize: vertical; min-height: 36px; line-height: 1.4; }

    .ui-badge {
      display: inline-flex; align-items: center; gap: 3px;
      font-size: var(--font-size-xs); padding: 2px 7px; border-radius: 999px;
      background: var(--muted-bg); color: var(--muted-foreground);
      border: 1px solid var(--border); white-space: nowrap;
    }
    .ui-badge-accent { background: var(--accent-bg); color: var(--accent-foreground); border-color: var(--accent-bg); }
    .ui-badge-warn { color: var(--warn); }
    .ui-badge-err { color: var(--err); border-color: rgba(240,128,128,.3); }

    .ui-divider { border: 0; border-top: 1px solid var(--border); margin: var(--space-4) 0; }

    .ui-row { display: flex; gap: var(--space-2); align-items: center; flex-wrap: wrap; }
    .ui-stack { display: flex; flex-direction: column; gap: var(--space-2); }
    .ui-grow { flex: 1; min-width: 0; }
    .ui-muted { color: var(--muted-foreground); }
    .ui-meta { font-size: var(--font-size-xs); color: var(--muted-foreground); }

    .ui-kbd {
      display: inline-block; font-family: ui-monospace, Menlo, monospace;
      font-size: 10px; padding: 1px 5px; border-radius: 3px;
      background: var(--muted-bg); border: 1px solid var(--border); color: var(--muted-foreground);
    }

    /* Toasts stack in the top-right and fade out at the end of their
       lifetime. Replaces the ad-hoc inline-styled toast we used before. */
    .ui-toast-stack {
      position: fixed; top: 20px; right: 20px; z-index: 99;
      display: flex; flex-direction: column; gap: var(--space-2);
      max-width: 360px; pointer-events: none;
    }
    .ui-toast {
      padding: 10px 14px; border-radius: var(--radius); font-size: 13px;
      line-height: 1.4; box-shadow: var(--shadow); pointer-events: auto;
      transition: opacity .35s ease, transform .35s ease;
    }
    .ui-toast-ok { background: #1a3a2a; color: #7be59c; border: 1px solid #2d5b40; }
    .ui-toast-err { background: #3a1a1a; color: #f08a8a; border: 1px solid #5b2d2d; }
    .ui-toast-leaving { opacity: 0; transform: translateX(8px); }

    /* (?) help marker for obscure terms. Hover shows a small tooltip with
       an explanation. Use uiHelp(text) to render. */
    .ui-help {
      display: inline-flex; align-items: center; justify-content: center;
      width: 14px; height: 14px; border-radius: 50%;
      background: var(--muted-bg); border: 1px solid var(--border);
      color: var(--muted-foreground); font-size: 10px; font-weight: 700;
      margin-left: 4px; cursor: help; position: relative; user-select: none;
      vertical-align: middle;
    }
    .ui-help:hover { color: var(--accent-foreground); background: var(--accent-bg); border-color: var(--accent-bg); }
    .ui-help:hover .ui-help-tip { display: block; }
    .ui-help .ui-help-tip {
      display: none; position: absolute; bottom: calc(100% + 6px); left: 50%;
      transform: translateX(-50%); z-index: 100;
      background: var(--popover); color: var(--popover-foreground);
      border: 1px solid var(--border); border-radius: var(--radius);
      padding: 8px 10px; font-size: 12px; font-weight: 400;
      width: max-content; max-width: 280px;
      box-shadow: var(--shadow); cursor: default; line-height: 1.4;
      text-align: left; white-space: normal;
    }

    /* Task list — rows have a clear hover affordance and a settled
       baseline grid (10px vertical pad keeps line-height aligned with
       checkbox baseline). */
    .ui-task-list { list-style: none; padding: 0; margin: 0; border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; }
    .ui-task-row {
      display: flex; gap: var(--space-3); align-items: flex-start;
      padding: 10px var(--space-3); border-bottom: 1px solid var(--border);
      transition: background .12s ease;
    }
    .ui-task-row:last-child { border-bottom: 0; }
    .ui-task-row:hover { background: var(--muted-bg); }
    .ui-task-check { margin-top: 4px; cursor: pointer; }
    .ui-task-title { font-weight: 500; font-size: var(--font-size-sm); }

    /* Page-chat composer (Tasks/Memory/Suggestions inline send-to-agent) */
    .page-chat .page-chat-input { /* already laid out inline; promote to token-driven */
      background: var(--input); color: var(--foreground);
      border: 1px solid var(--border); border-radius: var(--radius-sm);
    }
    .page-chat .page-chat-input:focus { border-color: var(--primary); box-shadow: 0 0 0 2px var(--ring); outline: none; }
    .page-chat .page-chat-send {
      background: var(--primary); color: var(--primary-foreground);
      border: 0; border-radius: var(--radius-sm); padding: 6px 14px;
      font-weight: 600; font-size: var(--font-size-sm); cursor: pointer;
    }
    .page-chat .page-chat-send:hover:not(:disabled) { opacity: 0.9; }
    .page-chat .page-chat-send:disabled { opacity: 0.5; cursor: not-allowed; }
    ${shellStyles}
    ${dashboardPluginStyles}
  </style>
</head>
<body>
<div class="app">
  ${dashboardNavigation(enabledPlugins)}
  <div class="workspace">
  <header class="workspace-header">
    <button type="button" id="menuToggle" aria-controls="appNavigation" aria-expanded="false" aria-label="Toggle navigation">☰</button>
    <h1 id="pageTitle">Chat</h1>
    <span id="status" class="status" aria-live="polite">Connecting…</span>
  </header>
  <div class="body">
    <aside class="sidebar" id="sidebar">
      <header class="sub">
        <h2 id="sidebarTitle">Sessions</h2>
        <button class="add" id="newSession">+ New</button>
      </header>
      <ul id="sidebarList"></ul>
    </aside>
    <section class="main" id="main" aria-label="Workspace"></section>
  </div>
  </div>
</div>
<script>
const state = {
  tab: "chat",
  sessionId: null,
  activeRequestId: null,
  activeRequestStage: null,
  activeRequestError: null,
  activeRequestMissingSince: null,
  activeRequestText: "",
  activeRequestModel: "",
  freshChatRequested: new URLSearchParams(window.location.search).get("onboarding") === "1",
  sessions: [],
  agentId: "main",
  channel: "local",
  from: "browser",
  messages: [],
  health: null,
  review: {
    q: "",
    kind: "all",
    sort: "oldest",
    items: [],
    nextCursor: null,
    total: 0,
    byKind: {},
    summary: null,
    requestGeneration: 0,
    loadingAppend: false
  }
};

${isProtectedMemory.toString()}
${isSavedMemory.toString()}
const $ = (id) => document.getElementById(id);
const main = $("main");
const sidebar = $("sidebar");
const sidebarList = $("sidebarList");
const sidebarTitle = $("sidebarTitle");
const newBtn = $("newSession");

document.querySelectorAll("nav button[data-tab]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const url = new URL(window.location.href);
    for (const key of ["session", "request", "compose", "suggestion", "pending", "onboarding"]) url.searchParams.delete(key);
    url.searchParams.set("tab", btn.dataset.tab);
    history.pushState(null, "", url);
    switchTab(btn.dataset.tab);
  });
});
function closeNavigation() {
  $("appNavigation").classList.remove("open");
  $("menuToggle").setAttribute("aria-expanded", "false");
}
$("menuToggle").onclick = () => {
  const open = $("appNavigation").classList.toggle("open");
  $("menuToggle").setAttribute("aria-expanded", String(open));
};
document.addEventListener("keydown", event => { if (event.key === "Escape") closeNavigation(); });
document.addEventListener("click", event => {
  if (!$("appNavigation").contains(event.target) && !$("menuToggle").contains(event.target)) closeNavigation();
});
async function restoreHistoryLocation() {
  const generation = (state.historyRestorationGeneration ?? 0) + 1;
  state.historyRestorationGeneration = generation;
  const search = window.location.search;
  const isCurrent = () => state.historyRestorationGeneration === generation && window.location.search === search;
  const requestedTab = new URLSearchParams(search).get("tab");
  const tab = VALID_TABS.has(requestedTab) ? requestedTab : "chat";
  await switchTab(tab, { historyMode: "none" });
  if (!isCurrent()) return;
  const session = deepLinkSessionId(search);
  if (tab === "chat" && session) {
    const opened = await openSessionDeepLink(session, deepLinkRequestId(search), isCurrent);
    if (!opened && isCurrent()) {
      Object.assign(state, {
        sessionId: null, messages: [], agentId: "main", channel: "local", from: "browser-" + Date.now(),
        activeRequestId: null, activeRequestStage: null, activeRequestError: null,
        activeRequestText: "", activeRequestModel: "", activeRequestMissingSince: null,
        freshChatRequested: true, guidedFlow: null
      });
      renderChat();
    }
  }
}
window.addEventListener("popstate", restoreHistoryLocation);
document.getElementById("setupBtn").onclick = () => { window.location.href = "/setup"; };

// Small, dependency-free Markdown renderer for chat replies. It is block-aware
// so table syntax and list markers inside fenced code remain literal. Raw HTML
// is always escaped before any known-safe tags are created below.
// No backtick characters in this function's source so it can live inside the
// dashboard's outer template literal without escaping wars.
const BT = String.fromCharCode(96);
const FENCE = BT + BT + BT;
const INLINE_RE = new RegExp(BT + "([^" + BT + "\\\\n]+)" + BT, "g");
const FENCE_OPEN_RE = new RegExp("^ {0,3}" + FENCE + "([A-Za-z0-9_-]+)?\\\\s*$");
const FENCE_CLOSE_RE = new RegExp("^ {0,3}" + FENCE + "\\\\s*$");
const INLINE_TOKEN_OPEN = String.fromCharCode(0xE000);
const INLINE_TOKEN_CLOSE = String.fromCharCode(0xE001);

// Decide whether a markdown link target may become an href, and return the
// attribute-safe value if so. Parse with the URL parser rather than a regex:
// "java\\tscript:alert(1)" and "  javascript:alert(1)" both defeat naive
// prefix checks, and the parser normalizes them before we look at .protocol.
// The input arrives already HTML-escaped (renderMarkdown escapes first), so
// the entities we introduced are decoded before parsing and the parsed href is
// re-escaped on the way out.
function safeLinkHref(rawUrl) {
  const decoded = String(rawUrl)
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
  if (["/fleet", "/setup", "/?tab=coding-agents", "/?tab=memory", "/?tab=get-started", "/?tab=computer-use", "/?tab=nodes"].includes(decoded)) return escapeHtml(decoded);
  if (/^\\/api\\/media\\/med_[a-f0-9]{16,32}$/.test(decoded)) return escapeHtml(decoded);
  let parsed;
  try { parsed = new URL(decoded); } catch (e) { return null; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return escapeHtml(parsed.href);
}

function safeMediaSrc(rawUrl) {
  const decoded = String(rawUrl ?? "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
  if (!decoded) return null;
  if (/^\\/api\\/media\\/med_[a-f0-9]{16,32}$/.test(decoded)) return escapeHtml(decoded);
  let parsed;
  try { parsed = new URL(decoded); } catch (e) { return null; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return escapeHtml(parsed.href);
}

function renderInlineMarkdown(input) {
  let s = String(input ?? "");
  const codeSpans = [];
  s = s.replace(INLINE_RE, (_, code) => {
    const token = INLINE_TOKEN_OPEN + codeSpans.length + INLINE_TOKEN_CLOSE;
    codeSpans.push('<code class="md-inline">' + code + '</code>');
    return token;
  });

  // Images ![alt](url). Tokenized before emphasis/link rules so underscores in
  // media IDs or URLs are never rewritten as italics or nested links.
  const mediaSpans = [];
  s = s.replace(/!\\[([^\\]]*)\\]\\(([^\\s)]+)\\)/g, (whole, alt, rawUrl) => {
    const src = safeMediaSrc(rawUrl);
    if (!src) return whole;
    const token = INLINE_TOKEN_OPEN + "M" + mediaSpans.length + INLINE_TOKEN_CLOSE;
    const caption = alt ? '<figcaption class="md-media-caption">' + alt + '</figcaption>' : "";
    mediaSpans.push('<figure class="md-media-figure"><a class="md-media-link" href="' + src + '" target="_blank" rel="noopener noreferrer"><img class="md-media-img" src="' + src + '" alt="' + alt + '" loading="lazy"></a>' + caption + '</figure>');
    return token;
  });

  s = s.replace(/\\*\\*([^*\\n]+)\\*\\*/g, "<strong>$1</strong>");
  s = s.replace(/~~([^~\\n]+)~~/g, "<s>$1</s>");
  s = s.replace(/(?<!\\w)\\*([^*\\n]+?)\\*(?!\\w)/g, "<em>$1</em>");
  s = s.replace(/(?<!\\w)_([^_\\n]+?)_(?!\\w)/g, "<em>$1</em>");

  // Links [text](url). The URL is parsed, not pattern-matched: only http(s)
  // or safe hub media routes become an anchor; unsafe or malformed targets remain literal text.
  s = s.replace(/\\[([^\\]]+)\\]\\(([^\\s)]+)\\)/g, (whole, text, rawUrl) => {
    const href = safeLinkHref(rawUrl);
    if (!href) return whole;
    return '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + text + '</a>';
  });

  for (let i = 0; i < mediaSpans.length; i += 1) {
    s = s.replace(INLINE_TOKEN_OPEN + "M" + i + INLINE_TOKEN_CLOSE, mediaSpans[i]);
  }
  for (let i = 0; i < codeSpans.length; i += 1) {
    s = s.replace(INLINE_TOKEN_OPEN + i + INLINE_TOKEN_CLOSE, codeSpans[i]);
  }
  return s;
}

function splitMarkdownTableRow(line) {
  let source = String(line ?? "").trim();
  if (source.startsWith("|")) source = source.slice(1);
  if (source.endsWith("|") && !source.endsWith("\\\\|")) source = source.slice(0, -1);
  const cells = [];
  let cell = "";
  let inCode = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "\\\\" && source[i + 1] === "|") {
      cell += "|";
      i += 1;
    } else if (ch === BT) {
      inCode = !inCode;
      cell += ch;
    } else if (ch === "|" && !inCode) {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += ch;
    }
  }
  cells.push(cell.trim());
  return cells;
}

function markdownTableAlignments(line) {
  const cells = splitMarkdownTableRow(line);
  if (cells.length < 2 || !cells.every((cell) => /^:?-{3,}:?$/.test(cell))) return null;
  return cells.map((cell) => cell.startsWith(":") && cell.endsWith(":")
    ? "center"
    : cell.endsWith(":") ? "right" : "left");
}

function renderMarkdownTable(headers, alignments, rows) {
  const classFor = (alignment) => alignment === "center"
    ? ' class="md-align-center"'
    : alignment === "right" ? ' class="md-align-right"' : "";
  const head = headers.map((cell, i) => '<th' + classFor(alignments[i]) + '>' + renderInlineMarkdown(cell) + '</th>').join("");
  const body = rows.map((row) => {
    const normalized = Array.from({ length: headers.length }, (_, i) => row[i] ?? "");
    return "<tr>" + normalized.map((cell, i) => '<td' + classFor(alignments[i]) + '>' + renderInlineMarkdown(cell) + '</td>').join("") + "</tr>";
  }).join("");
  return '<div class="md-table-wrap"><table class="md-table"><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table></div>';
}

function renderMarkdown(input) {
  if (!input) return "";
  // Escape HTML first. All HTML emitted after this point is a fixed tag or a
  // URL accepted and re-escaped by safeLinkHref.
  const escaped = String(input).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const lines = escaped.split(/\\n/);
  const blocks = [];
  let paragraph = [];
  let listTag = null;
  let listStart = 1;
  let listItems = [];

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    blocks.push("<p>" + paragraph.map(renderInlineMarkdown).join("<br>") + "</p>");
    paragraph = [];
  };
  const flushList = () => {
    if (!listTag) return;
    blocks.push("<" + listTag + (listTag === "ol" && listStart !== 1 ? ' start="' + listStart + '"' : "") + ">" + listItems.map((item) => "<li>" + renderInlineMarkdown(item) + "</li>").join("") + "</" + listTag + ">");
    listTag = null;
    listItems = [];
  };
  const flushText = () => { flushParagraph(); flushList(); };

  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    const fence = FENCE_OPEN_RE.exec(line);
    if (fence) {
      flushText();
      const code = [];
      i += 1;
      while (i < lines.length && !FENCE_CLOSE_RE.test(lines[i])) {
        code.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const langClass = fence[1] ? "md-code-block lang-" + fence[1] : "md-code-block";
      blocks.push('<pre class="md-code"><code class="' + langClass + '">' + code.join("\\n") + '</code></pre>');
      continue;
    }

    if (!line.trim()) {
      flushText();
      i += 1;
      continue;
    }

    const headers = line.includes("|") ? splitMarkdownTableRow(line) : [];
    const alignments = i + 1 < lines.length ? markdownTableAlignments(lines[i + 1]) : null;
    if (headers.length >= 2 && alignments && alignments.length === headers.length) {
      flushText();
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        const row = splitMarkdownTableRow(lines[i]);
        if (row.length < 2) break;
        rows.push(row);
        i += 1;
      }
      blocks.push(renderMarkdownTable(headers, alignments, rows));
      continue;
    }

    const heading = /^(#{1,6})\\s+(.*)$/.exec(line);
    if (heading) {
      flushText();
      const level = Math.min(6, heading[1].length + 1);
      blocks.push("<h" + level + ">" + renderInlineMarkdown(heading[2]) + "</h" + level + ">");
      i += 1;
      continue;
    }

    if (/^ {0,3}(?:-{3,}|_{3,}|\\*{3,})\\s*$/.test(line)) {
      flushText();
      blocks.push("<hr>");
      i += 1;
      continue;
    }

    if (line.startsWith("&gt;")) {
      flushText();
      const quote = [];
      while (i < lines.length && lines[i].startsWith("&gt;")) {
        quote.push(lines[i].replace(/^&gt; ?/, ""));
        i += 1;
      }
      blocks.push("<blockquote><p>" + quote.map(renderInlineMarkdown).join("<br>") + "</p></blockquote>");
      continue;
    }

    const unordered = /^ {0,3}[-*+]\\s+(.*)$/.exec(line);
    const ordered = /^ {0,3}(\\d+)[.)]\\s+(.*)$/.exec(line);
    if (unordered || ordered) {
      flushParagraph();
      const nextTag = unordered ? "ul" : "ol";
      if (listTag && listTag !== nextTag) flushList();
      if (!listTag && ordered) listStart = Math.min(2147483647, Number(ordered[1]));
      listTag = nextTag;
      listItems.push(unordered ? unordered[1] : ordered[2]);
      i += 1;
      continue;
    }

    flushList();
    paragraph.push(line);
    i += 1;
  }

  flushText();
  return blocks.join("");
}

// Small chat composer surface that any tab can embed at the top so the
// user can talk to the agent without leaving the structured view. The
// reply appears inline below the input; the optional onAfterSend hook
// re-runs the host tab's render to pick up state changes (e.g. a new
// task the agent just created via add_task).
function renderPageChatComposer(host, { placeholder = "Talk to your agent…", onAfterSend } = {}) {
  if (!host) return;
  host.innerHTML = \`
    <form class="page-chat" style="display:flex; gap:6px; margin-bottom:14px; align-items:flex-start;">
      <textarea class="page-chat-input" rows="1" placeholder="\${escapeHtml(placeholder)}" style="flex:1; min-width:200px; resize:vertical; padding:8px 10px; font:inherit;"></textarea>
      <button type="submit" class="page-chat-send">Send</button>
    </form>
    <div class="page-chat-reply" style="display:none;"></div>
  \`;
  const form = host.querySelector("form.page-chat");
  const input = host.querySelector(".page-chat-input");
  const sendBtn = host.querySelector(".page-chat-send");
  const reply = host.querySelector(".page-chat-reply");
  input.addEventListener("input", () => {
    input.style.height = "auto";
    input.style.height = Math.min(180, input.scrollHeight) + "px";
  });
  input.addEventListener("keydown", (e) => {
    if (shouldSubmitComposerKey(e)) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    sendBtn.disabled = true;
    reply.style.display = "block";
    reply.innerHTML = '<div class="muted" style="padding:10px 12px;">Thinking…</div>';
    const requestId = newChatRequestId();
    let streamedText = "";
    const showStreamedReply = (model = "") => {
      reply.innerHTML = \`
        <div class="card" style="padding:12px; margin-bottom:14px;">
          <div class="muted" style="font-size:11px; margin-bottom:6px;">openagi\${model ? " → " + escapeHtml(model) : " is replying…"}</div>
          <div>\${renderMarkdown(streamedText)}</div>
          <div class="muted" style="margin-top:8px; font-size:11px;">Response is still streaming…</div>
        </div>
      \`;
    };
    try {
      const result = await postMessageStream({
        text,
        channel: state.channel ?? "local",
        from: state.from ?? "browser",
        agentId: state.agentId,
        sessionId: state.sessionId,
        metadata: { requestId, requestSource: "page-chat" }
      }, (event, data) => {
        if (event === "session" && data?.id) state.sessionId = data.id;
        if (event === "delta" && typeof data?.text === "string") {
          streamedText = data.reset === true ? data.text : streamedText + data.text;
          showStreamedReply(data.model ?? "");
        } else if ((event === "status" || event === "heartbeat") && !streamedText) {
          const label = data?.stage === "tool" ? "Using tools…" : data?.stage === "saving" ? "Saving the answer…" : "Thinking…";
          reply.innerHTML = '<div class="muted" style="padding:10px 12px;">' + label + '</div>';
        }
      });
      if (result.session?.id) state.sessionId = result.session.id;
      const continueHref = "/?tab=chat" + (state.sessionId ? "&session=" + encodeURIComponent(state.sessionId) : "");
      reply.innerHTML = \`
        <div class="card" style="padding:12px; margin-bottom:14px;">
          <div class="muted" style="font-size:11px; margin-bottom:6px;">openagi → \${escapeHtml(result.model?.model ?? "")}</div>
          <div>\${renderMarkdown(result.reply ?? "")}</div>
          <div style="margin-top:8px; font-size:11px;"><a href="\${escapeHtml(continueHref)}">continue in chat →</a></div>
        </div>
      \`;
      input.value = "";
      input.style.height = "auto";
      if (typeof onAfterSend === "function") {
        try { await onAfterSend(result); } catch { /* ignore */ }
      }
    } catch (err) {
      reply.innerHTML = \`<div class="card err" style="padding:10px 12px;">\${escapeHtml(err.message)}</div>\`;
    } finally {
      sendBtn.disabled = false;
    }
  });
}

// Only an unmodified Return submits a chat draft. Shift+Return is left to the
// textarea so it inserts a newline; composition events must also reach the IME.
function shouldSubmitComposerKey(e) {
  return e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey
    && !e.isComposing && e.keyCode !== 229;
}

function showToast(msg, ok = true) {
  // Stack toasts when multiple fire close together — the toast-stack
  // container is shared so they don't pile up at one position.
  let host = document.getElementById("toastStack");
  if (!host) {
    host = document.createElement("div");
    host.id = "toastStack";
    host.className = "ui-toast-stack";
    document.body.appendChild(host);
  }
  const t = document.createElement("div");
  t.className = "ui-toast " + (ok ? "ui-toast-ok" : "ui-toast-err");
  t.textContent = msg;
  host.appendChild(t);
  // Fade-out at 4s, remove at 4.5s so the transition has time.
  setTimeout(() => t.classList.add("ui-toast-leaving"), 4000);
  setTimeout(() => t.remove(), 4500);
}

// Accepting an MCP suggestion has three real endings, and the accept
// response now reports which one happened (connected + connectError).
// Say the true one — claiming "connected" for a server that never answered
// sent people to the MCP tab to find it sitting there disconnected.
function mcpAcceptMessage(res) {
  const name = res.registered;
  if (res.connectError) return "Registered " + name + " — connect failed: " + res.connectError;
  if (res.connected) return "✓ MCP " + name + " connected — opening MCP tab";
  return "Registered " + name + " — not connected yet (may need authorization)";
}

newBtn.addEventListener("click", async () => {
  if (state.tab === "chat") {
    state.sessionId = null;
    state.messages = [];
    state.activeRequestId = null;
    state.activeRequestStage = null;
    state.activeRequestError = null;
    state.activeRequestMissingSince = null;
    state.freshChatRequested = true;
    state.guidedFlow = null;
    state.chatDraft = "";
    state.from = "browser-" + Date.now();
    renderTab();
  } else if (state.tab === "cron") {
    openCronComposer();
  } else if (state.tab === "skills") {
    // Triggers both miners (pattern + session) and shows scanned/found
    // counts so the user sees the system working even when nothing landed.
    const original = newBtn.textContent;
    newBtn.disabled = true;
    newBtn.textContent = "Mining…";
    try {
      const result = await postJson("/skills/mine", {});
      const p = result.pattern ?? {};
      const s = result.session ?? {};
      const totalNew = (p.candidates ?? 0) + (s.candidates ?? 0);
      const summary = totalNew > 0
        ? \`✨ \${totalNew} new candidate\${totalNew > 1 ? "s" : ""} — Pattern: \${p.candidates ?? 0}/\${p.mined ?? 0} · Session: \${s.candidates ?? 0}/\${s.mined ?? 0}\`
        : \`Mining done — Pattern: scanned \${p.mined ?? 0}, no new clusters · Session: scanned \${s.mined ?? 0}, no new clusters\`;
      showToast(summary, true);
      newBtn.textContent = totalNew > 0 ? \`✓ \${totalNew} new\` : "✓ Done";
      setTimeout(() => { newBtn.textContent = original; newBtn.disabled = false; }, 2400);
      await refreshSkills(true);
    } catch (err) {
      showToast("Mine failed: " + (err.message || String(err)), false);
      newBtn.textContent = "✗ Error";
      setTimeout(() => { newBtn.textContent = original; newBtn.disabled = false; }, 2400);
    }
  } else if (state.tab === "mcp") {
    openMcpComposer();
  }
});

function showSidebar(yes) {
  sidebar.style.display = yes ? "" : "none";
  document.querySelector(".body").classList.toggle("no-sidebar", !yes);
}

async function switchTab(tab, { historyMode = "push" } = {}) {
  const tabButton = document.querySelector('nav button[data-tab="' + CSS.escape(tab) + '"]');
  if (!tabButton) tab = "chat";
  else if (tabButton.dataset.plugin && tabButton.hidden) tab = "plugins";
  if (tab !== "activity") state.historyObserver?.disconnect();
  if (state.tab === "chat" && $("input")) state.chatDraft = $("input").value;
  const tabUrl = new URL(window.location.href);
  if (historyMode !== "none" && tabUrl.searchParams.get("tab") !== tab) {
    tabUrl.searchParams.set("tab", tab);
    // Initial URL normalization must keep incoming conversation and composer
    // handoffs. Only a new tab navigation clears the previous tab's handoff.
    if (historyMode === "push") {
      for (const key of ["session", "request", "compose", "pending"]) tabUrl.searchParams.delete(key);
      history.pushState(null, "", tabUrl);
    } else {
      history.replaceState(null, "", tabUrl);
    }
  }
  state.tab = tab;
  main.dataset.tab = tab;
  $("pageTitle").textContent = document.querySelector('nav button[data-tab="' + tab + '"] span')?.textContent || "Chat";
  document.querySelectorAll("nav button[data-tab]").forEach(button => {
    if (button.dataset.tab === tab) button.setAttribute("aria-current", "page"); else button.removeAttribute("aria-current");
  });
  const advanced = document.querySelector('nav button[data-tab="' + tab + '"]')?.closest("details");
  if (advanced) advanced.open = true;
  closeNavigation();
  syncNodesAutoRefresh();
  document.querySelectorAll("nav button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  if (tab === "chat") {
    showSidebar(state.sessions.length > 0);
    sidebarTitle.textContent = "Sessions";
    newBtn.textContent = "+ New";
    await refreshSessions();
    if (state.tab !== "chat") return;
    // A bare Chat open should look like chat history, not an unexplained blank
    // composer. Select the newest human-facing session unless the user
    // explicitly pressed + New or a specific ?session= handoff is about to be
    // resolved. Background cron/autopilot transcripts stay out of this choice.
    const requestedSession = deepLinkSessionId(window.location.search);
    if (!state.sessionId && !state.freshChatRequested && !requestedSession) {
      const latest = latestInteractiveSession(state.sessions);
      if (latest) await loadSession(latest.id);
    }
  } else if (tab === "plugins" || tabButton?.dataset.plugin) {
    showSidebar(false);
    await renderDashboardPluginTab(tab);
  } else if (tab === "supervisor") {
    showSidebar(false);
    renderSupervisor();
  } else if (tab === "get-started") {
    showSidebar(false);
    renderGettingStarted();
  } else if (tab === "cron") {
    showSidebar(true);
    sidebarTitle.textContent = "Schedules";
    newBtn.textContent = "+ Schedule";
    await refreshCron();
  } else if (tab === "skills") {
    showSidebar(true);
    sidebarTitle.textContent = "Skills";
    newBtn.textContent = "✨ Mine now";
    state.skillsMineButton = true;
    await refreshSkills();
  } else if (tab === "mcp") {
    showSidebar(true);
    sidebarTitle.textContent = "MCP Servers";
    newBtn.textContent = "+ Register";
    await refreshMcp();
  } else if (tab === "agents") {
    showSidebar(false);
    await renderAgents();
  } else if (tab === "coding-agents") {
    showSidebar(false);
    await renderCodingAgents();
  } else if (tab === "memory") {
    showSidebar(false);
    await renderMemory();
  } else if (tab === "nodes") {
    showSidebar(false);
    await renderNodes();
  } else if (tab === "channels") {
    showSidebar(false);
    await renderChannels();
  } else if (tab === "budget") {
    showSidebar(false);
    await renderBudget();
  } else if (tab === "outcomes") {
    showSidebar(false);
    await renderOutcomes();
  } else if (tab === "scrutiny") {
    showSidebar(false);
    await renderScrutiny();
  } else if (tab === "health") {
    showSidebar(false);
    await renderHealth();
  } else if (tab === "activity") {
    showSidebar(false);
    await renderActivity();
  } else if (tab === "computer-use") {
    showSidebar(false);
    await renderComputerUse();
  } else if (tab === "today") {
    showSidebar(false);
    await renderToday();
  } else if (tab === "review") {
    showSidebar(false);
    await renderReview();
  } else if (tab === "approvals") {
    showSidebar(false);
    await renderApprovals();
  } else if (tab === "tasks") {
    showSidebar(false);
    await renderTasks();
  } else if (tab === "integrations") {
    showSidebar(false);
    await renderIntegrations();
  } else if (tab === "suggestions") {
    showSidebar(false);
    await renderSuggestions();
  }
  renderTab();
}

function renderTab() {
  if (state.tab === "chat") return renderChat();
  // for other tabs, sidebar interaction drives main pane
}

async function refreshSessions() {
  const sessions = await fetchJson("/sessions");
  state.sessions = sessions;
  // A session refresh can finish after the user has switched to another tab.
  // Keep the cached list current, but never replace another tab's sidebar.
  if (state.tab !== "chat") return sessions;
  showSidebar(sessions.length > 0);
  sidebarList.innerHTML = "";
  if (sessions.length === 0) {
    sidebarList.innerHTML = '<li class="empty">No sessions yet</li>';
  }
  for (const s of sessions) {
    const li = document.createElement("li");
    li.className = state.sessionId === s.id ? "active" : "";
    const label = s.title || s.lastMessage || "New conversation";
    const updated = new Date(s.updatedAt);
    const subtitle = Number.isNaN(updated.getTime()) ? "Saved conversation" : updated.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    li.innerHTML = \`<div class="title">\${escapeHtml(label.length > 65 ? label.slice(0, 65) + "…" : label)}</div><div class="preview">\${escapeHtml(subtitle)}</div>\`;
    li.addEventListener("click", () => loadSession(s.id));
    sidebarList.appendChild(li);
  }
  return sessions;
}

async function loadSession(id) {
  state.sessionId = id;
  state.freshChatRequested = false;
  state.guidedFlow = null;
  state.chatDraft = "";
  const session = await fetchJson("/sessions/" + encodeURIComponent(id));
  // Sidebar clicks can race. If B (or + New) was selected while A's history
  // was in flight, A's late response must not overwrite B's conversation.
  if (state.tab !== "chat" || state.sessionId !== id) return false;
  const resolvedId = session?.id || id;
  state.sessionId = resolvedId;
  state.messages = session.messages ?? [];
  state.activeRequestId = latestChatRequestId(state.messages);
  state.activeRequestStage = null;
  state.activeRequestError = null;
  state.activeRequestMissingSince = null;
  state.activeRequestText = "";
  state.activeRequestModel = "";
  state.channel = state.messages[0]?.channel ?? "local";
  state.from = state.messages[0]?.from ?? "browser";
  await refreshSessions();
  if (state.tab !== "chat" || state.sessionId !== resolvedId) return false;
  renderChat();
  return true;
}

function latestInteractiveSession(sessions) {
  if (!Array.isArray(sessions)) return null;
  return sessions.find((session) => {
    const id = String(session?.id ?? "").toLowerCase();
    return id && !id.startsWith("autopilot:") && !id.startsWith("cron:");
  }) ?? null;
}

// Read the session id out of a chat deep link. The Quick Ask popover's
// "Continue in chat" button opens /?tab=chat&session=<id>&token=... where <id>
// is the server-side session the ask already created ("overlay:user:main"), so
// the handoff carries the real conversation instead of replaying text: full
// history, the screen context that was attached, and answers far longer than
// any URL could hold. Returns null for anything that is not a usable id so the
// caller falls through to a normal fresh chat.
function deepLinkSessionId(search) {
  try {
    const raw = new URLSearchParams(search).get("session");
    const id = (raw ?? "").trim();
    return id === "" ? null : id;
  } catch {
    return null;
  }
}

function deepLinkRequestId(search) {
  try {
    const raw = new URLSearchParams(search).get("request");
    const id = (raw ?? "").trim();
    return id === "" ? null : id;
  } catch {
    return null;
  }
}

// Land the user on the conversation named by the deep link. Returns true when
// the thread was actually loaded, false when we said so and left them on a
// fresh chat instead.
async function openSessionDeepLink(id, requestId = null, isCurrent = () => true) {
  let session = null;
  // The popup knows the session id before it opens POST /message, specifically
  // so its handoff is available while work is running. If the user clicks in
  // the tiny interval before the daemon persists the user turn, retry this
  // named request rather than declaring its brand-new session "gone".
  const attempts = requestId ? 4 : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (!isCurrent()) return false;
    try {
      session = await fetchJson("/sessions/" + encodeURIComponent(id));
    } catch (err) {
      if (!isCurrent()) return false;
      if (attempt === attempts - 1) {
        showToast("Could not open that conversation: " + err.message, false);
        return false;
      }
    }
    if (!isCurrent()) return false;
    const candidateMessages = Array.isArray(session?.messages) ? session.messages : [];
    const requestedTurnIsPresent = !requestId || candidateMessages.some((message) => {
      const metadata = message?.metadata;
      const value = metadata?.requestId ?? metadata?.request?.id;
      return typeof value === "string" && value.trim() === requestId;
    });
    // A reused overlay session already has old messages. Do not mistake that
    // history for the new handoff: wait briefly for this exact request to be
    // persisted, then adopt it as a durable queued request below.
    if (candidateMessages.length > 0 && requestedTurnIsPresent) break;
    if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
  }
  const messages = Array.isArray(session && session.messages) ? session.messages : [];
  // GET /sessions/:id answers with an empty shell for an id it has never seen
  // (agent-store getSession returns a default rather than 404ing), so "no
  // messages" is exactly how a purged or mistyped deep link looks. Say that,
  // rather than rendering an empty thread that looks identical to the bug this
  // whole deep link exists to fix.
  if (messages.length === 0 && !requestId) {
    state.sessionId = null;
    state.messages = [];
    showToast("That conversation is no longer available — starting a new one.", false);
    return false;
  }
  state.sessionId = (session && session.id) || id;
  state.freshChatRequested = false;
  state.messages = messages;
  state.activeRequestId = requestId;
  if (!state.activeRequestId) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const value = messages[i]?.metadata?.requestId ?? messages[i]?.metadata?.request?.id;
      if (typeof value === "string" && value.trim()) {
        state.activeRequestId = value.trim();
        break;
      }
    }
  }
  state.activeRequestStage = null;
  state.activeRequestError = null;
  state.activeRequestText = "";
  state.activeRequestModel = "";
  const requestedTurnIsPresent = Boolean(requestId && messages.some((message) => {
    const metadata = message?.metadata;
    const value = metadata?.requestId ?? metadata?.request?.id;
    return typeof value === "string" && value.trim() === requestId;
  }));
  // The popup can hand off before routing or a same-session queue reaches the
  // store. Keep that named request visibly queued, block duplicate sends, and
  // let the recovery poll reconcile it once its user/assistant records appear.
  state.activeRequestMissingSince = requestId && !requestedTurnIsPresent ? Date.now() : null;
  if (state.activeRequestMissingSince) state.activeRequestStage = "queued";
  // Keep replying on the channel the conversation started on. An overlay ask
  // is channel "overlay" / from "user"; sending the follow-up as local/browser
  // would compute a different session key and fork the thread in two.
  state.channel = (messages[0] && messages[0].channel) || "local";
  state.from = (messages[0] && messages[0].from) || "browser";
  await refreshSessions();
  if (!isCurrent()) return false;
  renderChat();
  return true;
}

function newChatRequestId() {
  try {
    if (globalThis.crypto?.randomUUID) return "req_" + globalThis.crypto.randomUUID().replaceAll("-", "");
  } catch { /* deterministic fallback below */ }
  return "req_" + Date.now().toString(36) + Math.random().toString(36).slice(2);
}

// Direct response streams outlive the DOM that started them. Only the request
// still selected in Chat may mutate visible conversation state; a completion
// for a session the user left remains durable on the server and is picked up
// from the session list/history instead.
function chatRequestOwnsVisibleState(current, sessionIds, requestId) {
  return current?.tab === "chat"
    && current?.activeRequestId === requestId
    && sessionIds.some((id) => Boolean(id) && current?.sessionId === id);
}

function messageRequestId(message) {
  const metadata = message?.metadata;
  const value = metadata?.requestId ?? metadata?.request?.id;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function messageRequestStatus(message) {
  const metadata = message?.metadata;
  const value = metadata?.requestStatus ?? metadata?.request?.status ?? metadata?.status;
  return typeof value === "string" ? value.toLowerCase() : null;
}

// Six provider hops can each consume the 120-second provider timeout. Thirty
// minutes leaves ample room for that plus tools while preventing a user turn
// stranded by a daemon crash from saying “working” and polling forever.
const CHAT_REQUEST_STALE_MS = 30 * 60 * 1000;
// A disconnected request is recoverable too: the daemon deliberately keeps a queued
// turn running after the direct HTTP stream drops. Keep reconciling its durable
// history until the same 30-minute stale cutoff used by every pending request.
const CHAT_REQUEST_LIVE_STAGES = ["queued", "routing", "accepted", "thinking", "model", "tool", "saving", "disconnected"];

function latestChatRequestId(messages) {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i -= 1) {
    const id = messageRequestId(messages[i]);
    if (id) return id;
  }
  return null;
}

function requestState(messages, requestId) {
  if (!requestId) return null;
  const userIndex = messages.findIndex((message) => message.role === "user" && messageRequestId(message) === requestId);
  if (userIndex < 0) return null;
  let laterIdentifiedRequest = false;
  for (let i = userIndex + 1; i < messages.length; i += 1) {
    const message = messages[i];
    const messageId = messageRequestId(message);
    if (message.role === "user" && messageId) {
      laterIdentifiedRequest = true;
      continue;
    }
    if (message.role !== "assistant") continue;
    // New records carry requestId on both sides. Legacy assistant records do
    // not, so adjacency remains the fallback only when no overlapping request
    // makes that inference ambiguous.
    if (messageId && messageId !== requestId) continue;
    if (!messageId && laterIdentifiedRequest) continue;
    const status = messageRequestStatus(message);
    if (status === "failed") return { status: "failed", message };
    return { status: "complete", message };
  }
  const userMessage = messages[userIndex];
  const createdAt = Date.parse(userMessage?.createdAt ?? "");
  if (Number.isFinite(createdAt) && Date.now() - createdAt > CHAT_REQUEST_STALE_MS) {
    return { status: "interrupted", message: userMessage };
  }
  return { status: "pending", message: userMessage };
}

function isPendingUserMessage(messages, index) {
  const message = messages[index];
  if (message?.role !== "user") return false;
  const id = messageRequestId(message);
  return Boolean(id && requestState(messages, id)?.status === "pending");
}

function activeChatRequestIsPending() {
  const id = state.activeRequestId || latestChatRequestId(state.messages);
  const persisted = requestState(state.messages, id);
  return persisted?.status === "pending"
    || (!persisted && Boolean(id) && CHAT_REQUEST_LIVE_STAGES.includes(state.activeRequestStage));
}

function chatStageLabel(stage) {
  return ({
    queued: "Queued",
    routing: "Choosing the right agent",
    accepted: "Request saved",
    thinking: "Thinking",
    model: "Waiting for the model",
    tool: "Using tools",
    saving: "Saving the answer",
    disconnected: "Connection lost — checking the saved request"
  })[stage] ?? "Working";
}

function renderChatRequestStatus() {
  const host = document.getElementById("chat-request-status");
  if (!host) return;
  const id = state.activeRequestId || latestChatRequestId(state.messages);
  const persisted = requestState(state.messages, id);
  const hasLiveProgress = CHAT_REQUEST_LIVE_STAGES.includes(state.activeRequestStage);
  const failed = state.activeRequestStage === "failed" || persisted?.status === "failed";
  const interrupted = state.activeRequestStage === "interrupted" || (!hasLiveProgress && persisted?.status === "interrupted");
  const pending = !failed && !interrupted && (persisted?.status === "pending" || hasLiveProgress);
  if (!failed && !interrupted && !pending) {
    host.innerHTML = "";
    return;
  }
  if (failed) {
    const persistedText = persisted?.message?.content;
    const detail = state.activeRequestError || persistedText || "The agent could not complete this request.";
    host.innerHTML = \`
      <div class="card err" style="padding:10px 12px; margin-bottom:10px;" role="status">
        <strong>Request failed.</strong> \${escapeHtml(detail)}
      </div>
    \`;
    return;
  }
  if (interrupted) {
    host.innerHTML = \`
      <div class="card warn-banner" style="padding:10px 12px; margin-bottom:10px;" role="status">
        <strong>Request interrupted.</strong> No completion was recorded. Review any task changes before retrying.
      </div>
    \`;
    return;
  }
  host.innerHTML = \`
    <div class="card" style="padding:10px 12px; margin-bottom:10px;" role="status" aria-live="polite">
      <span class="muted">◌ \${escapeHtml(chatStageLabel(state.activeRequestStage))}… This conversation updates automatically; you can keep this window open or come back later.</span>
    </div>
  \`;
}

let activeChatRefresh = null;
async function refreshActiveChatSession(id = state.sessionId, { force = false } = {}) {
  if (!id || state.tab !== "chat") return false;
  if (activeChatRefresh && !force) return activeChatRefresh;
  const request = (async () => {
    const session = await fetchJson("/sessions/" + encodeURIComponent(id));
    // The fetch may finish after a sidebar click or + New. Applying that stale
    // response would reopen the old conversation even though its stream handler
    // correctly detached, so verify the selection again at the async boundary.
    if (state.tab !== "chat" || state.sessionId !== id) return false;
    const messages = Array.isArray(session?.messages) ? session.messages : [];
    const before = state.messages.map((message) => message.id ?? [message.role, message.createdAt, message.content].join(":"))
      .join("|");
    const after = messages.map((message) => message.id ?? [message.role, message.createdAt, message.content].join(":"))
      .join("|");
    if (!force && before === after) return false;

    const draft = document.getElementById("input")?.value ?? "";
    const wasFocused = document.activeElement?.id === "input";
    state.sessionId = session?.id || id;
    state.messages = messages;
    state.channel = messages[0]?.channel ?? state.channel ?? "local";
    state.from = messages[0]?.from ?? state.from ?? "browser";
    const outcome = requestState(messages, state.activeRequestId);
    if (outcome) state.activeRequestMissingSince = null;
    else if (state.activeRequestId && CHAT_REQUEST_LIVE_STAGES.includes(state.activeRequestStage)) {
      // A disconnect can happen while this turn is still queued behind another
      // same-session turn, before AgentHost persists its user record. Remember
      // when it first went missing so polling recovers a late write but still
      // terminates at CHAT_REQUEST_STALE_MS after a daemon crash.
      state.activeRequestMissingSince ??= Date.now();
    }
    if (outcome?.status === "complete") {
      state.activeRequestStage = "complete";
      state.activeRequestError = null;
      state.activeRequestText = "";
      state.activeRequestModel = "";
    } else if (outcome?.status === "failed") {
      state.activeRequestStage = "failed";
      state.activeRequestText = "";
      state.activeRequestModel = "";
    } else if (outcome?.status === "interrupted") {
      state.activeRequestStage = "interrupted";
      state.activeRequestText = "";
      state.activeRequestModel = "";
    }
    renderChat();
    const input = document.getElementById("input");
    if (input && draft) {
      input.value = draft;
      input.dispatchEvent(new Event("input"));
      if (wasFocused) input.focus();
    }
    await refreshSessions();
    return true;
  })();
  activeChatRefresh = request;
  try { return await request; }
  finally { if (activeChatRefresh === request) activeChatRefresh = null; }
}

function renderChat() {
  main.innerHTML = \`
    <div id="chat-model-notice" hidden></div>
    <div id="chat-deeplink" style="margin-bottom:8px;"></div>
    <div id="chat-request-status"></div>
    <div class="thread" id="thread"></div>
    <form class="composer" id="composer">
      <textarea id="input" placeholder="Message your OpenAGI agent…" rows="1"></textarea>
      <button type="submit" id="send">Send</button>
    </form>
  \`;
  const thread = $("thread");
  if (state.messages.length === 0) {
    // First-run welcome card: when this user has never had any session
    // (just landed from /setup) and hasn't dismissed before, show the
    // 4 things worth doing next. localStorage dismiss persists across
    // sessions in the same browser; after the first real session exists,
    // we fall back to the lighter prompt automatically.
    const noSessions = (state.sessions ?? []).length === 0;
    let dismissed = false;
    try { dismissed = localStorage.getItem("openagi.welcomeDismissed") === "1"; } catch { /* ignore */ }
    const guided = GET_STARTED_FLOWS.find(flow => flow.id === state.guidedFlow);
    thread.innerHTML = guided
      ? '<div class="chat-welcome"><div class="eyebrow">Let’s take it one step at a time</div><h2>' + escapeHtml(guided.title) + '</h2><p>' + escapeHtml(guided.description) + '</p><p style="font-size:12px;">Your starter message is ready below. Edit it or press Send to begin.</p></div>'
      : (noSessions && !dismissed) ? renderFirstRunWelcome() : renderChatPlaceholder();
  }
  for (let i = 0; i < state.messages.length; i += 1) {
    appendMessage(state.messages[i], false, { pending: isPendingUserMessage(state.messages, i) });
  }
  renderStreamingAssistant();
  renderChatRequestStatus();
  thread.scrollTop = thread.scrollHeight;
  // Render a deep-link panel above the thread when the user arrived
  // here via a notification with ?suggestion=<id> or ?pending=<id>.
  // The panel is the in-chat surface for proactive suggestions and
  // agent-action approvals — clicking buttons here calls the same
  // backend endpoints the Suggestions tab does.
  renderChatDeepLink();
  // First-run welcome card click routing. Each card has a data-welcome-target
  // saying where it should send the user. Dismiss persists in localStorage
  // so it doesn't reappear next session.
  document.querySelectorAll("[data-welcome-target]").forEach((card) => {
    card.addEventListener("click", () => {
      const target = card.dataset.welcomeTarget;
      if (target === "integrations") switchTab("integrations");
      else if (target === "tasks") switchTab("tasks");
      else if (target === "capture") {
        showToast("Open the menu bar icon → Capture → Enable to turn on screen observation.", true);
      } else if (target === "chat-self") {
        const inp = $("input");
        if (inp) { inp.value = "What can you do?"; inp.focus(); inp.dispatchEvent(new Event("input")); }
      }
    });
  });
  document.getElementById("dismissWelcome")?.addEventListener("click", () => {
    try { localStorage.setItem("openagi.welcomeDismissed", "1"); } catch { /* ignore */ }
    const thread = $("thread");
    if (thread) thread.innerHTML = renderChatPlaceholder();
  });
  updateModelNotice();
  document.querySelectorAll("[data-starter]").forEach(button => {
    button.onclick = () => button.dataset.starter === "agents" ? switchTab("supervisor") : startGettingStartedChat(button.dataset.starter);
  });
  const input = $("input");
  input.value = state.chatDraft || "";
  try {
    const draft = sessionStorage.getItem("openagi.setupDraft");
    if (draft && state.messages.length === 0) { input.value = draft; sessionStorage.removeItem("openagi.setupDraft"); }
  } catch { /* browser storage unavailable */ }
  const composerBlocked = activeChatRequestIsPending();
  input.disabled = composerBlocked;
  $("send").disabled = composerBlocked;
  if (composerBlocked) input.placeholder = "Wait for the current request to finish…";
  // ?compose=<intent> seeds the input with a starter sentence so the user
  // can finish typing and Enter — agent picks up via add_task /
  // connect_catalog_mcp / etc tools. Menu-bar shortcuts and Computer
  // History use this to land in a ready-to-edit prompt.
  const composeIntent = new URLSearchParams(window.location.search).get("compose");
  if (composeIntent && (state.messages.length === 0 || composeIntent === "ask-history")) {
    const seed = ({
      "add-task": "Add a task: ",
      "add-mcp": "Connect this MCP: ",
      "schedule": "Remind me to ",
      "remember": "Remember that ",
      "ask-history": "Summarize what I was working on recently from my computer history, group it by workstream, and tell me where I left off."
    })[composeIntent];
    if (seed) {
      input.value = seed;
      input.dispatchEvent(new Event("input"));
      // Move caret to end so the user starts typing in the right spot.
      requestAnimationFrame(() => {
        input.setSelectionRange(seed.length, seed.length);
      });
      // Strip the query so reload / re-render doesn't re-seed.
      const url = new URL(window.location.href);
      url.searchParams.delete("compose");
      history.replaceState(null, "", url.toString());
    }
  }
  if (!composerBlocked) input.focus();
  input.addEventListener("input", () => {
    state.chatDraft = input.value;
    input.style.height = "auto";
    input.style.height = Math.min(200, input.scrollHeight) + "px";
  });
  input.addEventListener("keydown", (e) => {
    if (shouldSubmitComposerKey(e)) {
      e.preventDefault();
      $("composer").requestSubmit();
    }
  });
  $("composer").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (state.modelReady === false) { rememberSetupDraft(); window.location.href = "/setup"; return; }
    const text = input.value.trim();
    if (!text) return;
    const sendBtn = $("send");
    if (sendBtn.disabled) return;
    const requestId = newChatRequestId();
    if (!state.sessionId) {
      if (!state.from || state.from === "browser") state.from = "browser-" + newChatRequestId();
      state.sessionId = state.channel + ":" + state.from + ":" + state.agentId;
    }
    const submittedSessionId = state.sessionId;
    let requestSessionId = submittedSessionId;
    const ownsVisibleRequest = () => chatRequestOwnsVisibleState(
      state,
      [submittedSessionId, requestSessionId],
      requestId
    );
    const refreshDetachedSessionList = async () => {
      if (state.tab === "chat") await refreshSessions().catch(() => {});
    };
    state.freshChatRequested = false;
    state.activeRequestId = requestId;
    state.activeRequestStage = "queued";
    state.activeRequestError = null;
    state.activeRequestMissingSince = null;
    state.activeRequestText = "";
    state.activeRequestModel = "";
    state.chatDraft = "";
    input.value = "";
    input.style.height = "auto";
    const optimistic = {
      role: "user",
      content: text,
      from: state.from,
      channel: state.channel,
      createdAt: new Date().toISOString(),
      metadata: { requestId, requestSource: "dashboard" }
    };
    state.messages.push(optimistic);
    appendMessage(optimistic, true, { pending: true });
    renderChatRequestStatus();
    sendBtn.disabled = true;
    try {
      const result = await postMessageStream({
        text,
        channel: state.channel,
        from: state.from,
        agentId: state.agentId,
        sessionId: submittedSessionId,
        metadata: { requestId, requestSource: "dashboard" }
      }, (event, data) => {
        if (event === "session" && data?.id) {
          const wasVisible = ownsVisibleRequest();
          requestSessionId = data.id;
          if (wasVisible) state.sessionId = data.id;
          return;
        }
        if (!ownsVisibleRequest()) return;
        if (event === "status" || event === "heartbeat") {
          state.activeRequestStage = data?.stage ?? state.activeRequestStage;
          renderChatRequestStatus();
        } else if (event === "delta") {
          updateStreamingAssistant(requestId, data);
        }
      });
      const finalSessionId = result.session?.id || requestSessionId;
      if (ownsVisibleRequest()) {
        requestSessionId = finalSessionId;
        state.sessionId = finalSessionId;
        state.activeRequestStage = "complete";
        await refreshActiveChatSession(finalSessionId, { force: true });
      } else {
        await refreshDetachedSessionList();
      }
    } catch (err) {
      // An explicit daemon failure is terminal. A broken HTTP/SSE transport is
      // not: the daemon intentionally continues the already-persisted turn.
      // Keep it pending and let the session poll/global SSE reconcile it.
      if (ownsVisibleRequest()) {
        state.activeRequestStage = err.terminal === true ? "failed" : "disconnected";
        state.activeRequestError = err.message;
        // Prefer the daemon's persisted failure record when available. If the
        // connection itself died first, the local status remains visible and the
        // pending-session poll can still pick up a later completion.
        await refreshActiveChatSession(requestSessionId, { force: true }).catch(() => {});
        renderChatRequestStatus();
      } else {
        await refreshDetachedSessionList();
      }
    } finally {
      if (ownsVisibleRequest()) {
        const currentSend = $("send");
        const outcome = requestState(state.messages, state.activeRequestId);
        if (currentSend) currentSend.disabled = outcome?.status === "pending" || activeChatRequestIsPending();
      }
    }
  });
}

async function renderChatDeepLink() {
  const host = document.getElementById("chat-deeplink");
  if (!host) return;
  const qs = new URLSearchParams(window.location.search);
  const suggestionId = qs.get("suggestion");
  const pendingId = qs.get("pending");
  if (!suggestionId && !pendingId) {
    host.innerHTML = "";
    return;
  }
  // Loading shimmer while we fetch.
  host.innerHTML = '<div class="card" style="padding:12px;"><span class="muted">Loading…</span></div>';
  try {
    if (suggestionId) {
      const all = await fetchJson("/proactive/suggestions").catch(() => []);
      const sug = Array.isArray(all) ? all.find((s) => s.id === suggestionId) : null;
      if (!sug || sug.status !== "pending") {
        host.innerHTML = \`<div class="card" style="padding:10px 14px;"><span class="muted">This suggestion has already been \${escapeHtml(sug?.status ?? "removed")}.</span></div>\`;
        return;
      }
      const icon = ({ task: "📋", skill: "✨", mcp: "🔌", automation: "⚙️", knowledge: "💡" })[sug.category] ?? "🔔";
      host.innerHTML = \`
        <div class="card" style="padding:14px;">
          <div style="display:flex; gap:8px; align-items:center;">
            <span style="font-size:18px;">\${icon}</span>
            <span style="font-weight:600;">\${escapeHtml(sug.title || "OpenAGI noticed something")}</span>
            <span class="badge">\${escapeHtml(sug.category || "fyi")}</span>
          </div>
          <div class="muted" style="margin-top:6px; font-size:12px;">\${escapeHtml(sug.rationale || "")}</div>
          <div class="row" style="gap:8px; margin-top:10px;">
            <button id="dl-accept">Accept</button>
            <button id="dl-dismiss" class="secondary">Dismiss</button>
            <button id="dl-reject" class="secondary">Reject</button>
          </div>
        </div>
      \`;
      const handle = async (action) => {
        try {
          const res = await postJson(\`/proactive/suggestions/\${encodeURIComponent(suggestionId)}/\${action}\`, {});
          if (action === "accept" && res.taskId) {
            showToast("✓ Task added — opening Tasks", true);
            setTimeout(() => switchTab("tasks"), 600);
          } else if (action === "accept" && res.registered) {
            showToast(mcpAcceptMessage(res), !res.connectError);
            setTimeout(() => switchTab("mcp"), 600);
          } else {
            showToast(\`Suggestion \${action}d\`, true);
          }
          host.innerHTML = "";
          // Strip the suggestion query so reload doesn't re-render the card.
          const url = new URL(window.location.href);
          url.searchParams.delete("suggestion");
          history.replaceState(null, "", url.toString());
        } catch (err) {
          showToast(\`\${action} failed: \${err.message}\`, false);
        }
      };
      document.getElementById("dl-accept").addEventListener("click", () => handle("accept"));
      document.getElementById("dl-dismiss").addEventListener("click", () => handle("dismiss"));
      document.getElementById("dl-reject").addEventListener("click", () => handle("reject"));
    } else if (pendingId) {
      const list = await fetchJson("/pending-actions").catch(() => ({ actions: [] }));
      const action = (list.actions ?? []).find((a) => a.id === pendingId);
      if (!action || action.status !== "pending") {
        host.innerHTML = \`<div class="card" style="padding:10px 14px;"><span class="muted">This agent action has already been \${escapeHtml(action?.status ?? "removed")}.</span></div>\`;
        return;
      }
      host.innerHTML = \`
        <div class="card" style="padding:14px;">
          <div style="display:flex; gap:8px; align-items:center;">
            <span style="font-size:18px;">🤖</span>
            <span style="font-weight:600;">\${escapeHtml(action.summary || action.toolName)}</span>
            <span class="badge">\${escapeHtml(action.toolName)}</span>
          </div>
          \${action.reason ? \`<div class="muted" style="margin-top:6px; font-size:12px;">\${escapeHtml(action.reason)}</div>\` : ""}
          <details open style="margin-top:6px;"><summary class="muted" style="font-size:11px;">args</summary><pre style="font-size:11px; margin-top:4px;">\${escapeHtml(JSON.stringify(action.args, null, 2))}</pre></details>
          <div class="row" style="gap:8px; margin-top:10px;">
            <button id="dl-approve">Approve & run</button>
            <button id="dl-deny" class="secondary">Deny</button>
          </div>
        </div>
      \`;
      const handle = async (decision) => {
        document.getElementById("dl-approve").disabled = true;
        document.getElementById("dl-deny").disabled = true;
        try {
          const res = await postJson(\`/pending-actions/\${encodeURIComponent(pendingId)}/\${decision}\`, {});
          const summary = res?.continuation?.status === "queued"
            ? "Approved — the agent is continuing in this chat."
            : res?.result?.note ?? res?.result?.message ?? \`Action \${decision}d.\`;
          showToast(\`✓ \${summary}\`, true);
          host.innerHTML = '<div class="card ok" style="padding:10px 14px;">✓ ' + escapeHtml(summary) + '</div>';
          await refreshApprovalBadge();
          const url = new URL(window.location.href);
          url.searchParams.delete("pending");
          history.replaceState(null, "", url.toString());
        } catch (err) {
          showToast(\`\${decision} failed: \${err.message}\`, false);
          document.getElementById("dl-approve").disabled = false;
          document.getElementById("dl-deny").disabled = false;
        }
      };
      document.getElementById("dl-approve").addEventListener("click", () => handle("approve"));
      document.getElementById("dl-deny").addEventListener("click", () => handle("deny"));
    }
  } catch (err) {
    host.innerHTML = \`<div class="card" style="padding:10px 14px;"><span class="err">Failed to load: \${escapeHtml(err.message)}</span></div>\`;
  }
}

function renderChatPlaceholder() {
  // Lighter prompt shown after the first session exists — assumes the
  // user knows what kind of thing they can say. Kept terse on purpose.
  return '<div class="ui-empty" style="margin: var(--space-4) 0;">Start a new conversation. Try "Remind me in 60 seconds to drink water" or "Remember that my standup is 9am Mondays".</div>';
}

function renderFirstRunWelcome() {
  return \`
    <div class="chat-welcome">
      <div class="eyebrow">A little help. A lasting teammate.</div>
      <h2>What would you like a hand with?</h2>
      <p>Start with something small. Your agent can remember how you work and connect to your tools when you’re ready.</p>
      <div class="chat-starters">
        <button type="button" data-starter="chat">Help me get my first useful result <span aria-hidden="true">↗</span></button>
        <button type="button" data-starter="memory">Remember how I like to work <span aria-hidden="true">↗</span></button>
        <button type="button" data-starter="agents">Help me keep up with my coding agents <span aria-hidden="true">↗</span></button>
      </div>
      <p style="font-size:12px;margin-top:24px;"><a href="/?tab=get-started">Explore what your agent can do →</a></p>
    </div>
  \`;
}

function updateModelNotice() {
  const notice = $("chat-model-notice");
  if (!notice) return;
  notice.hidden = state.modelReady !== false;
  notice.className = "model-needed";
  notice.innerHTML = '<span>Connect a model to start chatting. Cloud keys and local models are supported.</span><a class="ui-btn ui-btn-primary" href="/setup">Connect model</a>';
  notice.querySelector("a").onclick = rememberSetupDraft;
}
function rememberSetupDraft() {
  try { sessionStorage.setItem("openagi.setupDraft", $("input")?.value || ""); } catch { /* browser storage unavailable */ }
}

// A Quick Ask turn can carry the text of the window the user was looking at
// (AppState.askOverlay attaches it as metadata.screenContext, and agent-host
// splices it into the prompt). That is a real input to the answer, so it has to
// be visible here — otherwise the handoff into chat silently drops the single
// piece of context that explains why the reply says what it says. The screen
// text itself is deliberately NOT dumped into the thread: it is whatever
// happened to be on screen, it can be thousands of characters, and it is
// already summarized by the answer. App + window + size is the honest receipt.
function screenContextChip(metadata) {
  const sc = metadata && metadata.screenContext;
  if (!sc || typeof sc !== "object") return "";
  const app = String(sc.app ?? "").trim();
  const window = String(sc.window ?? "").trim();
  const chars = typeof sc.text === "string" ? sc.text.trim().length : 0;
  if (!app && !window && chars === 0) return "";
  const where = [app || "active window", window].filter(Boolean).join(" — ");
  const size = chars > 0 ? " (" + chars + " chars)" : "";
  return '<div class="meta" title="Sent to the model with this message">📎 read from screen: ' +
    escapeHtml(where + size) + "</div>";
}

function renderMessageMedia(msg) {
  if (!msg || msg.role !== "assistant") return "";
  const items = Array.isArray(msg.media)
    ? msg.media
    : Array.isArray(msg.metadata?.media)
      ? msg.metadata.media
      : [];
  if (!items.length) return "";
  const inlineUrls = new Set();
  const content = String(msg.content ?? "");
  const mdImgRe = /!\\[[^\\]]*\\]\\(([^\\s)]+)\\)/g;
  let m;
  while ((m = mdImgRe.exec(content)) !== null) {
    const normalized = safeMediaSrc(m[1]);
    if (normalized) inlineUrls.add(normalized);
  }
  const figures = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const src = safeMediaSrc(item.url);
    if (!src || inlineUrls.has(src)) continue;
    inlineUrls.add(src);
    const labelText = typeof item.label === "string" && item.label.trim()
      ? escapeHtml(item.label.trim())
      : (typeof item.kind === "string" && item.kind.trim() ? escapeHtml(item.kind.trim()) : "");
    const caption = labelText ? '<figcaption class="md-media-caption">' + labelText + '</figcaption>' : "";
    figures.push('<figure class="md-media-figure"><a class="md-media-link" href="' + src + '" target="_blank" rel="noopener noreferrer"><img class="md-media-img" src="' + src + '" alt="' + labelText + '" loading="lazy"></a>' + caption + '</figure>');
  }
  return figures.length ? '<div class="md-media-grid">' + figures.join("") + '</div>' : "";
}

${scheduledRunLabel.toString()}
function appendMessage(msg, autoscroll = true, { pending = false } = {}) {
  const thread = $("thread");
  if (!thread) return;
  const div = document.createElement("div");
  const runtimeApproval = msg.metadata?.runtimeEvent === "approval";
  div.className = "msg " + (runtimeApproval ? "runtime" : msg.role === "user" ? "user" : "assistant");
  const meta = runtimeApproval
    ? "OpenAGI approval"
    : msg.role === "assistant" && msg.metadata?.model ? \`\${msg.metadata.model} · \${msg.metadata.provider ?? ""}\` : msg.role === "user" && /^browser(?:-|$)/.test(msg.from ?? "") ? "You" : msg.from ?? "";
  // Assistant replies render markdown; user messages stay literal.
  const schedule = msg.role === "user" && scheduledRunLabel(msg.content);
  const body = msg.role === "assistant" && !runtimeApproval ? renderMarkdown(msg.content ?? "") : escapeHtml(schedule || msg.content || "");
  const mediaHtml = !runtimeApproval ? renderMessageMedia(msg) : "";
  const context = msg.role === "user" ? screenContextChip(msg.metadata) : "";
  const pendingNote = pending
    ? '<div class="meta" style="margin-top:5px;">◌ Agent is still working — this request is saved.</div>'
    : "";
  const approvals = renderChatApprovals(msg);
  div.innerHTML = \`<div class="meta">\${escapeHtml(meta)}</div>\${context}<div class="body">\${body}</div>\${mediaHtml}\${approvals}\${pendingNote}\`;
  if (approvals) wireChatApprovals(div);
  thread.appendChild(div);
  if (autoscroll) thread.scrollTop = thread.scrollHeight;
}

// Code cards the reply raised (metadata.pendingApprovals, stamped with live
// status by GET /sessions/:id). Buttons only while a card is pending; after
// that the card shows its state. Typing "yes NN" keeps working alongside.
function chatApprovalStateLabel(status) {
  return ({
    pending: "Waiting for your answer.",
    executing: "Running…",
    approved: "Approved.",
    failed: "Approved, but it failed.",
    denied: "Denied. Nothing was run.",
    superseded: "Already run from your later message.",
    expired: "Expired. Ask again to retry.",
    interrupted: "Interrupted. Ask again to retry."
  })[status] ?? "No longer available.";
}

function renderChatApprovals(msg) {
  const cards = msg?.role === "assistant" && Array.isArray(msg.metadata?.pendingApprovals) ? msg.metadata.pendingApprovals : [];
  return cards.filter((card) => card && typeof card.id === "string").map((card) => {
    const live = card.status === "pending";
    const hint = live && card.code ? " · or reply yes " + card.code : "";
    return '<div class="card chat-approval" data-approval-id="' + escapeHtml(card.id) + '" data-approval-status="' + escapeHtml(card.status ?? "unknown") + '" style="padding:10px 12px; margin-top:8px;">'
      + '<div style="font-weight:600;">' + escapeHtml(card.summary || card.toolName || "Agent action") + '</div>'
      + '<div class="muted" style="font-size:12px;">' + escapeHtml((card.toolName ?? "") + hint) + '</div>'
      + (live
        ? '<div class="row" style="gap:8px; margin-top:8px;"><button type="button" data-approval-decision="approve">Approve</button><button type="button" class="secondary" data-approval-decision="deny">Deny</button></div>'
        : "")
      + '<div class="muted chat-approval-outcome" style="font-size:12px; margin-top:6px;"' + (live ? " hidden" : "") + '>' + escapeHtml(chatApprovalStateLabel(card.status)) + '</div>'
      + '</div>';
  }).join("");
}

// The same owner-authenticated routes the Approvals tab uses. A refusal
// (already decided, expired, the tool failed) is final; only a transport
// failure leaves the buttons usable for another try.
async function decideChatApproval(id, decision) {
  try {
    const res = await postJson("/pending-actions/" + encodeURIComponent(id) + "/" + decision, {});
    if (decision === "deny") return { ok: true, final: true, text: "Denied. Nothing was run." };
    return { ok: true, final: true, text: res?.continuation?.status === "queued" ? "Approved. The agent is continuing in this chat." : "Approved." };
  } catch (err) {
    return { ok: false, final: err.status != null, text: (decision === "approve" ? "Approve" : "Deny") + " failed: " + err.message };
  }
}

function wireChatApprovals(root) {
  root.querySelectorAll(".chat-approval").forEach((card) => {
    const buttons = Array.from(card.querySelectorAll("[data-approval-decision]"));
    const outcome = card.querySelector(".chat-approval-outcome");
    for (const button of buttons) {
      button.addEventListener("click", async () => {
        buttons.forEach((b) => { b.disabled = true; });
        const result = await decideChatApproval(card.dataset.approvalId, button.dataset.approvalDecision);
        if (outcome) {
          outcome.textContent = result.text;
          outcome.hidden = false;
          outcome.className = "chat-approval-outcome " + (result.ok ? "muted" : "err");
        }
        if (!result.final) buttons.forEach((b) => { b.disabled = false; });
        refreshApprovalBadge().catch(() => {});
      });
    }
  });
}

// Keep transient model text outside state.messages: only the exact provider
// result that AgentHost persisted belongs in conversation history. The small
// buffer survives a tab re-render or a transport disconnect, then disappears
// as soon as the durable completed/failed record is fetched.
function updateStreamingAssistant(requestId, delta) {
  if (!requestId || requestId !== state.activeRequestId) return;
  if (typeof delta?.text !== "string" || delta.text.length === 0) return;
  state.activeRequestText = delta.reset === true
    ? delta.text
    : (state.activeRequestText ?? "") + delta.text;
  if (typeof delta.model === "string" && delta.model) state.activeRequestModel = delta.model;
  renderStreamingAssistant();
}

function renderStreamingAssistant() {
  const thread = $("thread");
  if (!thread || !state.activeRequestText || !activeChatRequestIsPending()) return;
  let div = Array.from(thread.querySelectorAll(".msg.assistant.streaming"))
    .find((candidate) => candidate.dataset.requestId === state.activeRequestId);
  if (!div) {
    div = document.createElement("div");
    div.className = "msg assistant streaming";
    div.dataset.requestId = state.activeRequestId ?? "";
    div.innerHTML = '<div class="meta"></div><div class="body" aria-live="polite"></div>';
    thread.appendChild(div);
  }
  const meta = div.querySelector(".meta");
  const body = div.querySelector(".body");
  if (meta) meta.textContent = state.activeRequestModel ? state.activeRequestModel + " · replying…" : "openagi · replying…";
  if (body) body.innerHTML = renderMarkdown(state.activeRequestText);
  thread.scrollTop = thread.scrollHeight;
}

async function refreshCron() {
  const jobs = await fetchJson("/cron");
  sidebarList.innerHTML = jobs.length === 0 ? '<li class="empty">No schedules</li>' : "";
  for (const j of jobs) {
    const li = document.createElement("li");
    li.innerHTML = \`<div class="title">\${escapeHtml(j.name)}</div><div class="preview">\${j.intervalMs ? \`every \${(j.intervalMs/1000).toFixed(0)}s\` : j.dailyAt ? \`daily \${j.dailyAt}\` : "—"} · next \${escapeHtml(new Date(j.nextRunAt).toLocaleString())}</div>\`;
    li.addEventListener("click", () => renderCronDetail(j));
    sidebarList.appendChild(li);
  }
  if (jobs.length > 0) renderCronDetail(jobs[0]);
  else openCronComposer();
}

function renderCronDetail(job) {
  main.innerHTML = \`
    <div class="pane">
      <h2>\${escapeHtml(job.name)}</h2>
      <div class="row" style="gap:6px; margin-bottom: 8px;">
        <span class="badge \${job.enabled ? 'ok' : 'warn'}">\${job.enabled ? "enabled" : "disabled"}</span>
        <span class="badge">task: \${escapeHtml(job.task)}</span>
        <span class="badge">next: \${escapeHtml(new Date(job.nextRunAt).toLocaleString())}</span>
        \${job.lastRunStatus ? \`<span class="badge \${job.lastRunStatus === "ok" ? "ok" : "warn"}">last run: \${escapeHtml(job.lastRunStatus)}\${job.lastRunSource ? " (" + escapeHtml(job.lastRunSource) + ")" : ""}</span>\` : ""}
      </div>
      <h3>Input</h3>
      <pre>\${escapeHtml(JSON.stringify(job.input ?? {}, null, 2))}</pre>
      <div class="row" style="gap:8px; margin-top: 16px;">
        <button class="secondary" id="runJob">Run now</button>
        <button class="secondary" id="deleteJob">Delete</button>
      </div>
      <pre id="jobResult" class="ok" style="margin-top: 12px;"></pre>
    </div>
  \`;
  // "Run now" never leaves the user waiting on an open socket: the route
  // answers within its grace window with ran / accepted / already-running, and
  // an accepted run is polled here until it reaches a terminal status.
  $("runJob").addEventListener("click", async () => {
    const btn = $("runJob");
    const out = $("jobResult");
    btn.disabled = true;
    out.className = "";
    out.textContent = "Starting…";
    try {
      const r = await fetch(\`/cron/\${encodeURIComponent(job.id)}/run\`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: "{}"
      });
      const body = await r.json().catch(() => ({}));
      if (r.status === 409) {
        out.className = "warn";
        out.textContent = "Already running since " + new Date(body.startedAt).toLocaleTimeString() + " — " + (body.message || "");
        return;
      }
      if (!r.ok) {
        out.className = "warn";
        out.textContent = "Failed: " + (body.error || r.status);
        return;
      }
      if (r.status !== 202) {
        out.className = body.status === "ran" ? "ok" : "warn";
        out.textContent = body.status + " in " + body.durationMs + "ms\\n" + JSON.stringify(body.result ?? body.error, null, 2);
        return;
      }
      out.textContent = "Running… (started " + new Date(body.startedAt).toLocaleTimeString() + ")";
      const deadline = Date.now() + Math.min((body.timeoutMs || 600000) + 30000, 3600000);
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const run = await fetchJson(body.poll).catch(() => null);
        if (!run) continue;
        if (run.status === "running") { out.textContent = "Running… " + Math.round((Date.now() - new Date(run.startedAt).getTime()) / 1000) + "s"; continue; }
        out.className = run.status === "ok" ? "ok" : "warn";
        out.textContent = run.status + " in " + run.durationMs + "ms\\n" + JSON.stringify(run.result ?? run.error, null, 2);
        return;
      }
      out.className = "warn";
      out.textContent = "Still running — check " + body.poll;
    } finally {
      // Deliberately no refreshCron() here: it re-renders the pane from the
      // first job and would wipe the outcome the user just asked for. The
      // last-run badge picks the status up on the next render.
      btn.disabled = false;
    }
  });
  $("deleteJob").addEventListener("click", async () => {
    await fetch(\`/cron/\${encodeURIComponent(job.id)}\`, { method: "DELETE" });
    refreshCron();
  });
}

function openCronComposer() {
  main.innerHTML = \`
    <div class="pane">
      <h2 style="margin-bottom: var(--space-2);">New schedule</h2>
      <p class="ui-muted" style="margin-bottom: var(--space-4);">Use this for one-off reminders, recurring agent pulses, or scheduled prompts. The agent's default pulse runs every 30 min — add custom ones here.</p>
      <form class="form" id="cronForm">
        <div style="margin-bottom: var(--space-3);">
          <label>Type</label>
          <select class="ui-select" name="task">
            <option value="prompt">prompt — runs once, replies to channel</option>
            <option value="autopilot">autopilot — proactive pulse, agent decides if it acts</option>
          </select>
        </div>
        <div style="margin-bottom: var(--space-3);"><label>Name</label><input class="ui-input" name="name" placeholder="morning-brief" required></div>
        <div style="margin-bottom: var(--space-3);">
          <label>Prompt (leave blank for autopilot to use the default review prompt)</label>
          <textarea class="ui-textarea" name="prompt" rows="3" placeholder="For autopilot: optional custom pulse prompt. For prompt: what the agent should run."></textarea>
        </div>
        <div class="ui-row" style="gap: var(--space-2); margin-bottom: var(--space-3);">
          <div class="ui-grow"><label>Delay (seconds)</label><input class="ui-input" name="delaySeconds" type="number" min="30" placeholder="60"></div>
          <div class="ui-grow"><label>Interval (seconds)</label><input class="ui-input" name="intervalSeconds" type="number" min="30" placeholder="600"></div>
          <div class="ui-grow"><label>Daily at</label><input class="ui-input" name="dailyAt" placeholder="09:00"></div>
        </div>
        <div class="ui-row" style="gap: var(--space-2); margin-bottom: var(--space-4);">
          <div class="ui-grow"><label>Channel</label>
            <select class="ui-select" name="channel"><option value="local">local</option><option value="telegram">telegram</option></select>
          </div>
          <div class="ui-grow"><label>Target (chatId)</label><input class="ui-input" name="target" placeholder="123456789"></div>
        </div>
        <button class="ui-btn" type="submit">Schedule</button>
      </form>
    </div>
  \`;
  $("cronForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const obj = Object.fromEntries(fd.entries());
    if (obj.delaySeconds) obj.delaySeconds = Number(obj.delaySeconds);
    if (obj.intervalSeconds) obj.intervalSeconds = Number(obj.intervalSeconds);
    const task = obj.task || "prompt";
    obj.task = task;
    obj.input = {
      prompt: obj.prompt || undefined,
      channel: obj.channel,
      target: obj.target || null,
      agentId: "main"
    };
    delete obj.prompt; delete obj.channel; delete obj.target;
    await postJson("/cron", obj);
    await refreshCron();
  });
}

async function refreshSkills(reload = false) {
  if (reload) await postJson("/skills/reload", {});
  const [skills, suggested] = await Promise.all([
    fetchJson("/skills"),
    fetchJson("/skills/suggested").catch(() => [])
  ]);
  const pendingSuggested = suggested.filter((s) => s.status === "pending");

  sidebarList.innerHTML = "";
  if (pendingSuggested.length > 0) {
    const header = document.createElement("li");
    header.style.color = "var(--accent)";
    header.style.fontSize = "11px";
    header.style.padding = "6px 10px 2px";
    header.textContent = \`✨ Suggested · \${pendingSuggested.length}\`;
    sidebarList.appendChild(header);
    for (const s of pendingSuggested) {
      const li = document.createElement("li");
      li.style.borderLeft = "2px solid var(--accent)";
      const sequenceLabels = Array.isArray(s.sequence?.actions)
        ? s.sequence.actions.map((a) => typeof a === "string" ? a : (a.label ?? a.action ?? a.key))
        : (s.sequence?.apps ?? []);
      li.innerHTML = \`<div class="title">\${escapeHtml(s.proposal.name)}</div><div class="preview">\${escapeHtml(s.proposal.description ?? sequenceLabels.join(" → "))}</div>\`;
      li.addEventListener("click", () => renderSuggestedDetail(s));
      sidebarList.appendChild(li);
    }
    const sep = document.createElement("li");
    sep.style.color = "var(--muted)";
    sep.style.fontSize = "11px";
    sep.style.padding = "10px 10px 2px";
    sep.textContent = "Active";
    sidebarList.appendChild(sep);
  }
  if (skills.length === 0 && pendingSuggested.length === 0) {
    sidebarList.innerHTML = '<li class="empty">No skills loaded</li>';
  }
  for (const s of skills) {
    const li = document.createElement("li");
    li.innerHTML = \`<div class="title">\${escapeHtml(s.name)}</div><div class="preview">\${escapeHtml(s.description ?? "")}</div>\`;
    li.addEventListener("click", () => renderSkillDetail(s));
    sidebarList.appendChild(li);
  }

  if (pendingSuggested.length > 0) renderSuggestedDetail(pendingSuggested[0]);
  else if (skills.length > 0) renderSkillDetail(skills[0]);
  else main.innerHTML = '<div class="pane"><div class="empty">No skills loaded yet. Drop a SKILL.md into <code>.openagi/skills/&lt;name&gt;/</code>, or let the hourly workflow miner surface a repeated routine.</div></div>';
}

function renderSuggestedDetail(candidate) {
  const seq = candidate.sequence ?? {
    count: candidate.cluster?.count ?? 0,
    actions: candidate.cluster?.keywords ?? [],
    apps: []
  };
  const detectedSteps = Array.isArray(seq.actions) && seq.actions.length > 0
    ? seq.actions.map((a) => ({
        label: typeof a === "string" ? a : (a.label ?? a.action ?? a.key),
        apps: typeof a === "string" ? [] : (a.apps ?? [])
      }))
    : (seq.apps ?? []).map((app) => ({ label: app, apps: [] }));
  const horizons = Array.isArray(seq.horizons) ? seq.horizons : [];
  main.innerHTML = \`
    <div class="pane">
      <div class="row" style="gap:6px;margin-bottom:6px;">
        <span class="badge ok">✨ suggested</span>
        <span class="badge">confidence \${(seq.confidence ?? 0).toFixed(2)}</span>
        <span class="badge">\${seq.count}× in last 28d</span>
        <span class="badge">~\${String(seq.startHour ?? 0).padStart(2, "0")}:00</span>
        \${horizons.map((h) => \`<span class="badge">\${escapeHtml(h)}</span>\`).join("")}
      </div>
      <h2>\${escapeHtml(candidate.proposal.name)}</h2>
      <p class="muted">\${escapeHtml(candidate.proposal.description ?? "")}</p>

      <h3>Detected action workflow</h3>
      <div class="row" style="gap:8px;flex-wrap:wrap;">\${detectedSteps.map((step) => \`<span class="chip" style="font-size:13px;padding:6px 12px;">\${escapeHtml(step.label)}\${step.apps.length ? \` <span class="muted">(\${escapeHtml(step.apps.join(" / "))})</span>\` : ""}</span>\`).join('<span class="muted" style="align-self:center;">→</span>')}</div>

      <h3>Proposed skill body</h3>
      <pre style="white-space:pre-wrap;">\${escapeHtml(candidate.proposal.body ?? "")}</pre>

      \${candidate.proposal.scheduleHint ? \`<h3>Suggested schedule</h3><p>\${escapeHtml(candidate.proposal.scheduleHint)}</p>\` : ""}
      \${candidate.proposal.triggerHint ? \`<h3>Suggested interaction trigger</h3><p>\${escapeHtml(typeof candidate.proposal.triggerHint === "string" ? candidate.proposal.triggerHint : JSON.stringify(candidate.proposal.triggerHint))}</p>\` : ""}

      <div class="row" style="gap:8px;margin-top:14px;">
        <button id="acceptSug">✓ Accept — write SKILL.md</button>
        <button class="secondary" id="rejectSug">✗ Reject</button>
      </div>
      <pre id="sugOut" class="ok" style="margin-top:12px;display:none;"></pre>
    </div>
  \`;
  const showOut = (text, cls) => {
    const o = $("sugOut");
    o.style.display = "block";
    o.className = cls === "err" ? "err" : "ok";
    o.textContent = text;
  };
  $("acceptSug").addEventListener("click", async () => {
    try {
      const result = await postJson(\`/skills/suggested/\${encodeURIComponent(candidate.id)}/accept\`, {});
      showOut("Accepted: " + JSON.stringify(result, null, 2));
      setTimeout(() => refreshSkills(true), 800);
    } catch (e) { showOut("[err] " + e.message, "err"); }
  });
  $("rejectSug").addEventListener("click", async () => {
    if (!confirm("Reject this suggestion?")) return;
    await postJson(\`/skills/suggested/\${encodeURIComponent(candidate.id)}/reject\`, {});
    refreshSkills();
  });
}

function renderSkillDetail(skill) {
  main.innerHTML = \`
    <div class="pane">
      <h2 style="margin-bottom: var(--space-2);">\${escapeHtml(skill.name)}</h2>
      <p class="ui-muted" style="margin-bottom: var(--space-4);">\${escapeHtml(skill.description ?? "")}</p>
      <div class="ui-section">
        <div class="ui-section-header"><h3>Run</h3></div>
        <form class="form" id="skillForm">
          <div style="margin-bottom: var(--space-3);">
            <label>Input</label>
            <textarea class="ui-textarea" name="input" rows="3" placeholder="Free-text input"></textarea>
          </div>
          <button class="ui-btn" type="submit">Run skill</button>
        </form>
      </div>
      <div class="ui-section">
        <div class="ui-section-header"><h3>Output</h3></div>
        <pre id="skillOut" class="ok"></pre>
      </div>
    </div>
  \`;
  $("skillForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = e.target.input.value;
    const out = $("skillOut");
    out.textContent = "running…";
    try {
      const res = await postJson(\`/skills/\${encodeURIComponent(skill.name)}/run\`, { input });
      out.textContent = res.output ?? JSON.stringify(res, null, 2);
    } catch (err) {
      out.textContent = "[error] " + err.message;
    }
  });
}

let selectedMcpName = null;
let mcpScope = { role: "standalone" };
// On a paired node these connections are this computer's alone. Say so where
// the owner looks, so "connected here" isn't read as "available to my chats".
function mcpNodeNotice(serverName) {
  if (mcpScope.role !== "node") return "";
  const main = escapeHtml(mcpScope.main || "your main");
  const subject = serverName ? "The connection and login for " + escapeHtml(serverName) + " on this page belong to this computer only" : "MCP connections on this page belong to this computer only";
  return \`<div class="card warn-banner"><div class="name">This computer only</div><div class="desc">\${subject}. Chats from your phone and other devices run on your main (\${main}) and can't use them. To use a server in those chats, connect it in the main's dashboard. Logins are not copied between computers.</div></div>\`;
}
async function refreshMcp() {
  const [servers, scope] = await Promise.all([fetchJson("/mcp"), fetchJson("/mcp/scope").catch(() => null)]);
  if (scope && typeof scope.role === "string") mcpScope = scope;
  // Preserve scroll position across the full rebuild below — otherwise every
  // SSE "mcp" event (e.g. a connect finishing) snaps the list back to the top.
  const mcpScroller = sidebarList.scrollHeight > sidebarList.clientHeight ? sidebarList : sidebarList.parentElement;
  const mcpSavedScroll = mcpScroller ? mcpScroller.scrollTop : 0;
  sidebarList.innerHTML = "";
  // Always-visible Register button at the top of the MCP sidebar so the
  // user has an unambiguous entry point — separate from the magical
  // tab-aware newBtn at the very top of the sidebar.
  const addItem = document.createElement("li");
  addItem.style.cssText = "border-bottom:1px solid var(--line); padding:8px 10px; cursor:pointer;";
  addItem.innerHTML = '<div class="title" style="color:var(--accent);">+ Register new MCP</div><div class="preview" style="font-size:11px;">stdio · http+bearer · http+oauth</div>';
  addItem.addEventListener("click", () => {
    // Defensive: log + toast on click so even if openMcpComposer
    // throws, the user (and console) sees what happened. Several
    // bug reports about "nothing happens" — instrument so next time
    // it's diagnosable.
    console.log("[OpenAGI] MCP +Register clicked");
    try {
      openMcpComposer();
      console.log("[OpenAGI] openMcpComposer returned, composerOpen =", composerOpen);
    } catch (err) {
      console.error("[OpenAGI] openMcpComposer threw:", err);
      showToast("MCP composer error — check console: " + (err.message || err), false);
    }
  });
  sidebarList.appendChild(addItem);
  if (mcpScope.role === "node") {
    const scopeItem = document.createElement("li");
    scopeItem.className = "empty";
    scopeItem.style.cssText = "cursor:default;";
    scopeItem.textContent = "This computer only. Chats from your phone use the MCP servers on your main (" + (mcpScope.main || "your main") + ").";
    sidebarList.appendChild(scopeItem);
  }

  if (servers.length === 0) {
    const empty = document.createElement("li");
    empty.className = "empty";
    empty.textContent = "No MCP servers registered yet — click + Register above.";
    sidebarList.appendChild(empty);
  }
  for (const s of servers) {
    const li = document.createElement("li");
    if (s.name === selectedMcpName) li.className = "active";
    // Tool names come off the wire from whatever MCP server was registered —
    // escape them here exactly as renderMcpDetail already does for the same
    // array. This row was the one place the array reached innerHTML raw.
    li.innerHTML = \`<div class="title">\${escapeHtml(s.name)} \${s.connected ? '<span class="badge ok">live</span>' : '<span class="badge">idle</span>'}</div><div class="preview">\${escapeHtml((s.tools ?? []).join(", ")) || "—"}</div>\`;
    li.addEventListener("click", () => {
      selectedMcpName = s.name;
      for (const el of sidebarList.querySelectorAll("li")) el.classList.remove("active");
      li.classList.add("active");
      renderMcpDetail(s);
    });
    sidebarList.appendChild(li);
  }
  // Restore the pre-rebuild scroll position now that the list is repopulated.
  if (mcpScroller) mcpScroller.scrollTop = mcpSavedScroll;
  // Show a hero "Register your first MCP" CTA in the main pane when empty.
  if (servers.length === 0) {
    main.innerHTML = \`
      <div class="pane">
        <h2>No MCP servers yet</h2>
        <p>MCP (Model Context Protocol) servers give the agent extra tools — connect Linear, GitHub, your filesystem, etc.</p>
        <p>Click the <strong>+ Register new MCP</strong> button on the left, or use a known catalog suggestion the proactive observer surfaces.</p>
        <button id="emptyRegBtn" style="margin-top:12px;">+ Register new MCP</button>
      </div>
    \`;
    document.getElementById("emptyRegBtn")?.addEventListener("click", () => openMcpComposer());
  } else {
    // Keep the user on the server they're working with — otherwise every SSE
    // refresh (e.g. a connect finishing) snaps the pane back to servers[0],
    // hiding the OAuth banner of the server they actually clicked Connect on.
    const sel = servers.find((s) => s.name === selectedMcpName) || servers[0];
    selectedMcpName = sel.name;
    renderMcpDetail(sel);
  }
}

function renderMcpDetail(server) {
  selectedMcpName = server.name;
  const transportLabel = server.transport === "http" ? \`http · \${escapeHtml(server.auth || "none")}\` : escapeHtml(server.transport);
  const endpoint = server.transport === "http"
    ? \`<pre>\${escapeHtml(server.url || "(no url)")}</pre>\`
    : \`<pre>\${escapeHtml((server.command ?? "—") + " " + (server.args ?? []).join(" "))}</pre>\`;
  const oauthBanner = server.pendingAuthUrl
    ? \`<div class="card warn-banner"><div class="row between" style="align-items:center;">
        <div><span class="name">⚠ OAuth required</span><div class="desc">Click below to authorize this server in your browser. The dashboard will refresh once it's done.</div></div>
        <a class="btn-primary" href="\${escapeHtml(server.pendingAuthUrl)}" target="_blank" rel="noopener">Open in browser</a>
       </div></div>\`
    : "";
  const connectingBanner = server.connecting && !server.connected
    ? \`<div class="card"><div class="row" style="align-items:center; gap:10px; flex-wrap:wrap;"><span class="name">⏳ Connecting…</span><span class="muted" style="flex:1; min-width:0;">waiting for handshake</span></div></div>\`
    : "";
  const errorBanner = server.lastError && !server.connecting && !server.connected
    ? \`<div class="card err"><div class="name">Connection failed</div><div class="desc">\${escapeHtml(server.lastError)}</div></div>\`
    : "";
  main.innerHTML = \`
    <div class="pane">
      <h2>\${escapeHtml(server.name)}</h2>
      <div class="row" style="gap: 6px;flex-wrap:wrap;">
        <span class="badge \${server.connected ? 'ok' : ''}">\${server.connected ? "connected" : "disconnected"}</span>
        <span class="badge">trust: \${escapeHtml(server.trustLevel)}</span>
        <span class="badge">transport: \${transportLabel}</span>
        \${server.auth === "oauth" ? \`<span class="badge \${server.authenticated ? 'ok' : ''}">\${server.authenticated ? "authorized" : "not authorized"}</span>\` : ""}
        \${server.pendingAuthUrl ? '<span class="badge warn">awaiting auth</span>' : ""}
      </div>
      \${mcpNodeNotice(server.name)}
      \${oauthBanner}
      \${connectingBanner}
      \${errorBanner}
      <h3>Endpoint</h3>
      \${endpoint}
      <h3>Tools</h3>
      <pre>\${escapeHtml((server.tools ?? []).join("\\n") || "(none — connect to discover)")}</pre>
      <div class="row" style="gap: 8px; margin-top: 12px;flex-wrap:wrap;">
        <button id="connBtn" \${server.connecting ? "disabled" : ""}>\${server.connected ? "Disconnect" : "Connect"}</button>
        \${server.transport === "http" && server.auth === "oauth" ? \`<button class="secondary" id="clearAuthBtn">Forget login</button>\` : ""}
        <button class="secondary" id="callBtn">Call tool…</button>
      </div>
      <pre id="mcpOut" class="ok" style="margin-top: 12px;"></pre>
    </div>
  \`;
  $("connBtn").addEventListener("click", async () => {
    const path = server.connected ? "disconnect" : "connect";
    try {
      const res = await postJson(\`/mcp/\${path}/\${encodeURIComponent(server.name)}\`, {});
      $("mcpOut").textContent = res.status === "connecting" ? "Connecting in background — watch this page for the auth URL or tool list." : JSON.stringify(res, null, 2);
      refreshMcp();
    } catch (err) {
      $("mcpOut").textContent = "[error] " + err.message;
    }
  });
  const clearBtn = $("clearAuthBtn");
  if (clearBtn) clearBtn.addEventListener("click", async () => {
    if (!confirm("Disconnect " + server.name + " and forget its saved OAuth login? You can connect and authorize it again later.")) return;
    try {
      await postJson(\`/mcp/clear-auth/\${encodeURIComponent(server.name)}\`, {});
      showToast("Login forgotten. The integration is disconnected.", true);
      refreshMcp();
    } catch (error) {
      showToast("Could not forget login: " + error.message, false);
    }
  });
  $("callBtn").addEventListener("click", () => {
    const tool = prompt("Tool name?");
    if (!tool) return;
    const args = prompt("JSON args?", "{}");
    postJson("/mcp/call", { server: server.name, tool, args: JSON.parse(args || "{}") })
      .then((r) => $("mcpOut").textContent = JSON.stringify(r, null, 2))
      .catch((e) => $("mcpOut").textContent = "[error] " + e.message);
  });
}

let composerOpen = false;
function openMcpComposer() {
  composerOpen = true;
  main.innerHTML = \`
    <div class="pane">
      <h2 style="margin-bottom: var(--space-2);">Register MCP server</h2>
      <p class="ui-muted" style="margin-bottom: var(--space-4);">For one-click hosted MCPs (Stripe, GitHub, Linear, etc) use the <a href="/?tab=integrations">Integrations</a> catalog. This form is for custom servers — stdio processes or hosted URLs not in the catalog.</p>
      <form class="form" id="mcpForm">
        <div class="ui-section" style="margin-top: 0;">
          <div class="ui-section-header"><h3>Transport</h3></div>
          <div class="grid" style="grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));">
            <label class="opt"><input type="radio" name="kind" value="stdio" checked> <span><strong>stdio</strong><br><span class="ui-meta">spawn a local process</span></span></label>
            <label class="opt"><input type="radio" name="kind" value="http-oauth"> <span><strong>http + OAuth</strong><br><span class="ui-meta">hosted with browser auth</span></span></label>
            <label class="opt"><input type="radio" name="kind" value="http-bearer"> <span><strong>http + bearer</strong><br><span class="ui-meta">hosted with static API key</span></span></label>
          </div>
        </div>

        <div class="ui-section">
          <div class="ui-section-header"><h3>Server</h3></div>
          <div style="margin-bottom: var(--space-3);">
            <label>Name</label>
            <input class="ui-input" name="name" placeholder="e.g. filesystem" required>
          </div>

          <div data-kind="stdio" style="margin-bottom: var(--space-3);">
            <label>Command</label>
            <input class="ui-input" name="command" placeholder="npx">
          </div>
          <div data-kind="stdio">
            <label>Args (one per line)</label>
            <textarea class="ui-textarea" name="args" rows="3" placeholder="-y&#10;@modelcontextprotocol/server-filesystem&#10;/tmp"></textarea>
          </div>

          <div data-kind="http-oauth http-bearer" style="margin-bottom: var(--space-3);">
            <label>URL</label>
            <input class="ui-input" name="url" placeholder="https://mcp.example.com/mcp">
          </div>
          <div data-kind="http-bearer">
            <label>API key (or \\\${ENV_VAR})</label>
            <input class="ui-input" name="apiKey" placeholder="\\\${MY_MCP_KEY}">
          </div>
          <div data-kind="http-oauth" style="margin-bottom: var(--space-3);">
            <label>Pre-registered Client ID <span class="ui-meta">· optional, only if your auth server doesn't support dynamic registration</span></label>
            <input class="ui-input" name="clientId" placeholder="\\\${OAUTH_CLIENT_ID} or literal">
          </div>
          <div data-kind="http-oauth">
            <label>Client secret <span class="ui-meta">· optional, only for confidential clients</span></label>
            <input class="ui-input" type="password" name="clientSecret" autocomplete="off">
          </div>
        </div>

        <div class="ui-section">
          <div class="ui-section-header"><h3>Trust level</h3></div>
          <select class="ui-select" name="trustLevel">
            <option>trusted</option>
            <option>untrusted</option>
          </select>
          <div class="ui-meta" style="margin-top: var(--space-1);">Trusted servers can be called automatically; untrusted require explicit approval per call.</div>
        </div>

        <div class="ui-row" style="margin-top: var(--space-4);">
          <button class="ui-btn" type="submit" id="registerSubmit">Register</button>
          <button class="ui-btn ui-btn-ghost" type="button" id="cancelBtn">Cancel</button>
        </div>
        <pre id="mcpRegOut" class="ok" style="display:none;margin-top: var(--space-3);"></pre>
      </form>
    </div>
  \`;
  const showOut = (text, cls) => {
    const el = $("mcpRegOut");
    el.style.display = "block";
    el.className = cls === "err" ? "err" : "ok";
    el.textContent = text;
  };
  const updateKindVisibility = () => {
    const checked = document.querySelector('#mcpForm input[name="kind"]:checked');
    const kind = checked ? checked.value : "stdio";
    document.querySelectorAll("[data-kind]").forEach((el) => {
      el.style.display = el.dataset.kind.split(" ").includes(kind) ? "" : "none";
    });
  };
  document.querySelectorAll('#mcpForm input[name="kind"]').forEach((r) =>
    r.addEventListener("change", updateKindVisibility));
  updateKindVisibility();
  $("cancelBtn").addEventListener("click", () => { composerOpen = false; refreshMcp(); });

  // Defense in depth: bind both the form submit AND a direct click on the
  // Register button. Some environments (older Safari, browser extensions
  // intercepting forms) suppress the submit event; the click fallback uses
  // requestSubmit() which still triggers our handler if it's wired, and
  // falls back to invoking the same logic directly otherwise.
  const submitForm = async (e) => {
    if (e) e.preventDefault();
    const formEl = $("mcpForm");
    if (!formEl) return;
    if (formEl.dataset.submitting === "1") return;
    formEl.dataset.submitting = "1";
    const fd = new FormData(formEl);
    const kind = fd.get("kind") || "stdio";
    const body = {
      name: (fd.get("name") || "").trim(),
      trustLevel: fd.get("trustLevel") || "trusted"
    };
    if (kind === "stdio") {
      body.command = (fd.get("command") || "").trim();
      body.args = (fd.get("args") || "").split("\\n").map((s) => s.trim()).filter(Boolean);
    } else if (kind === "http-oauth") {
      body.url = (fd.get("url") || "").trim();
      body.auth = "oauth";
      const clientId = (fd.get("clientId") || "").trim();
      const clientSecret = (fd.get("clientSecret") || "").trim();
      if (clientId) body.clientId = clientId;
      if (clientSecret) body.clientSecret = clientSecret;
    } else if (kind === "http-bearer") {
      body.url = (fd.get("url") || "").trim();
      body.auth = "bearer";
      body.apiKey = (fd.get("apiKey") || "").trim();
    }
    const reset = () => { formEl.dataset.submitting = ""; };
    if (!body.name) { showOut("name is required", "err"); reset(); return; }
    if (kind === "stdio" && !body.command) { showOut("command is required for stdio", "err"); reset(); return; }
    if ((kind === "http-oauth" || kind === "http-bearer") && !body.url) { showOut("url is required for http", "err"); reset(); return; }
    if (kind === "http-bearer" && !body.apiKey) { showOut("apiKey is required for http+bearer", "err"); reset(); return; }

    const btn = $("registerSubmit");
    btn.disabled = true;
    btn.textContent = "Registering…";
    try {
      const result = await postJson("/mcp/register", body);
      // Registration is approval-gated now (SEC-5) — say so, rather than
      // claiming "Registered ✓" for something that has not run yet.
      if (result && result.status === "awaiting_confirmation") {
        const dropped = (result.droppedFields ?? []).length
          ? "\\nNot carried through approval: " + result.droppedFields.join(", ") + " — set these in mcp.json / .env."
          : "";
        showOut("Queued for approval — open the Approvals card and confirm it." + dropped);
      } else {
        showOut("Registered ✓ — " + JSON.stringify(result, null, 2));
      }
      composerOpen = false;
      setTimeout(() => refreshMcp(), 600);
    } catch (err) {
      showOut("Registration failed: " + (err.message || String(err)), "err");
      btn.disabled = false;
      btn.textContent = "Register";
      reset();
    }
  };
  $("mcpForm").addEventListener("submit", submitForm);
  $("registerSubmit").addEventListener("click", (e) => {
    // If the button is type=submit inside a form, the browser will fire
    // submit on its own — but if anything intercepts that path, this
    // explicit click handler still drives the registration.
    if (e.defaultPrevented) return;
    const f = $("mcpForm");
    if (!f) return;
    if (typeof f.requestSubmit === "function") {
      e.preventDefault();
      f.requestSubmit();
    } else {
      submitForm(e);
    }
  });
}

${workspaceUi}
${dashboardPluginUi}
${codingSupervisorUi}
${getStartedUi}
${vocaleoUi}

async function renderAgents() {
  const agents = await fetchJson("/agents");
  main.innerHTML = '<div class="pane"><h2>Agents</h2><div class="grid" id="agentList"></div></div>';
  const list = $("agentList");
  for (const a of agents) {
    const card = document.createElement("div");
    card.className = "card";
    card.innerHTML = \`<div class="row between"><span class="name">\${escapeHtml(a.name)}</span><span class="badge">\${escapeHtml(a.role)}</span></div><div class="desc">\${escapeHtml(a.scope || a.systemPrompt || "—")}</div>\`;
    list.appendChild(card);
  }
}

async function renderMemory() {
  const snap = await fetchJson("/memory");
  state.memorySnap = snap;
  if (!state.memoryFilter) state.memoryFilter = { tier: "all", query: "", view: "saved" };
  if (!state.memoryFilter.view) state.memoryFilter.view = "saved";
  renderMemoryView();
}

function renderMemoryView() {
  const snap = state.memorySnap || { short: [], medium: [], long: [] };
  const f = state.memoryFilter;
  const active = (items) => (items ?? []).filter((m) => !m.metadata?.supersededBy);
  const counts = { short: active(snap.short).length, medium: active(snap.medium).length, long: active(snap.long).length };
  const total = counts.short + counts.medium + counts.long;
  const allActive = [...active(snap.short), ...active(snap.medium), ...active(snap.long)];
  const savedCount = allActive.filter(isSavedMemory).length;
  const principles = allActive.filter((m) => m.kind === "principle").length;
  const corrections = allActive.filter((m) => m.kind === "correction" || m.locked).length;
  const recalled = allActive.filter((m) => (m.metadata?.recallCount ?? 0) > 0 || (m.lastAccessedAt || "") > (m.lastObservedAt || "")).length;
  const recallCoverage = total > 0 ? Math.round((recalled / total) * 100) : 0;

  main.innerHTML = \`
    <div class="pane">
      <div class="row between" style="margin-bottom:14px;align-items:center;flex-wrap:wrap;gap:10px;">
        <h2 style="margin:0;">Saved preferences</h2>
        <span class="muted">\${savedCount} saved facts and preferences</span>
      </div>
      <p class="muted">What you asked your agent to keep. Update a fact here, then try recalling it in a new chat.</p>
      <div id="memoryPageChat"></div>
      <div class="memory-views" role="group" aria-label="Memory view">
        <button type="button" data-memory-view="saved" aria-pressed="\${f.view === 'saved'}">Saved preferences</button>
        <button type="button" data-memory-view="all" aria-pressed="\${f.view === 'all'}">All active memories</button>
        <button type="button" data-memory-view="history" aria-pressed="\${f.view === 'history'}">Correction history</button>
      </div>
      <details class="memory-diagnostics"><summary>Advanced memory diagnostics</summary>
      <div class="grid stats" style="margin-bottom:14px;">
        <div class="card"><span class="desc">Recall coverage</span><div class="stat-value">\${recallCoverage}%</div><div class="desc">\${recalled} of \${total} active memories have been used</div></div>
        <div class="card"><span class="desc">Corrections locked</span><div class="stat-value">\${corrections}</div><div class="desc">Superseded facts stay hidden from recall</div></div>
        <div class="card"><span class="desc">Durable principles</span><div class="stat-value">\${principles}</div><div class="desc">Long-term distilled guidance</div></div>
      </div>
      <div class="row" style="gap:10px;align-items:center;margin-bottom:14px;flex-wrap:wrap;">
        <div class="tier-pills">
          <button data-tier="all" class="\${f.tier==='all'?'active':''}">All <span class="count">\${total}</span></button>
          <button data-tier="short" class="\${f.tier==='short'?'active':''}" title="RAM — what you need right now. Decays fastest.">Short <span class="count">\${counts.short}</span></button>
          <button data-tier="medium" class="\${f.tier==='medium'?'active':''}" title="Day-to-day. Promoted from short-tier when repeated; demoted to long if it sticks.">Medium <span class="count">\${counts.medium}</span></button>
          <button data-tier="long" class="\${f.tier==='long'?'active':''}" title="Lava — durable truths. Raw items + condensed principles that survived multiple reinforcements.">Long <span class="count">\${counts.long}</span></button>
        </div>
      </div></details>
      <div class="row" style="margin-bottom:16px"><input type="search" id="memSearch" aria-label="Search memories" placeholder="Search saved facts…" value="\${escapeHtml(f.query)}" style="flex:1;min-width:240px;">
      </div>
      <div class="mem-grid" id="memList"></div>
    </div>
  \`;
  renderPageChatComposer(document.getElementById("memoryPageChat"), {
    placeholder: 'e.g. "Remember that my standup is 9am Mondays" or "what do I remember about Sarah?"',
    onAfterSend: async () => {
      // Reply may have caused a remember/recall — refresh the snapshot.
      const snap = await fetchJson("/memory");
      state.memorySnap = snap;
      renderMemoryView();
    }
  });
  document.querySelectorAll("[data-memory-view]").forEach(button => button.addEventListener("click", () => {
    state.memoryFilter.view = button.dataset.memoryView;
    state.memoryFilter.tier = "all";
    renderMemoryView();
  }));
  document.querySelectorAll("[data-tier]").forEach((b) =>
    b.addEventListener("click", () => { state.memoryFilter.tier = b.dataset.tier; renderMemoryView(); })
  );
  const search = $("memSearch");
  if (search) {
    search.addEventListener("input", (e) => {
      state.memoryFilter.query = e.target.value;
      fillMemoryGrid();
    });
  }
  fillMemoryGrid();
}

function fillMemoryGrid() {
  const snap = state.memorySnap || {};
  const f = state.memoryFilter;
  const list = $("memList");
  if (!list) return;

  let items = [];
  if (f.tier === "all" || f.tier === "short") items = items.concat((snap.short ?? []).map((m) => ({ ...m, _tier: "short" })));
  if (f.tier === "all" || f.tier === "medium") items = items.concat((snap.medium ?? []).map((m) => ({ ...m, _tier: "medium" })));
  if (f.tier === "all" || f.tier === "long") items = items.concat((snap.long ?? []).map((m) => ({ ...m, _tier: "long" })));
  items = items.filter(m => f.view === "history" ? Boolean(m.metadata?.supersededBy) : !m.metadata?.supersededBy);
  if (f.view === "saved") items = items.filter(isSavedMemory);

  if (f.query) {
    const q = f.query.toLowerCase();
    items = items.filter((m) =>
      (m.content || "").toLowerCase().includes(q) ||
      (m.tags || []).some((t) => String(t).toLowerCase().includes(q))
    );
  }

  items.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));

  if (items.length === 0) {
    list.innerHTML = '<div class="empty">' + (f.view === "saved" && !f.query ? 'No saved preferences yet. Try: “Remember that I prefer short checklists.”' : 'No memory items match this view.') + '</div>';
    return;
  }

  list.innerHTML = items.map((m) => {
    const tags = (f.view === "saved" ? [] : m.tags || []).slice(0, 6).map((t) => \`<span class="chip">\${escapeHtml(t)}</span>\`).join("");
    const kindBadge = m.kind === "principle" ? '<span class="badge ok">principle</span>' : "";
    const dangerBadge = (m.dangerLevel || 0) > 0.7 ? '<span class="badge err">⚠ danger</span>' : "";
    const scopeBadge = m.scope && m.scope !== "main" ? \`<span class="badge">\${escapeHtml(m.scope)}</span>\` : "";
    const correctionBadge = m.kind === "correction" || m.locked ? '<span class="badge ok">corrected</span>' : "";
    const recallCount = Math.max(0, Number(m.metadata?.recallCount) || 0);
    const recallBadge = recallCount > 0 ? \`<span class="badge">recalled \${recallCount}×</span>\` : '<span class="badge muted">not recalled yet</span>';
    const age = m.createdAt ? timeAgo(m.createdAt) : "";
    return \`
      <div class="mem-card tier-\${m._tier}" data-memory-id="\${escapeHtml(m.id)}">
        <div class="mem-head">
          \${f.view === "saved" ? correctionBadge + recallBadge : '<span class="badge">' + m._tier + '</span>' + kindBadge + correctionBadge + dangerBadge + scopeBadge + recallBadge + '<span class="badge">str ' + (m.strength ?? 0).toFixed(2) + '</span>'}
          <span class="mem-age">\${escapeHtml(age)}</span>
        </div>
        <div class="mem-content">\${escapeHtml(m.content || "")}</div>
        \${tags ? \`<div class="mem-tags">\${tags}</div>\` : ""}
        <div class="mem-actions">\${m.metadata?.supersededBy ? '<span class="muted">Replaced by a newer fact · excluded from recall</span>' : '<button type="button" data-memory-correct="' + escapeHtml(m.id) + '">Update this fact</button>'}<span class="muted" role="status" data-memory-status></span></div>
        <form class="mem-correction" data-memory-form="\${escapeHtml(m.id)}" hidden>
          <label class="desc" for="memory-correction-\${escapeHtml(m.id)}">Replace it with the complete corrected fact</label>
          <textarea id="memory-correction-\${escapeHtml(m.id)}" name="correction" required>\${escapeHtml(m.content || "")}</textarea>
          <div class="row"><button type="submit">Save correction</button><button type="button" class="secondary" data-memory-cancel>Cancel</button></div>
        </form>
      </div>
    \`;
  }).join("");

  list.querySelectorAll("[data-memory-correct]").forEach((button) => button.addEventListener("click", () => {
    const card = button.closest("[data-memory-id]");
    const form = card?.querySelector("[data-memory-form]");
    if (!form) return;
    form.hidden = false;
    form.querySelector("textarea")?.focus();
  }));
  list.querySelectorAll("[data-memory-cancel]").forEach((button) => button.addEventListener("click", () => {
    const form = button.closest("[data-memory-form]");
    if (form) form.hidden = true;
  }));
  list.querySelectorAll("[data-memory-form]").forEach((form) => form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const id = form.getAttribute("data-memory-form");
    const correction = String(new FormData(form).get("correction") ?? "").trim();
    const card = form.closest("[data-memory-id]");
    const status = card?.querySelector("[data-memory-status]");
    const submit = form.querySelector('button[type="submit"]');
    if (!correction || !id) return;
    submit.disabled = true;
    if (status) status.textContent = "Saving…";
    try {
      await postJson(\`/memory/\${encodeURIComponent(id)}/correct\`, { correction });
      state.memorySnap = await fetchJson("/memory");
      renderMemoryView();
    } catch (error) {
      submit.disabled = false;
      if (status) status.textContent = error.message || "Correction failed";
    }
  }));
}

function timeAgo(iso) {
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60000) return "just now";
  if (ms < 3600000) return Math.floor(ms / 60000) + "m ago";
  if (ms < 86400000) return Math.floor(ms / 3600000) + "h ago";
  return Math.floor(ms / 86400000) + "d ago";
}

// Status is a claim about right now, so every one of these is either measured
// (this machine is answering; the main just accepted or refused a connection)
// or derived from a timestamp we are showing next to it. "unreachable" is
// deliberately distinct from "offline": offline is an inference from an old
// heartbeat, unreachable is a connection we just tried and failed to make.
const NODE_STATUS = {
  online:      { badge: "ok",    label: "online" },
  offline:     { badge: "warn",  label: "offline" },
  unreachable: { badge: "err",   label: "unreachable" },
  unknown:     { badge: "muted", label: "unknown" }
};

// A service's liveness is a PROBE, not a heartbeat, so it gets its own
// vocabulary rather than borrowing "online/offline" — those words mean "a
// machine did or did not check in", and nothing here ever checks in.
const SERVICE_REACHABILITY = {
  reachable:         { badge: "ok",    label: "reachable" },
  unreachable:       { badge: "err",   label: "unreachable" },
  unknown:           { badge: "muted", label: "unknown" },
  "not-configured":  { badge: "muted", label: "not configured" }
};

function nodeBuildLabel(n) {
  if (!n.build) return "unknown";
  const origin = { git: "commit", "app-bundle": "build", env: "build" }[n.buildSource];
  return origin ? origin + " " + n.build : n.build;
}

let nodesRenderPromise = null;
let nodesRefreshTimer = null;

// Keep topology reasonably fresh without polling a panel the user cannot see.
// Re-entering the browser tab gets an immediate refresh; the 30-second timer
// exists only while both the Nodes app tab and this document are visible.
function syncNodesAutoRefresh() {
  if (nodesRefreshTimer) {
    clearInterval(nodesRefreshTimer);
    nodesRefreshTimer = null;
  }
  if (state.tab === "nodes" && !document.hidden) {
    nodesRefreshTimer = setInterval(() => {
      renderNodes({ showLoading: false });
    }, 30_000);
  }
}

document.addEventListener("visibilitychange", () => {
  syncNodesAutoRefresh();
  if (state.tab === "nodes" && !document.hidden) {
    renderNodes({ showLoading: false });
  }
});

// A slow main can make several refresh triggers coincide (tab entry, timer,
// visibility, and the button). Share one promise so those triggers produce one
// request and a late response cannot overwrite a different app tab.
function renderNodes(options = {}) {
  if (nodesRenderPromise) return nodesRenderPromise;
  let request;
  request = renderNodesOnce(options).finally(() => {
    if (nodesRenderPromise === request) nodesRenderPromise = null;
  });
  nodesRenderPromise = request;
  return request;
}

async function renderNodesOnce({ showLoading = true } = {}) {
  if (state.tab !== "nodes") return;
  if (showLoading) {
    main.innerHTML = \`
      <div class="pane" aria-busy="true">
        <h2>Devices</h2>
        <div class="card"><div class="name">Loading nodes…</div><div class="desc">Checking this machine, paired installs, and connected services.</div></div>
      </div>
    \`;
  } else {
    const refresh = document.getElementById("nodesRefresh");
    if (refresh) {
      refresh.disabled = true;
      refresh.textContent = "Checking…";
    }
  }

  let data;
  try {
    data = await fetchJson("/nodes");
  } catch (error) {
    if (state.tab !== "nodes") return;
    main.innerHTML = \`
      <div class="pane">
        <h2>Devices</h2>
        <div class="card">
          <div class="name err">Couldn't load nodes</div>
          <div class="desc">\${escapeHtml(error?.message ?? String(error))}</div>
          <div class="row" style="margin-top:8px;"><button id="nodesRetry">Try again</button></div>
        </div>
      </div>
    \`;
    document.getElementById("nodesRetry")?.addEventListener("click", () => renderNodes());
    return;
  }
  if (state.tab !== "nodes") return;
  const self = data.self ?? {};
  const nodes = Array.isArray(data.nodes) ? data.nodes : [];
  const isNode = self.role === "node";

  // The default experience when a main is down is this banner, not the table,
  // so it has to say three things plainly: we could not reach it, why, and
  // how old the rows below actually are.
  const banner = data.workerOnly
    ? \`<div class="card">
         <div class="name">Worker-only pairing</div>
         <div class="desc">
           This computer holds only its node credential for <code>\${escapeHtml(self.pairedTo ?? "")}</code>.
           It runs work the main sends it and cannot read the main's computers or act for you there. Open the main's dashboard to see every computer.
         </div>
       </div>\`
    : data.stale
    ? \`<div class="card warn-banner">
         <div class="name warn">Can't reach the main — showing what I last knew</div>
         <div class="desc">
           <code>\${escapeHtml(self.pairedTo ?? "")}</code> did not answer\${data.unreachableReason ? " (" + escapeHtml(data.unreachableReason) + ")" : ""}.
           \${data.cachedAt
             ? "Everything below except this machine is from " + escapeHtml(new Date(data.cachedAt).toLocaleString()) + " (" + escapeHtml(timeAgo(data.cachedAt)) + ") and may have changed since."
             : "This machine has never reached that main, so all it knows is that the pairing exists."}
         </div>
       </div>\`
    : "";

  const rows = nodes.map((n) => {
    const s = NODE_STATUS[n.status] ?? NODE_STATUS.unknown;
    const isG2 = n.platform === "even_g2";
    // Only rows we are recalling get an "as of" — a measured status (this
    // machine, or a main we just failed to open a connection to) is true now,
    // and dating it would imply doubt we don't have.
    const recalled = n.statusBasis === "cached";
    const asOf = recalled && n.statusAsOf
      ? \`<div class="sub">as of \${escapeHtml(timeAgo(n.statusAsOf))}</div>\`
      : "";
    const seen = n.lastSeenAt
      ? escapeHtml(timeAgo(n.lastSeenAt)) + \`<div class="sub">\${escapeHtml(new Date(n.lastSeenAt).toLocaleString())}</div>\`
      : \`<span class="sub">never\${n.role === "main" ? " reached" : " heard from"}</span>\`;
    // A version read out of a cache we can no longer refresh does not support
    // the claim "up to date" — that machine may have been updated, or fallen
    // further behind, in the meantime. Only this machine's own version is
    // known to be current while the main is unreachable.
    const versionIsCurrent = !data.stale || n.self;
    const howToUpdate = n.updateCommand
      ? \`<div class="sub"><code>\${escapeHtml(n.updateCommand)}</code></div>\`
      : \`<div class="sub">run <code>openagi update</code> on that machine</div>\`;
    let update;
    if (isG2) {
      update = \`<span class="sub">managed through Even Hub</span>\`;
    } else if (n.behind) {
      update = \`<span class="badge warn">behind\${data.newestVersion ? " " + escapeHtml(data.newestVersion) : ""}</span>\`
        + (versionIsCurrent ? "" : \`<div class="sub">as of \${escapeHtml(timeAgo(data.cachedAt))}</div>\`)
        + howToUpdate;
    } else if (!n.version) {
      update = \`<span class="sub">version unknown</span>\`;
    } else if (versionIsCurrent) {
      update = \`<span class="sub">up to date</span>\`;
    } else {
      update = \`<span class="sub">last known \${escapeHtml(n.version)}\${data.cachedAt ? " (" + escapeHtml(timeAgo(data.cachedAt)) + ")" : ""} — can't verify now</span>\`;
    }
    const revoke = !isNode && !n.self
      ? \`<div style="margin-top:6px;"><button class="ui-btn ui-btn-destructive ui-btn-sm" data-revoke-node="\${escapeHtml(n.nodeId)}">Remove node</button></div>\`
      : "";
    const capabilityLabels = {
      "computer-use": "Computer use",
      "imessage-search": "iMessage search",
      "imessage-bridge": "iMessage replies",
      "g2-voice-input": "G2 voice input",
      "g2-text-display": "G2 text display"
    };
    const capabilities = (Array.isArray(n.capabilities) ? n.capabilities : []).map((capability) => {
      const label = capabilityLabels[capability.id] ?? String(capability.id ?? "capability").replaceAll("-", " ");
      const stateLabel = capability.ready === true ? "ready" : "not ready";
      const stateClass = capability.ready === true ? "ok" : "warn";
      const operations = Array.isArray(capability.operations) && capability.operations.length
        ? \` · \${escapeHtml(capability.operations.join(", "))}\`
        : "";
      const detail = capability.detail ? \` · \${escapeHtml(capability.detail)}\` : "";
      return \`<div class="sub"><span class="badge \${stateClass}">\${escapeHtml(label)}: \${stateLabel}</span>\${operations}\${detail}</div>\`;
    }).join("");
    return \`
      <tr>
        <td>\${escapeHtml(n.name ?? "unknown")}\${n.self ? \` <span class="badge">this machine</span>\` : ""}\${n.staleRegistration ? \` <span class="badge muted" title="Same hostname as this machine but a different node id — an earlier install that never checked in again.">old registration</span>\` : ""}\${n.url ? \`<div class="sub">\${escapeHtml(n.url)}</div>\` : ""}\${capabilities}</td>
        <td>\${escapeHtml(n.role)}\${isG2 ? \`<div class="sub">wearable</div>\` : ""}</td>
        <td><span class="badge \${s.badge}">\${escapeHtml(s.label)}</span>\${asOf}</td>
        <td>\${seen}</td>
        <td>\${isG2 ? "G2 client" : escapeHtml(n.version ?? "unknown")}<div class="sub">\${isG2 ? "Even Hub" : escapeHtml(nodeBuildLabel(n))}</div></td>
        <td>\${update}\${revoke}</td>
      </tr>\`;
  }).join("");

  // Service nodes: machines that do work for this installation without being
  // installs themselves (for example, a host that serves iMessage search).
  // They sit in the SAME table so the whole topology reads as one thing, but every column
  // that only means something for a peer says so instead of being left blank —
  // a service has no heartbeat, no version and nothing to update.
  const services = Array.isArray(data.services) ? data.services : [];
  const connected = services.filter((s) => s.configured);
  const notConnected = services.filter((s) => !s.configured);

  const serviceRows = connected.map((s) => {
    // Own-property lookup, not a bare index: "constructor"/"__proto__" reach
    // Object.prototype and would sail past a nullish-coalescing fallback,
    // putting the word undefined into a class attribute. reachability arrives
    // over the wire from the main, so it is not ours to trust.
    const r = (Object.prototype.hasOwnProperty.call(SERVICE_REACHABILITY, s.reachability)
      && SERVICE_REACHABILITY[s.reachability]) || SERVICE_REACHABILITY.unknown;
    // How we know, in the user's terms. "live" is the only phrasing that gets
    // to imply "right now"; everything else is dated, including a result this
    // machine merely heard about from the main. A verdict with no usable
    // timestamp cannot be dated at all — say that, rather than letting
    // timeAgo(null) turn the unix epoch into "20000d ago".
    const when = s.checkedAt ? escapeHtml(timeAgo(s.checkedAt)) : "at an unknown time";
    let how;
    if (s.checkBasis === "live") how = "checked just now";
    else if (s.checkBasis === "cached") how = "checked " + when + " (cached)";
    else if (s.checkBasis === "reported") {
      how = "checked by " + escapeHtml(s.originName ?? "the main") + " " + when;
    } else how = "not checked yet";
    const where = s.origin === "main"
      ? \`<div class="sub">configured on \${escapeHtml(s.originName ?? "the main")}</div>\`
      : \`<div class="sub">configured on this machine</div>\`;
    return \`
      <tr>
        <td>\${escapeHtml(s.name ?? s.id ?? "service")}\${s.host ? \`<div class="sub">\${escapeHtml(s.host)}</div>\` : ""}\${s.purpose ? \`<div class="sub">\${escapeHtml(s.purpose)}</div>\` : ""}</td>
        <td>service\${where}</td>
        <td><span class="badge \${r.badge}">\${escapeHtml(r.label)}</span><div class="sub">\${how}</div>\${s.detail ? \`<div class="sub">\${escapeHtml(s.detail)}</div>\` : ""}</td>
        <td><span class="sub">n/a<div class="sub">probed, never heartbeats</div></span></td>
        <td><span class="sub">n/a<div class="sub">not an OpenAGI install</div></span></td>
        <td><span class="sub">managed on that machine</span></td>
      </tr>\`;
  }).join("");

  const notConnectedNote = notConnected.length
    ? \`<div class="sub" style="margin-top:8px;">Not connected: \${notConnected
        .map((s) => escapeHtml(s.name ?? s.id) + (s.detail ? " — " + escapeHtml(s.detail) : ""))
        .join(" · ")}</div>\`
    : "";

  // A version alone can't answer "is this up to date" — package.json has
  // drifted behind the release tags — so the build identity is always shown
  // next to it, and is the literal word "unknown" when it can't be determined.
  const selfBuild = self.build
    ? escapeHtml(nodeBuildLabel(self)) + " · " + escapeHtml(self.buildSource ?? "")
    : "build unknown — this install can't identify which commit it is running";
  const g2EnrollmentCard = isNode ? "" : \`
      <div class="card">
        <div class="name">Add an Even Realities G2 node</div>
        <div class="desc">The glasses receive their own revocable node identity with voice-input and text-display capabilities only.</div>
        <div class="desc"><a href="/g2/connect">Use OpenAGI with “Hey Even” in native Even AI →</a></div>
        <div class="row" style="margin-top:10px; gap:8px;">
          <button class="ui-btn ui-btn-sm" id="g2NodeEnrollBtn">Generate pairing code</button>
          <button class="ui-btn ui-btn-sm" id="g2DirectTokenBtn">Generate agent URL + token</button>
        </div>
        <div class="desc" id="g2NodeEnrollOut" style="margin-top:8px;"></div>
        <div class="desc" id="g2DirectTokenOut" style="margin-top:8px;"></div>
      </div>\`;

  const phoneEnrollmentCard = \`<div class="card" id="phone-pairing"><div class="name">Connect a phone</div>
       <div class="desc">\${isNode ? "Open phone pairing on your main server to share its chat, Today, Tasks, and Inbox." : "Connect iPhone or Android with a one-time code. Your phone remembers the connection."}</div>
       <a class="ui-btn ui-btn-sm" href="/phone-pairing" target="openagi-phone-pairing" rel="noopener">\${isNode ? "Open phone pairing on main" : "Show phone pairing code…"}</a></div>\`;
  main.innerHTML = \`
    <div class="pane">
      <h2>Devices</h2>
      <div class="card">
        <div class="name">\${escapeHtml(self.name ?? "this machine")} <span class="badge">this machine</span> <span class="badge">\${isNode ? "node" : "main"}</span></div>
        <div class="desc">\${isNode
          ? "Paired to <code>" + escapeHtml(self.pairedTo ?? "") + "</code> — this machine heartbeats to that main."
          : "This machine is a main — other nodes heartbeat to it."}</div>
        <div class="desc">Version \${escapeHtml(self.version ?? "unknown")} · \${selfBuild}</div>
        \${self.packageVersion && self.packageVersion !== self.version
          ? \`<div class="sub">package.json says \${escapeHtml(self.packageVersion)}; the running build reports \${escapeHtml(self.version)}.</div>\`
          : ""}
        <div class="row" style="margin-top:8px;"><button id="nodesRefresh">Re-check now</button></div>
      </div>
      \${g2EnrollmentCard}
      \${phoneEnrollmentCard}
      \${banner}
      <div class="desc" style="margin-top:12px;">
        Everything this installation talks to. <b>main</b> is the machine that holds the
        brain; <b>node</b>s are paired OpenAGI installs or wearables that check in every 30s;
        <b>service</b>s are machines that do one job for it (and never check in, so their
        row is a live probe, not a memory).
      </div>
      <div style="overflow-x:auto; margin-top:8px;">
        <table style="width:100%; border-collapse:collapse; text-align:left;">
          <thead><tr>
            <th>Machine or service</th><th>Role</th><th>Status</th><th>Last seen</th><th>Version</th><th>Update</th>
          </tr></thead>
          <tbody>\${rows}\${serviceRows}</tbody>
        </table>
      </div>
      \${notConnectedNote}
      <div class="desc" style="margin-top:12px;">
        OpenAGI does not push code to your machines. To update one, run
        <code>\${escapeHtml(data.updateCommand ?? "openagi update")}</code> on that machine
        (or <code>scripts/update.sh</code>); on macOS the app updates itself via Sparkle.
        Addresses reported by other nodes are shown for identification only — this page
        will not build a command that sends your token to one, and never renders the
        credential a service is configured with.
      </div>
    </div>
  \`;
  main.querySelectorAll("table th, table td").forEach((c) => {
    c.style.padding = "6px 10px";
    c.style.borderBottom = "1px solid var(--line)";
    c.style.verticalAlign = "top";
  });
  document.getElementById("nodesRefresh")?.addEventListener("click", () => renderNodes({ showLoading: false }));
  document.getElementById("g2NodeEnrollBtn")?.addEventListener("click", async () => {
    const out = document.getElementById("g2NodeEnrollOut");
    try {
      const response = await fetch("/nodes/enrollment-code", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ platform: "even_g2" })
      });
      const enrollment = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(enrollment.error || \`HTTP \${response.status}\`);
      if (out) out.innerHTML = \`Enter <code>\${escapeHtml(enrollment.code)}</code> in the G2 phone companion before \${escapeHtml(new Date(enrollment.expiresAt).toLocaleTimeString())}.\`
        + (enrollment.transcriptionConfigured ? "" : \` <span class="warn">Set <code>OPENAI_API_KEY</code> before asking by voice.</span>\`);
    } catch (error) {
      if (out) out.textContent = error.message || "Could not create an enrollment code.";
    }
  });
  document.getElementById("g2DirectTokenBtn")?.addEventListener("click", async () => {
    const out = document.getElementById("g2DirectTokenOut");
    const button = document.getElementById("g2DirectTokenBtn");
    if (button) button.disabled = true;
    try {
      const response = await fetch("/nodes/g2/direct-token", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Even G2 agent" })
      });
      const credential = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(credential.error || \`HTTP \${response.status}\`);
      if (out) out.innerHTML = \`Paste these into the <b>Agents</b> phone companion. The token is shown only now.<br>\`
        + \`Agent URL: <code>\${escapeHtml(credential.agentUrl)}</code> <button class="ui-btn ui-btn-sm" id="g2CopyDirectUrl">Copy URL</button><br>\`
        + \`Token: <code>\${escapeHtml(credential.token)}</code> <button class="ui-btn ui-btn-sm" id="g2CopyDirectToken">Copy token</button><br>\`
        + \`<span class="warn">Store it now. OpenAGI keeps only its hash; if it is lost, remove this node and generate another.</span>\`;
      document.getElementById("g2CopyDirectUrl")?.addEventListener("click", () => {
        void navigator.clipboard.writeText(credential.agentUrl).then(() => showToast("Agent URL copied.", true));
      });
      document.getElementById("g2CopyDirectToken")?.addEventListener("click", () => {
        void navigator.clipboard.writeText(credential.token).then(() => showToast("Agent token copied.", true));
      });
      showToast("G2 agent token created. It is shown only once.", true);
    } catch (error) {
      if (out) out.textContent = error.message || "Could not create an agent token.";
    } finally {
      if (button) button.disabled = false;
    }
  });
  main.querySelectorAll("[data-revoke-node]").forEach((button) => {
    button.addEventListener("click", async () => {
      const nodeId = button.getAttribute("data-revoke-node");
      if (!nodeId || !confirm("Remove this node and revoke its control credential? It must be paired again before reconnecting.")) return;
      const response = await fetch(\`/nodes/\${encodeURIComponent(nodeId)}/revoke\`, { method: "POST", credentials: "include" });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        showToast("Couldn't remove node: " + (body.error || response.status), false);
        return;
      }
      showToast("Node removed and credential revoked.", true);
      renderNodes({ showLoading: false });
    });
  });
}

async function renderChannels() {
  const [ch, voice] = await Promise.all([
    fetchJson("/channels"),
    fetchJson("/voice/status").catch(() => null)
  ]);
  const bbWebhookLine = ch.buildBetterWebhook
    ? \`<div class="desc" style="margin-top:6px;">BuildBetter webhook: <code>\${escapeHtml(ch.buildBetterWebhook)}</code> <span class="sub">— paste into BuildBetter to sync calls instantly</span></div>\`
    : (ch.publicUrl ? \`<div class="desc" style="margin-top:6px;" class="sub">BuildBetter webhook: set <code>BUILDBETTER_WEBHOOK_SECRET</code> to enable instant call sync.</div>\` : "");
  const tunnelBlock = ch.publicUrl
    ? \`<div class="card"><div class="name">Public URL</div><div class="desc"><code>\${escapeHtml(ch.publicUrl)}</code></div>\${bbWebhookLine}</div>\`
    : \`<div class="card"><div class="name warn">No public URL</div><div class="desc">Run <code>npm run tunnel</code>, then set <code>OPENAGI_PUBLIC_URL</code> in .openagi/.env and restart.</div></div>\`;
  const voiceBlock = voice
    ? \`<div class="card" style="margin-top:12px;">
        <div class="row between" style="align-items:center; gap:12px;">
          <div>
            <div class="name">Hub Voice · \${voice.enabled ? "on" : "off"}</div>
            <div class="desc">Shared across all paired Macs, phones, and G2 glasses — no restart needed. Model: <code>\${escapeHtml(voice.model ?? "gpt-realtime-2.1")}</code> · OpenAI key: \${voice.openaiConfigured ? "configured" : "missing"}.</div>
            \${voice.warning ? \`<div class="desc warn" style="margin-top:4px;">\${escapeHtml(voice.warning)}</div>\` : ""}
          </div>
          <button id="hubVoiceToggle" class="ui-btn \${voice.enabled ? "" : "ui-btn-ghost"} ui-btn-sm" data-enabled="\${voice.enabled ? "1" : "0"}">\${voice.enabled ? "Turn off" : "Enable hub voice"}</button>
        </div>
      </div>\`
    : "";
  main.innerHTML = \`
    <div class="pane">
      <h2>Channels</h2>
      <p><a href="/connections">Partner messaging, Gmail, Google Calendar &amp; Pebble setup →</a></p>
      \${tunnelBlock}
      \${voiceBlock}
      <div class="grid two" style="margin-top:12px;">
        <div class="card"><div class="name">Local · \${ch.local?.mode ?? ""}</div><div class="desc">Browser HTTP + SSE.</div></div>
        <div class="card"><div class="name">Telegram</div><div class="desc">\${ch.telegram?.configured ? "configured" : "no token"} · polling: \${ch.telegram?.polling ? "on" : "off"}</div></div>
      </div>
    </div>
  \`;
  const voiceBtn = document.getElementById("hubVoiceToggle");
  if (voiceBtn) {
    voiceBtn.addEventListener("click", async () => {
      const wasEnabled = voiceBtn.dataset.enabled === "1";
      const enable = !wasEnabled;
      voiceBtn.disabled = true;
      voiceBtn.textContent = enable ? "Enabling…" : "Turning off…";
      try {
        await postJson("/voice/toggle", { enable });
        showToast(enable ? "✓ Hub Voice enabled for all paired devices." : "Hub Voice turned off.", true);
        await renderChannels();
      } catch (err) {
        showToast("Voice toggle failed: " + err.message, false);
        voiceBtn.disabled = false;
        voiceBtn.textContent = wasEnabled ? "Turn off" : "Enable hub voice";
      }
    });
  }
}

async function renderBudget() {
  const b = await fetchJson("/budget");
  const effectiveLimit = Number(b.effectiveLimitUsd ?? b.dailyUsdLimit ?? 10);
  const bonusUsdToday = Number(b.bonusUsdToday ?? 0);
  const pct = Math.min(100, (b.spentUsd / Math.max(effectiveLimit, 0.0001)) * 100);
  const stateClass = pct > 90 ? "err" : pct > 70 ? "warn" : "ok";
  main.innerHTML = \`
    <div class="pane">
      <h2>Credits &amp; Daily Budget</h2>
      <div class="card">
        <div class="row between" style="align-items:center;">
          <span class="name">Today · \${escapeHtml(b.today)}</span>
          <span class="badge \${stateClass}">\${pct.toFixed(0)}% of limit</span>
        </div>
        <div style="margin-top:10px;height:8px;background:var(--panel-2);border-radius:4px;overflow:hidden;">
          <div style="width:\${pct}%;height:100%;background:var(--accent);transition:width .3s;"></div>
        </div>
      </div>

      <div class="card" style="margin-top:12px;">
        <div class="row between" style="align-items:center;gap:12px;flex-wrap:wrap;">
          <div>
            <div class="name">Adjust budget</div>
            <div class="desc">Add extra room just for today or change your daily limit immediately.</div>
          </div>
          <div class="row" style="gap:8px;flex-wrap:wrap;">
            <button class="btn" id="budgetAdd10Btn" type="button">+$10 today</button>
            <button class="btn" id="budgetAdd25Btn" type="button">+$25 today</button>
            \${bonusUsdToday > 0 ? '<button class="btn ghost" id="budgetResetBonusBtn" type="button">Reset today extra</button>' : ""}
          </div>
        </div>
        <div class="row" style="margin-top:12px;gap:8px;align-items:center;flex-wrap:wrap;">
          <label class="desc" for="budgetDailyInput">Daily limit ($/day)</label>
          <input id="budgetDailyInput" type="number" min="0.5" max="10000" step="0.5" value="\${Number(b.dailyUsdLimit ?? 10).toFixed(2)}" style="width:120px;" />
          <button class="btn primary" id="budgetSaveLimitBtn" type="button">Save daily limit</button>
          <button class="btn ghost" data-budget-preset="25" type="button">$25/day</button>
          <button class="btn ghost" data-budget-preset="50" type="button">$50/day</button>
          <button class="btn ghost" data-budget-preset="100" type="button">$100/day</button>
          <span id="budgetSaveMsg" class="desc"></span>
        </div>
      </div>

      <h3>Today</h3>
      <div class="grid stats">
        <div class="card"><span class="desc">Spent</span><div class="stat-value">$\${b.spentUsd.toFixed(4)}</div></div>
        <div class="card"><span class="desc">Remaining</span><div class="stat-value">$\${b.remainingUsd.toFixed(4)}</div></div>
        <div class="card"><span class="desc">Daily limit</span><div class="stat-value">$\${b.dailyUsdLimit.toFixed(2)}\${bonusUsdToday > 0 ? \` (+\$\${bonusUsdToday.toFixed(2)} today)\` : ""}</div></div>
        <div class="card"><span class="desc">Calls</span><div class="stat-value">\${b.calls}</div></div>
        <div class="card"><span class="desc">Input tokens</span><div class="stat-value">\${b.tokens.input.toLocaleString()}</div></div>
        <div class="card"><span class="desc">Output tokens</span><div class="stat-value">\${b.tokens.output.toLocaleString()}</div></div>
        <div class="card"><span class="desc">Cache read</span><div class="stat-value">\${b.tokens.cacheRead.toLocaleString()}</div></div>
        <div class="card"><span class="desc">Cache write</span><div class="stat-value">\${b.tokens.cacheWrite.toLocaleString()}</div></div>
      </div>

      <h3>Last 14 days</h3>
      <div id="budgetHistory" class="grid"></div>
      <p class="desc" style="margin-top:12px;">Saved daily limits persist to <code>OPENAGI_DAILY_USD_LIMIT</code> in <code>.openagi/.env</code> and take effect immediately.</p>
      <h3>Spend over time (30 days)</h3>
      <div id="creditChart" class="card"></div>
      <h3>By activity (30 days)</h3>
      <div id="creditByActivity" class="grid"></div>
      <h3>By model (30 days)</h3>
      <div id="creditByModel" class="grid"></div>
      <h3>Audit log</h3>
      <div id="creditLog"></div>
    </div>
  \`;
  const hist = $("budgetHistory");
  const applyBudgetPatch = async (patch) => {
    const msg = $("budgetSaveMsg");
    if (msg) msg.textContent = "Saving…";
    try {
      await postJson("/budget", patch);
      await renderBudget();
    } catch (err) {
      if (msg) msg.textContent = err?.message || "Failed to update budget.";
    }
  };
  $("budgetAdd10Btn")?.addEventListener("click", () => applyBudgetPatch({ addUsdToday: 10 }));
  $("budgetAdd25Btn")?.addEventListener("click", () => applyBudgetPatch({ addUsdToday: 25 }));
  $("budgetResetBonusBtn")?.addEventListener("click", () => applyBudgetPatch({ resetTodayBonus: true }));
  $("budgetSaveLimitBtn")?.addEventListener("click", () => {
    const val = Number.parseFloat($("budgetDailyInput")?.value ?? "");
    applyBudgetPatch({ dailyUsdLimit: val });
  });
  for (const btn of main.querySelectorAll("[data-budget-preset]")) {
    btn.addEventListener("click", () => applyBudgetPatch({ dailyUsdLimit: Number(btn.getAttribute("data-budget-preset")) }));
  }
  for (const d of (b.history ?? [])) {
    const c = document.createElement("div");
    c.className = "card";
    c.innerHTML = \`<div class="row between"><span class="name">\${escapeHtml(d.date)}</span><span class="muted">\${d.calls} call\${d.calls===1?"":"s"}</span></div><div class="stat-value">$\${d.usd.toFixed(4)}</div>\`;
    hist.appendChild(c);
  }
  const led = await fetchJson("/budget/ledger?days=30").catch(() => null);
  if (led && !led.error) {
    const days = led.analytics.byDay;
    const maxUsd = Math.max(0.0001, ...days.map((d) => d.usd));
    const bw = 100 / Math.max(days.length, 1);
    const bars = days.map((d, i) => {
      const h = Math.max(1, (d.usd / maxUsd) * 90);
      return \`<rect x="\${(i * bw).toFixed(2)}" y="\${(100 - h).toFixed(2)}" width="\${(bw * 0.8).toFixed(2)}" height="\${h.toFixed(2)}"><title>\${escapeHtml(d.date)}: $\${d.usd.toFixed(4)} (\${d.calls})</title></rect>\`;
    }).join("");
    $("creditChart").innerHTML = \`<svg viewBox="0 0 100 100" preserveAspectRatio="none" style="width:100%;height:120px;fill:var(--accent);">\${bars}</svg>\`;

    const fill = (id, items, key) => {
      const el = $(id); el.innerHTML = "";
      for (const it of items) {
        const c = document.createElement("div"); c.className = "card";
        c.innerHTML = \`<div class="row between"><span class="name">\${escapeHtml(String(it[key]))}</span><span class="muted">\${it.calls} call\${it.calls === 1 ? "" : "s"}</span></div><div class="stat-value">$\${it.usd.toFixed(4)}</div>\`;
        el.appendChild(c);
      }
    };
    fill("creditByActivity", led.analytics.byActivity, "activity");
    fill("creditByModel", led.analytics.byModel, "model");

    const log = $("creditLog");
    log.innerHTML = "";
    for (const e of led.entries.slice(0, 200)) {
      const t = (e.at || "").slice(0, 16).replace("T", " ");
      const tools = (e.tools || []).join(", ");
      const row = document.createElement("div"); row.className = "card";
      row.innerHTML = \`<div class="row between"><span class="name">\${escapeHtml(e.model || "?")}</span><span class="stat-value">$\${Number(e.usd || 0).toFixed(4)}</span></div><div class="muted" style="font-size:11px;">\${escapeHtml(t)} · \${escapeHtml(e.channel || "?")}\${e.agentId ? " · " + escapeHtml(e.agentId) : ""}\${tools ? " · " + escapeHtml(tools) : ""}</div>\`;
      log.appendChild(row);
    }
    if (led.entries.length > 200) {
      const more = document.createElement("p"); more.className = "desc";
      more.textContent = "Showing the most recent 200 of " + led.entries.length + " calls.";
      log.appendChild(more);
    }
  }
}

async function renderOutcomes() {
  const data = await fetchJson("/outcomes?limit=40&windowDays=7");
  const agg = data.aggregate ?? {};
  const recent = data.recent ?? [];
  const byKindCards = Object.entries(agg.byKind ?? {})
    .map(([k, v]) => \`<div class="card"><span class="desc">\${escapeHtml(k === "autopilot-fire" ? "Scheduled agent runs" : k)}</span><div class="stat-value">\${v}</div></div>\`)
    .join("");
  main.innerHTML = \`
    <div class="pane">
      <h2>Background activity <span class="muted" style="font-size:14px;font-weight:400;">· last 7 days</span></h2>
      <div class="grid stats">
        <div class="card"><span class="desc">Avg quality</span><div class="stat-value">\${agg.avgQuality ?? "—"}</div></div>
        <div class="card"><span class="desc">Resolved</span><div class="stat-value">\${agg.resolved ?? 0} <span class="muted" style="font-size:14px;">/ \${agg.total ?? 0}</span></div><div class="muted" style="font-size:11px;">\${agg.scored ?? 0} scored · \${agg.timedOut ?? 0} timed out</div></div>
        <div class="card"><span class="desc">Pending</span><div class="stat-value">\${agg.pending ?? 0}</div></div>
        <div class="card"><span class="desc">User-signal coverage</span><div class="stat-value">\${Math.round(Number(agg.userSignalCoverage ?? 0) * 100)}%</div><div class="muted" style="font-size:11px;">\${agg.explicitRatings ?? 0} ratings · \${agg.userFollowups ?? 0} follow-ups</div></div>
        <div class="card"><span class="desc">Inferred scores</span><div class="stat-value">\${agg.inferredScores ?? 0}</div><div class="muted" style="font-size:11px;">avg \${agg.avgInferredQuality ?? "—"}</div></div>
        <div class="card"><span class="desc">Explicit quality</span><div class="stat-value">\${agg.avgExplicitQuality ?? "—"}</div><div class="muted" style="font-size:11px;">direct ratings only</div></div>
      </div>
      \${byKindCards ? \`<h3>By kind</h3><div class="grid stats">\${byKindCards}</div>\` : ""}
      <p class="ui-meta">These are run receipts, not completed tasks. Inferred scores are automatic estimates; only ratings and follow-ups provide user feedback.</p>
      <h3>Recent runs</h3>
      <div class="grid" id="outcomeList"></div>
    </div>
  \`;
  const list = $("outcomeList");
  for (const o of recent) {
    const el = document.createElement("div");
    el.className = "card";
    const qBadge = typeof o.qualityScore === "number"
      ? \`<span class="badge \${o.qualityScore >= 0.7 ? "ok" : o.qualityScore >= 0.4 ? "warn" : "err"}">q=\${o.qualityScore.toFixed(2)}</span>\`
      : (o.resolved ? '<span class="badge">timeout</span>' : '<span class="badge warn">pending</span>');
    const sourceBadge = \`<span class="badge">\${escapeHtml(o.source === "explicit-rating" ? "user rated" : o.source === "user-followup" ? "follow-up signal" : o.source ?? "unresolved")}</span>\`;
    el.innerHTML = \`
      <div class="row between">
        <span class="name">\${escapeHtml(o.kind === "autopilot-fire" ? "Scheduled agent run" : o.kind)} · \${escapeHtml(o.scrutinyAction === "propagation" ? "Recommendation review" : o.scrutinyAction ?? "—")}</span>
        <span>\${sourceBadge} \${qBadge}</span>
      </div>
      <div class="desc">\${escapeHtml(o.sessionId ?? "")} · \${escapeHtml(o.channel ?? "")} · \${escapeHtml(new Date(o.at).toLocaleString())}</div>
      <div class="row" style="gap:6px;margin-top:8px;">
        <button class="secondary" data-outcome-feedback="\${escapeHtml(o.id)}" data-score="0.95">👍 great</button>
        <button class="secondary" data-outcome-feedback="\${escapeHtml(o.id)}" data-score="0.5">😐 ok</button>
        <button class="secondary" data-outcome-feedback="\${escapeHtml(o.id)}" data-score="0.1">👎 bad</button>
      </div>
    \`;
    list.appendChild(el);
  }
  list.querySelectorAll("[data-outcome-feedback]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const outcomeId = btn.getAttribute("data-outcome-feedback");
      const score = Number(btn.getAttribute("data-score"));
      if (!outcomeId) { btn.textContent = "missing outcome"; return; }
      try {
        await postJson(\`/outcomes/\${encodeURIComponent(outcomeId)}/feedback\`, { qualityScore: score });
        await renderOutcomes();
      } catch (err) { btn.textContent = "[err] " + err.message; }
    });
  });
}

async function renderScrutiny() {
  const data = await fetchJson("/scrutiny/weights");
  const pending = await fetchJson("/scrutiny/pending").catch(() => null);
  const fitter = data.fitter ?? {};
  const weightsBlock = (w) => Object.entries(w ?? {})
    .map(([k, v]) => \`<div class="row between" style="font-size:12px;padding:3px 0;"><span class="muted">\${escapeHtml(k)}</span><strong>\${typeof v === "number" ? v.toFixed(3) : escapeHtml(String(v))}</strong></div>\`)
    .join("");
  main.innerHTML = \`
    <div class="pane">
      <h2>Learning diagnostics <span class="muted" style="font-size:14px;font-weight:400;">· cycle \${fitter.cycles ?? 0} · \${fitter.autoApply ? "auto-apply" : "warmup"}\${fitter.restoredWeightsAt ? \` · calibrated \${escapeHtml(new Date(fitter.restoredWeightsAt).toLocaleDateString())}\` : ""}</span></h2>
      <div class="row" style="gap:8px;margin-bottom:14px;">
        <button id="fitBtn">Run fit now</button>
      </div>
      <pre id="scrOut" class="ok" style="display:none;"></pre>

      <h3>Judges</h3>
      <div class="grid two" id="judges"></div>

      <h3>Fitter status</h3>
      <div class="grid stats">
        <div class="card"><span class="desc">Cycles run</span><div class="stat-value">\${fitter.cycles ?? 0}</div></div>
        <div class="card"><span class="desc">Warmup cycles</span><div class="stat-value">\${fitter.warmupCycles ?? 0}</div></div>
        <div class="card"><span class="desc">Pending proposals</span><div class="stat-value">\${fitter.pendingProposals ?? 0}</div></div>
        <div class="card"><span class="desc">Last run</span><div class="stat-value" style="font-size:14px;">\${fitter.lastRunAt ? escapeHtml(new Date(fitter.lastRunAt).toLocaleString()) : "—"}</div></div>
      </div>

      <p class="ui-meta">Each review pass uses recent outcome scores to propose adjustments to internal scoring weights. These are tuning proposals, not tasks or delivered improvements. Automatic scores can be wrong; review the changes before applying them.</p>
      <h3>Proposed scoring changes</h3>
      <div id="pendingList" class="grid"></div>
    </div>
  \`;
  const judges = $("judges");
  for (const [name, j] of Object.entries(data.weights ?? {})) {
    const card = document.createElement("div");
    card.className = "card";
    card.innerHTML = \`<div class="row between"><span class="name">\${escapeHtml(name)}</span></div>
      <div class="desc" style="margin:8px 0 4px;">weights</div>\${weightsBlock(j.weights)}
      <div class="desc" style="margin:10px 0 4px;">thresholds</div>\${weightsBlock(j.thresholds)}\`;
    judges.appendChild(card);
  }
  const pl = $("pendingList");
  if (!pending || !pending.proposals?.length) {
    pl.innerHTML = '<div class="empty">No pending proposals.</div>';
  } else {
    for (const p of pending.proposals) {
      const c = document.createElement("div");
      c.className = "card";
      c.innerHTML = \`<div class="row between"><span class="name">Scoring review \${p.cycle}</span>
        <span class="badge \${p.applied ? "ok" : "warn"}">\${p.applied ? "applied" : "pending"}</span></div>
        <details style="margin-top:8px;"><summary class="desc">view weight deltas</summary><pre>\${escapeHtml(JSON.stringify(p.proposals, null, 2))}</pre></details>
        <div class="row" style="margin-top:8px;"><button class="secondary" data-apply="\${p.cycle}" \${p.applied ? "disabled" : ""}>\${p.applied ? "Applied" : "Apply"}</button></div>\`;
      pl.appendChild(c);
    }
    pl.querySelectorAll("[data-apply]").forEach((b) => b.addEventListener("click", async () => {
      await postJson(\`/scrutiny/pending/\${b.getAttribute("data-apply")}/apply\`, {});
      renderScrutiny();
    }));
  }
  const showOut = (text) => { const el = $("scrOut"); el.style.display = "block"; el.textContent = text; };
  $("fitBtn").addEventListener("click", async () => {
    showOut("fitting…");
    try { showOut(JSON.stringify(await postJson("/scrutiny/fit", {}), null, 2)); }
    catch (e) { showOut("[err] " + e.message); }
  });
}

async function renderHealth() {
  const a = await fetchJson("/audit");
  const sp = a.specialists ?? {};
  const mem = a.memory ?? { counts: {}, saturation: {}, principles: 0 };
  const upcoming = a.cron?.upcoming ?? [];
  const out7 = a.outcomes?.last7Days ?? null;
  const out30 = a.outcomes?.last30Days ?? null;
  const mcp = a.mcp ?? [];

  const findingCards = !a.findings?.length
    ? '<div class="empty">All systems nominal.</div>'
    : a.findings.map((f) => {
        const cls = f.severity === "warn" ? "warn" : f.severity === "err" ? "err" : "ok";
        return \`<div class="card"><div class="row between"><span class="name">\${escapeHtml(f.area)}</span><span class="badge \${cls}">\${escapeHtml(f.severity)}</span></div><div class="desc">\${escapeHtml(f.note)}</div></div>\`;
      }).join("");

  const upcomingCards = upcoming.length === 0
    ? '<div class="empty">Nothing scheduled.</div>'
    : upcoming.map((j) => \`<div class="card"><div class="row between"><span class="name">\${escapeHtml(j.name)}</span><span class="badge">\${escapeHtml(j.task)}</span></div><div class="desc">next: \${escapeHtml(new Date(j.nextRunAt).toLocaleString())}</div></div>\`).join("");

  const mcpCards = mcp.length === 0
    ? '<div class="empty">No MCP servers registered.</div>'
    : mcp.map((s) => \`<div class="card"><div class="row between"><span class="name">\${escapeHtml(s.name)}</span><span class="badge \${s.connected ? "ok" : ""}">\${s.connected ? "live" : "idle"}</span></div><div class="desc">\${s.tools} tool\${s.tools===1?"":"s"}</div></div>\`).join("");

  main.innerHTML = \`
    <div class="pane">
      <h2>Health</h2>

      <h3>Findings</h3>
      <div class="grid">\${findingCards}</div>

      <h3>Specialists</h3>
      <div class="grid stats">
        <div class="card"><span class="desc">Active</span><div class="stat-value">\${sp.active ?? 0}</div></div>
        <div class="card"><span class="desc">Retired</span><div class="stat-value muted">\${sp.retired ?? 0}</div></div>
        <div class="card"><span class="desc">Dormant >14d</span><div class="stat-value">\${sp.dormant ?? 0}</div></div>
        <div class="card"><span class="desc">Low quality</span><div class="stat-value">\${sp.lowQuality ?? 0}</div></div>
      </div>

      <h3>Memory</h3>
      <div class="grid stats">
        <div class="card"><span class="desc">Short tier</span><div class="stat-value">\${mem.counts.short ?? 0}</div><div class="desc">\${((mem.saturation.short ?? 0) * 100).toFixed(0)}% saturated</div></div>
        <div class="card"><span class="desc">Medium tier</span><div class="stat-value">\${mem.counts.medium ?? 0}</div><div class="desc">\${((mem.saturation.medium ?? 0) * 100).toFixed(0)}% saturated</div></div>
        <div class="card"><span class="desc">Long tier</span><div class="stat-value">\${mem.counts.long ?? 0}</div><div class="desc">\${((mem.saturation.long ?? 0) * 100).toFixed(0)}% saturated</div></div>
        <div class="card"><span class="desc">Principles</span><div class="stat-value">\${mem.principles ?? 0}</div></div>
        <div class="card"><span class="desc">Recall coverage</span><div class="stat-value">\${Math.round((mem.quality?.recallCoverage ?? 0) * 100)}%</div><div class="desc">\${mem.quality?.recalled ?? 0} of \${mem.quality?.active ?? 0} active</div></div>
        <div class="card"><span class="desc">Total recalls</span><div class="stat-value">\${mem.quality?.totalRecalls ?? 0}</div><div class="desc">Persisted across restarts</div></div>
        <div class="card"><span class="desc">Corrections</span><div class="stat-value">\${mem.quality?.corrections ?? 0}</div><div class="desc">Locked user fixes</div></div>
        <div class="card"><span class="desc">Weak memories</span><div class="stat-value">\${mem.quality?.weak ?? 0}</div><div class="desc">Strength below 0.30</div></div>
        <div class="card"><span class="desc">Exact duplicates</span><div class="stat-value">\${mem.quality?.duplicateRows ?? 0}</div></div>
      </div>

      <h3>Outcomes</h3>
      <div class="grid stats">
        <div class="card"><span class="desc">7-day avg quality</span><div class="stat-value">\${out7?.avgQuality ?? "—"}</div><div class="desc">\${out7?.resolved ?? 0} / \${out7?.total ?? 0} resolved</div></div>
        <div class="card"><span class="desc">30-day avg quality</span><div class="stat-value">\${out30?.avgQuality ?? "—"}</div><div class="desc">\${out30?.resolved ?? 0} / \${out30?.total ?? 0} resolved</div></div>
        <div class="card"><span class="desc">Pending (7d)</span><div class="stat-value">\${out7?.pending ?? 0}</div></div>
      </div>

      <h3>Upcoming cron</h3>
      <div class="grid">\${upcomingCards}</div>

      <h3>MCP</h3>
      <div class="grid">\${mcpCards}</div>
    </div>
  \`;
}

function pendingActionCardHtml(action) {
  const coding = ['reply_to_coding_agent', 'start_coding_agent'].includes(action.toolName);
  const details = coding
    ? '<p>' + escapeHtml(action.args?.provider || '') + ' · ' + escapeHtml(action.args?.project || 'Coding session')
      + '<br>Session: ' + escapeHtml(action.args?.sessionId || '')
      + (action.toolName === 'start_coding_agent' ? '<br>Model: ' + escapeHtml(action.args?.model || 'Provider default') + ' · Effort: ' + escapeHtml(action.args?.effort || 'Provider default') + '<br>Codex: read-only. Claude: manual permissions. No automatic permission approvals.' : '')
      + '</p><pre style="white-space:pre-wrap; overflow-wrap:anywhere;">'
      + escapeHtml(action.args?.message || '') + '</pre><p class="muted">Provider usage may be charged. CLI usage is not capped by the OpenAGI chat budget. Later provider permission requests need a separate decision.</p>'
    : '<details open style="margin-top:6px;"><summary class="muted" style="font-size:11px;">args</summary><pre style="font-size:11px; margin-top:4px; white-space:pre-wrap; overflow-wrap:anywhere;">'
      + escapeHtml(JSON.stringify(action.args, null, 2)) + '</pre></details>';
  return '<div class="card" style="padding:14px; margin-bottom:10px;" data-pending-id="' + escapeHtml(action.id) + '">'
    + '<div style="display:flex; gap:8px; align-items:center;">'
    + '<span style="font-size:18px;">🤖</span>'
    + '<span style="font-weight:600;">' + escapeHtml(action.summary || action.toolName) + '</span>'
    + '<span class="badge">' + escapeHtml(action.toolName) + '</span>'
    + '</div>'
    + (action.reason ? '<div class="muted" style="margin-top:6px; font-size:12px;">' + escapeHtml(action.reason) + '</div>' : '')
    + details
    + '<div class="muted" style="margin-top:4px; font-size:11px;">queued ' + escapeHtml(new Date(action.createdAt).toLocaleString()) + '</div>'
    + '<div class="row" style="gap:8px; margin-top:10px;">'
    + '<button data-pending-action="approve">Approve & run</button>'
    + '<button data-pending-action="deny" class="secondary">Deny</button>'
    + '</div></div>';
}

function pendingActionsSectionHtml(actions, {
  heading = "Agent actions awaiting approval",
  empty = ""
} = {}) {
  if (!Array.isArray(actions) || actions.length === 0) return empty;
  return '<h3 style="margin-top:8px;">' + escapeHtml(heading) + ' <span class="badge">' + actions.length + '</span></h3>'
    + '<p class="muted">These actions have not run. Review the visible arguments, then approve or deny each one.</p>'
    + actions.map(pendingActionCardHtml).join("");
}

function decidedActionCardHtml(action) {
  const ok = action.status === "approved" && !action.error;
  const statusClass = ok ? "ok" : action.status === "denied" ? "muted" : "err";
  const outcome = action.error
    ? '<div class="desc err" style="margin-top:6px;">Failed: ' + escapeHtml(action.error) + '</div>'
    : action.result
      ? '<details style="margin-top:6px;"><summary class="muted" style="font-size:11px;">result</summary><pre style="font-size:11px; margin-top:4px;">' + escapeHtml(JSON.stringify(action.result, null, 2)) + '</pre></details>'
      : "";
  return '<div class="card" style="padding:12px; margin-bottom:8px;">'
    + '<div class="row between"><span class="name">' + escapeHtml(action.summary || action.toolName) + '</span>'
    + '<span class="badge ' + statusClass + '">' + escapeHtml(action.status) + '</span></div>'
    + '<div class="muted" style="font-size:11px; margin-top:4px;">'
    + escapeHtml(action.toolName) + ' · decided ' + escapeHtml(new Date(action.decidedAt || action.createdAt).toLocaleString())
    + '</div>' + outcome + '</div>';
}

async function refreshApprovalBadge() {
  const count = document.getElementById("approvalsNavCount");
  if (!count) return;
  try {
    const data = await fetchJson("/pending-actions?status=pending");
    const n = data.actions?.length ?? 0;
    count.textContent = String(n);
    count.hidden = n === 0;
  } catch {
    count.hidden = true;
  }
}

async function renderApprovals() {
  const data = await fetchJson("/pending-actions").catch(() => ({ actions: [] }));
  const actions = data.actions ?? [];
  const pending = actions.filter((action) => action.status === "pending");
  const decided = actions.filter((action) => action.status !== "pending").slice(0, 20);
  main.innerHTML = '<div class="pane">'
    + '<h2>Approvals</h2>'
    + '<p class="muted">This is the durable approval queue. A notification is only a shortcut to the same records shown here.</p>'
    + pendingActionsSectionHtml(pending, {
        empty: '<div class="ui-empty">Nothing is waiting for approval.</div>'
      })
    + '<h3 style="margin-top:18px;">Recent decisions</h3>'
    + (decided.length > 0
        ? decided.map(decidedActionCardHtml).join("")
        : '<div class="ui-empty">No approval decisions recorded yet.</div>')
    + '</div>';
  bindPendingActionButtons(async () => {
    await renderApprovals();
    await refreshApprovalBadge();
  });
  await refreshApprovalBadge();
}

async function renderSuggestions() {
  // Live view of everything the proactive observer has proposed and is
  // waiting on the user to accept/reject. Tasks → Tasks tab, MCPs →
  // auto-register, automations → notes, knowledge → just FYI.
  // Plus: pending agent-initiated actions (catalog connects, daemon
  // restarts) that need explicit human approval before they run.
  const targetSuggestionId = new URLSearchParams(window.location.search).get("suggestion");
  const suggestionPath = "/proactive/suggestions?status=pending"
    + (targetSuggestionId ? "&id=" + encodeURIComponent(targetSuggestionId) : "");
  const [list, pendingActions] = await Promise.all([
    fetchJson(suggestionPath).catch(() => []),
    fetchJson("/pending-actions?status=pending").catch(() => ({ actions: [] }))
  ]);
  const actions = pendingActions?.actions ?? [];

  const pendingActionsHtml = actions.length === 0 ? "" : \`
    <h3 style="margin-top:8px;">Agent actions awaiting approval <span class="badge">\${actions.length}</span></h3>
    <p class="muted">The agent proposed these — they only run if you approve.</p>
    \${actions.map((a) => \`
      <div class="card" style="padding:14px; margin-bottom:10px;" data-pending-id="\${escapeHtml(a.id)}">
        <div style="display:flex; gap:8px; align-items:center;">
          <span style="font-size:18px;">🤖</span>
          <span style="font-weight:600;">\${escapeHtml(a.summary || a.toolName)}</span>
          <span class="badge">\${escapeHtml(a.toolName)}</span>
        </div>
        \${a.reason ? \`<div class="muted" style="margin-top:6px; font-size:12px;">\${escapeHtml(a.reason)}</div>\` : ""}
        <details open style="margin-top:6px;"><summary class="muted" style="font-size:11px;">args</summary><pre style="font-size:11px; margin-top:4px;">\${escapeHtml(JSON.stringify(a.args, null, 2))}</pre></details>
        <div class="muted" style="margin-top:4px; font-size:11px;">queued \${escapeHtml(new Date(a.createdAt).toLocaleString())}</div>
        <div class="row" style="gap:8px; margin-top:10px;">
          <button data-pending-action="approve">Approve & run</button>
          <button data-pending-action="deny" class="secondary">Deny</button>
        </div>
      </div>
    \`).join("")}
  \`;

  if ((!Array.isArray(list) || list.length === 0) && actions.length === 0) {
    main.innerHTML = \`
      <div class="pane">
        <h2>Suggestions</h2>
        <div id="suggestionsPageChat"></div>
        <p class="muted">Nothing new to surface right now. The proactive observer runs every 10 minutes and proposes one concrete next thing — a task, a skill, an MCP to connect, or a small automation — when it sees something worth saying.</p>
        <p class="muted">If you want to force a run now: <code>POST /proactive/observe</code>.</p>
      </div>
    \`;
    renderPageChatComposer(document.getElementById("suggestionsPageChat"), {
      placeholder: 'e.g. "What did you notice today?" or "ignore screenshots from Discord"',
      onAfterSend: async () => { await renderSuggestions(); }
    });
    return;
  }
  if (!Array.isArray(list) || list.length === 0) {
    // Only pending agent actions, no proactive suggestions.
    main.innerHTML = \`
      <div class="pane">
        <h2>Suggestions</h2>
        <div id="suggestionsPageChat"></div>
        \${pendingActionsHtml}
      </div>
    \`;
    renderPageChatComposer(document.getElementById("suggestionsPageChat"), {
      placeholder: 'e.g. "approve the Stripe MCP" or "deny it, I changed my mind"',
      onAfterSend: async () => { await renderSuggestions(); }
    });
    bindPendingActionButtons();
    return;
  }

  const card = (s) => {
    const icon = ({ task: "📋", skill: "✨", mcp: "🔌", automation: "⚙️", knowledge: "💡" })[s.category] ?? "🔔";
    const proposedAt = s.proposedAt ? new Date(s.proposedAt).toLocaleString() : "";
    const meta = [];
    if (s.category === "task") {
      meta.push(\`queue: \${s.taskQueue ?? "user"}\`);
      meta.push(\`bucket: \${s.taskBucket ?? "today"}\`);
    } else if (s.category === "mcp" && s.mcpId) {
      meta.push(\`catalog id: \${s.mcpId}\`);
    }
    // Story 4: source badge differentiates miner-detected patterns
    // (real activity signal, sometimes with count + confidence) from
    // observer's one-shot proposals (LLM read of the last 10 min).
    const sourceBadge = s.source === "pattern-miner"
      ? '<span class="ui-badge" title="Detected by activity pattern miner — observed multiple times.">pattern</span>'
      : s.source === "session-miner"
        ? '<span class="ui-badge" title="Detected by chat-session miner — recurring across conversations.">session</span>'
        : s.source === "weekly-observer"
          ? '<span class="ui-badge" title="Mid-horizon observer — multi-day project thread, not a single moment.">7-day</span>'
          : "";
    // Story 5: when high-confidence signals bypass the judge's pass=true
    // veto, badge it so the user knows the LLM tried to skip this but
    // the deterministic confidence floor kept it.
    const bypassBadge = s.judgeBypass
      ? '<span class="ui-badge ui-badge-accent" title="High-confidence signal — bypassed the LLM judge.">auto-passed</span>'
      : "";
    let sequenceMeta = null;
    if (s.sequence) {
      const conf = (s.sequence.confidence ?? 0).toFixed(2);
      const hourPart = s.sequence.startHour != null
        ? " · around " + String(s.sequence.startHour).padStart(2, "0") + ":00"
        : "";
      sequenceMeta = "observed " + s.sequence.count + "× · confidence " + conf + hourPart;
    }
    return \`
      <div class="card" style="padding:14px; margin-bottom:10px;" data-suggestion-id="\${escapeHtml(s.id)}">
        <div class="row between" style="align-items:flex-start; gap:8px;">
          <div style="flex:1; min-width:0;">
            <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
              <span style="font-size:18px;">\${icon}</span>
              <span style="font-weight:600;">\${escapeHtml(s.title || "(untitled)")}</span>
              <span class="badge">\${escapeHtml(s.category || "?")}</span>
              \${sourceBadge}
              \${bypassBadge}
            </div>
            <div class="muted" style="margin-top:6px; font-size:12px;">\${escapeHtml(s.rationale || "")}</div>
            \${meta.length > 0 ? \`<div class="muted" style="margin-top:4px; font-size:11px;">\${meta.map(escapeHtml).join(" · ")}</div>\` : ""}
            \${sequenceMeta ? \`<div class="muted" style="margin-top:4px; font-size:11px;">\${escapeHtml(sequenceMeta)}</div>\` : ""}
            \${proposedAt ? \`<div class="muted" style="margin-top:4px; font-size:11px;">proposed \${escapeHtml(proposedAt)}</div>\` : ""}
          </div>
        </div>
        <div class="row" style="gap:8px; margin-top:10px;">
          <button data-action="accept">Accept</button>
          <button data-action="dismiss" class="secondary">Dismiss</button>
          <button data-action="reject" class="secondary">Reject</button>
        </div>
      </div>
    \`;
  };

  main.innerHTML = \`
    <div class="pane">
      <div class="ui-row" style="justify-content:space-between; align-items:flex-start;">
        <h2>Suggestions <span class="badge">\${list.length}</span></h2>
        \${targetSuggestionId ? '<button class="ui-btn ui-btn-ghost ui-btn-sm" id="showAllSuggestions">Show all suggestions</button>' : ""}
      </div>
      <div id="suggestionsPageChat"></div>
      <p class="muted">\${targetSuggestionId ? "Selected from Review. " : ""}Proactive observer proposed these from your recent on-screen activity. Accept routes to the right place — tasks land in the Tasks tab, MCPs auto-register, skills become drafts.</p>
      \${list.map(card).join("")}
      \${pendingActionsHtml}
    </div>
  \`;
  renderPageChatComposer(document.getElementById("suggestionsPageChat"), {
    placeholder: 'Talk to the agent about these…',
    onAfterSend: async () => { await renderSuggestions(); }
  });
  bindPendingActionButtons();
  $("showAllSuggestions")?.addEventListener("click", () => {
    const next = new URL(window.location.href);
    next.searchParams.delete("suggestion");
    history.replaceState(null, "", next.toString());
    renderSuggestions();
  });

  document.querySelectorAll("[data-suggestion-id]").forEach((el) => {
    const id = el.dataset.suggestionId;
    el.querySelectorAll("[data-action]").forEach((b) => {
      b.addEventListener("click", async () => {
        const action = b.dataset.action;
        try {
          const res = await postJson(\`/proactive/suggestions/\${id}/\${action}\`, {});
          if (action === "accept" && res.taskId) {
            showToast("✓ Task added — opening Tasks", true);
            setTimeout(() => switchTab("tasks"), 600);
          } else if (action === "accept" && res.registered) {
            showToast(mcpAcceptMessage(res), !res.connectError);
            setTimeout(() => switchTab("mcp"), 600);
          } else if (action === "accept") {
            showToast("✓ Accepted", true);
          } else {
            showToast(\`Suggestion \${action}d\`, true);
          }
          await renderSuggestions();
        } catch (err) {
          showToast("Action failed: " + err.message, false);
        }
      });
    });
  });
  revealDeepLinkedRecord("suggestion", "[data-suggestion-id]", "suggestionId");
}

function bindPendingActionButtons(onResolved = async () => {
  await renderSuggestions();
  await refreshApprovalBadge();
}) {
  document.querySelectorAll("[data-pending-id]").forEach((card) => {
    const id = card.dataset.pendingId;
    card.querySelectorAll("[data-pending-action]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const decision = btn.dataset.pendingAction;
        btn.disabled = true;
        const originalLabel = btn.textContent;
        btn.textContent = decision === "approve" ? "Running..." : "Denying...";
        try {
          const res = await postJson(\`/pending-actions/\${encodeURIComponent(id)}/\${decision}\`, {});
          if (decision === "approve") {
            const summary = res?.continuation?.status === "queued"
              ? "Approved — the agent is continuing in Chat."
              : res?.result?.note ?? res?.result?.message ?? \`Action ran (\${JSON.stringify(res?.result ?? res)})\`;
            showToast(\`✓ \${summary}\`, true);
          } else {
            showToast("Action denied.", true);
          }
          await onResolved();
        } catch (err) {
          showToast(\`\${decision} failed: \${err.message}\`, false);
          btn.disabled = false;
          btn.textContent = originalLabel;
        }
      });
    });
  });
}

async function renderIntegrations() {
  const data = await fetchJson("/integrations/status").catch(() => ({ integrations: [], catalog: [], categories: [] }));
  const integrations = data.integrations ?? [];
  const catalog = data.catalog ?? [];
  const categories = data.categories ?? [];

  const catalogCard = (e) => {
    let badge;
    if (e.connected) {
      badge = '<span class="ui-badge ui-badge-accent">on</span>';
    } else if (e.authenticated) {
      badge = '<span class="ui-badge">authorized</span>';
    } else if (e.registered) {
      badge = e.authType === "oauth"
        ? '<span class="ui-badge">sign in required</span>'
        : '<span class="ui-badge">ready</span>';
    } else if (e.status === "coming-soon") {
      badge = '<span class="ui-badge">soon</span>';
    } else {
      badge = '<span class="ui-badge">off</span>';
    }
    // Bearer-auth entries need an API key. Reveal an inline input here
    // when the env var isn't set yet — the click handler reads the value
    // from this field and POSTs it alongside the catalogId.
    const needsKey = e.connectable && !e.registered && e.apiKeyEnvVar && !e.apiKeyConfigured;
    const keyFieldId = \`cat-key-\${e.id}\`;
    let action;
    if (e.registered) {
      action = \`<a class="ui-btn ui-btn-ghost ui-btn-sm" href="/?tab=mcp">Manage →</a>\${e.authType === "oauth" ? \` <button class="ui-btn ui-btn-ghost ui-btn-sm" data-forget-mcp="\${escapeHtml(e.mcpName)}">Forget login</button>\` : ""}\`;
    } else if (e.connectable) {
      action = \`<button class="ui-btn ui-btn-sm add-mcp-btn" data-catalog-id="\${escapeHtml(e.id)}" data-int-id="\${escapeHtml(e.id)}" \${needsKey ? \`data-key-field-id="\${keyFieldId}"\` : ""}>+ Connect</button>\`;
    } else {
      const auth = e.authType === "oauth" ? "OAuth coming soon" : "Coming soon";
      action = \`<span class="ui-meta">\${auth}</span>\`;
    }
    const keyField = needsKey
      ? \`
        <div style="margin-top: var(--space-2);">
          <label style="display:block; font-size:10px; color: var(--muted-foreground); margin-bottom: 3px;">\${escapeHtml(e.apiKeyEnvVar)}\${e.apiKeyHelp ? \` — \${escapeHtml(e.apiKeyHelp)}\` : ""}</label>
          <input class="ui-input" type="password" id="\${keyFieldId}" autocomplete="off" placeholder="paste your key" style="font-size: 12px;">
        </div>
      \`
      : "";
    return \`
      <div class="ui-card" style="display: flex; flex-direction: column; gap: var(--space-2);">
        <div style="display: flex; align-items: flex-start; gap: var(--space-2);">
          <div class="ui-grow">
            <div style="font-weight: 600; font-size: 13px; display:flex; align-items:center; gap:6px;"><span>\${escapeHtml(e.name)}</span><span class="badge mcp" style="font-size:9px;">MCP</span></div>
            <div class="ui-meta" style="margin-top: 2px;">\${escapeHtml(e.description ?? "")}</div>
            \${e.featured ? '<div class="ui-meta" style="margin-top:3px; opacity:.85;">↑ Also available as a non-MCP (direct API) integration above</div>' : ""}
          </div>
          \${badge}
        </div>
        \${keyField}
        <div>\${action}</div>
      </div>
    \`;
  };

  const pathBlock = (it, p) => {
    const status = p.kind === "mcp"
      ? (p.connected
          ? '<span class="badge ok">on</span>'
          : p.authenticated
            ? '<span class="badge">authorized</span>'
            : p.registered
              ? '<span class="badge warn">sign in required</span>'
              : '<span class="badge">off</span>')
      : (p.configured ? '<span class="badge ok">on</span>' : '<span class="badge">off</span>');
    const lastSync = p.lastSyncedAt
      ? \`<div class="muted" style="font-size:11px; margin-top:4px;">last sync: \${escapeHtml(new Date(p.lastSyncedAt).toLocaleString())}</div>\`
      : "";
    const envBlock = p.envKeys?.length > 0
      ? \`<div class="muted" style="font-size:11px; margin-top:4px;">env: <code>\${p.envKeys.map(escapeHtml).join("</code> · <code>")}</code></div>\`
      : "";
    // Make the integration TYPE unmistakable: an MCP path vs a non-MCP
    // (direct API / file-drop) path. Two integrations can offer both.
    const kindBadge = p.kind === "mcp"
      ? '<span class="badge mcp">MCP</span>'
      : '<span class="badge muted">non-MCP</span>';
    let actions = "";
    let editForm = "";
    if (p.kind === "connection") {
      actions = '<a href="/connections">Open Connections →</a>';
    } else if (p.kind === "api" && p.envKeys?.length > 0) {
      const formId = \`form-\${it.id}-\${p.kind}\`;
      const editLabel = p.configured ? "Edit credentials" : "+ Add credentials";
      actions = \`<button class="edit-creds-btn" data-form-id="\${formId}" style="font-size:11px; padding:3px 8px;">\${editLabel}</button>\`;
      editForm = \`
        <form id="\${formId}" data-int-form class="edit-creds-form" style="display:none; margin-top:10px; padding:10px; background:rgba(255,255,255,.03); border-radius:6px;">
          \${p.envKeys.map((k) => \`
            <div style="margin-bottom:8px;">
              <label style="display:block; font-size:11px; margin-bottom:3px; color:var(--muted);">\${escapeHtml(k)}</label>
              <input type="\${k.includes("EMAIL") || k.includes("URL") || k.includes("FROM_NUMBER") || k.includes("USER_NAME") ? "text" : "password"}" name="\${escapeHtml(k)}" placeholder="\${p.configured ? "(leave blank to keep current)" : ""}" autocomplete="off" style="width:100%; padding:5px 7px; font-size:12px;">
            </div>
          \`).join("")}
          <div class="row" style="gap:6px; align-items:center;">
            <button type="submit" style="font-size:11px; padding:3px 10px;">Save</button>
            <button type="button" data-cancel="\${formId}" class="secondary" style="font-size:11px; padding:3px 10px;">Cancel</button>
            <span class="muted" style="font-size:11px;">Restart daemon afterwards from the menu bar to apply.</span>
          </div>
        </form>
      \`;
    } else if (p.kind === "mcp" && !p.registered) {
      actions = \`<button class="add-mcp-btn" data-catalog-id="\${escapeHtml(p.catalogId)}" data-int-id="\${escapeHtml(it.id)}" style="font-size:11px; padding:3px 8px;">+ Connect this MCP</button>\`;
    } else if (p.kind === "mcp" && p.registered) {
      actions = \`<a href="/?tab=mcp" style="font-size:11px;">Manage →</a> <button class="secondary" data-forget-mcp="\${escapeHtml(p.mcpName)}" style="font-size:11px; padding:3px 8px;">Forget login</button>\`;
    } else if (p.kind === "folder" && p.configured) {
      actions = \`<a href="/?tab=tasks" style="font-size:11px;">View tasks →</a>\`;
    }
    return \`
      <div style="border:1px solid var(--line); border-radius:6px; padding:10px 12px; margin-top:6px;">
        <div class="row between" style="align-items:center; gap:8px;">
          <div style="flex:1; min-width:0;">
            <div style="font-weight:500; font-size:13px; display:flex; align-items:center; gap:6px;">\${kindBadge}<span>\${escapeHtml(p.label)}</span></div>
            \${p.detail ? \`<div class="muted" style="font-size:11px; margin-top:2px;">\${escapeHtml(p.detail)}</div>\` : ""}
            \${envBlock}
            \${lastSync}
          </div>
          <div style="display:flex; gap:8px; align-items:center; flex-shrink:0;">
            \${status}
            \${actions}
          </div>
        </div>
        \${editForm}
      </div>
    \`;
  };

  main.innerHTML = \`
    <div class="pane">
      <h2>Connections</h2>
      <section id="vocaleo-setup" aria-label="Vocaleo phone call setup"></section>
      <p class="muted">Connect the tools you use here. For messaging and devices: <a href="/?tab=channels">Message channels</a> · <a href="/?tab=nodes">Computers and phones</a> · <a href="/phone-pairing">Connect a phone</a>. Glasses are optional: <a href="/g2/connect">Connect glasses</a>. Each tool below shows its available connection methods. Click "+ Connect this MCP" to register one with one click, or set credentials in <a href="/setup">/setup</a> step 5 / <code>.openagi/.env</code>.</p>

      \${integrations.map((it) => \`
        <div class="card" style="padding:14px; margin-bottom:12px;">
          <div class="row between" style="align-items:flex-start; gap:10px;">
            <div style="flex:1; min-width:0;">
              <div style="font-weight:600; font-size:15px;">\${escapeHtml(it.name)}</div>
              <div class="muted" style="font-size:12px; margin-top:3px;">\${escapeHtml(it.description ?? "")}</div>
            </div>
            \${(it.paths ?? []).some((p) => p.configured) ? '<span class="badge ok">active</span>' : '<span class="badge">inactive</span>'}
          </div>
          \${(it.paths ?? []).map((p) => pathBlock(it, p)).join("")}
        </div>
      \`).join("")}

      \${catalog.length > 0 ? \`
        <h2 style="margin-top:30px;">Browse MCP catalog</h2>
        <p class="muted">More servers — connect with one click when an integration is "available", or watch this list for OAuth-pending entries.</p>
        \${categories.map((cat) => {
          const inCat = catalog.filter((e) => e.category === cat.id);
          if (inCat.length === 0) return "";
          return \`
            <div style="margin-top:18px;">
              <h3 style="font-size:13px; text-transform:uppercase; letter-spacing:0.5px; color:var(--muted); margin-bottom:8px;">\${escapeHtml(cat.name)}</h3>
              <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(280px, 1fr)); gap:10px;">
                \${inCat.map((e) => catalogCard(e)).join("")}
              </div>
            </div>
          \`;
        }).join("")}
      \` : ""}
    </div>
  \`;

  void renderVocaleoSetup(document.getElementById("vocaleo-setup"));
  document.querySelectorAll(".add-mcp-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const catalogId = btn.dataset.catalogId;
      const keyFieldId = btn.dataset.keyFieldId;
      const originalLabel = btn.textContent;
      let apiKey;
      if (keyFieldId) {
        const field = document.getElementById(keyFieldId);
        const v = field?.value?.trim();
        if (!v) {
          showToast("Paste the API key into the field above this button before connecting.", false);
          field?.focus();
          return;
        }
        apiKey = v;
      }
      btn.disabled = true;
      btn.textContent = "Connecting...";
      try {
        const result = await postJson("/integrations/connect-mcp", apiKey ? { catalogId, apiKey } : { catalogId });
        showToast(\`✓ Registered \${result.name ?? catalogId} MCP — opening MCP tab.\`, true);
        // If OAuth, the MCP page will show the auth URL via SSE.
        setTimeout(() => switchTab("mcp"), 800);
      } catch (err) {
        showToast(\`Connect failed: \${err.message}\`, false);
        btn.disabled = false;
        btn.textContent = originalLabel;
      }
    });
  });

  document.querySelectorAll("[data-forget-mcp]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const name = btn.dataset.forgetMcp;
      if (!name || !confirm("Disconnect " + name + " and forget its saved OAuth login? You can authorize it again later.")) return;
      btn.disabled = true;
      try {
        await postJson(\`/mcp/clear-auth/\${encodeURIComponent(name)}\`, {});
        showToast("Login forgotten. The integration is disconnected.", true);
        await renderIntegrations();
      } catch (error) {
        showToast("Could not forget login: " + error.message, false);
        btn.disabled = false;
      }
    });
  });

  // Inline credential edit forms — show/hide and submit to /setup/save.
  document.querySelectorAll(".edit-creds-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const form = document.getElementById(btn.dataset.formId);
      if (!form) return;
      form.style.display = form.style.display === "none" ? "" : "none";
    });
  });
  document.querySelectorAll("[data-cancel]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const form = document.getElementById(btn.dataset.cancel);
      if (form) form.style.display = "none";
    });
  });
  document.querySelectorAll(".edit-creds-form").forEach((form) => {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const values = {};
      for (const [k, v] of fd.entries()) {
        const trimmed = String(v ?? "").trim();
        if (trimmed.length > 0) values[k] = trimmed;
      }
      if (Object.keys(values).length === 0) {
        showToast("Nothing to save (all fields empty)", false);
        return;
      }
      try {
        await postJson("/setup/save", values);
        showToast("✓ Credentials saved. Restart the daemon from the menu bar to apply.", true);
        await renderIntegrations();
      } catch (err) {
        showToast("Save failed: " + err.message, false);
      }
    });
  });
}

async function renderTasks() {
  state.taskFilter = state.taskFilter || { bucket: "all" };
  const targetTaskId = new URLSearchParams(window.location.search).get("task");
  if (targetTaskId) state.taskFilter.bucket = "all";
  const taskStatus = state.taskFilter.bucket === "done" ? "terminal" : "active";
  let data;
  try { data = await fetchJson("/tasks?limit=200&status=" + taskStatus); }
  catch (error) { await renderWorkspaceUnavailable("Tasks", error, renderTasks); return; }
  let tasks = data.tasks ?? [];
  if (targetTaskId && !tasks.some((task) => task.id === targetTaskId)) {
    const target = await fetchJson("/tasks/" + encodeURIComponent(targetTaskId)).catch(() => null);
    if (target) tasks = [target, ...tasks];
  }
  const stats = data.stats ?? {};
  const filterB = state.taskFilter.bucket;

  const taskRow = (t) => {
    const isOverdue = t.dueDate && Date.parse(t.dueDate) < Date.now() && !["completed", "cancelled"].includes(t.status);
    const dueDateStr = t.dueDate ? new Date(t.dueDate).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : "";
    const sourceHref = t.sourceUrl ? safeLinkHref(t.sourceUrl) : null;
    const sourceBadge = t.source && t.source !== "manual"
      ? (sourceHref
          ? \`<a class="ui-badge" href="\${sourceHref}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;">\${escapeHtml(t.source)} ↗</a>\`
          : \`<span class="ui-badge">\${escapeHtml(t.source)}</span>\`)
      : "";
    const titleStyle = t.status === "completed" ? "text-decoration:line-through; color:var(--muted-foreground);" : "";
    return \`
      <li data-task-id="\${t.id}" class="task ui-task-row">
        <input type="checkbox" \${t.status === "completed" ? "checked" : ""} data-action="toggle" class="ui-task-check">
        <div class="ui-grow">
          <div class="ui-row" style="gap: var(--space-2);">
            <span class="ui-task-title" style="\${titleStyle}">\${escapeHtml(t.title)}</span>
            <span class="ui-badge">\${t.bucket.replace("_", " ")}</span>
            \${t.priority >= 70 ? \`<span class="ui-badge ui-badge-err">P\${t.priority}</span>\` : ""}
            \${dueDateStr ? \`<span class="ui-badge \${isOverdue ? "ui-badge-err" : ""}">\${isOverdue ? "⏰ overdue " : "due "}\${dueDateStr}</span>\` : ""}
            \${sourceBadge}
          </div>
          \${t.description ? \`<div class="ui-meta" style="margin-top:4px;">\${escapeHtml(t.description.slice(0, 240))}</div>\` : ""}
          \${t.resultSummary ? \`<div class="ui-meta" style="margin-top:4px; color:var(--foreground);">Result: \${escapeHtml(t.resultSummary.slice(0, 400))}</div>\` : ""}
          \${t.sourceMeta?.identifier ? \`<div class="ui-meta" style="margin-top:2px;">\${escapeHtml(t.sourceMeta.identifier)}\${t.sourceMeta.team ? " · " + escapeHtml(t.sourceMeta.team) : ""}\${t.sourceMeta.project ? " · " + escapeHtml(t.sourceMeta.project) : ""}</div>\` : ""}
          \${t.sourceMeta?.file ? \`<div class="ui-meta" style="margin-top:2px;">📎 \${escapeHtml(t.sourceMeta.file)} (line \${t.sourceMeta.line})</div>\` : ""}
        </div>
        <button data-action="delete" class="ui-btn ui-btn-ghost ui-btn-sm" title="Delete">×</button>
      </li>
    \`;
  };

  const inBucket = (t) => t.id === targetTaskId || (filterB === "done" ? ["completed", "cancelled"].includes(t.status) : !["completed", "cancelled"].includes(t.status) && (filterB === "all" || t.bucket === filterB));
  const userTasks = tasks.filter((t) => t.queue === "user" && inBucket(t));
  const agentTasks = tasks.filter((t) => t.queue === "agent" && inBucket(t));
  const userTotal = stats.user?.active ?? 0;
  const agentTotal = stats.agent?.active ?? 0;

  // Zero tasks EVER is almost always "no source is connected", not "inbox
  // zero". Diagnose it loudly instead of showing two empty sections: which
  // task sources are configured, and the last sync's skip reason when not.
  let gettingStarted = "";
  if ((stats.user?.total ?? 0) === 0 && (stats.agent?.total ?? 0) === 0) {
    const integ = await fetchJson("/integrations/status").catch(() => null);
    const taskSources = (integ?.integrations ?? []).filter((s) => ["linear", "buildbetter"].includes(s.id));
    const rows = taskSources.map((s) => {
      const api = (s.paths ?? []).find((p) => p.kind === "api");
      const ok = Boolean(api?.configured);
      const reason = api?.lastSync?.skipped ? api.lastSync.reason : (api?.lastSync?.signals?.skipped ? api.lastSync.signals.reason : null);
      const status = ok
        ? (reason ? \`connected — last sync skipped: \${escapeHtml(reason)}\` : "connected")
        : \`not connected (\${(api?.envKeys ?? []).slice(0, 1).map(escapeHtml).join("")} or MCP)\`;
      return \`<li style="margin:2px 0;"><strong>\${escapeHtml(s.name)}</strong>: <span class="\${ok && !reason ? "" : "ui-muted"}">\${status}</span></li>\`;
    }).join("");
    gettingStarted = \`
      <div class="card" style="margin-bottom: var(--space-4); border-left: 3px solid var(--warn, #d4a72c); padding: var(--space-3);">
        <div style="font-weight:600; margin-bottom:4px;">No tasks yet — here's why</div>
        <ul style="margin:4px 0 8px 16px; padding:0; font-size:13px;">\${rows || "<li>No task sources detected.</li>"}</ul>
        <div class="ui-meta">Connect a source in <a href="/?tab=integrations">Integrations</a>, drop .md/.txt files in ~/.openagi/inbox, or just tell the agent below: "remind me to…"</div>
      </div>\`;
  }

  main.innerHTML = \`
    <div class="pane">
      <h2>Tasks</h2>
      \${gettingStarted}
      <p class="ui-muted">Talk to the agent below to add, complete, or rearrange tasks. Or click checkboxes directly. <strong>My tasks</strong> are what you should do; <strong>Agent tasks</strong> are what OpenAGI is working on for you.</p>

      <div id="tasksPageChat"></div>

      <div class="ui-row" style="margin-bottom: var(--space-4);">
        <span class="ui-meta">bucket:</span>
        \${["all", "today", "this_week", "this_month", "this_quarter", "this_year", "someday", "done"].map((b) => \`<button class="ui-btn \${filterB === b ? "" : "ui-btn-ghost"} ui-btn-sm" data-bf="\${b}">\${b.replace(/_/g, " ")}</button>\`).join("")}
      </div>

      <section class="ui-section">
        <div class="ui-section-header">
          <h3>My tasks</h3>
          <span class="ui-section-meta">· \${userTotal} open</span>
        </div>
        \${userTasks.length === 0
          ? \`<div class="ui-empty">Nothing here. Try saying "remind me to call Sarah tomorrow" or "add a task to fix the mouse bug".</div>\`
          : \`<ul class="ui-task-list">\${userTasks.map(taskRow).join("")}</ul>\`}
      </section>

      <section class="ui-section">
        <div class="ui-section-header">
          <h3>Agent tasks</h3>
          <span class="ui-section-meta">· \${agentTotal} open</span>
        </div>
        <p class="ui-meta" style="margin: 0 0 var(--space-2);">Things OpenAGI has committed to do for you (or that the proactive observer queued).</p>
        \${agentTasks.length === 0
          ? \`<div class="ui-empty">No agent tasks. The agent will queue work here when it picks something up via the proactive observer or via "OpenAGI, please look into X" in chat.</div>\`
          : \`<ul class="ui-task-list">\${agentTasks.map(taskRow).join("")}</ul>\`}
      </section>
    </div>
  \`;

  renderPageChatComposer(document.getElementById("tasksPageChat"), {
    placeholder: 'e.g. "Add a task to fix the mouse bug today" or "show me what\\'s overdue"',
    onAfterSend: async () => { await renderTasks(); }
  });

  document.querySelectorAll("[data-bf]").forEach((b) => b.addEventListener("click", () => { state.taskFilter.bucket = b.dataset.bf; renderTasks(); }));

  document.querySelectorAll(".task").forEach((el) => {
    const id = el.dataset.taskId;
    el.querySelector('[data-action="toggle"]')?.addEventListener("change", async (e) => {
      if (e.target.checked) {
        await fetch(\`/tasks/\${id}/complete\`, { method: "POST", headers: { "content-type": "application/json" }, credentials: "include", body: "{}" });
      } else {
        await fetch(\`/tasks/\${id}\`, { method: "PATCH", headers: { "content-type": "application/json" }, credentials: "include", body: JSON.stringify({ status: "pending", bucket: "today" }) });
      }
      await renderTasks();
    });
    el.querySelector('[data-action="delete"]')?.addEventListener("click", async () => {
      if (!confirm("Delete this task?")) return;
      await fetch(\`/tasks/\${id}\`, { method: "DELETE", credentials: "include" });
      await renderTasks();
    });
  });
  revealDeepLinkedRecord("task", ".task", "taskId");
}

async function renderReview({ append = false } = {}) {
  const review = state.review;
  if (append && review.loadingAppend) return;
  const requestGeneration = ++review.requestGeneration;
  if (append) review.loadingAppend = true;
  const previousScroll = append ? (main.querySelector(".pane")?.scrollTop ?? 0) : 0;
  const params = new URLSearchParams({ limit: "50", sort: review.sort });
  if (review.q) params.set("q", review.q);
  if (review.kind !== "all") params.set("kind", review.kind);
  if (append && review.nextCursor) params.set("cursor", review.nextCursor);

  if (!append) {
    main.innerHTML = '<div class="pane"><h2>Review</h2><div class="ui-empty">Loading open items…</div></div>';
  }

  let page;
  try {
    page = await fetchJson("/review-queue?" + params.toString());
  } catch (error) {
    if (requestGeneration !== review.requestGeneration || state.tab !== "review") return;
    review.loadingAppend = false;
    await renderWorkspaceUnavailable("Inbox", error, () => renderReview());
    return;
  }

  // A search/filter/sort/tab change may have started a newer render while
  // this request was in flight. Only the newest Review request owns the view;
  // stale responses stay ignored instead of publishing old rows under new
  // controls or replacing the tab the user navigated to.
  if (requestGeneration !== review.requestGeneration || state.tab !== "review") return;
  review.loadingAppend = false;

  review.items = append ? [...review.items, ...(page.items ?? [])] : (page.items ?? []);
  review.nextCursor = page.nextCursor ?? null;
  review.total = page.total ?? 0;
  review.byKind = page.byKind ?? {};
  review.summary = page.summary ?? { total: review.total, byKind: review.byKind };
  const maintenance = page.maintenance;

  const allCounts = review.summary.byKind ?? {};
  const kinds = [
    { key: "all", label: "All", count: review.summary.total ?? 0 },
    { key: "task", label: "Tasks", count: allCounts.tasks ?? 0 },
    { key: "draft", label: "Drafts", count: allCounts.drafts ?? 0 },
    { key: "clarification", label: "Clarifications", count: allCounts.clarifications ?? 0 },
    { key: "suggestion", label: "Suggestions", count: allCounts.suggestions ?? 0 }
  ];
  const icon = { task: "✓", draft: "📝", clarification: "?", suggestion: "💡" };
  const kindName = { task: "task", draft: "draft", clarification: "clarification", suggestion: "suggestion" };
  const cards = review.items.map((item) => {
    const created = item.createdAt && Number.isFinite(Date.parse(item.createdAt))
      ? new Date(item.createdAt).toLocaleString()
      : null;
    const meta = [
      kindName[item.kind] ?? item.kind,
      item.source,
      created,
      item.shownInQuickAsk ? "shown in Quick Ask" : null
    ].filter(Boolean);
    return \`
      <article class="ui-card" data-review-id="\${escapeHtml(item.id)}" style="margin-bottom:var(--space-2);">
        <div class="ui-row" style="align-items:flex-start; gap:var(--space-3);">
          <span aria-hidden="true" style="font-size:18px; line-height:1.4;">\${icon[item.kind] ?? "•"}</span>
          <div class="ui-grow">
            <div style="font-weight:600; line-height:1.4;">\${escapeHtml(item.title)}</div>
            \${item.summary ? \`<div class="ui-meta" style="margin-top:3px;">\${escapeHtml(item.summary)}</div>\` : ""}
            \${item.preview ? \`<div style="margin-top:7px; font-size:13px; line-height:1.5;">\${escapeHtml(item.preview)}</div>\` : ""}
            <div class="ui-meta" style="margin-top:7px;">\${meta.map(escapeHtml).join(" · ")}</div>
          </div>
          <a class="ui-btn ui-btn-ghost ui-btn-sm" href="\${escapeHtml(item.deepLink)}">Open</a>
        </div>
      </article>
    \`;
  }).join("");
  const quickReviewable = review.summary.quickAskReviewable ?? review.summary.quickAskShown ?? 0;
  const more = review.summary.moreThanQuickAsk ?? Math.max(0, (review.summary.total ?? 0) - quickReviewable);
  const filtered = Boolean(review.q || review.kind !== "all");

  main.innerHTML = \`
    <div class="pane">
      <div class="ui-row" style="justify-content:space-between; align-items:flex-start; gap:var(--space-4);">
        <div>
          <h2 style="margin:0;">Inbox <span class="ui-badge">\${review.summary.total ?? 0} open items</span></h2>
          <p class="ui-meta" style="margin:6px 0 0;">
            These are not all Tasks: the queue contains tasks, drafts, clarifications, and suggestions.
            Quick Ask currently shows \${quickReviewable} reviewable item\${quickReviewable === 1 ? "" : "s"}; \${more} more are searchable here.
          </p>
        </div>
        <button class="ui-btn ui-btn-ghost ui-btn-sm" id="reviewCleanup">Run cleanup now</button>
      </div>

      <p class="ui-meta" role="status">\${maintenance?.finishedAt
        ? "Last cleanup " + escapeHtml(new Date(maintenance.finishedAt).toLocaleString()) + ": " + maintenance.scanned + " reviewed, " + maintenance.retired + " retired, " + maintenance.deferred + " awaiting model review. " + (maintenance.deferralsAnnotated ?? 0) + " inconclusive reviews annotated (may overlap)." + (maintenance.dryRun ? " Preview only; nothing changed." : "") + (maintenance.degraded ? " Some checks could not finish." : "")
        : "No completed cleanup report yet."} Cleanup checks suggestions and drafts; it does not complete your tasks or remove work just because it is old.</p>
      <form id="reviewSearchForm" class="ui-row" style="margin:var(--space-4) 0 var(--space-3); gap:var(--space-2); align-items:center;">
        <input class="ui-input ui-grow" id="reviewSearch" type="search" maxlength="300" value="\${escapeHtml(review.q)}" placeholder="Search titles, descriptions, sources, and draft text…">
        <select class="ui-input" id="reviewSort" aria-label="Sort review items">
          <option value="oldest" \${review.sort === "oldest" ? "selected" : ""}>Oldest first</option>
          <option value="newest" \${review.sort === "newest" ? "selected" : ""}>Newest first</option>
        </select>
        <button class="ui-btn ui-btn-sm" type="submit">Search</button>
      </form>

      <div class="ui-row" style="flex-wrap:wrap; gap:var(--space-2); margin-bottom:var(--space-3);">
        \${kinds.map((entry) => \`
          <button type="button" class="ui-btn ui-btn-sm \${review.kind === entry.key ? "" : "ui-btn-ghost"}" data-review-kind="\${entry.key}">
            \${entry.label} <span style="opacity:.75;">\${entry.count}</span>
          </button>
        \`).join("")}
      </div>

      <div class="ui-meta" style="margin-bottom:var(--space-2);">
        \${filtered ? \`\${review.total} matching · \` : ""}showing \${review.items.length}\${review.nextCursor ? " so far" : ""}
      </div>
      <div id="reviewCleanupStatus" class="ui-meta" style="margin-bottom:var(--space-2);" aria-live="polite"></div>
      \${cards || '<div class="ui-empty">No open items match this search.</div>'}
      \${review.nextCursor ? '<div style="text-align:center; margin-top:var(--space-4);"><button class="ui-btn ui-btn-ghost" id="reviewMore">Load 50 more</button></div>' : ""}
    </div>
  \`;

  $("reviewSearchForm")?.addEventListener("submit", (event) => {
    event.preventDefault();
    review.q = $("reviewSearch")?.value.trim() ?? "";
    review.nextCursor = null;
    renderReview();
  });
  document.querySelectorAll("[data-review-kind]").forEach((button) => {
    button.addEventListener("click", () => {
      review.kind = button.dataset.reviewKind;
      review.nextCursor = null;
      renderReview();
    });
  });
  $("reviewSort")?.addEventListener("change", (event) => {
    review.sort = event.target.value === "newest" ? "newest" : "oldest";
    review.nextCursor = null;
    renderReview();
  });
  $("reviewMore")?.addEventListener("click", () => renderReview({ append: true }));
  $("reviewCleanup")?.addEventListener("click", async () => {
    if (!confirm("Run conservative backlog cleanup now? It may retire stale duplicates and dead suggestions or drafts. Every automatic resolution records its evidence and can be reversed.")) return;
    const button = $("reviewCleanup");
    const status = $("reviewCleanupStatus");
    button.disabled = true;
    status.textContent = "Starting cleanup…";
    try {
      const run = await postJson("/cron/backlog-triage/run", {});
      if (run.status === "ran") {
        showToast("Cleanup finished.", true);
        await renderReview();
        return;
      }
      if (run.status !== "accepted" || !run.poll) {
        throw new Error(run.error || run.message || "Cleanup did not start (" + (run.status || "unknown status") + ").");
      }
      status.textContent = "Cleanup is running in the background. This page will refresh when it finishes.";
      // The scheduler's hard timeout is ten minutes. Poll through that
      // boundary with a grace minute, then make one authoritative final read;
      // an exact 300×2s loop could stop a fraction before the timeout status
      // landed and leave this button disabled forever.
      const pollDeadline = Date.now() + 11 * 60 * 1000;
      while (Date.now() < pollDeadline && state.tab === "review") {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const result = await fetchJson(run.poll).catch(() => null);
        if (!result || result.status === "running") continue;
        showToast(result.status === "ok" ? "Cleanup finished." : "Cleanup stopped: " + (result.error || result.status), result.status === "ok");
        await renderReview();
        return;
      }
      if (state.tab !== "review") return;
      const finalResult = await fetchJson(run.poll).catch(() => null);
      if (finalResult && finalResult.status !== "running") {
        showToast(finalResult.status === "ok" ? "Cleanup finished." : "Cleanup stopped: " + (finalResult.error || finalResult.status), finalResult.status === "ok");
        await renderReview();
        return;
      }
      throw new Error("Cleanup is still running or its final status could not be confirmed. Refresh this page to check again.");
    } catch (error) {
      status.textContent = "Cleanup status: " + (error.message || String(error));
      button.disabled = false;
    }
  });

  if (append) main.querySelector(".pane")?.scrollTo({ top: previousScroll });
}

async function renderToday() {
  // Story 7: the daily recap view. Pulls the same data the daily_recap
  // tool returns and renders it as a single-page view. Date picker lets
  // the user scroll back to past days; on mount, defaults to today.
  const qsDate = new URLSearchParams(window.location.search).get("date");
  const today = new Date().toISOString().slice(0, 10);
  const date = qsDate || today;
  const isTodayView = date === new Date().toISOString().slice(0, 10);
  const [data, clarifications, planResp, drafts, chStatus] = await Promise.all([
    fetchJson("/recap/daily?date=" + encodeURIComponent(date)).catch(error => ({ loadError: error })),
    fetchJson("/tasks/clarifications?status=pending").catch(() => []),
    isTodayView ? fetchJson("/plan/daily").catch(() => null) : Promise.resolve(null),
    isTodayView ? fetchJson("/drafts?status=pending").catch(() => []) : Promise.resolve([]),
    isTodayView ? fetchJson("/channels?source=main").catch(() => null) : Promise.resolve(null)
  ]);
  // Which real outbound transports exist? Only offer "Send" for these;
  // email has no native channel (the user copies it into their mail client).
  const sendChannels = [];
  if (chStatus?.telegram?.configured) sendChannels.push("telegram");
  if (!data || data.loadError) {
    await renderWorkspaceUnavailable("Today", data?.loadError, renderToday);
    return;
  }
  const r = data.recap;

  // "Your day" — the morning plan. Only for today; collapses when empty.
  const plan = planResp?.plan ?? null;
  const showPlan = date === today && plan && (plan.focus?.length || plan.agentWillDo?.length || plan.calendar?.length || plan.timeSensitive?.length);
  const planHtml = !showPlan ? "" : \`
    <section class="ui-section" id="planSection">
      <div class="ui-section-header"><h3>🗓 Your day</h3>\${plan.synthesized ? '<span class="ui-section-meta">· planned</span>' : ""}</div>
      \${plan.note ? \`<div class="ui-meta" style="margin-bottom: var(--space-2);">\${escapeHtml(plan.note)}</div>\` : ""}
      \${(plan.timeSensitive?.length ?? 0) === 0 ? "" : \`<div class="ui-row" style="flex-wrap:wrap; gap:var(--space-1); margin-bottom:var(--space-2);">\${plan.timeSensitive.map((s) => \`<span class="ui-badge ui-badge-accent">⚠️ \${escapeHtml(s)}</span>\`).join("")}</div>\`}
      \${(plan.calendar?.length ?? 0) === 0 ? "" : \`<div class="ui-meta" style="margin-bottom:6px;">📅 \${plan.calendar.slice(0,6).map((e) => escapeHtml((e.allDay ? "all day" : new Date(e.start).toISOString().slice(11,16)) + " " + e.summary)).join(" · ")}</div>\`}
      \${(plan.focus?.length ?? 0) === 0 ? "" : \`<div style="font-weight:600; margin:4px 0;">🎯 Focus</div><ul class="ui-stack" style="list-style:none; padding-left:0; gap:4px;">\${plan.focus.map((f) => \`<li>\${escapeHtml(f.title)}\${f.why ? \` <span class="ui-meta">— \${escapeHtml(f.why)}</span>\` : ""}</li>\`).join("")}</ul>\`}
      \${(() => {
        // Prefer the REAL queued agent tasks (with live status) over the
        // freshly-recomputed proposal, so the user sees drafted vs pending.
        const queued = plan.queuedActions ?? [];
        const statusIcon = (s) => s === "completed" ? "✅" : s === "in_progress" ? "⏳" : "•";
        const statusLabel = (s) => s === "completed" ? "drafted" : s === "in_progress" ? "working" : "queued";
        if (queued.length) {
          return \`<div style="font-weight:600; margin:8px 0 4px;">🤖 I'll handle</div><ul class="ui-stack" style="list-style:none; padding-left:0; gap:4px;">\${queued.map((a) => \`<li>\${statusIcon(a.status)} \${escapeHtml(a.title)} <span class="ui-meta">— \${statusLabel(a.status)}</span></li>\`).join("")}</ul>\`;
        }
        if ((plan.agentWillDo?.length ?? 0) === 0) return "";
        return \`<div style="font-weight:600; margin:8px 0 4px;">🤖 I'll handle</div><ul class="ui-stack" style="list-style:none; padding-left:0; gap:4px;">\${plan.agentWillDo.map((a) => \`<li>\${escapeHtml(a.action)}\${a.detail ? \` <span class="ui-meta">— \${escapeHtml(a.detail)}</span>\` : ""}</li>\`).join("")}</ul>\`;
      })()}
    </section>
  \`;

  // "Needs your call" — the clarification queue. Only shown for today (the
  // questions are about what just happened, not a historical date).
  const showClarify = date === today && Array.isArray(clarifications) && clarifications.length > 0;
  const clarifyHtml = !showClarify ? "" : \`
    <section class="ui-section" id="clarifySection">
      <div class="ui-section-header"><h3>❓ Needs your call</h3><span class="ui-section-meta">· \${clarifications.length}</span></div>
      <ul class="ui-stack" style="list-style:none; padding-left:0; gap: var(--space-2);">
        \${clarifications.map((c) => \`
          <li class="ui-card" data-clar="\${escapeHtml(c.id)}" style="padding: var(--space-3);">
            <div style="font-weight:600;">\${escapeHtml(c.question)}</div>
            \${c.context ? \`<div class="ui-meta" style="margin:4px 0;">\${escapeHtml(c.context)}\${Array.isArray(c.sources) && c.sources.length ? " · via " + escapeHtml(c.sources.join("+")) : ""}</div>\` : ""}
            <div class="ui-row" style="gap: var(--space-2); margin-top: var(--space-2); flex-wrap:wrap;">
              <button class="ui-btn ui-btn-accent" data-clar-answer="yes" data-id="\${escapeHtml(c.id)}">Yes, done</button>
              <button class="ui-btn" data-clar-answer="in_progress" data-id="\${escapeHtml(c.id)}">Still working</button>
              <button class="ui-btn" data-clar-answer="no" data-id="\${escapeHtml(c.id)}">Not yet</button>
              <button class="ui-btn ui-btn-ghost" data-clar-answer="dropped" data-id="\${escapeHtml(c.id)}">Dropped it</button>
            </div>
          </li>
        \`).join("")}
      </ul>
    </section>
  \`;

  // "Drafts for review" — agent-produced artifacts awaiting approval.
  const draftKindIcon = { email: "✉️", message: "💬", doc: "📄", outline: "🗒", reply: "↩️", other: "📝" };
  const showDrafts = date === today && Array.isArray(drafts) && drafts.length > 0;
  const draftsHtml = !showDrafts ? "" : \`
    <section class="ui-section" id="draftsSection">
      <div class="ui-section-header"><h3>📝 Drafts for review</h3><span class="ui-section-meta">· \${drafts.length}</span></div>
      <ul class="ui-stack" style="list-style:none; padding-left:0; gap: var(--space-2);">
        \${drafts.map((d) => \`
          <li class="ui-card" data-draft="\${escapeHtml(d.id)}" style="padding: var(--space-3);">
            <div style="font-weight:600;">\${draftKindIcon[d.kind] || "📝"} \${escapeHtml(d.title)}\${d.recipient ? \` <span class="ui-meta">→ \${escapeHtml(d.recipient)}</span>\` : ""}</div>
            <textarea class="ui-input" data-draft-body="\${escapeHtml(d.id)}" data-body-revision="\${Number.isSafeInteger(d.bodyRevision) ? d.bodyRevision : ''}" rows="6" style="width:100%; margin:var(--space-2) 0; font-family:inherit;">\${escapeHtml(d.body)}</textarea>
            <div class="ui-meta" style="margin-bottom:6px;">Draft only — nothing has been sent. Approving marks it ready; sending transmits via a real channel.</div>
            <div class="ui-row" style="gap: var(--space-2); flex-wrap:wrap; align-items:center;">
              <button class="ui-btn ui-btn-accent" data-draft-action="approve" data-id="\${escapeHtml(d.id)}">Approve</button>
              <button class="ui-btn" data-draft-action="save" data-id="\${escapeHtml(d.id)}">Save edits</button>
              <button class="ui-btn ui-btn-ghost" data-draft-action="discard" data-id="\${escapeHtml(d.id)}">Discard</button>
              \${!d.taskId ? "" : \`<button class="ui-btn ui-btn-ghost" data-draft-action="stop-asking" data-id="\${escapeHtml(d.id)}" title="Discard this draft AND retire the task that keeps producing it, so it never drafts again. Reversible from the Tasks tab.">Stop asking</button>\`}
              \${sendChannels.length === 0 ? "" : \`
                <span class="ui-meta" style="margin-left:auto;">Send via</span>
                <input class="ui-input" data-draft-target="\${escapeHtml(d.id)}" placeholder="\${d.recipient ? escapeHtml(d.recipient) : "recipient"}" style="width:auto; min-width:120px;">
                \${sendChannels.map((ch) => \`<button class="ui-btn" data-draft-send="\${escapeHtml(ch)}" data-id="\${escapeHtml(d.id)}">✈️ Telegram</button>\`).join("")}
              \`}
            </div>
          </li>
        \`).join("")}
      </ul>
    </section>
  \`;

  const section = (title, rows, renderRow) => rows.length === 0 ? "" : \`
    <section class="ui-section">
      <div class="ui-section-header"><h3>\${title}</h3><span class="ui-section-meta">· \${rows.length}</span></div>
      <ul class="ui-stack" style="list-style:none; padding-left:0; gap: var(--space-1);">\${rows.map(renderRow).join("")}</ul>
    </section>
  \`;

  main.innerHTML = \`
    <div class="pane">
      <div class="ui-row" style="justify-content: space-between; align-items: flex-start; margin-bottom: var(--space-3);">
        <div>
          <h2 style="margin: 0;">\${escapeHtml(r.date)}</h2>
          <div class="ui-meta">What you got done.</div>
        </div>
        <input type="date" id="todayDate" value="\${escapeHtml(date)}" class="ui-input" style="width: auto;">
      </div>

      <div class="ui-row" style="gap: var(--space-2); margin-bottom: var(--space-4);">
        <span class="ui-badge ui-badge-accent">\${r.counts.completedTasks ?? 0} tasks</span>
        <span class="ui-badge">\${r.counts.skillRuns ?? 0} skill runs</span>
        <span class="ui-badge">\${r.counts.approvedActions ?? 0} agent actions</span>
        \${r.activity?.hoursTracked ? \`<span class="ui-badge">\${r.activity.hoursTracked}h tracked</span>\` : ""}
      </div>

      \${planHtml}

      \${clarifyHtml}

      \${draftsHtml}

      \${section("✅ Completed", r.completedTasks, (t) => \`<li>\${escapeHtml(t.title)}\${t.queue === "agent" ? ' <span class="ui-meta">(agent)</span>' : ""}</li>\`)}
      \${section("✨ Skills run", r.skillRuns, (s) => \`<li>\${escapeHtml(s.skill ?? "(unknown)")}\${typeof s.qualityScore === "number" ? \` <span class="ui-meta">quality \${s.qualityScore.toFixed(2)}</span>\` : ""}</li>\`)}
      \${section("🤖 Agent actions approved", r.approvedActions, (a) => \`<li>\${escapeHtml(a.summary ?? a.toolName)}</li>\`)}
      \${(r.activity?.topApps?.length ?? 0) === 0 ? "" : \`
        <section class="ui-section">
          <div class="ui-section-header"><h3>⏱ Time</h3></div>
          <div class="ui-row" style="flex-wrap: wrap; gap: var(--space-2);">
            \${r.activity.topApps.map((a) => \`<span class="ui-badge"><strong>\${escapeHtml(a.app)}</strong> · \${a.hours}h</span>\`).join("")}
          </div>
        </section>
      \`}
      \${section("🧵 Themes", r.themes, (t) => \`<li>\${escapeHtml(t)}</li>\`)}
      \${section("🔓 Unblocked", r.unblocked, (u) => \`<li>\${escapeHtml(u.title)}</li>\`)}

      \${(r.counts.completedTasks ?? 0) + (r.counts.skillRuns ?? 0) + (r.counts.approvedActions ?? 0) === 0 && (r.activity?.hoursTracked ?? 0) < 0.5
        ? '<div class="ui-empty">Quiet day. Nothing logged.</div>'
        : ""}
    </div>
  \`;

  document.getElementById("todayDate")?.addEventListener("change", (e) => {
    const newDate = e.target.value;
    const url = new URL(window.location.href);
    url.searchParams.set("tab", "today");
    url.searchParams.set("date", newDate);
    history.replaceState(null, "", url.toString());
    renderToday();
  });

  // Clarification quick-answers. One tap resolves the task + records the
  // outcome server-side, then re-renders so the question disappears.
  main.querySelectorAll("[data-clar-answer]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-id");
      const answer = btn.getAttribute("data-clar-answer");
      btn.closest("[data-clar]")?.style && (btn.closest("[data-clar]").style.opacity = "0.5");
      try {
        await fetch("/tasks/clarifications/" + encodeURIComponent(id) + "/answer", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ answer })
        });
        showToast("Thanks — updated.", true);
      } catch { showToast("Couldn't save that.", false); }
      renderToday();
    });
  });

  // Draft review actions. "Save edits" PATCHes the body without resolving;
  // approve/discard resolve. Approving never sends — it only marks ready.
  function displayedRevision(editor) {
    const v = editor?.dataset.bodyRevision;
    return v ? { expectedBodyRevision: Number(v) } : {};
  }
  async function saveDraftEditor(id, editor) {
    if (!editor || editor.value === editor.defaultValue) return;
    const submitted = editor.value;
    const result = await fetch("/drafts/" + encodeURIComponent(id), {
      method: "PATCH", headers: { "content-type": "application/json" }, credentials: "include",
      body: JSON.stringify({ body: submitted, ...displayedRevision(editor) })
    });
    if (result.status === 409) throw new Error("The saved draft changed on another device. Copy your edits before refreshing.");
    if (!result.ok) throw new Error("Couldn't save your edits. They are still in the editor.");
    const saved = await result.json();
    if (Number.isSafeInteger(saved.bodyRevision)) editor.dataset.bodyRevision = String(saved.bodyRevision);
    editor.defaultValue = submitted;
    if (editor.value !== submitted) throw new Error("The draft changed while saving. Review it and try again.");
  }
  main.querySelectorAll("[data-draft-action]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-id");
      const action = btn.getAttribute("data-draft-action");
      const bodyEl = main.querySelector('[data-draft-body="' + id + '"]');
      try {
        if (action === "save" || action === "approve") await saveDraftEditor(id, bodyEl);
        if (action === "save") {
          showToast("Draft saved.", true);
          return; // keep it in the queue for further edits / approval
        }
        const resolveRes = await fetch("/drafts/" + encodeURIComponent(id) + "/" + action, {
          method: "POST", credentials: "include", headers: { "content-type": "application/json" },
          body: JSON.stringify(displayedRevision(bodyEl))
        });
        if (resolveRes.status === 409) throw new Error("The saved draft changed. Refresh and review it before continuing.");
        if (!resolveRes.ok) throw new Error("Couldn't update the draft. Check its status before retrying.");
        if (action === "stop-asking") {
          // Report the half that actually happened. The draft is always
          // resolvable; the retirement can be skipped (no generating task, an
          // already-completed one), and claiming "won't ask again" when nothing
          // was retired is the exact lie this pair of buttons exists to end.
          const out = await resolveRes.json().catch(() => ({}));
          if (out && out.retired) showToast("Discarded — won't ask again.", true);
          else if (out && out.retireError) showToast("Discarded, but couldn't stop the task: " + out.retireError, false);
          else showToast("Discarded. Nothing to stop — this draft has no live task behind it.", true);
        } else {
          showToast(action === "approve" ? "Approved — ready to use." : "Discarded.", true);
        }
        renderToday();
      } catch (error) { showToast(error.message || "Couldn't update the draft.", false); }
    });
  });

  // Send a draft through a real channel — explicit, confirmed, transmits.
  main.querySelectorAll("[data-draft-send]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-id");
      const channel = btn.getAttribute("data-draft-send");
      const targetEl = main.querySelector('[data-draft-target="' + id + '"]');
      const bodyEl = main.querySelector('[data-draft-body="' + id + '"]');
      const target = (targetEl && targetEl.value.trim()) || "";
      if (!target) { showToast("Enter a recipient first.", false); return; }
      if (!confirm("Send this draft via " + channel + " to " + target + "? This transmits for real.")) return;
      try {
        // Persist any edits to the body first so we send what's on screen.
        await saveDraftEditor(id, bodyEl);
        const resp = await fetch("/drafts/" + encodeURIComponent(id) + "/send", {
          method: "POST", headers: { "content-type": "application/json" }, credentials: "include",
          body: JSON.stringify({ channel, target, ...displayedRevision(bodyEl) })
        });
        if (!resp.ok) { const e = await resp.json().catch(() => ({})); throw new Error("Send failed: " + (e.error || resp.status)); }
        showToast("Sent via " + channel + ".", true);
        renderToday();
      } catch (error) { showToast(error.message || "Send failed.", false); }
    });
  });
  revealDeepLinkedRecord("draft", "[data-draft]", "draft");
  revealDeepLinkedRecord("clarification", "[data-clar]", "clar");
}

async function renderComputerUse() {
  // Computer-use beta — the agent's intent + reasoning log. Shows every
  // action the agent decided to take in a session, with the reasoning it gave.
  // A connected node executes; observation-only mode reads recent OCR and
  // refuses input honestly.
  const [data, pendingData] = await Promise.all([
    fetchJson("/computer-use/log?limit=200").catch(() => ({ sessions: [], actions: [], stats: {} })),
    fetchJson("/pending-actions?status=pending").catch(() => ({ actions: [] }))
  ]);
  const { sessions = [], actions = [], stats = {}, enabled = false, readiness = {} } = data;
  const computerApprovals = (pendingData.actions ?? []).filter((action) => action.toolName === "start_computer_use_session");
  const active = sessions.find((s) => s.status === "active");
  const modeCopy = readiness.mode === "control-ready"
    ? "Ready — privacy-filtered live screenshots, semantic Accessibility elements, app activation, clicking, dragging, text editing, key presses, pointer movement, and scrolling execute through the selected computer-use node."
    : readiness.mode === "app-selection-required"
      ? "Ready to choose an app — input control is available, but the current window is privacy-protected or not capturable. The agent can list and activate the approved target app, then take a fresh screenshot before acting."
    : readiness.mode === "permissions-required"
      ? "Connected, but control prerequisites are not met. Check Screen Recording, Accessibility, an unlocked screen, and Secure Input on the node in Nodes. Input remains refused."
    : readiness.mode === "node-selection-required"
      ? "Multiple computer nodes are connected. Select the intended node and check its permissions in Nodes; no node has been selected automatically."
    : readiness.mode === "node-unreachable"
      ? "Enabled, but the configured computer-use node is unreachable. Screen reads fall back to recent OCR; input is refused."
      : readiness.mode === "observe-only"
        ? "Observation-only — the agent can inspect recent local OCR. Live screenshots and every input action require a connected, fully permissioned computer-use node."
        : "Off — enable it here before asking the agent to inspect or control the computer.";

  const computerActionCopy = (action) => {
    const args = action?.args && typeof action.args === "object" ? action.args : {};
    const text = (value, max = 100) => {
      if (value == null) return "";
      const valueText = typeof value === "string" ? value : String(value);
      return valueText.length > max ? valueText.slice(0, max) + "…" : valueText;
    };
    switch (action?.kind) {
      case "screenshot": return "Inspect the current screen";
      case "list_apps": return "List safe applications";
      case "activate_app": return "Activate “" + text(args.bundleIdentifier) + "”";
      case "click": {
        const count = Number.isInteger(args.count) && args.count >= 1 && args.count <= 3 ? args.count : 1;
        const verb = count === 2 ? "Double-click" : count === 3 ? "Triple-click" : "Click";
        return verb + " " + text(args.button ?? "left") + " button at x " + text(args.x) + ", y " + text(args.y);
      }
      case "click_element": return "Click element " + text(args.elementIndex);
      case "drag": return "Drag " + text(args.button ?? "left") + " button from x " + text(args.fromX) + ", y " + text(args.fromY) + " to x " + text(args.toX) + ", y " + text(args.toY) + " over " + text(args.durationMs ?? 350) + " ms";
      case "type": return "Type " + text(args.characterCount ?? 0) + " redacted character" + (args.characterCount === 1 ? "" : "s");
      case "paste": return "Paste " + text(args.textCharacterCount ?? 0) + " redacted character" + (args.textCharacterCount === 1 ? "" : "s") + " as " + text(args.format ?? "text");
      case "set_value": return "Set element " + text(args.elementIndex) + " to " + text(args.valueCharacterCount ?? 0) + " redacted character" + (args.valueCharacterCount === 1 ? "" : "s");
      case "select_text": return "Select " + text(args.textCharacterCount ?? 0) + " redacted character" + (args.textCharacterCount === 1 ? "" : "s") + " in element " + text(args.elementIndex);
      case "secondary_action": return "Perform “" + text(args.action) + "” on element " + text(args.elementIndex);
      case "key": return "Press “" + text(args.chord) + "”";
      case "move": return "Move the pointer to x " + text(args.x) + ", y " + text(args.y);
      case "scroll": return "Scroll by x " + text(args.deltaX ?? 0) + ", y " + text(args.deltaY ?? 0);
      case "scroll_element": return "Scroll " + text(args.direction) + " in element " + text(args.elementIndex);
      default: {
        const details = Object.entries(args).slice(0, 4).map(([key, value]) => {
          const readable = value != null && typeof value === "object" ? "details recorded" : text(value, 60);
          return key.replaceAll("_", " ") + ": " + readable;
        });
        return details.length > 0 ? details.join(" · ") : "No extra details";
      }
    }
  };

  const sessionCard = (s) => {
    const sActions = actions.filter((a) => a.sessionId === s.id);
    const isActive = s.status === "active";
    const statusBadge = isActive
      ? '<span class="ui-badge ui-badge-accent">active</span>'
      : s.status === "aborted"
        ? '<span class="ui-badge ui-badge-err">aborted</span>'
        : '<span class="ui-badge">' + escapeHtml(s.status) + '</span>';
    return \`
      <div class="ui-card" style="margin-bottom: var(--space-3);">
        <div class="ui-row" style="justify-content: space-between;">
          <div class="ui-grow">
            <div style="font-weight: 600;">\${escapeHtml(s.goal || "(no goal stated)")}</div>
            <div class="ui-meta">Started \${escapeHtml(new Date(s.startedAt).toLocaleString())} · approved by \${escapeHtml(s.approvedBy ?? "?")} · \${sActions.length} action\${sActions.length === 1 ? "" : "s"}</div>
            \${s.endedAt ? \`<div class="ui-meta">Ended \${escapeHtml(new Date(s.endedAt).toLocaleString())}\${s.endReason ? " · " + escapeHtml(s.endReason) : ""}</div>\` : ""}
          </div>
          <div>\${statusBadge}</div>
        </div>
        \${isActive ? \`<div style="margin-top: var(--space-2);"><button class="ui-btn ui-btn-destructive ui-btn-sm" data-abort="\${escapeHtml(s.id)}">⛔ Stop session</button></div>\` : ""}
        \${sActions.length > 0 ? \`
          <details \${isActive ? "open" : ""} style="margin-top: var(--space-2);">
            <summary class="ui-meta" style="cursor: pointer;">\${sActions.length} action\${sActions.length === 1 ? "" : "s"}</summary>
            <ol style="margin: var(--space-2) 0 0; padding-left: var(--space-4);">
              \${sActions.slice().reverse().map((a) => \`
                <li style="margin-bottom: var(--space-2);">
                  <div><strong>\${escapeHtml(a.kind.replaceAll("_", " "))}</strong> — \${escapeHtml(computerActionCopy(a))}</div>
                  \${a.reasoning ? \`<div class="ui-meta">"\${escapeHtml(a.reasoning)}"</div>\` : '<div class="ui-meta" style="opacity:0.6;">(no reasoning given)</div>'}
                  <div class="ui-meta">\${escapeHtml(a.status)} · \${escapeHtml(new Date(a.createdAt).toLocaleTimeString())}</div>
                </li>
              \`).join("")}
            </ol>
          </details>
        \` : ""}
      </div>
    \`;
  };

  main.innerHTML = \`
    <div class="pane">
      <div class="ui-row" style="justify-content: space-between; align-items: flex-start; margin-bottom: var(--space-3);">
        <div>
          <h2 style="margin: 0;">Computer Use <span class="ui-badge">beta</span></h2>
          <div class="ui-meta" style="margin-top: 2px;">\${escapeHtml(modeCopy)}</div>
        </div>
        <button
          id="computerUseToggle"
          class="ui-btn \${enabled ? "" : "ui-btn-ghost"} ui-btn-sm"
          data-enabled="\${enabled ? "1" : "0"}"
          title="Toggle computer-use tools on or off without restarting the daemon. Off-flips any active session and unregisters the tools so the agent stops seeing them."
        >\${enabled ? "Turn off" : "Enable computer use"}</button>
      </div>

      <p class="ui-muted">Every action the agent intends to take is recorded here with its stated reasoning. Sessions are user-approved (via the standard approval gate). You can abort an active session at any time.</p>

      \${pendingActionsSectionHtml(computerApprovals, {
        heading: "Computer-use requests awaiting approval"
      })}

      \${(stats.active ?? 0) > 1
        ? '<div class="card warn-banner"><div class="name">Multiple active sessions detected</div><div class="desc">This came from the old approval-loop bug. Only the newest session is used; stop the older sessions below. New approvals can no longer create duplicates.</div></div>'
        : ""}

      <div class="ui-card" style="margin: var(--space-3) 0;">
        <div class="ui-row" style="gap:var(--space-2); flex-wrap:wrap;">
          <span class="ui-badge \${readiness.screenshot && readiness.screenshot !== "disabled" ? "ui-badge-accent" : ""}">screen: \${escapeHtml(readiness.screenshot ?? "disabled")}</span>
          <span class="ui-badge \${readiness.inputAvailable ? "ui-badge-accent" : ""}">input: \${readiness.inputAvailable ? "ready" : "not ready"}</span>
          <span class="ui-badge">tools: \${readiness.toolsRegistered ? "registered" : "hidden"}</span>
        </div>
        <div style="margin-top:var(--space-3);">
          <p class="ui-meta">\${enabled ? "Select an app in chat and approve its session before control starts." : "Choose Enable computer use above. Then grant Screen Recording and Accessibility in macOS System Settings on the computer you want to control. Turning tools on does not grant these permissions."}</p>
          <button id="computerUseTry" class="ui-btn ui-btn-sm" \${enabled ? "" : "disabled"}>Try in Chat</button>
          <span class="ui-meta" style="margin-left:8px;">Starts with an explicit screen-inspection request; the session approval still appears before use.</span>
        </div>
      </div>

      <div class="ui-row" style="gap: var(--space-2); margin: var(--space-3) 0;">
        <span class="ui-badge">\${stats.sessions ?? 0} sessions</span>
        <span class="ui-badge ui-badge-accent">\${stats.active ?? 0} active</span>
        <span class="ui-badge">\${stats.actions ?? 0} actions</span>
      </div>

      \${sessions.length === 0
        ? \`<div class="ui-empty">No sessions yet. When the agent decides to use the computer, it has to call <code>start_computer_use_session</code> with a goal — you approve, then it can act.</div>\`
        : sessions.map(sessionCard).join("")}
    </div>
  \`;

  bindPendingActionButtons(async () => {
    await renderComputerUse();
    await refreshApprovalBadge();
  });

  document.querySelectorAll("[data-abort]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.abort;
      if (!confirm("Abort this computer-use session? The agent will be told to stop.")) return;
      try {
        await postJson(\`/computer-use/sessions/\${encodeURIComponent(id)}/abort\`, {});
        showToast("Session aborted.", true);
        await renderComputerUse();
      } catch (err) {
        showToast("Abort failed: " + err.message, false);
      }
    });
  });

  document.getElementById("computerUseTry")?.addEventListener("click", () => {
    switchTab("chat");
    requestAnimationFrame(() => {
      const input = document.getElementById("input");
      if (!input) return;
      input.value = "Use computer use to inspect what is on my screen right now. Tell me what you can see before taking any action.";
      input.dispatchEvent(new Event("input"));
      input.focus();
    });
  });

  const toggleBtn = document.getElementById("computerUseToggle");
  if (toggleBtn) {
    toggleBtn.addEventListener("click", async () => {
      const wasEnabled = toggleBtn.dataset.enabled === "1";
      const enable = !wasEnabled;
      // Enabling is one click; disabling needs a quick confirm because
      // it'll abort any active session.
      if (!enable && (stats.active ?? 0) > 0) {
        if (!confirm("Disable computer-use? This will abort " + stats.active + " active session(s).")) return;
      }
      toggleBtn.disabled = true;
      toggleBtn.textContent = enable ? "Enabling…" : "Disabling…";
      try {
        await postJson("/computer-use/toggle", { enable });
        showToast(enable ? "✓ Computer-use enabled. Tools registered." : "Computer-use disabled. Tools removed.", true);
        await renderComputerUse();
      } catch (err) {
        showToast("Toggle failed: " + err.message, false);
        toggleBtn.disabled = false;
        toggleBtn.textContent = wasEnabled ? "Turn off" : "Enable computer use";
      }
    });
  }
}

${mountSupervisorActivity.toString()}

async function renderActivity() {
  // The store records individual focus changes. Pull a bounded window large
  // enough to distill into useful ten-minute work periods instead of showing
  // a noisy wall of repeated bundle identifiers.
  const HISTORY_PAGE_SIZE = 400;
  state.activityFilter = state.activityFilter || { query: "", since: "7d", limit: HISTORY_PAGE_SIZE };
  if (typeof state.activityFilter.since !== "string") state.activityFilter.since = "7d";
  if (!Number.isFinite(state.activityFilter.limit)) state.activityFilter.limit = HISTORY_PAGE_SIZE;
  main.innerHTML = \`
    <div class="pane history-page">
      <div class="history-page-header">
        <h2>Computer history</h2>
        <p class="history-page-subtitle">A day-by-day log distilled from app activity and privacy-filtered screen OCR. Live screenshots stay in approved Computer Use sessions; history keeps searchable text and source references.</p>
      </div>

      <section id="historyStatusCard" class="history-status-card" aria-label="Computer history capture status" aria-live="polite" aria-busy="true">
        <div class="history-status-row">
          <div class="history-status-copy">
            <div class="history-status-title">Checking capture status</div>
            <p class="history-status-description">Looking for the most recently received activity.</p>
          </div>
          <span class="history-status-pill">Checking…</span>
        </div>
      </section>

      ${supervisorActivityMarkup}

      <section class="history-section" aria-labelledby="historyHeading">
        <div class="history-section-header">
          <div class="history-section-heading">
            <h3 id="historyHeading">History</h3>
            <div id="historyResultMeta" class="history-section-meta">Loading activity…</div>
          </div>
          <button id="askHistory" class="ui-btn ui-btn-secondary" type="button">Ask about your history</button>
        </div>

        <div class="history-filters">
          <label class="history-filter-label" for="actSearch">Search computer history</label>
          <input class="ui-input" type="search" id="actSearch" placeholder="Search window titles or captured text…" value="\${escapeHtml(state.activityFilter.query)}" autocomplete="off">
          <label class="history-filter-label" for="actSince">History time range</label>
          <select class="ui-select" id="actSince">
            <option value="1h" \${state.activityFilter.since === "1h" ? "selected" : ""}>Last hour</option>
            <option value="6h" \${state.activityFilter.since === "6h" ? "selected" : ""}>Last 6 hours</option>
            <option value="24h" \${state.activityFilter.since === "24h" ? "selected" : ""}>Last 24 hours</option>
            <option value="7d" \${state.activityFilter.since === "7d" ? "selected" : ""}>Last 7 days</option>
            <option value="" \${state.activityFilter.since === "" ? "selected" : ""}>All time</option>
          </select>
        </div>

        <div id="actResults" class="history-days" aria-live="polite" aria-busy="true">
          <div class="history-state"><strong>Loading computer history</strong>Gathering the latest activity into a timeline.</div>
        </div>
        <div id="historyLoadMoreWrap" class="history-load-more" hidden>
          <button id="historyLoadMore" class="ui-btn ui-btn-secondary" type="button">Load more</button>
        </div>
      </section>
    </div>
  \`;

  let listRequest = 0;
  let historyLoading = false;
  let historyHasMore = false;
  let historyRows = [];
  let historyUntil = new Date().toISOString();
  state.historyObserver?.disconnect();
  state.historyObserver = null;
  const loadStatus = async () => {
    const card = $("historyStatusCard");
    if (card) card.setAttribute("aria-busy", "true");
    try {
      const [stats, latest] = await Promise.all([
        fetchJson("/observations/stats"),
        fetchJson("/observations/search?limit=1")
      ]);
      if (state.tab !== "activity") return;
      renderHistoryStatus(stats, Array.isArray(latest) ? latest[0] : null, null, loadStatus);
    } catch (error) {
      if (state.tab !== "activity") return;
      renderHistoryStatus(null, null, error, loadStatus);
    }
  };
  const reload = async ({ resetLimit = false } = {}) => {
    const search = $("actSearch");
    const range = $("actSince");
    const list = $("actResults");
    const loadWrap = $("historyLoadMoreWrap");
    if (!search || !range || !list || !loadWrap) return;
    if (resetLimit) {
      state.activityFilter.limit = HISTORY_PAGE_SIZE;
      historyRows = [];
      historyUntil = new Date().toISOString();
    }
    const since = sinceFromOption(range.value);
    const q = search.value.trim();
    state.activityFilter.query = q;
    state.activityFilter.since = range.value;
    const requestId = ++listRequest;
    historyLoading = true;
    list.setAttribute("aria-busy", "true");
    if (resetLimit) {
      list.innerHTML = '<div class="history-state"><strong>Loading computer history</strong>Gathering matching activity.</div>';
    }
    loadWrap.hidden = true;
    try {
      const [results, suggestions] = await Promise.all([
        fetchJson("/observations/search?" + new URLSearchParams({
          ...(q ? { q } : {}),
          ...(since ? { since } : {}),
          kinds: "activity,frame",
          until: historyUntil,
          offset: String(historyRows.length),
          limit: String(HISTORY_PAGE_SIZE + 1)
        }).toString()),
        // Skill cards enrich history but must never become a dependency for
        // reading it: a damaged suggestion store degrades to no cards.
        fetchJson("/proactive/suggestions?status=pending&category=skill&limit=200&view=summary").catch(() => [])
      ]);
      if (requestId !== listRequest || state.tab !== "activity") return;
      const page = (Array.isArray(results) ? results : []).slice(0, HISTORY_PAGE_SIZE);
      historyRows = historyRows.concat(page);
      const rows = historyRows.filter(row => row?.kind !== "transcript");
      const hasMore = Array.isArray(results) && results.length > HISTORY_PAGE_SIZE;
      historyHasMore = hasMore;
      const skillSuggestions = (Array.isArray(suggestions) ? suggestions : [])
        .filter((suggestion) => suggestion?.category === "skill" && suggestion?.status === "pending");
      renderActivityResults(rows, { query: q, hasMore, suggestions: skillSuggestions });
      bindHistorySkillButtons(() => reload());
    } catch (error) {
      if (requestId !== listRequest || state.tab !== "activity") return;
      historyHasMore = false;
      renderActivityError(error, () => reload({ resetLimit: true }));
    } finally {
      if (requestId === listRequest) historyLoading = false;
    }
  };

  $("actSearch").addEventListener("input", debounce(() => reload({ resetLimit: true }), 250));
  $("actSince").addEventListener("change", () => reload({ resetLimit: true }));
  $("historyLoadMore").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    if (historyLoading || !historyHasMore) return;
    const pane = main.querySelector(".pane");
    const previousScroll = pane?.scrollTop ?? 0;
    button.disabled = true;
    button.textContent = "Loading…";
    state.activityFilter.limit += HISTORY_PAGE_SIZE;
    await reload();
    pane?.scrollTo({ top: previousScroll });
    if (state.tab === "activity" && document.body.contains(button)) {
      button.disabled = false;
      button.textContent = "Load more";
    }
  });
  if (typeof IntersectionObserver !== "undefined") {
    state.historyObserver = new IntersectionObserver(entries => {
      if (state.tab !== "activity") { state.historyObserver?.disconnect(); return; }
      if (!historyLoading && historyHasMore && entries.some(entry => entry.isIntersecting)) $("historyLoadMore")?.click();
    }, { root: main, rootMargin: "400px" });
    state.historyObserver.observe($("historyLoadMoreWrap"));
  }
  $("askHistory").addEventListener("click", openHistoryChat);
  const summary = $("supervisorActivity");
  if (summary) mountSupervisorActivity(summary, fetchJson, state.supervisorActivity ||= {});
  await Promise.all([reload({ resetLimit: true }), loadStatus()]);
}

function sinceFromOption(value) {
  if (!value) return null;
  const m = { "1h": 1, "6h": 6, "24h": 24, "7d": 24 * 7 };
  const hours = m[value];
  if (!hours) return null;
  return new Date(Date.now() - hours * 3600 * 1000).toISOString();
}

function historyCleanText(value) {
  return String(value ?? "").replace(/<\\/?mark>/gi, "").replace(/\\s+/g, " ").trim();
}

function historyTruncate(value, length = 180) {
  const text = historyCleanText(value);
  return text.length > length ? text.slice(0, length - 1).trimEnd() + "…" : text;
}

function historyDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function historyDayKey(value) {
  const date = historyDate(value);
  if (!date) return "unknown";
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
}

function historyDayLabel(value) {
  const date = historyDate(value);
  if (!date) return "Earlier";
  const today = new Date();
  const startToday = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const startDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const daysAgo = Math.round((startToday.getTime() - startDate.getTime()) / 86_400_000);
  if (daysAgo === 0) return "Today";
  if (daysAgo === 1) return "Yesterday";
  return date.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}

function historyTimeLabel(value) {
  const date = historyDate(value);
  return date ? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "Time unavailable";
}

function historyHourKey(value) {
  const date = historyDate(value);
  if (!date) return "unknown";
  return historyDayKey(value) + ":" + String(date.getHours()).padStart(2, "0");
}

function historyHourLabel(value) {
  const date = historyDate(value);
  return date ? date.toLocaleTimeString(undefined, { hour: "numeric" }) : "Time unavailable";
}

function historyAppLabel(value) {
  const raw = historyCleanText(value);
  if (!raw) return "";
  const known = {
    "com.apple.finder": "Finder",
    "com.apple.safari": "Safari",
    "com.google.chrome": "Chrome",
    "com.microsoft.edgemac": "Microsoft Edge",
    "com.openai.chat": "ChatGPT",
    "com.openai.codex": "Codex",
    "com.tinyspeck.slackmacgap": "Slack",
    "us.zoom.xos": "Zoom",
    "com.apple.mobilesms": "Messages",
    "com.apple.calendar": "Calendar",
    "com.github.githubclient": "GitHub",
    "com.blizzard.worldofwarcraft": "World of Warcraft",
    "worldofwarcraft": "World of Warcraft",
    "com.wispr.wispr-flow": "Wispr Flow",
    "wispr flow": "Wispr Flow",
    "wine preloader": "Wine"
  };
  const exact = known[raw.toLocaleLowerCase()];
  if (exact) return exact;
  const parts = raw.split(".").filter(Boolean);
  let candidate = parts.at(-1) ?? raw;
  if (/^(app|desktop|mac|client)$/i.test(candidate) && parts.length > 1) candidate = parts.at(-2);
  return candidate
    .replace(/[-_]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, (letter) => letter.toLocaleUpperCase())
    .trim() || raw;
}

function historyBucketKey(row) {
  const date = historyDate(row?.at);
  if (!date) return "unknown:" + historyCleanText(row?.at);
  return historyDayKey(row.at) + ":" + Math.floor(date.getTime() / (10 * 60_000));
}

function historyPeriodCopy(rows) {
  const apps = [...new Set(rows.map((row) => historyAppLabel(row?.app)).filter(Boolean))];
  const screenCount = rows.filter((row) => row?.kind === "frame" || row?.kind === "frame-summary").length;
  const details = [];
  for (const row of rows) {
    const windowTitle = historyCleanText(row?.window);
    const snippet = historyCleanText(row?.snippet || row?.text);
    for (const candidate of [windowTitle, snippet]) {
      if (candidate && !details.some((value) => value.toLocaleLowerCase() === candidate.toLocaleLowerCase())) {
        details.push(candidate);
      }
      if (details.length >= 2) break;
    }
    if (details.length >= 2) break;
  }
  const appSummary = apps.length === 0
    ? "Captured computer"
    : apps.length === 1
      ? apps[0]
      : apps.length === 2
        ? apps.join(" and ")
        : apps.slice(0, 2).join(", ") + ", and " + (apps.length - 2) + " more app" + (apps.length === 3 ? "" : "s");
  const title = details[0]
    ? historyTruncate(details[0], 180)
    : apps.length > 2
      ? "Activity across " + appSummary
      : appSummary + " activity";
  const summary = details.length > 0
    ? details.map((value) => historyTruncate(value, 220)).join(" · ")
    : apps.length === 1
      ? "You were active in " + apps[0] + " during this period."
      : apps.length > 1
        ? "You moved between " + appSummary + " during this period."
        : "OpenAGI received activity during this period, but no app or window detail was available.";
  return { apps, title, summary, screenCount, sourceCount: rows.length };
}

function historyAppVisual(value) {
  const label = historyAppLabel(value);
  const key = label.toLocaleLowerCase();
  const known = {
    "finder": ["F", "blue"], "chrome": ["◉", "orange"], "safari": ["↗", "blue"],
    "slack": ["S", "purple"], "codex": ["⌘", "dark"], "chatgpt": ["✦", "green"],
    "github": ["GH", "dark"], "zoom": ["▣", "blue"], "messages": ["●", "green"],
    "calendar": ["31", "orange"], "conductor": ["C", "dark"], "rize": ["R", "purple"],
    "system settings": ["⚙", "dark"]
  };
  const match = known[key];
  return {
    label,
    glyph: match?.[0] ?? (label.slice(0, 2).toLocaleUpperCase() || "APP"),
    tone: match?.[1] ?? "dark"
  };
}

function historyAppIconHtml(value) {
  const visual = historyAppVisual(value);
  return \`<span class="history-app-icon tone-\${visual.tone}" aria-label="Application: \${escapeHtml(visual.label)}" title="\${escapeHtml(visual.label)}"><span aria-hidden="true">\${escapeHtml(visual.glyph)}</span></span>\`;
}

function historySuggestionApps(suggestion) {
  const values = [];
  for (const item of suggestion?.context?.apps ?? []) {
    const value = typeof item === "string" ? item : item?.app;
    if (value) values.push(historyAppLabel(value).toLocaleLowerCase());
  }
  for (const value of suggestion?.sequence?.apps ?? []) {
    if (value) values.push(historyAppLabel(value).toLocaleLowerCase());
  }
  return new Set(values.filter(Boolean));
}

function historyAttachSkillSuggestions(periods, suggestions) {
  const attached = periods.map((period) => ({ ...period, skillSuggestions: [] }));
  for (const suggestion of suggestions ?? []) {
    const proposedAt = historyDate(suggestion?.proposedAt);
    if (!proposedAt) continue;
    const suggestionApps = historySuggestionApps(suggestion);
    let best = null;
    for (const period of attached) {
      if (period.skillSuggestions.length > 0) continue;
      const periodAt = historyDate(period?.at);
      if (!periodAt) continue;
      const distanceHours = Math.abs(proposedAt.getTime() - periodAt.getTime()) / 3_600_000;
      const periodApps = new Set(period.apps.map((app) => app.toLocaleLowerCase()));
      const overlap = [...suggestionApps].filter((app) => periodApps.has(app)).length;
      // Evidence-bearing suggestions may attach to a matching work period on
      // the same half-day. Suggestions without app evidence must be nearly
      // contemporaneous, so unrelated cards do not drift into history.
      if (suggestionApps.size > 0 ? (overlap === 0 || distanceHours > 12) : distanceHours > 0.5) continue;
      const score = overlap * 100 - distanceHours;
      if (!best || score > best.score) best = { period, score };
    }
    if (best) best.period.skillSuggestions.push(suggestion);
  }
  return attached;
}

function historySkillName(value) {
  const raw = historyCleanText(value).replace(/[-_]+/g, " ");
  return raw.replace(/\\b[a-z]/g, (letter) => letter.toLocaleUpperCase()) || "Suggested";
}

function historySkillCardHtml(suggestion) {
  const name = historySkillName(suggestion?.title);
  const description = historyTruncate(
    suggestion?.proposal?.description || suggestion?.rationale || "Turn this repeated workflow into a reusable skill.",
    280);
  return \`<aside class="history-skill-card" aria-label="Suggested skill: \${escapeHtml(name)}">
    <p class="history-skill-kicker">Suggested skill</p>
    <p class="history-skill-description">\${escapeHtml(description)}</p>
    <button class="history-skill-create" type="button" data-history-skill="\${escapeHtml(suggestion?.id ?? "")}" data-history-skill-name="\${escapeHtml(name)}">Create \${escapeHtml(name)} skill</button>
  </aside>\`;
}

function historyPeriods(results, suggestions = []) {
  const periods = [];
  const byBucket = new Map();
  for (const row of results) {
    const key = historyBucketKey(row);
    let period = byBucket.get(key);
    if (!period) {
      period = { at: row?.at, rows: [] };
      byBucket.set(key, period);
      periods.push(period);
    }
    period.rows.push(row);
  }
  return historyAttachSkillSuggestions(
    periods.map((period) => ({ ...period, ...historyPeriodCopy(period.rows) })),
    suggestions);
}

function historyGroupPeriods(periods) {
  const days = new Map();
  for (const period of periods) {
    const dayKey = historyDayKey(period?.at);
    if (!days.has(dayKey)) days.set(dayKey, { at: period?.at, hours: new Map(), periods: [] });
    const day = days.get(dayKey);
    const hourKey = historyHourKey(period?.at);
    if (!day.hours.has(hourKey)) day.hours.set(hourKey, { at: period?.at, periods: [] });
    day.hours.get(hourKey).periods.push(period);
    day.periods.push(period);
  }
  return [...days.values()].map((day) => ({ ...day, hours: [...day.hours.values()] }));
}

function historyGroupMeta(periods) {
  const apps = [...new Set(periods.flatMap((period) => period.apps))];
  const sourceCount = periods.reduce((sum, period) => sum + period.sourceCount, 0);
  const screenCount = periods.reduce((sum, period) => sum + period.screenCount, 0);
  const pieces = [periods.length + " period" + (periods.length === 1 ? "" : "s")];
  if (apps.length) pieces.push(apps.slice(0, 2).join(", ") + (apps.length > 2 ? " +" + (apps.length - 2) : ""));
  if (screenCount) pieces.push(screenCount + " screen capture" + (screenCount === 1 ? "" : "s"));
  else if (sourceCount) pieces.push(sourceCount + " event" + (sourceCount === 1 ? "" : "s"));
  return pieces.join(" · ");
}

function historyRelativeTime(value) {
  const date = historyDate(value);
  if (!date) return null;
  const elapsed = Math.max(0, Date.now() - date.getTime());
  if (elapsed < 60_000) return "just now";
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return minutes + " min ago";
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + " hr" + (hours === 1 ? "" : "s") + " ago";
  const days = Math.floor(hours / 24);
  return days + " day" + (days === 1 ? "" : "s") + " ago";
}

function historySnippetHtml(value) {
  // Observation text is private, untrusted content. Strip the only markup the
  // FTS endpoint emits, then escape everything before inserting into HTML.
  return escapeHtml(historyTruncate(value, 360));
}

function renderActivityResults(results, { query = "", hasMore = false, suggestions = [] } = {}) {
  const list = $("actResults");
  if (!list) return;
  list.setAttribute("aria-busy", "false");
  const meta = $("historyResultMeta");
  const loadWrap = $("historyLoadMoreWrap");
  if (!results || results.length === 0) {
    list.innerHTML = query
      ? '<div class="history-state"><strong>No matching activity</strong>Try a different phrase or a wider time range.</div>'
      : '<div class="history-state"><strong>No computer history yet</strong>Activity will appear here after the Mac app sends its first observation.</div>';
    if (meta) meta.textContent = query ? "No matches" : "No activity received";
    if (loadWrap) loadWrap.hidden = true;
    return;
  }
  const periods = historyPeriods(results, suggestions);
  const days = historyGroupPeriods(periods);
  const renderPeriod = (period) => {
    const timestamp = historyDate(period?.at)?.toISOString() ?? "";
    return \`<article class="history-entry" data-source-count="\${period.sourceCount}">
      <time class="history-entry-time"\${timestamp ? \` datetime="\${escapeHtml(timestamp)}"\` : ""}>\${escapeHtml(historyTimeLabel(period?.at))}</time>
      <div class="history-entry-body">
        <h5 class="history-entry-title">\${escapeHtml(period.title)}</h5>
        <p class="history-entry-summary">\${historySnippetHtml(period.summary)}</p>
        \${period.screenCount ? \`<div class="history-evidence">\${period.screenCount} OCR-backed screen capture\${period.screenCount === 1 ? "" : "s"}</div>\` : ""}
        \${period.apps.length ? \`<div class="history-apps" aria-label="Applications used">\${period.apps.slice(0, 12).map(historyAppIconHtml).join("")}\${period.apps.length > 12 ? \`<span class="history-app-more" aria-label="\${period.apps.length - 12} additional applications">+\${period.apps.length - 12}</span>\` : ""}</div>\` : ""}
        \${period.skillSuggestions.map(historySkillCardHtml).join("")}
      </div>
    </article>\`;
  };
  list.innerHTML = days.map((day) => \`
    <details class="history-day" open>
      <summary class="history-day-summary">
        <h4 class="history-day-title history-disclosure">\${escapeHtml(historyDayLabel(day.at))}</h4>
        <span class="history-day-meta">\${escapeHtml(historyGroupMeta(day.periods))}</span>
      </summary>
      <div class="history-hours">
        \${day.hours.map((hour) => \`<details class="history-hour" open>
          <summary class="history-hour-summary">
            <span class="history-hour-title history-disclosure">\${escapeHtml(historyHourLabel(hour.at))}</span>
            <span class="history-hour-meta">\${escapeHtml(historyGroupMeta(hour.periods))}</span>
          </summary>
          <div class="history-hour-entries">\${hour.periods.map(renderPeriod).join("")}</div>
        </details>\`).join("")}
      </div>
    </details>
  \`).join("");
  if (meta) meta.textContent = "Showing " + periods.length + " work period" + (periods.length === 1 ? "" : "s")
    + " from " + results.length + " observation" + (results.length === 1 ? "" : "s")
    + (hasMore ? " · more available" : "");
  if (loadWrap) loadWrap.hidden = !hasMore;
}

function bindHistorySkillButtons(reload) {
  document.querySelectorAll("[data-history-skill]").forEach((button) => {
    button.addEventListener("click", async () => {
      const id = button.dataset.historySkill;
      const name = button.dataset.historySkillName || "suggested";
      if (!id) return;
      button.disabled = true;
      button.textContent = "Creating…";
      try {
        const result = await postJson(\`/proactive/suggestions/\${encodeURIComponent(id)}/accept\`, {});
        // Accept deliberately returns HTTP 200 for materialization failures so
        // the pending suggestion remains retryable. Handle that envelope here
        // instead of falsely celebrating a skill that was never written.
        if (result.skillCreateError) throw new Error(result.skillCreateError);
        showToast("✓ " + name + " skill created", true);
        await reload();
      } catch (error) {
        showToast("Couldn’t create skill: " + error.message, false);
        button.disabled = false;
        button.textContent = "Create " + name + " skill";
      }
    });
  });
}

function renderActivityError(error, retry) {
  const list = $("actResults");
  if (!list) return;
  list.setAttribute("aria-busy", "false");
  list.innerHTML = '<div class="history-state"><strong>Couldn’t load computer history</strong>The local history service did not answer.<br><button id="historyRetry" class="ui-btn ui-btn-secondary" type="button">Try again</button></div>';
  const meta = $("historyResultMeta");
  if (meta) meta.textContent = "History unavailable";
  const loadWrap = $("historyLoadMoreWrap");
  if (loadWrap) loadWrap.hidden = true;
  $("historyRetry")?.addEventListener("click", retry);
}

function renderHistoryStatus(stats, latest, error, retry) {
  const host = $("historyStatusCard");
  if (!host) return;
  const available = stats?.mode === "sqlite" || stats?.mode === "fallback-jsonl";
  const relative = historyRelativeTime(latest?.at);
  const latestDate = historyDate(latest?.at);
  const receiving = Boolean(available && latestDate && Date.now() - latestDate.getTime() <= 10 * 60_000);
  const count = stats?.mode === "sqlite"
    ? (Number(stats.activity ?? 0).toLocaleString() + " events · " + Number(stats.frames ?? 0).toLocaleString() + " frames")
    : stats?.mode === "fallback-jsonl"
      ? Number(stats.observations ?? 0).toLocaleString() + " observations"
      : "Status could not be measured";
  const title = error ? "Capture status unavailable"
    : receiving ? "Activity received recently"
      : latestDate ? "History is available" : "No activity received yet";
  const description = error
    ? "The dashboard could not reach the local observation service. Existing history may still be on disk."
    : receiving
      ? "Last activity arrived " + relative + ". This confirms history is reaching OpenAGI; the capture switch remains controlled by the Mac app."
      : latestDate
        ? "Last activity arrived " + relative + ". This dashboard cannot tell whether capture is paused, disabled, or the capture Mac is offline."
        : "The history store is ready, but it has not received activity. Enable capture from the OpenAGI menu bar app on the Mac you want to observe.";
  const pillClass = receiving ? " receiving" : (error || !latestDate ? " problem" : "");
  const pill = error ? "Unavailable" : receiving ? "Receiving" : latestDate ? "Last received " + relative : "No history";
  host.setAttribute("aria-busy", "false");
  host.innerHTML = \`
    <div class="history-status-row">
      <div class="history-status-copy">
        <div class="history-status-title">\${escapeHtml(title)} <span class="history-status-pill\${pillClass}">\${escapeHtml(pill)}</span></div>
        <p class="history-status-description">\${escapeHtml(description)} \${escapeHtml(count)}.</p>
      </div>
      \${error ? '<button id="historyStatusRetry" class="ui-btn ui-btn-secondary" type="button">Retry status</button>' : '<button id="historyPauseHelp" class="ui-btn ui-btn-secondary" type="button" aria-controls="historyControlHelp" aria-expanded="false">How to pause</button>'}
    </div>
    <div class="history-status-row">
      <div class="history-status-copy">
        <div class="history-status-title">Privacy exclusions</div>
        <p class="history-status-description">Choose apps and window-title patterns that must never enter computer history.</p>
      </div>
      <button id="historyPrivacyHelp" class="ui-btn ui-btn-secondary" type="button" aria-controls="historyControlHelp" aria-expanded="false">Manage exclusions</button>
    </div>
    <div id="historyControlHelp" class="history-control-help" role="status" tabindex="-1" hidden></div>
  \`;
  $("historyPauseHelp")?.addEventListener("click", () => showHistoryControlHelp("pause"));
  $("historyPrivacyHelp")?.addEventListener("click", () => showHistoryControlHelp("privacy"));
  $("historyStatusRetry")?.addEventListener("click", retry);
}

function showHistoryControlHelp(kind) {
  const host = $("historyControlHelp");
  if (!host) return;
  const pause = kind === "pause";
  host.textContent = pause
    ? "On the Mac running capture, open the OpenAGI menu bar icon, choose Capture, then Pause for 1 hour or Pause until tomorrow. That Mac remains the source of truth for capture state."
    : "On the Mac running capture, open the OpenAGI menu bar icon, choose Capture, then Privacy settings. Matching apps or window-title patterns are skipped on that Mac before observations are sent.";
  host.hidden = false;
  $("historyPauseHelp")?.setAttribute("aria-expanded", String(pause));
  $("historyPrivacyHelp")?.setAttribute("aria-expanded", String(!pause));
  host.focus();
}

async function openHistoryChat() {
  const url = new URL(window.location.href);
  url.searchParams.set("tab", "chat");
  url.searchParams.set("compose", "ask-history");
  history.replaceState(null, "", url.toString());
  await switchTab("chat");
}

function revealDeepLinkedRecord(paramName, selector, datasetKey) {
  const id = new URLSearchParams(window.location.search).get(paramName);
  if (!id) return;
  const row = [...main.querySelectorAll(selector)].find((candidate) => candidate.dataset?.[datasetKey] === id);
  if (!row) return;
  row.scrollIntoView({ block: "center" });
  row.style.outline = "2px solid var(--accent)";
  row.style.outlineOffset = "2px";
}

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

async function fetchJson(path) {
  const r = await fetch(path);
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    const error = new Error("Could not load this view.");
    error.code = body.error; error.status = r.status;
    throw error;
  }
  return r.json();
}
async function postJson(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  if (!r.ok) {
    const b = await r.json().catch(() => ({}));
    // Surface the structured error code (e.g. "budget") + status so callers
    // can tell "you hit your daily cap" apart from a network/agent failure.
    const err = new Error(b.code === "budget" ? (b.error ?? "Daily budget exceeded") + " — raise OPENAGI_DAILY_USD_LIMIT in setup." : (b.error ?? \`\${path} -> \${r.status}\`));
    err.code = b.code; err.status = r.status;
    throw err;
  }
  return r.json();
}

// Opt in to the daemon's direct lifecycle stream for a single chat request.
// Visible model text arrives incrementally as delta frames while provider
// adapters still reconstruct complete structured responses for tool loops. The
// final frame remains the exact JSON object legacy callers receive.
async function postMessageStream(body, onEvent = () => {}) {
  const r = await fetch("/message", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(body ?? {})
  });
  const contentType = (r.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream")) {
    const payload = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(payload.code === "budget"
        ? (payload.error ?? "Daily budget exceeded") + " — raise OPENAGI_DAILY_USD_LIMIT in setup."
        : (payload.error ?? "/message -> " + r.status));
      err.code = payload.code; err.status = r.status;
      err.terminal = true;
      throw err;
    }
    return payload;
  }
  if (!r.ok) {
    const err = new Error("/message -> " + r.status);
    err.status = r.status; err.terminal = true;
    throw err;
  }
  if (!r.body) throw new Error("The agent response stream was unavailable.");

  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let final = null;
  let failure = null;

  const consume = (frame) => {
    let event = "message";
    const data = [];
    for (const rawLine of frame.split(/\\r?\\n/)) {
      if (!rawLine || rawLine.startsWith(":")) continue;
      const colon = rawLine.indexOf(":");
      const field = colon < 0 ? rawLine : rawLine.slice(0, colon);
      let value = colon < 0 ? "" : rawLine.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") event = value || "message";
      if (field === "data") data.push(value);
    }
    if (data.length === 0) return;
    let payload;
    try { payload = JSON.parse(data.join("\\n")); }
    catch { return; }
    onEvent(event, payload);
    if (event === "final") final = payload;
    if (event === "failure") failure = payload;
  };

  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
    const frames = buffer.split(/\\r?\\n\\r?\\n/);
    buffer = frames.pop() ?? "";
    for (const frame of frames) consume(frame);
    if (done) break;
  }
  if (buffer.trim()) consume(buffer);
  if (failure) {
    const err = new Error(failure.code === "budget"
      ? (failure.error ?? "Daily budget exceeded") + " — raise OPENAGI_DAILY_USD_LIMIT in setup."
      : (failure.error ?? "The agent could not complete that request."));
    err.code = failure.code;
    err.terminal = true;
    throw err;
  }
  if (!final) throw new Error("The response stream ended before the agent finished.");
  return final;
}
// Both quote characters are escaped: nearly every caller drops the result into
// an attribute inside a template literal, and an unescaped ' or " ends that
// attribute and starts a new one (that is exactly how the markdown link
// injection worked).
function escapeHtml(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]); }

// Inline help marker — renders a (?) chip with a hover tooltip. Use it for
// obscure terms in dense panes so users don't have to leave the page to
// understand what something means. Returns markup; caller composes it
// into the surrounding template literal.
// Example (with escaped dollar so the outer renderApp Node template
// doesn't try to interpolate it): Memory tier \\\${uiHelp("Short is RAM...")}
function uiHelp(text) {
  return \`<span class="ui-help" tabindex="0" aria-label="\${escapeHtml(text)}">?<span class="ui-help-tip">\${escapeHtml(text)}</span></span>\`;
}

async function refreshHealth() {
  try {
    const [h, b, p] = await Promise.all([
      fetchJson("/health"),
      fetchJson("/budget").catch(() => null),
      fetchJson("/admin/provider").catch(() => null)
    ]);
    state.health = h;
    const provider = h.status.agentHost?.provider ?? "";
    const model = p?.model || h.status.agentHost?.providerModel || "";
    state.modelReady = p ? p.configured : Boolean(h.status.agentHost?.providerConfigured && provider !== "DeterministicModelProvider");
    const labels = {
      AnthropicProvider: "Anthropic",
      OpenAIResponsesProvider: "OpenAI",
      ClaudeCliProvider: "Claude Code CLI",
      CodexCliProvider: "Codex CLI",
      LocalModelProvider: "Local model",
      OnDeviceModelProvider: "Apple Intelligence",
      ChatGPTPlanProvider: "ChatGPT"
    };
    const providerLabel = labels[provider] || "Model";
    const budgetLabel = b ? \`$\${b.spentUsd.toFixed(2)} / $\${b.dailyUsdLimit.toFixed(2)} today\` : "";
    $("status").innerHTML = state.modelReady
      ? '<span class="status-pill">' + escapeHtml(model || providerLabel) + '</span>' + (budgetLabel ? '<span class="status-pill">' + escapeHtml(budgetLabel) + '</span>' : '')
      : '<a class="status-pill" href="/setup">Connect a model →</a>';
    updateModelNotice();
    if (p) renderProviderSwitch(p);
  } catch {
    $("status").innerHTML = '<span class="status-pill">offline</span>';
  }
}

async function refreshAmbientBadge() {
  let host = document.getElementById("ambientBadge");
  if (!host) {
    host = document.createElement("span");
    host.id = "ambientBadge";
    host.style.cssText = "margin-left:12px;font-size:12px;padding:3px 9px;border-radius:10px;border:1px solid var(--line);color:var(--muted);cursor:pointer;user-select:none;white-space:nowrap;";
    host.title = "Ambient context — what the agent sees from your screen. Click to view Activity tab.";
    host.addEventListener("click", () => switchTab("activity"));
    const slot = document.querySelector("header .status")?.parentElement;
    if (slot) slot.appendChild(host);
  }
  try {
    const ctx = await fetchJson("/observations/recent-context?minutes=10");
    const apps = ctx.apps?.length ?? 0;
    const snippets = ctx.snippets?.length ?? 0;
    if (apps === 0 && snippets === 0) {
      host.hidden = true;
      host.textContent = "No recent screen context";
      host.style.color = "var(--muted)";
      host.style.borderColor = "var(--line)";
    } else {
      host.hidden = false;
      const topApp = ctx.apps?.[0]?.app?.split(".").pop() ?? "";
      host.textContent = \`👀 \${apps} app\${apps === 1 ? "" : "s"} · \${snippets} snippet\${snippets === 1 ? "" : "s"}\${topApp ? " · " + topApp : ""}\`;
      host.style.color = "var(--accent)";
      host.style.borderColor = "var(--accent)";
    }
  } catch {
    host.hidden = true;
    host.textContent = "Screen context unavailable";
    host.style.color = "var(--muted)";
    host.style.borderColor = "var(--line)";
  }
}


function renderProviderSwitch(provider) {
  const host = $("providerSwitch");
  if (!host || document.activeElement?.id === "providerSelect") return;
  const avail = provider.available || {};
  const isAvail = (id) => Boolean(
    avail[id]
    || (id === "claude-cli" && avail.claudeCli)
    || (id === "codex-cli" && avail.codexCli)
  );
  const choices = [
    ["auto", "Automatic"],
    ["anthropic", "Anthropic"],
    ["openai", "OpenAI / compatible"],
    ["claude-cli", "Claude Code CLI ($0 API key)"],
    ["codex-cli", "Codex CLI ($0 API key)"],
    ["chatgpt", "ChatGPT plan"],
    ["local", "Local model"]
  ];
  const automaticWouldDisconnect = provider.preference === "on-device"
    && !isAvail("anthropic")
    && !isAvail("openai")
    && !isAvail("claude-cli")
    && !isAvail("codex-cli")
    && !isAvail("chatgpt")
    && !isAvail("local");
  if (!choices.some(([id]) => id === provider.preference)) choices.push([provider.preference, provider.model || "Current model"]);
  host.hidden = false;
  host.innerHTML = '<details><summary>Switch model</summary><label for="providerSelect">Saved providers</label><select id="providerSelect">' + choices.map(([id, label]) =>
    '<option value="' + escapeHtml(id) + '"' + (provider.preference === id ? ' selected' : '') + ((id === "auto" && automaticWouldDisconnect || id !== "auto" && !isAvail(id) && id !== provider.preference) ? ' disabled' : '') + '>' + escapeHtml(label) + '</option>'
  ).join('') + '</select></details>';
  $("providerSelect").onchange = async event => {
    try { await postJson("/admin/provider", { preference: event.target.value }); await refreshHealth(); }
    catch (error) { showToast("Could not switch model: " + error.message, false); await refreshHealth(); }
  };
}

const evt = new EventSource("/events");
evt.addEventListener("message", (e) => {
  try {
    const data = JSON.parse(e.data);
    if (state.tab === "chat" && data.sessionId === state.sessionId) {
      // A dashboard opened while Quick Ask is still working did not make the
      // direct POST and therefore has no response callback of its own. Reload
      // the named session when the daemon announces completion. The old skip
      // left that dashboard showing "pending" forever even though the answer
      // had already been persisted.
      refreshActiveChatSession(data.sessionId, { force: true }).catch(() => {});
    } else {
      refreshSessions();
    }
  } catch {}
});
evt.addEventListener("cron", (e) => {
  // Schedule changes (add/remove) redraw the tab. A run starting or finishing
  // must NOT — refreshCron() re-renders the detail pane from the first job and
  // would wipe the outcome of the run the user is watching.
  let op = null;
  try { op = JSON.parse(e.data ?? "{}").op ?? null; } catch { op = null; }
  if (op === "run" || op === "run-accepted") return;
  if (state.tab === "cron") refreshCron();
});
evt.addEventListener("mcp", (e) => {
  if (state.tab === "mcp" && !composerOpen) refreshMcp();
  // Surface OAuth-required as a system notification if the page is unfocused
  try {
    const data = JSON.parse(e.data);
    if (data.op === "oauth-required" && document.hidden) {
      // Best-effort browser notification
      if ("Notification" in window && Notification.permission === "granted") {
        new Notification("OpenAGI · OAuth required", { body: data.name + " — open the MCP tab to authorize." });
      }
    }
  } catch {}
});

function refreshApprovalSurfaces() {
  refreshApprovalBadge();
  if (state.tab === "approvals") renderApprovals();
  else if (state.tab === "computer-use") renderComputerUse();
  else if (state.tab === "suggestions") renderSuggestions();
}
evt.addEventListener("pending-action", refreshApprovalSurfaces);
evt.addEventListener("pending-action-resolved", refreshApprovalSurfaces);
evt.addEventListener("coding-agents", () => {
  // Do not redraw while someone is composing a reply.
  if (state.tab === "coding-agents" && $("codingRefresh")) $("codingRefresh").textContent = "Refresh status";
});

// New skill candidate proposed by the pattern miner or session miner.
// Refresh the Skills tab if the user is on it; otherwise show a browser
// notification (the Mac app also fires its own native notification — see
// AppState SSE handler).
evt.addEventListener("skill-candidate", (e) => {
  if (state.tab === "skills") refreshSkills(true);
  try {
    const data = JSON.parse(e.data);
    if ("Notification" in window && Notification.permission === "granted") {
      new Notification("OpenAGI learned a new skill candidate", {
        body: (data.name || "untitled") + (data.description ? " — " + data.description : "")
      });
    }
  } catch {}
});

// Proactive suggestion — the observer noticed something it can help with.
// Show as a high-prominence toast (clickable to accept/reject) and fire a
// browser notification so the user sees it even if the dashboard isn't
// foregrounded. The Mac app's SSE delegate will also fire a native
// notification.
evt.addEventListener("proactive-suggestion", (e) => {
  try {
    const data = JSON.parse(e.data);
    const tag = data.category === "mcp" ? "✨ MCP" : data.category === "skill" ? "✨ Skill" : data.category === "automation" ? "✨ Auto" : "✨ FYI";
    const body = (data.title || "Suggestion") + (data.rationale ? " — " + data.rationale : "");
    showToast(tag + ": " + body, true);
    if ("Notification" in window && Notification.permission === "granted") {
      new Notification("OpenAGI noticed something", { body });
    }
  } catch {}
});

// Tasks updated — refresh tasks tab if visible, otherwise quiet.
evt.addEventListener("task-updated", () => {
  if (state.tab === "tasks") renderTasks();
});

// Auto-changed task (observation-driven completion or in-progress).
// Surface as a toast so the user sees what we did and can revert.
evt.addEventListener("task-auto-changed", (e) => {
  try {
    const data = JSON.parse(e.data);
    const verb = data.action === "complete" ? "Completed" : "Started";
    const icon = data.action === "complete" ? "✓" : "▶";
    const conf = data.confidence ? \` (\${Math.round(data.confidence * 100)}%)\` : "";
    // Show which evidence sources corroborated, so an auto-change is never a
    // black box — e.g. "via ocr+rize".
    const srcs = Array.isArray(data.sources) && data.sources.length ? \` · via \${data.sources.join("+")}\` : "";
    showToast(\`\${icon} Auto-\${verb.toLowerCase()}: \${data.title}\${conf}\${data.evidence ? " — " + data.evidence : ""}\${srcs}\`, true);
    if (state.tab === "tasks") renderTasks();
  } catch {}
});

// Morning plan ready — toast + browser notification; refresh Today if open.
evt.addEventListener("daily-plan", (e) => {
  try {
    const data = JSON.parse(e.data);
    showToast("🗓 " + (data.title || "Your day is planned") + (data.body ? " — " + data.body : ""), true);
    if ("Notification" in window && Notification.permission === "granted") {
      new Notification(data.title || "Your day", { body: data.body || "" });
    }
    if (state.tab === "today") renderToday();
  } catch {}
});

// A draft is ready for review — agent finished a draft-only task. Toast +
// refresh Today so the draft card appears immediately.
evt.addEventListener("draft-created", (e) => {
  try {
    const data = JSON.parse(e.data);
    showToast("📝 Draft ready to review: " + (data.title || "untitled"), true);
    if ("Notification" in window && Notification.permission === "granted") {
      new Notification("Draft ready to review", { body: data.title || "" });
    }
    if (state.tab === "today") renderToday();
  } catch {}
});

// Clarification queued — the agent needs your call on a task. Toast +
// refresh the Today tab if it's open so the question appears immediately.
evt.addEventListener("clarification-created", (e) => {
  try {
    const data = JSON.parse(e.data);
    showToast("❓ " + (data.question || "Need your call on a task"), true);
    if ("Notification" in window && Notification.permission === "granted") {
      new Notification("Needs your call", { body: data.question || "" });
    }
    if (state.tab === "today") renderToday();
  } catch {}
});

// Task notification (created, morning digest, or due-date) — toast + browser notif.
evt.addEventListener("task-reminder", (e) => {
  try {
    const data = JSON.parse(e.data);
    const icon = data.kind === "digest" || data.kind === "created" ? "📋 " : "⏰ ";
    showToast(icon + data.title + (data.body ? " — " + data.body : ""), true);
    if ("Notification" in window && Notification.permission === "granted") {
      new Notification(data.title, { body: data.body || "" });
    }
  } catch {}
});

// Cron catch-up: jobs that should've run during a sleep window are
// firing now. Surface a toast so the user knows the system noticed.
evt.addEventListener("cron-catchup", (e) => {
  try {
    const data = JSON.parse(e.data);
    const n = data.count ?? 0;
    const names = (data.jobs ?? []).slice(0, 3).map((j) => j.name).join(", ");
    const extra = (data.jobs?.length ?? 0) > 3 ? " (+" + (data.jobs.length - 3) + " more)" : "";
    const word = n === 1 ? "job" : "jobs";
    const tail = names ? ": " + names : "";
    showToast("✓ Caught up " + n + " missed cron " + word + tail + extra, true);
  } catch {}
});

setInterval(refreshHealth, 5000);
refreshHealth();
refreshApprovalBadge();
setInterval(refreshAmbientBadge, 15000);
refreshAmbientBadge();
// Recovery path for a missed SSE event (dashboard opened after completion,
// laptop wake, EventSource reconnect). Poll only while the selected durable
// request genuinely has no terminal assistant message, so ordinary chat costs
// no background requests.
setInterval(() => {
  if (state.tab !== "chat" || !state.sessionId) return;
  const id = state.activeRequestId || latestChatRequestId(state.messages);
  const outcome = requestState(state.messages, id);
  const waitingForPersistence = !outcome && Boolean(id)
    && CHAT_REQUEST_LIVE_STAGES.includes(state.activeRequestStage);
  if (waitingForPersistence && state.activeRequestMissingSince
      && Date.now() - state.activeRequestMissingSince > CHAT_REQUEST_STALE_MS) {
    state.activeRequestStage = "interrupted";
    state.activeRequestMissingSince = null;
    renderChat();
  } else if (outcome?.status === "pending" || waitingForPersistence) {
    refreshActiveChatSession(state.sessionId).catch(() => {});
  } else if (outcome?.status === "interrupted" && state.activeRequestStage !== "interrupted") {
    state.activeRequestStage = "interrupted";
    renderChat();
  }
}, 2000);

// Honor ?tab=X in URL on first load — notifications + Mac tray menu deep-link
// to specific tabs and we need to land on them. Defaults to chat.
const VALID_TABS = new Set(${JSON.stringify([
  "chat", "get-started", "supervisor", "tasks", "review", "approvals", "memory", "cron",
  "skills", "mcp", "integrations", "agents", "coding-agents", "nodes", "channels",
  "budget", "outcomes", "scrutiny", "health", "activity", "suggestions", "computer-use",
  "today", "plugins", ...dashboardPlugins.map((plugin) => plugin.id)
])});
const initialTab = (() => {
  try {
    const t = new URLSearchParams(window.location.search).get("tab");
    return t && VALID_TABS.has(t) ? t : "chat";
  } catch { return "chat"; }
})();
// ?session=<id> rides along with ?tab=chat when the Quick Ask popover hands a
// conversation over. Resolved AFTER switchTab so the chat tab, its sidebar and
// its composer already exist; landing on a different tab ignores it entirely.
// This runs off the URL rather than any in-page state, so it works the same
// whether the dashboard was closed, already open on Tasks, or already open on
// a different chat session — every click is a fresh navigation.
const initialSession = deepLinkSessionId(window.location.search);
const initialRequest = deepLinkRequestId(window.location.search);
(async () => {
  await switchTab(initialTab, { historyMode: "replace" });
  if (initialTab === "chat" && initialSession) await openSessionDeepLink(initialSession, initialRequest);
})();
</script>
</body>
</html>`;
}
