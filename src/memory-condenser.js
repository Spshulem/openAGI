import { createId, nowIso, tokenize } from "./utils.js";
import { isAutomatedSelfPromptNoise } from "./memory-system.js";
import { classifyQuestionSlice, syncSliceStreaksFromDecisions } from "./fleet/preferences.js";

// Condenses raw memory items into distilled "principles" stored in long-tier.
// Sources keep their normal lifecycle and may decay; principles outlive them.
//
// Strategy:
//   1. Group medium-tier raw items by tag overlap.
//   2. For each group of >= MIN_GROUP_SIZE, ask the model provider to distill
//      into a 200–400 char principle. Fall back to extractive summary when no
//      LLM is configured (deterministic provider).
//   3. Write principle to long-tier with metadata { kind: 'principle', sources,
//      confidence, quarantineUntil }.
//   4. Quarantine principles for QUARANTINE_DAYS so contradictions can retire
//      them before they propagate. Promotion check is implicit: principles are
//      already in long-tier, but their `confidence` is read by recall ranking.

const MIN_GROUP_SIZE = 3;
const MAX_GROUPS_PER_RUN = 8;
const QUARANTINE_DAYS = 7;
const MAX_DUPLICATES_PER_RUN = 250;
const MAX_WEAK_NOISE_PER_RUN = 100;

export class MemoryCondenser {
  constructor(options = {}) {
    this.runtime = options.runtime;
    this.minGroupSize = options.minGroupSize ?? MIN_GROUP_SIZE;
    this.maxGroupsPerRun = options.maxGroupsPerRun ?? MAX_GROUPS_PER_RUN;
    this.quarantineDays = options.quarantineDays ?? QUARANTINE_DAYS;
    this.maxDuplicateRemovals = options.maxDuplicateRemovals ?? MAX_DUPLICATES_PER_RUN;
    this.maxWeakNoiseRemovals = options.maxWeakNoiseRemovals ?? MAX_WEAK_NOISE_PER_RUN;
  }

  async condense({ now = new Date(), scope = null, writeScope = null, originSpecialistId = null } = {}) {
    if (!this.runtime?.memory) throw new Error("MemoryCondenser requires a runtime with memory.");
    // Admission dedupe prevents new exact automated repeats. This bounded,
    // recoverable pass drains pre-upgrade duplicates from active recall before
    // clustering, so repeated copies cannot manufacture a false principle.
    const maintenance = this.runtime.memory.consolidateAutomatedDuplicates?.({
      maxRemovals: this.maxDuplicateRemovals,
      now
    }) ?? { groups: 0, removed: [] };
    const weakNoise = this.runtime.memory.retireWeakAutomatedNoise?.({
      maxRemovals: this.maxWeakNoiseRemovals,
      now
    }) ?? { removed: [], deferred: 0 };
    const selfPromptNoise = this.runtime.memory.retireSelfPromptNoise?.({
      maxRemovals: this.maxWeakNoiseRemovals,
      now
    }) ?? { removed: [], deferred: 0 };
    const supervisorSlicesSynced = this.syncSupervisorPolicyLearnings();
    let candidates = [...this.runtime.memory.byTier("medium"), ...this.runtime.memory.byTier("short")]
      .filter((item) => item.kind !== "principle"
        && !isAutomatedSelfPromptNoise(item)
        && !item.metadata?.condensedInto && !item.metadata?.supersededBy);
    if (scope) {
      candidates = candidates.filter((item) => item.scope === scope);
    } else {
      candidates = candidates.filter((item) => !item.scope || item.scope === "main");
    }
    if (candidates.length < this.minGroupSize) {
      return {
        groups: 0,
        principles: 0,
        duplicatesConsolidated: maintenance.removed.length,
        weakNoiseRetired: weakNoise.removed.length,
        weakNoiseDeferred: weakNoise.deferred,
        selfPromptNoiseRetired: selfPromptNoise.removed.length,
        selfPromptNoiseDeferred: selfPromptNoise.deferred,
        supervisorSlicesSynced,
        reason: "not enough items in scope"
      };
    }
    const groups = clusterByTagOverlap(candidates, this.minGroupSize).slice(0, this.maxGroupsPerRun);
    const principles = [];

    const isCurrentGroup = (group) => group.every((source) => this.runtime.memory.items.get(source.id) === source
      && !source.metadata?.supersededBy && !source.metadata?.condensedInto);
    for (const group of groups) {
      // An earlier group's model call may have invalidated queued evidence.
      if (!isCurrentGroup(group)) continue;
      const principle = await this.distill(group);
      if (!principle) continue;
      // Distillation awaits a model call. Corrections or another condensation
      // can invalidate its evidence in the meantime; never publish that stale
      // result or mark surviving sources consumed. A later run can regroup.
      if (!isCurrentGroup(group)) continue;
      const quarantineUntil = new Date(now.getTime() + this.quarantineDays * 86400 * 1000).toISOString();
      const tags = [...new Set(group.flatMap((m) => m.tags ?? []).concat(["principle"]))];
      if (originSpecialistId) tags.push(`legacy:${originSpecialistId}`);
      const item = this.runtime.memory.remember(
        {
          source: originSpecialistId ? "legacy" : "condenser",
          kind: "principle",
          scope: writeScope ?? "main",
          content: principle.text,
          tags,
          risk: median(group.map((m) => m.risk ?? 0)),
          specificity: 0.7,
          repetition: 0.8,
          metadata: {
            sources: group.map((m) => m.id),
            confidence: principle.confidence,
            quarantineUntil,
            distilledAt: nowIso(),
            originSpecialistId: originSpecialistId ?? null
          }
        },
        { source: originSpecialistId ? "legacy" : "condenser", strength: 0.8, tier: "long", critical: true }
      );
      // Index for Lava intuition lookups.
      this.runtime.vectorStore?.upsert("principle", item.id, principle.text, {
        confidence: principle.confidence,
        tags: item.tags
      }).catch(() => {});
      // Mark sources so we don't re-condense them.
      for (const src of group) {
        const existing = this.runtime.memory.items.get(src.id);
        if (existing) existing.metadata = { ...(existing.metadata ?? {}), condensedInto: item.id };
      }
      principles.push({ id: item.id, sources: group.map((m) => m.id), text: principle.text, confidence: principle.confidence });
    }

    if (typeof this.runtime.memory.persist === "function") this.runtime.memory.persist("condense", { count: principles.length });
    return {
      groups: groups.length,
      principles: principles.length,
      items: principles,
      duplicatesConsolidated: maintenance.removed.length,
      weakNoiseRetired: weakNoise.removed.length,
      weakNoiseDeferred: weakNoise.deferred,
      selfPromptNoiseRetired: selfPromptNoise.removed.length,
      selfPromptNoiseDeferred: selfPromptNoise.deferred,
      supervisorSlicesSynced
    };
  }

  // Bridges consistent safe-slice owner decisions captured in MemorySystem and
  // historical OwnerPrecedentStore into FleetSupervisor preference streaks
  // during sleep/condensation so progressive graduation cards reflect learned
  // patterns without ever silently enabling Hard Red Lines or auto-merge.
  syncSupervisorPolicyLearnings() {
    const supervisor = this.runtime?.fleetSupervisor;
    if (!supervisor?.store?.preferences || !supervisor?.store?.savePreferences) return [];
    try {
      let prefs = supervisor.store.preferences();
      const combinedDecisions = [];
      for (const item of this.runtime.memory?.items?.values?.() ?? []) {
        if (!item || item.kind !== "supervisor-decision" || item.metadata?.supersededBy) continue;
        const meta = item.metadata ?? {};
        if (meta.mergeAsk || meta.risky) continue;
        combinedDecisions.push({
          source: "memory",
          dedupeKey: meta.questionId ? `mem:${meta.questionId}` : (item.id ? `mem:${item.id}` : null),
          slice: meta.slice ?? null,
          answer: meta.answer ?? null,
          affirmative: typeof meta.affirmative === "boolean" ? meta.affirmative : undefined,
          mergeAsk: Boolean(meta.mergeAsk),
          risky: Boolean(meta.risky),
          at: meta.recordedAt ?? item.createdAt ?? null
        });
      }
      const precedents = supervisor.precedentMemory?.list?.({ includeVetoed: true, limit: 200 }) ?? [];
      for (const prec of precedents) {
        if (!prec || prec.builtIn) continue;
        const slice = classifyQuestionSlice({
          kind: "agent-ask",
          title: prec.patternSummary,
          body: prec.ownerRule ?? ""
        });
        if (!slice) continue;
        if ((prec.vetoCount ?? 0) > 0) {
          combinedDecisions.push({
            source: "precedent",
            dedupeKey: prec.id ? `prec-veto:${prec.id}` : null,
            slice,
            answer: "no",
            affirmative: false,
            mergeAsk: false,
            risky: false,
            at: prec.updatedAt ?? prec.createdAt ?? null
          });
          continue;
        }
        const timestamps = Array.isArray(prec.approvalTimestamps)
          ? prec.approvalTimestamps.filter((ts) => typeof ts === "string" && Number.isFinite(Date.parse(ts)))
          : [];
        if (timestamps.length > 0) {
          for (let idx = 0; idx < timestamps.length; idx += 1) {
            const ts = timestamps[idx];
            combinedDecisions.push({
              source: "precedent",
              dedupeKey: prec.id ? `prec:${prec.id}:${idx}:${ts}` : null,
              slice,
              answer: prec.answer ?? null,
              mergeAsk: false,
              risky: false,
              at: ts
            });
          }
        } else {
          // Legacy aggregate-only precedents lack per-decision timestamps, so
          // count at most the single decision at `updatedAt` and never inflate
          // lifetime approvalCount into a consecutive trailing streak.
          combinedDecisions.push({
            source: "precedent",
            dedupeKey: prec.id ? `prec:${prec.id}` : null,
            slice,
            answer: prec.answer ?? null,
            mergeAsk: false,
            risky: false,
            at: prec.updatedAt ?? prec.createdAt ?? null
          });
        }
      }
      const reconciled = syncSliceStreaksFromDecisions(prefs, combinedDecisions);
      prefs = reconciled.prefs;
      if (reconciled.updatedSlices.length > 0) {
        supervisor.store.savePreferences(prefs);
      }
      return reconciled.updatedSlices;
    } catch {
      return [];
    }
  }

  async distill(items) {
    const provider = this.runtime?.agentHost?.modelProvider;
    const prompt = buildDistillPrompt(items);

    // LLM path
    if (provider?.isConfigured?.() && typeof provider.generate === "function" && provider.constructor.name !== "DeterministicModelProvider") {
      try {
        const result = await provider.generate({
          input: prompt,
          task: "condense",
          agent: { id: "condenser", name: "memory-condenser" },
          memoryHits: [],
          messages: [],
          tools: [],
          toolRegistry: null,
          instructions: "You are a memory condenser. Read the raw notes and emit ONE distilled principle (200–400 chars, plain prose). Be specific where it matters; don't generalize danger away. End with `(confidence: high|medium|low)`. Output only the principle, no preamble.",
          context: {}
        });
        return parsePrinciple(result.text);
      } catch (error) {
        // fall through to extractive
      }
    }

    // Extractive fallback (deterministic)
    return extractive(items);
  }
}

function clusterByTagOverlap(items, minGroupSize) {
  const groups = [];
  const used = new Set();
  // Greedy: pick each unused item, gather everything that shares >=2 tags.
  for (const seed of items) {
    if (used.has(seed.id)) continue;
    const seedTags = new Set((seed.tags ?? []).map((t) => String(t).toLowerCase()));
    const cluster = [seed];
    used.add(seed.id);
    for (const candidate of items) {
      if (used.has(candidate.id)) continue;
      const cTags = new Set((candidate.tags ?? []).map((t) => String(t).toLowerCase()));
      let overlap = 0;
      for (const t of cTags) if (seedTags.has(t)) overlap += 1;
      if (overlap >= 2) {
        cluster.push(candidate);
        used.add(candidate.id);
      }
    }
    if (cluster.length >= minGroupSize) groups.push(cluster);
  }
  return groups;
}

function buildDistillPrompt(items) {
  const lines = items.map((m, i) => `(${i + 1}) [tags: ${(m.tags ?? []).join(", ")}] ${m.content}`).join("\n");
  return `Distill the following ${items.length} related notes into ONE durable principle (200–400 chars). Preserve specifics that matter for safety or correctness. Plain prose, no markdown. End with "(confidence: high|medium|low)".

${lines}`;
}

function parsePrinciple(text) {
  const match = /\(confidence:\s*(high|medium|low)\s*\)\s*$/i.exec(text);
  const confidence = match ? match[1].toLowerCase() : "medium";
  const cleaned = match ? text.slice(0, match.index).trim() : text.trim();
  if (!cleaned) return null;
  return { text: cleaned, confidence };
}

function extractive(items) {
  // Pick the most-shared salient phrase via token frequency; fallback to longest item.
  const tokenCounts = new Map();
  for (const item of items) {
    for (const t of tokenize(item.content)) {
      if (t.length < 4) continue;
      tokenCounts.set(t, (tokenCounts.get(t) ?? 0) + 1);
    }
  }
  const longest = items.slice().sort((a, b) => (b.content?.length ?? 0) - (a.content?.length ?? 0))[0];
  return {
    text: `Pattern across ${items.length} notes: ${longest.content.slice(0, 320)}`,
    confidence: "low"
  };
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}
