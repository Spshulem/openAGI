// Bounded, retrieval-first context tools for ordinary Supervisor questions.
// These tools deliberately search persisted indexes and return short evidence
// rows. They never run the full fleet scan unless the caller explicitly uses
// fleet_scan through the audit workflow.

const MAX_QUERY = 300;
const MAX_LIMIT = 20;
const MAX_SNIPPET = 700;
const SCOPES = new Set(["all", "conversation", "fleet", "memory"]);

function clip(value, max = MAX_SNIPPET) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function normalizeQuery(value) {
  const query = String(value ?? "").trim();
  if (!query) throw new Error("Pass a non-empty context query.");
  return query.slice(0, MAX_QUERY);
}

function normalizeScope(value) {
  const scope = String(value ?? "all").trim().toLowerCase() || "all";
  if (!SCOPES.has(scope)) throw new Error(`Unknown context scope '${scope}'.`);
  return scope;
}

function normalizeLimit(value) {
  return Number.isInteger(value) ? Math.min(MAX_LIMIT, Math.max(1, value)) : 8;
}

function matchesProject(row, project) {
  if (!project) return true;
  const haystack = [row.project, row.workspace, row.repo, row.title, row.key]
    .filter(Boolean).join(" ").toLowerCase();
  return haystack.includes(project.toLowerCase());
}

function sessionEvidence(row) {
  return {
    source: "conversation",
    id: row?.sessionId ?? null,
    at: row?.ts ?? null,
    role: row?.role ?? null,
    snippet: clip(row?.snippet ?? row?.content ?? "")
  };
}

function fleetEvidence(row) {
  return {
    source: "fleet",
    key: row?.key ?? null,
    title: clip(row?.title ?? "", 180),
    project: row?.project ?? row?.workspace ?? row?.repo ?? null,
    state: row?.state ?? row?.agentStatus ?? null,
    at: row?.lastActivityAt ?? null,
    snippet: clip(row?.lastAgentText ?? row?.lastUserText ?? row?.lastAgentFull ?? "")
  };
}

function memoryEvidence(hit) {
  return {
    source: "memory",
    id: hit?.item?.id ?? null,
    score: Number.isFinite(hit?.score) ? Number(hit.score.toFixed(3)) : null,
    tier: hit?.item?.tier ?? null,
    snippet: clip(hit?.item?.content ?? hit?.content ?? "")
  };
}

async function searchConversation(runtime, query, limit) {
  if (!runtime?.sessionIndex?.search) return [];
  const rows = await runtime.sessionIndex.search(query, { limit });
  return (Array.isArray(rows) ? rows : []).map(sessionEvidence);
}

async function searchFleet(runtime, query, limit, deep) {
  const supervisor = runtime?.fleetSupervisor;
  if (!supervisor?.searchThreads) return { results: [], scanned: false };
  const result = await supervisor.searchThreads({ query, limit, deep });
  return {
    results: (result?.results ?? []).map(fleetEvidence),
    scanned: Boolean(result?.deepFallbackUsed || result?.searchTier === "deep"),
    searchTier: result?.searchTier ?? "index",
    coverage: result?.coverage ?? null
  };
}

async function searchMemory(runtime, query, limit, context) {
  if (!runtime?.memory?.retrieve) return [];
  const scope = context?.agentId && context.agentId !== "main" ? `specialist:${context.agentId}` : null;
  const hits = runtime.memory.retrieve(query, { limit, scope, sessionId: context?.sessionId });
  return (Array.isArray(hits) ? hits : []).map(memoryEvidence);
}

export function registerContextTools(registry, runtime) {
  registry.unregister("context_search");
  registry.unregister("context_read");

  registry.register({
    name: "context_search",
    source: "context",
    sideEffects: false,
    untrustedOutput: true,
    description: "Fast, bounded retrieval across conversation history, fleet session indexes, and saved memory. Use this for ordinary questions before reading a transcript. It never runs the full fleet scan; use fleet_scan only when the owner explicitly asks for a fresh audit.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: MAX_QUERY },
        scope: { type: "string", enum: [...SCOPES] },
        project: { type: "string", maxLength: 160 },
        limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT },
        deep: { type: "boolean", description: "Force transcript/archive fallback. Use only when the indexed results are insufficient or the owner asks for historical depth." }
      },
      required: ["query"],
      additionalProperties: false
    },
    handler: async (args, context = {}) => {
      const query = normalizeQuery(args?.query);
      const scope = normalizeScope(args?.scope);
      const project = String(args?.project ?? "").trim().slice(0, 160) || null;
      const limit = normalizeLimit(args?.limit);
      const deep = args?.deep === true;
      const jobs = [];
      const names = [];

      if (scope === "all" || scope === "conversation") {
        names.push("conversation");
        jobs.push(searchConversation(runtime, query, limit));
      }
      if (scope === "all" || scope === "fleet") {
        names.push("fleet");
        jobs.push(searchFleet(runtime, query, limit, deep));
      }
      if (scope === "all" || scope === "memory") {
        names.push("memory");
        jobs.push(searchMemory(runtime, query, limit, context));
      }

      const settled = await Promise.allSettled(jobs);
      const results = [];
      const errors = [];
      let scanned = false;
      let searchTier = "index";
      let coverage = null;
      settled.forEach((entry, index) => {
        const name = names[index];
        if (entry.status === "rejected") {
          errors.push({ source: name, error: clip(entry.reason?.message ?? entry.reason, 240) });
          return;
        }
        if (name === "fleet") {
          results.push(...(entry.value?.results ?? []));
          scanned ||= Boolean(entry.value?.scanned);
          searchTier = entry.value?.searchTier ?? searchTier;
          coverage = entry.value?.coverage ?? coverage;
        } else {
          results.push(...(entry.value ?? []));
        }
      });

      const filtered = results.filter((row) => matchesProject(row, project)).slice(0, limit * names.length);
      return {
        query,
        scope,
        project,
        retrieval: {
          mode: scanned ? "deep" : "index",
          scanned,
          note: scanned
            ? "The fleet transcript/archive fallback was explicitly requested."
            : "No full fleet scan was run; results came from bounded indexes and memory."
        },
        ...(searchTier ? { searchTier } : {}),
        ...(coverage ? { coverage } : {}),
        count: filtered.length,
        results: filtered,
        ...(errors.length ? { errors } : {})
      };
    }
  });

  registry.register({
    name: "context_read",
    source: "context",
    sideEffects: false,
    untrustedOutput: true,
    description: "Read a bounded recent transcript for one exact fleet session selected by context_search. Never use this to load an entire session; increase the limit only when the user asks for specific historical evidence.",
    parameters: {
      type: "object",
      properties: {
        key: { type: "string", minLength: 1, maxLength: 240 },
        limit: { type: "integer", minimum: 1, maximum: 30 }
      },
      required: ["key"],
      additionalProperties: false
    },
    handler: async (args) => {
      const key = String(args?.key ?? "").trim();
      if (!key) throw new Error("Pass an exact session key returned by context_search.");
      const supervisor = runtime?.fleetSupervisor;
      if (!supervisor?.readChatTranscript) return { key, error: "fleet transcript reader is unavailable" };
      return supervisor.readChatTranscript({ key, limit: Math.min(30, Math.max(1, Number(args?.limit) || 12)) });
    }
  });
}
