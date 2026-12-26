// Owner-controlled, per-agent Paseo settings. This module deliberately keeps
// settings separate from permission-card answers: changing a setting never
// resolves, clears, or approves a pending request.
import { clampText, parsePaseoThreadKey } from "./contracts.js";
import { hostApi, withPaseo } from "./sources/paseo.js";

const SETTING_NAMES = new Set(["model", "reasoningEffort", "permissions", "serviceTier"]);
const PERMISSION_WORDS = /permission|approval|sandbox|tool.?policy/i;
const BUSY_STATUSES = new Set(["running", "initializing"]);
const SETTINGS_TOTAL_TIMEOUT_MS = 25_000;
const SETTINGS_STEP_TIMEOUT_MS = 12_000;
const PROVIDER_CATALOG_TTL_MS = 5 * 60 * 1000;
const PROVIDER_CATALOG_MAX_ENTRIES = 200;
const DEFAULT_CATALOG_CACHE_SCOPE = {};
const PROVIDER_CATALOG_CACHES = new WeakMap();

function catalogCacheForFactory(factory) {
  const scope = typeof factory === "function" ? factory : DEFAULT_CATALOG_CACHE_SCOPE;
  let cache = PROVIDER_CATALOG_CACHES.get(scope);
  if (!cache) {
    cache = new Map();
    PROVIDER_CATALOG_CACHES.set(scope, cache);
  }
  return cache;
}

export function clearPaseoProviderCatalogCache(factory = null) {
  catalogCacheForFactory(factory).clear();
}

function catalogCacheKey(serverId, agent) {
  return `${clean(serverId) || "local"}|${clean(agent?.cwd, 400) || ""}|${providerFamily(agent?.provider).toLowerCase()}`;
}

function readCachedProviderCatalog(cache, key, now = Date.now()) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (now - entry.cachedAt >= PROVIDER_CATALOG_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return entry.snapshot;
}

function writeCachedProviderCatalog(cache, key, snapshot, provider, now = Date.now()) {
  if (!providerModelCatalog(snapshot, provider).length) return;
  if (cache.size >= PROVIDER_CATALOG_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, { snapshot, cachedAt: now });
}

async function withBoundedTimeout(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function boundedSettingsConfig(config) {
  const paseo = config?.paseo ?? {};
  const configured = Number(paseo.timeoutMs);
  const timeoutMs = Number.isFinite(configured) && configured > 0
    ? Math.min(configured, SETTINGS_TOTAL_TIMEOUT_MS)
    : SETTINGS_TOTAL_TIMEOUT_MS;
  return { ...config, paseo: { ...paseo, timeoutMs } };
}

function clean(value, max = 160) {
  const text = String(value ?? "").trim();
  return text ? clampText(text, max) : null;
}

function choice(id, label, extra = {}) {
  const value = clean(id, 160);
  if (!value) return null;
  return { id: value, label: clean(label, 160) || value, ...extra };
}

function providerFamily(provider) {
  const raw = String(provider ?? "");
  return raw.includes("/") ? raw.slice(0, raw.indexOf("/")) : raw;
}

function providerModelCatalog(snapshot, provider) {
  const family = providerFamily(provider).toLowerCase();
  const entry = (snapshot?.entries ?? []).find((item) => String(item?.provider ?? "").toLowerCase() === family);
  return Array.isArray(entry?.models) ? entry.models : [];
}

function findPermissionFeature(agent) {
  const controls = Array.isArray(agent?.controls) ? agent.controls : [];
  const optionControl = controls.find((item) => item?.type === "select" && PERMISSION_WORDS.test(`${item.key} ${item.label}`));
  if (optionControl) return {
    id: clean(optionControl.key),
    label: clean(optionControl.label),
    value: clean(agent?.options?.[optionControl.key]),
    options: (optionControl.choices ?? []).map((item) => choice(item?.value, item?.label, item?.description ? { description: clean(item.description, 240) } : {})).filter(Boolean),
    write: "options"
  };
  const features = Array.isArray(agent?.features) ? agent.features : [];
  const feature = features.find((item) => item?.type === "select" && PERMISSION_WORDS.test(`${item.id} ${item.label}`));
  if (feature) return {
    id: clean(feature.id),
    label: clean(feature.label),
    value: clean(feature.value),
    options: (feature.options ?? []).map((item) => choice(item?.id, item?.label, item?.description ? { description: clean(item.description, 240) } : {})).filter(Boolean),
    write: "feature"
  };
  // Codex / Claude Paseo hosts expose per-session permission levels via
  // `availableModes` + `currentModeId` (e.g. `auto`, `auto-review`, `full-access`
  // or `default`, `acceptEdits`, `bypassPermissions`, `plan`) rather than as a
  // feature/control select. Expose those directly so owners can switch modes.
  const modes = Array.isArray(agent?.availableModes) ? agent.availableModes : [];
  const modeOptions = modes
    .map((item) => choice(item?.id, item?.label, item?.description ? { description: clean(item.description, 240) } : {}))
    .filter(Boolean);
  if (modeOptions.length >= 2) {
    const currentMode = clean(agent?.currentModeId ?? agent?.modeId ?? agent?.runtimeInfo?.modeId);
    return {
      id: "__modeId__",
      label: "Permissions",
      value: currentMode,
      options: modeOptions,
      write: "mode"
    };
  }
  return null;
}

function findServiceTierFeature(agent) {
  const controls = Array.isArray(agent?.controls) ? agent.controls : [];
  const features = Array.isArray(agent?.features) ? agent.features : [];
  const feature = features.find((item) => item?.type === "select" && item?.id === "service_tier");
  const optionControl = controls.find((item) => item?.type === "select" && item?.key === "service_tier");
  if (optionControl) return {
    id: clean(optionControl.key),
    label: clean(optionControl.label),
    value: clean(agent?.options?.[optionControl.key]) ?? clean(feature?.value) ?? clean(optionControl.defaultValue),
    options: (optionControl.choices ?? []).map((item) => choice(item?.value, item?.label, item?.description ? { description: clean(item.description, 240) } : {})).filter(Boolean),
    write: "options"
  };
  if (feature) return {
    id: clean(feature.id),
    label: clean(feature.label),
    value: clean(feature.value),
    options: (feature.options ?? []).map((item) => choice(item?.id, item?.label, item?.description ? { description: clean(item.description, 240) } : {})).filter(Boolean),
    write: "feature"
  };
  return null;
}

function settingsFingerprint(agent) {
  return [
    agent?.id,
    agent?.updatedAt,
    agent?.status,
    agent?.activeTurn?.turnId ?? null,
    agent?.model ?? null,
    agent?.effectiveThinkingOptionId ?? agent?.thinkingOptionId ?? null,
    agent?.currentModeId ?? agent?.modeId ?? agent?.runtimeInfo?.modeId ?? null,
    agent?.features ?? agent?.controls ?? null,
    agent?.options ?? null
  ].map((value) => JSON.stringify(value)).join("|");
}

function providerChoices(snapshot, agent) {
  const models = providerModelCatalog(snapshot, agent?.provider);
  const current = clean(agent?.model);
  const modelChoices = models.map((item) => {
    const thinkingOptions = Array.isArray(item?.thinkingOptions)
      ? item.thinkingOptions.map((opt) => choice(opt?.id, opt?.label, opt?.description ? { description: clean(opt.description, 240) } : {})).filter(Boolean)
      : [];
    return choice(item?.id, item?.label, {
      ...(item?.isSelectable === false ? { selectable: false } : {}),
      thinkingOptions
    });
  }).filter(Boolean);
  if (current && !modelChoices.some((item) => item.id === current)) modelChoices.unshift(choice(current, current, { selectable: false }));
  const selected = models.find((item) => String(item?.id) === current) ?? null;
  const effortOptions = (selected?.thinkingOptions ?? []).map((item) => choice(item?.id, item?.label, item?.description ? { description: clean(item.description, 240) } : {})).filter(Boolean);
  const currentEffort = clean(agent?.effectiveThinkingOptionId ?? agent?.thinkingOptionId);
  if (currentEffort && !effortOptions.some((item) => item.id === currentEffort)) effortOptions.unshift(choice(currentEffort, currentEffort, { selectable: false }));
  return { modelChoices, effortOptions };
}

export function summarizePaseoSettings(agent, { serverId, providerSnapshot = null, mutation = null, catalogError = null } = {}) {
  const permission = findPermissionFeature(agent);
  const serviceTier = findServiceTierFeature(agent);
  const { modelChoices, effortOptions } = providerChoices(providerSnapshot, agent);
  const hasSelectableModel = modelChoices.some((item) => item.selectable !== false);
  const hasSelectableEffort = effortOptions.some((item) => item.selectable !== false);
  const busy = Boolean(agent?.activeTurn) || BUSY_STATUSES.has(agent?.status);
  const pending = Array.isArray(agent?.pendingPermissions) && agent.pendingPermissions.length > 0;
  const supported = {
    model: modelChoices,
    reasoningEffort: effortOptions,
    permissions: permission?.options ?? [],
    serviceTier: serviceTier?.options ?? []
  };
  const current = {
    model: clean(agent?.model),
    reasoningEffort: clean(agent?.effectiveThinkingOptionId ?? agent?.thinkingOptionId),
    permissions: permission?.value ?? null,
    serviceTier: serviceTier?.value ?? null
  };
  const unavailable = {};
  if (catalogError && !hasSelectableModel) {
    unavailable.model = `Couldn't load selectable models from the Paseo host (${catalogError}). Retry to try again.`;
  } else if (!modelChoices.length) {
    unavailable.model = "The Paseo host did not expose selectable models for this provider.";
  }
  if (catalogError && !hasSelectableEffort) {
    unavailable.reasoningEffort = `Couldn't load reasoning-effort choices from the Paseo host (${catalogError}). Retry to try again.`;
  } else if (!effortOptions.length) {
    unavailable.reasoningEffort = "This provider/model did not expose reasoning-effort choices.";
  }
  if (!permission) unavailable.permissions = "This provider did not expose a per-session permission control.";
  if (!serviceTier) unavailable.serviceTier = "This provider did not expose a per-session speed tier control.";
  if (mutation) {
    if (!mutation.model) unavailable.model ??= "This Paseo host does not expose a safe per-session model mutation API.";
    if (!mutation.reasoningEffort) unavailable.reasoningEffort ??= "This Paseo host does not expose a safe per-session reasoning-effort mutation API.";
    if (!mutation.permissions) unavailable.permissions ??= "This Paseo host does not expose a safe per-session permission mutation API.";
    if (!mutation.serviceTier) unavailable.serviceTier ??= "This Paseo host does not expose a safe per-session speed tier mutation API.";
  }
  return {
    status: pending ? "pending" : busy ? "busy" : "ready",
    provider: clean(agent?.provider),
    serverId: clean(serverId),
    agentId: clean(agent?.id),
    updatedAt: agent?.updatedAt ?? null,
    targetFingerprint: settingsFingerprint(agent),
    authoritative: true,
    current,
    supported,
    unavailable,
    ...(catalogError ? { catalogError, retryable: true } : {}),
    pendingPermissionCount: Array.isArray(agent?.pendingPermissions) ? agent.pendingPermissions.length : 0,
    activeTurn: agent?.activeTurn ? { turnId: clean(agent.activeTurn.turnId), startedAt: agent.activeTurn.startedAt ?? null } : null,
    takesEffect: busy ? "Changes are available after the active turn finishes; no restart is performed." : "The next turn uses the confirmed settings."
  };
}

function requestedPatch(body) {
  const patch = {};
  if (!body || typeof body !== "object") return patch;
  for (const name of SETTING_NAMES) {
    if (Object.prototype.hasOwnProperty.call(body, name)) patch[name] = typeof body[name] === "string" ? body[name].trim() : body[name];
  }
  return patch;
}

// Tool clients sometimes echo the whole form. A read-only current value is
// not necessarily a selectable value (especially on custom Codex profiles).
export function changedPaseoSettings(patch, current = {}) {
  const changingModel = patch.model !== undefined && patch.model !== current?.model;
  return Object.fromEntries(Object.entries(patch).filter(([key, value]) =>
    typeof value !== "string" || !value || value !== current?.[key]
    || (key === "reasoningEffort" && changingModel)
  ));
}

function validatePatch(patch, settings) {
  const errors = [];
  for (const [name, value] of Object.entries(patch)) {
    if (typeof value !== "string" || !value) { errors.push(`${name} must be a non-empty supported choice.`); continue; }
    const choices = settings.supported?.[name] ?? [];
    if (!choices.some((item) => item.id === value && item.selectable !== false)) errors.push(`${name} is not supported by this Paseo host/provider.`);
  }
  return errors;
}

async function refreshedTarget(api, agentId) {
  const ref = api?.agents?.ref?.(agentId);
  if (!ref || typeof ref.refresh !== "function") return { ref, agent: ref?.current?.() ?? null };
  const result = await withBoundedTimeout(ref.refresh(), SETTINGS_STEP_TIMEOUT_MS, "Paseo session refresh timed out.");
  return { ref, agent: result?.agent ?? ref.current?.() ?? null };
}

async function readWithApi(api, serverId, agentId, { bypassCatalogCache = false, catalogCache = null } = {}) {
  const { ref, agent } = await refreshedTarget(api, agentId);
  if (!agent || String(agent.id) !== String(agentId)) return { ok: false, status: "wrong-target", detail: "Paseo returned a different session than requested." };
  const cache = catalogCache ?? catalogCacheForFactory(null);
  const cacheKey = catalogCacheKey(serverId, agent);
  let providerSnapshot = bypassCatalogCache ? null : readCachedProviderCatalog(cache, cacheKey);
  let catalogError = null;
  if (!providerSnapshot) {
    try {
      if (typeof api?.providers?.snapshot === "function") {
        providerSnapshot = await withBoundedTimeout(
          api.providers.snapshot({ cwd: agent.cwd }),
          SETTINGS_STEP_TIMEOUT_MS,
          "Paseo provider snapshot timed out."
        );
      }
      if ((!providerSnapshot || !Array.isArray(providerSnapshot.entries) || providerSnapshot.entries.length === 0)
        && typeof api?.providers?.waitForReady === "function") {
        providerSnapshot = await withBoundedTimeout(
          api.providers.waitForReady({ cwd: agent.cwd, timeoutMs: SETTINGS_STEP_TIMEOUT_MS }),
          SETTINGS_STEP_TIMEOUT_MS + 500,
          "Paseo provider catalog wait timed out."
        );
      }
      if ((!providerSnapshot || !Array.isArray(providerSnapshot.entries) || providerSnapshot.entries.length === 0)
        && typeof api?.providers?.listModels === "function") {
        const models = await withBoundedTimeout(
          api.providers.listModels(providerFamily(agent.provider), { cwd: agent.cwd }),
          SETTINGS_STEP_TIMEOUT_MS,
          "Paseo provider model list timed out."
        );
        providerSnapshot = { entries: [{ provider: providerFamily(agent.provider), models: models?.models ?? models?.entries ?? [] }] };
      }
      if (providerSnapshot) {
        writeCachedProviderCatalog(cache, cacheKey, providerSnapshot, agent.provider);
      }
    } catch (err) {
      catalogError = clampText(String(err?.message ?? "Provider model catalog request failed."), 200);
    }
  }
  const atomic = typeof ref?.applyConfig === "function"
    || typeof api?.agents?.applyConfig === "function"
    || typeof api?.applyAgentConfig === "function";
  const permissionFeature = findPermissionFeature(agent);
  const canSetMode = typeof ref?.setMode === "function" || typeof api?.agents?.setMode === "function" || typeof api?.setAgentMode === "function";
  const mutation = {
    model: atomic || typeof ref?.setModel === "function" || typeof api?.agents?.setModel === "function" || typeof api?.setAgentModel === "function",
    reasoningEffort: atomic || typeof ref?.setThinkingOption === "function" || typeof api?.agents?.setThinkingOption === "function" || typeof api?.setAgentThinkingOption === "function",
    permissions: permissionFeature?.write === "mode"
      ? canSetMode
      : (atomic || typeof ref?.setFeature === "function" || typeof api?.agents?.setFeature === "function" || typeof api?.setAgentFeature === "function" || typeof ref?.setOptions === "function"),
    serviceTier: atomic || typeof ref?.setOptions === "function" || typeof ref?.setFeature === "function" || typeof api?.agents?.setFeature === "function" || typeof api?.setAgentFeature === "function"
  };
  return { ok: true, ref, agent, providerSnapshot, settings: summarizePaseoSettings(agent, { serverId, providerSnapshot, mutation, catalogError }) };
}

export async function readPaseoSessionSettings(config, { serverId, agentId, factory } = {}) {
  if (!config?.paseo?.enabled) return { ok: false, status: "unavailable", detail: "Paseo is not configured." };
  if (!serverId || !agentId) return { ok: false, status: "wrong-target", detail: "Choose one exact Paseo session." };
  const catalogCache = catalogCacheForFactory(factory);
  try {
    return await withPaseo(boundedSettingsConfig(config), async (client) => {
      const api = await withBoundedTimeout(hostApi(client, serverId), SETTINGS_STEP_TIMEOUT_MS, "Paseo host lookup timed out.");
      return readWithApi(api, serverId, agentId, { catalogCache });
    }, factory);
  } catch (error) {
    return {
      ok: false,
      status: "unavailable",
      detail: clampText(String(error?.message ?? "Paseo session settings timed out."), 240)
    };
  }
}

async function invokeMutation(api, ref, agentId, patch, permissionFeatureId, { serviceTierFeatureId = null, permissionWrite = null, serviceTierWrite = null } = {}) {
  // Prefer one host-supported atomic operation. There is deliberately no
  // prompt, reload, approval-card click, or other compatibility workaround.
  const featureValues = {};
  const optionValues = {};
  const modePermission = patch.permissions !== undefined && permissionWrite === "mode" ? patch.permissions : null;
  if (patch.permissions !== undefined && permissionFeatureId && permissionWrite !== "mode") {
    if (permissionWrite === "options") optionValues[permissionFeatureId] = patch.permissions;
    else featureValues[permissionFeatureId] = patch.permissions;
  }
  if (patch.serviceTier !== undefined && serviceTierFeatureId) {
    if (serviceTierWrite === "options") optionValues[serviceTierFeatureId] = patch.serviceTier;
    else featureValues[serviceTierFeatureId] = patch.serviceTier;
  }
  const config = {
    ...(patch.model !== undefined ? { modelId: patch.model } : {}),
    ...(patch.reasoningEffort !== undefined ? { thinkingOptionId: patch.reasoningEffort } : {}),
    ...(Object.keys(featureValues).length ? { featureValues } : {}),
    ...(Object.keys(optionValues).length ? { options: optionValues } : {})
  };
  const atomic = ref?.applyConfig ?? api?.agents?.applyConfig ?? api?.applyAgentConfig;
  if (typeof atomic === "function" && Object.keys(config).length > 0 && !modePermission) {
    if (ref?.applyConfig === atomic) await atomic.call(ref, config);
    else await atomic.call(api?.agents?.applyConfig === atomic ? api.agents : api, agentId, config);
    return;
  }
  const operations = [];
  const add = (refFn, apiFn, rootFn, refArgs, apiArgs, rootArgs) => {
    if (typeof refFn === "function") operations.push([ref, refFn, refArgs]);
    else if (typeof apiFn === "function") operations.push([api.agents, apiFn, apiArgs]);
    else if (typeof rootFn === "function") operations.push([api, rootFn, rootArgs]);
    else operations.push([null, null, []]);
  };
  if (typeof atomic === "function" && Object.keys(config).length > 0) {
    if (ref?.applyConfig === atomic) operations.push([ref, atomic, [config]]);
    else operations.push([api?.agents?.applyConfig === atomic ? api.agents : api, atomic, [agentId, config]]);
  } else {
    if (patch.model !== undefined) add(ref?.setModel, api?.agents?.setModel, api?.setAgentModel,
      [patch.model], [agentId, patch.model], [agentId, patch.model]);
    if (patch.reasoningEffort !== undefined) add(ref?.setThinkingOption, api?.agents?.setThinkingOption, api?.setAgentThinkingOption,
      [patch.reasoningEffort], [agentId, patch.reasoningEffort], [agentId, patch.reasoningEffort]);
  }
  // Paseo 0.16+ exposes provider controls (permissions, speed tier) through the
  // handle's options API; mode-backed permissions use `setMode`.
  const optionsPatch = {};
  if (modePermission !== null) {
    add(ref?.setMode, api?.agents?.setMode, api?.setAgentMode,
      [modePermission], [agentId, modePermission], [agentId, modePermission]);
  } else if (patch.permissions !== undefined && typeof atomic !== "function") {
    if (permissionFeatureId && typeof ref?.setOptions === "function") {
      optionsPatch[permissionFeatureId] = patch.permissions;
    } else {
      add(ref?.setFeature, api?.agents?.setFeature, api?.setAgentFeature,
        [permissionFeatureId, patch.permissions], [agentId, permissionFeatureId, patch.permissions], [agentId, permissionFeatureId, patch.permissions]);
    }
  }
  if (patch.serviceTier !== undefined && typeof atomic !== "function") {
    if (serviceTierFeatureId && typeof ref?.setOptions === "function") {
      optionsPatch[serviceTierFeatureId] = patch.serviceTier;
    } else {
      add(ref?.setFeature, api?.agents?.setFeature, api?.setAgentFeature,
        [serviceTierFeatureId, patch.serviceTier], [agentId, serviceTierFeatureId, patch.serviceTier], [agentId, serviceTierFeatureId, patch.serviceTier]);
    }
  }
  if (Object.keys(optionsPatch).length > 0) {
    operations.push([ref, ref.setOptions, [optionsPatch]]);
  }
  if (operations.some(([owner, fn]) => !owner || typeof fn !== "function")) throw new Error("This Paseo host does not expose a safe per-session settings mutation API.");
  for (const [owner, fn, args] of operations) await fn.apply(owner, args);
}

export async function applyPaseoSessionSettings(config, { serverId, agentId, body, factory } = {}) {
  if (body?.confirmed !== true) return { ok: false, status: "unauthorized", detail: "An explicit owner confirmation is required." };
  if (!config?.paseo?.enabled) return { ok: false, status: "unavailable", detail: "Paseo is not configured." };
  const requested = requestedPatch(body);
  if (!Object.keys(requested).length) return { ok: false, status: "invalid", detail: "Choose a model, reasoning effort, speed tier, or permission setting." };
  const catalogCache = catalogCacheForFactory(factory);
  try {
  return await withPaseo(boundedSettingsConfig(config), async (client) => {
    const api = await withBoundedTimeout(hostApi(client, serverId), SETTINGS_STEP_TIMEOUT_MS, "Paseo host lookup timed out.");
    const before = await readWithApi(api, serverId, agentId, { catalogCache });
    if (!before.ok) return before;
    if (body.targetFingerprint && body.targetFingerprint !== before.settings.targetFingerprint) return { ok: false, status: "stale-target", detail: "The session changed since it was read. Refresh before changing settings." };
    if (before.settings.status === "pending") return { ok: false, status: "pending", settings: before.settings, detail: "A pending permission request must be answered in its card; settings cannot clear or approve it." };
    if (before.settings.status === "busy") return { ok: false, status: "busy", settings: before.settings, detail: "The session has an active turn. Settings take effect after it finishes; no restart was performed." };
    const patch = changedPaseoSettings(requested, before.settings.current);
    if (!Object.keys(patch).length) return { ok: true, status: "unchanged", settings: before.settings, detail: "The requested settings are already active." };
    let validationSettings = before.settings;
    if (patch.model !== undefined && patch.reasoningEffort !== undefined) {
      const requestedModel = providerModelCatalog(before.providerSnapshot, before.agent.provider)
        .find((item) => String(item?.id) === patch.model);
      const requestedEffortOptions = Array.isArray(requestedModel?.thinkingOptions)
        ? requestedModel.thinkingOptions.map((item) => choice(item?.id, item?.label, item?.description ? { description: clean(item.description, 240) } : {})).filter(Boolean)
        : [];
      validationSettings = {
        ...before.settings,
        supported: { ...before.settings.supported, reasoningEffort: requestedEffortOptions }
      };
    }
    const errors = validatePatch(patch, validationSettings);
    if (errors.length) {
      catalogCache.delete(catalogCacheKey(serverId, before.agent));
      return { ok: false, status: "unsupported", settings: before.settings, detail: errors.join(" ") };
    }
    const permission = findPermissionFeature(before.agent);
    const serviceTier = findServiceTierFeature(before.agent);
    try {
      await invokeMutation(api, before.ref, agentId, patch, permission?.id, {
        serviceTierFeatureId: serviceTier?.id ?? null,
        permissionWrite: permission?.write ?? null,
        serviceTierWrite: serviceTier?.write ?? null
      });
    } catch (error) {
      catalogCache.delete(catalogCacheKey(serverId, before.agent));
      return { ok: false, status: "failed", settings: before.settings, detail: clampText(String(error?.message ?? "Paseo rejected the settings change."), 240) };
    }
    const after = await readWithApi(api, serverId, agentId, { catalogCache });
    if (!after.ok) return { ok: false, status: "unconfirmed", detail: "Paseo accepted a settings request but the target could not be read back." };
    const mismatch = Object.entries(patch).find(([name, value]) => after.settings.current?.[name] !== value);
    if (mismatch) return { ok: false, status: "unconfirmed", settings: after.settings, detail: `Paseo did not confirm the requested ${mismatch[0]} setting.` };
    return { ok: true, status: "applied", settings: after.settings, detail: after.settings.takesEffect };
  }, factory);
  } catch (error) {
    return {
      ok: false,
      status: "unavailable",
      detail: clampText(String(error?.message ?? "Paseo session settings update timed out."), 240)
    };
  }
}

export function parsePaseoSettingsTarget(threadKey) {
  return parsePaseoThreadKey(threadKey);
}

// Explicit owner-triggered permission upgrade after approving a non-red-line
// permission prompt ("Allow & Full Access"). Unlike `applyPaseoSessionSettings`,
// this intentionally runs right after a permission approval while the session
// resumes its active turn, using Paseo's `setMode` / permission control API.
export async function upgradePaseoSessionToFullAccess(config, { serverId, agentId, targetModeId = null, factory } = {}) {
  if (!config?.paseo?.enabled) return { ok: false, status: "unavailable", detail: "Paseo is not configured." };
  if (!serverId || !agentId) return { ok: false, status: "wrong-target", detail: "Missing Paseo target." };
  return withPaseo(config, async (client) => {
    const api = await hostApi(client, serverId);
    const { ref, agent } = await refreshedTarget(api, agentId);
    if (!agent || String(agent.id) !== String(agentId)) {
      return { ok: false, status: "wrong-target", detail: "Paseo returned a different session than requested." };
    }
    const perm = findPermissionFeature(agent);
    const chosen = perm
      ? pickPermissionChoice(perm.options, "bypass", targetModeId)
      : (targetModeId ? { id: targetModeId, label: targetModeId } : null);
    if (!chosen?.id) {
      return { ok: false, status: "unsupported", detail: "This session does not expose a Full Access / bypass permission mode." };
    }
    if (perm?.value && perm.value.toLowerCase() === chosen.id.toLowerCase()) {
      return { ok: true, status: "already-set", modeId: chosen.id, label: chosen.label, detail: `Session is already in ${chosen.label}.` };
    }
    try {
      await invokeMutation(api, ref, agentId, { permissions: chosen.id }, perm?.id ?? "__modeId__", {
        permissionWrite: perm?.write ?? "mode"
      });
    } catch (error) {
      return { ok: false, status: "failed", detail: clampText(String(error?.message ?? "Paseo rejected the mode switch."), 240) };
    }
    return { ok: true, status: "applied", modeId: chosen.id, label: chosen.label, detail: `Switched session to ${chosen.label}.` };
  }, factory);
}

const BYPASS_PERMISSION_IDS = ["bypassPermissions", "full-access", "full", "bypass", "danger-full-access"];
const ASK_PERMISSION_IDS = ["default", "ask", "always-ask", "always_ask", "prompt"];
const AUTO_PERMISSION_IDS = ["auto", "auto-review", "acceptEdits", "accept-edits", "workspace-write"];
const PLAN_PERMISSION_IDS = ["plan", "read-only", "read_only", "readonly"];

function permissionFamilyForModeId(modeId) {
  const lower = String(modeId ?? "").trim().toLowerCase();
  if (!lower) return null;
  if (BYPASS_PERMISSION_IDS.some((id) => id.toLowerCase() === lower)) return "bypass";
  if (ASK_PERMISSION_IDS.some((id) => id.toLowerCase() === lower)) return "ask";
  if (AUTO_PERMISSION_IDS.some((id) => id.toLowerCase() === lower)) return "auto";
  if (PLAN_PERMISSION_IDS.some((id) => id.toLowerCase() === lower)) return "plan";
  return null;
}

function pickPermissionChoice(options = [], permissionMode = "bypass", explicitModeId = null) {
  const list = Array.isArray(options) ? options : [];
  if (!list.length) return null;
  if (explicitModeId) {
    const exact = list.find((o) => String(o.id).toLowerCase() === String(explicitModeId).toLowerCase());
    if (exact) return exact;
    const explicitFamily = permissionFamilyForModeId(explicitModeId);
    if (!explicitFamily) return null;
    const familyIds = explicitFamily === "ask"
      ? ASK_PERMISSION_IDS
      : explicitFamily === "auto"
        ? AUTO_PERMISSION_IDS
        : explicitFamily === "plan"
          ? PLAN_PERMISSION_IDS
          : BYPASS_PERMISSION_IDS;
    for (const id of familyIds) {
      const hit = list.find((o) => String(o.id).toLowerCase() === id.toLowerCase());
      if (hit) return hit;
    }
    if (explicitFamily === "bypass") {
      return list.find((o) => /bypass|full[- ]?access/i.test(`${o.id} ${o.label}`)) ?? null;
    }
    return null;
  }
  const preferred = permissionMode === "ask"
    ? ASK_PERMISSION_IDS
    : permissionMode === "auto"
      ? AUTO_PERMISSION_IDS
      : BYPASS_PERMISSION_IDS;
  for (const id of preferred) {
    const hit = list.find((o) => String(o.id).toLowerCase() === id.toLowerCase());
    if (hit) return hit;
  }
  if (permissionMode === "bypass") {
    return list.find((o) => /bypass|full[- ]?access/i.test(`${o.id} ${o.label}`)) ?? null;
  }
  return null;
}

// Post-create verification & enforcement for newly created Paseo sessions.
// `api.agents.create` may accept `config.modeId` / `config.thinkingOptionId`
// while the underlying provider host silently defaults to `medium` effort or
// restrictive `controls`/`options`/`features` permissions. This verifies the
// live snapshot immediately after create and applies any missing setting via
// Paseo's per-session controls API. Never clears or approves pending requests.
export async function enforceCreatedPaseoSessionSettings(
  api,
  handle,
  agentId,
  desiredConfig = {},
  { permissionMode = "bypass", explicitModeId = null } = {}
) {
  const ref = api?.agents?.ref?.(agentId) ?? handle ?? null;
  let snap = typeof handle?.current === "function" ? handle.current() : (typeof ref?.current === "function" ? ref.current() : null);
  if ((!snap || (!snap.controls && !snap.features && !snap.modeId && !snap.thinkingOptionId && !snap.effectiveThinkingOptionId))
    && typeof ref?.refresh === "function") {
    try {
      const refreshed = await ref.refresh();
      snap = refreshed?.agent ?? (typeof ref.current === "function" ? ref.current() : snap);
    } catch { /* best-effort readback */ }
  }

  const desiredEffort = clean(desiredConfig?.thinkingOptionId);
  const explicitMode = clean(explicitModeId);
  const desiredModeId = explicitMode ?? clean(desiredConfig?.modeId);
  const applied = [];
  const errors = [];

  const currentEffort = clean(snap?.effectiveThinkingOptionId ?? snap?.thinkingOptionId);
  const currentModeId = clean(snap?.modeId ?? snap?.currentModeId);
  const permissionControl = snap ? findPermissionFeature(snap) : null;
  // Only honor a modeId override for permission-control selection when the
  // caller explicitly requested a mode; provider-inferred modes (e.g. Codex
  // resolving "ask" -> "auto") must defer to the owner's `permissionMode`.
  const desiredPermChoice = permissionControl
    ? pickPermissionChoice(permissionControl.options, permissionMode, explicitMode)
    : null;

  const needsEffortPatch = Boolean(desiredEffort && (!currentEffort || currentEffort.toLowerCase() !== desiredEffort.toLowerCase()));
  const needsPermControlPatch = Boolean(
    permissionControl
    && desiredPermChoice
    && (!permissionControl.value || permissionControl.value.toLowerCase() !== desiredPermChoice.id.toLowerCase())
  );
  const needsModePatch = Boolean(
    desiredModeId
    && !desiredPermChoice
    && (!currentModeId || currentModeId.toLowerCase() !== desiredModeId.toLowerCase())
  );

  if (needsEffortPatch || needsPermControlPatch || needsModePatch) {
    const hasAtomicMutator = typeof (ref?.applyConfig ?? api?.agents?.applyConfig ?? api?.applyAgentConfig) === "function";
    let permControlApplied = false;
    if (hasAtomicMutator && (needsEffortPatch || needsPermControlPatch)) {
      const patch = {
        ...(needsEffortPatch ? { reasoningEffort: desiredEffort } : {}),
        ...(needsPermControlPatch ? { permissions: desiredPermChoice.id } : {})
      };
      try {
        await invokeMutation(api, ref, agentId, patch, permissionControl?.id ?? null, {
          permissionWrite: permissionControl?.write ?? null
        });
        if (needsEffortPatch) applied.push(`reasoningEffort=${desiredEffort}`);
        if (needsPermControlPatch) {
          applied.push(`permissions=${desiredPermChoice.id}`);
          permControlApplied = true;
        }
      } catch (err) {
        errors.push(clampText(String(err?.message ?? err), 160));
      }
    } else {
      // Without an atomic applyConfig API, attempt supported effort and
      // permission repairs independently so an unsupported effort mutator
      // never blocks a supported permission correction (or vice versa).
      if (needsEffortPatch) {
        try {
          await invokeMutation(api, ref, agentId, { reasoningEffort: desiredEffort }, permissionControl?.id ?? null);
          applied.push(`reasoningEffort=${desiredEffort}`);
        } catch (err) {
          errors.push(clampText(String(err?.message ?? err), 160));
        }
      }
      if (needsPermControlPatch) {
        try {
          await invokeMutation(api, ref, agentId, { permissions: desiredPermChoice.id }, permissionControl?.id ?? null, {
            permissionWrite: permissionControl?.write ?? null
          });
          applied.push(`permissions=${desiredPermChoice.id}`);
          permControlApplied = true;
        } catch (err) {
          errors.push(clampText(String(err?.message ?? err), 160));
        }
      }
    }
    const shouldAttemptModePatch = Boolean(
      desiredModeId
      && !desiredPermChoice
      && !permControlApplied
      && (!currentModeId || currentModeId.toLowerCase() !== desiredModeId.toLowerCase())
    );
    if (shouldAttemptModePatch) {
      const setMode = ref?.setMode ?? api?.agents?.setMode ?? api?.setAgentMode;
      if (typeof setMode === "function") {
        try {
          if (ref?.setMode === setMode) await setMode.call(ref, desiredModeId);
          else await setMode.call(api?.agents?.setMode === setMode ? api.agents : api, agentId, desiredModeId);
          applied.push(`modeId=${desiredModeId}`);
        } catch (err) {
          errors.push(clampText(String(err?.message ?? err), 160));
        }
      }
    }
    if (applied.length > 0 && typeof ref?.refresh === "function") {
      try {
        const after = await ref.refresh();
        snap = after?.agent ?? (typeof ref.current === "function" ? ref.current() : snap);
      } catch { /* best-effort verify */ }
    } else if (applied.length > 0 && typeof handle?.current === "function") {
      try { snap = handle.current() ?? snap; } catch { /* ignore */ }
    }
  }

  const finalEffort = clean(snap?.effectiveThinkingOptionId ?? snap?.thinkingOptionId);
  const finalModeId = clean(snap?.modeId ?? snap?.currentModeId);
  const finalPerm = snap ? findPermissionFeature(snap)?.value ?? null : null;
  const mismatch = [];
  if (desiredEffort) {
    if (!finalEffort) {
      mismatch.push(`effort requested ${desiredEffort}, readback unconfirmed`);
    } else if (finalEffort.toLowerCase() !== desiredEffort.toLowerCase()) {
      mismatch.push(`effort requested ${desiredEffort}, active ${finalEffort}`);
    }
  }
  if (desiredPermChoice) {
    if (!finalPerm) {
      mismatch.push(`permissions requested ${desiredPermChoice.id}, readback unconfirmed`);
    } else if (finalPerm.toLowerCase() !== desiredPermChoice.id.toLowerCase()) {
      mismatch.push(`permissions requested ${desiredPermChoice.id}, active ${finalPerm}`);
    }
  } else if (desiredModeId) {
    if (!finalModeId) {
      mismatch.push(`mode requested ${desiredModeId}, readback unconfirmed`);
    } else if (finalModeId.toLowerCase() !== desiredModeId.toLowerCase()) {
      mismatch.push(`mode requested ${desiredModeId}, active ${finalModeId}`);
    }
  }

  return {
    verified: mismatch.length === 0 && errors.length === 0,
    applied,
    effectiveThinkingOptionId: finalEffort,
    effectiveModeId: finalModeId,
    effectivePermissions: finalPerm,
    ...(mismatch.length ? { mismatch } : {}),
    ...(errors.length ? { errors } : {})
  };
}
