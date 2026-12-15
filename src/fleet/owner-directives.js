// Owner controls are negative policy, never action approvals or proof of delivery.
// Only trusted ingress calls record(); read models and agents cannot promote prose
// (including assistant replies, quoted instructions or goal summaries) to policy.
import path from "node:path";
import { ensureDir, readJsonFile, writeJsonAtomic } from "../file-utils.js";
import { parsePrRef, shortHash } from "./contracts.js";
import { canonicalizeProjectName, normalizeProjectAlias } from "./project-normalize.js";
import { projectCharacters, projectLowercase } from "./project-case.js";

const THREAD = /^(?:paseo|coding|codex|claude|conductor|antigravity|workbench):[\w.:-]{1,180}$/i;
const ID = /^[\w.:-]{1,200}$/;
const PROJECT = new RegExp(`^[${projectCharacters}][${projectCharacters} ._&-]{0,69}$`, "u");
const NON_PROJECT_CHAR = new RegExp(`[^${projectCharacters}]`, "gu");
const PROJECT_KEY = new RegExp(`^[${projectCharacters}]+$`, "u");
const TYPES = new Set(["handled", "hold", "quiet", "reopen"]);
const isoMs = (v) => typeof v === "number" ? v : Date.parse(v ?? "");
const distinct = (items) => [...new Set(items.filter(Boolean))];
const projectKey = (s, aliases, repo) => projectLowercase(normalizeProjectAlias(s, aliases, { repo })).replace(NON_PROJECT_CHAR, "");
const normalizedPr = (s) => {
  const url = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/i.exec(s);
  const p = parsePrRef(url ? `${url[1]}#${url[2]}` : s);
  return p && Number.isSafeInteger(p.number) && p.number > 0 ? `${p.repo.toLowerCase()}#${p.number}` : null;
};

export const directiveReason = (kind) => ({
  handled: "Owner said they handled this themselves.",
  hold: "Owner instructed the supervisor not to act on this.",
  quiet: "Owner instructed the supervisor not to remind them about this.",
  reopen: "Owner explicitly reopened this."
})[kind];

function targetScope(raw, ctx) {
  const value = String(raw ?? "").trim().replace(/^`([^`]+)`$/, "$1");
  const bare = value.replace(/^(?:on|about|for|with)\s+/i, "");
  const threadKey = bare.replace(/^(?:thread|session|chat)\s+/i, "");
  if (THREAD.test(threadKey)) return { type: "thread", key: threadKey };
  const pr = normalizedPr(bare.replace(/^(?:the\s+)?(?:pr|pull request)\s+/i, ""));
  if (pr) return { type: "pr", key: pr };
  const number = /^(?:pr\s+|pull request\s+)#?(\d+)$/i.exec(bare) ?? /^#(\d+)$/.exec(bare);
  if (number) {
    const refs = distinct([ctx.prRef, ...(ctx.prRefs ?? [])].map(normalizedPr).filter(ref => ref?.endsWith(`#${Number(number[1])}`)));
    if (refs.length === 1) return { type: "pr", key: refs[0] };
    const repo = ctx.repo && /^[\w.-]+\/[\w.-]+$/.test(ctx.repo) ? ctx.repo : null;
    if (!refs.length && repo) return { type: "pr", key: normalizedPr(`${repo}#${number[1]}`) };
    return null;
  }
  const explicitProject = /^(?:the\s+)?project\s+(.+)$/i.exec(bare) ?? /^(?:the\s+)?(.+?)\s+project$/i.exec(bare);
  // Match whole known names/aliases. Never infer an instruction's scope from
  // a project word embedded in another task or from titles with shared words.
  const named = String(explicitProject?.[1] ?? bare).replace(/^["“]([^"”]+)["”]$/, "$1").trim();
  if (PROJECT.test(named)) {
    const key = projectKey(named, ctx.projectAliases);
    if (key && key !== "general" && !/^(?:this|that|current|other|all)$/.test(key)
        && (ctx.projects ?? []).some(name => projectKey(name, ctx.projectAliases) === key)) {
      return { type: "project", key };
    }
  }
  const request = /^request\s+(req_[\w-]+)$/i.exec(bare);
  if (request) return { type: "request", key: request[1] };
  if (/^(?:this|that|the current) (?:thread|chat|session)$/i.test(bare)) {
    return THREAD.test(ctx.threadKey ?? "") ? { type: "thread", key: ctx.threadKey } : null;
  }
  if (/^(?:this|that|the current) (?:pr|pull request)$/i.test(bare)) {
    const refs = distinct(ctx.prRef ? [normalizedPr(ctx.prRef)] : (ctx.prRefs ?? []).map(normalizedPr));
    return refs.length === 1 ? { type: "pr", key: refs[0] } : null;
  }
  if (/^(?:this|that|the current) project$/i.test(bare)) {
    const key = projectKey(ctx.project, ctx.projectAliases, ctx.repo);
    return key && key !== "general" ? { type: "project", key } : null;
  }
  if (/^(?:this|that|the current) (?:card|question|decision)$/i.test(bare)) {
    return ID.test(ctx.questionKey ?? ctx.questionId ?? "") ? { type: "question", key: ctx.questionKey ?? ctx.questionId } : null;
  }
  if (/^(?:this|that|the current) (?:request|task|item)$/i.test(bare)) {
    return ID.test(ctx.requestId ?? "") ? { type: "request", key: ctx.requestId } : null;
  }
  if (!bare || /^(?:it|this|that|this one|that one)$/i.test(bare)) {
    if (ID.test(ctx.questionKey ?? ctx.questionId ?? "")) return { type: "question", key: ctx.questionKey ?? ctx.questionId };
    if (ID.test(ctx.requestId ?? "")) return { type: "request", key: ctx.requestId };
    if (THREAD.test(ctx.threadKey ?? "")) return { type: "thread", key: ctx.threadKey };
  }
  return null;
}

const NEG = "(?:do not|don't|never|stop)";
const TEMPORARY = /\b(?:for now|not yet|until|unless|for (?:a |an |\d+\s+)?(?:minute|hour|day|week|month)s?|later|tomorrow|tonight|today|next (?:week|month|time))\b/i;
const PATTERNS = [
  ["handled", /^(?:i (?:already )?(?:handled|took care of|dealt with|did|fixed)|i've (?:already )?(?:handled|taken care of|dealt with|done|fixed))\s*(.*?)\s+myself(?:\s+(?:already|now))?$/i],
  ["hold", new RegExp(`^${NEG}\\s+(?:act(?:\\s+on)?|take (?:any )?action(?:\\s+on)?|work on|touch|continue(?:\\s+working\\s+on)?|follow up(?:\\s+on)?)\\s*(.*?)$`, "i")],
  ["quiet", new RegExp(`^${NEG}\\s+(?:remind|ping|notify|ask)\\s+me(?:\\s+(?:again|anymore))?\\s*(.*?)(?:\\s+(?:again|anymore))?$`, "i")],
  ["hold", /^leave\s+(.+?)\s+alone$/i],
  ["quiet", /^stop\s+(?:reminding|pinging|notifying|asking)\s+me\s*(.*?)$/i],
  ["reopen", /^(?:reopen|lift the hold on)\s+(.+)$/i]
];

export function hasOwnerDirectiveLanguage(text) {
  return /(?:^|[.!?;,\n]\s*)(?:(?:please|also|and|but)\s+)?(?:i(?:['’]ve|\s+(?:already\s+)?(?:handled|took care|dealt with|fixed|did))\b|do not\b|don['’]t\b|never\b|stop\b|leave\b|reopen\b|lift the hold\b)/i.test(String(text ?? "").trim());
}

export function parseOwnerDirectives(text, context = {}) {
  const raw = String(text ?? "").trim().replace(/[’‘]/g, "'");
  if (!raw || raw.length > 8000 || /^(?:\[|<|>|`|"|“|')/.test(raw) || /^[^\n]{1,160}:\s*\n/.test(raw)) return { directives: [], controlOnly: false };
  // Code and quoted lines are evidence. Preserve their presence when deciding
  // whether the entire message was a control message.
  const safe = raw.replace(/```[\s\S]*?(?:```|$)/g, "\n>\n")
    .replace(/,\s+(?=(?:and\s+|but\s+)?(?:do not|don't|never|stop|reopen)\b)/gi, "; ");
  const clauses = safe.match(/[^;\n]+?(?:[.!?](?=\s|$)|(?=[;\n]|$))/g) ?? [];
  const directives = [];
  let controlOnly = clauses.length > 0;
  for (const clause of clauses) {
    const prefix = clause.trim().replace(/^(?:please|also|and|but)\s+/i, "").trim();
    const clean = prefix.replace(/[.!]+$/, "").trim();
    let bound = false;
    if (clean && !prefix.endsWith("?") && !TEMPORARY.test(clean)) {
      for (const [kind, pattern] of PATTERNS) {
        const match = pattern.exec(clean);
        if (!match) continue;
        const scope = targetScope(match[1], context);
        if (scope?.key) {
          directives.push({ kind, scope });
          bound = true;
        }
        break;
      }
    }
    controlOnly &&= bound;
  }
  return { directives, controlOnly };
}

function validScope(scope) {
  const key = scope?.key;
  if (typeof key !== "string" || !key || key.length > 200) return false;
  return (scope.type === "thread" && THREAD.test(key))
    || (scope.type === "pr" && normalizedPr(key) === key)
    || (scope.type === "project" && PROJECT_KEY.test(key))
    || (["question", "request"].includes(scope.type) && ID.test(key));
}

// De-duplicate by source event order, not the time a scan replayed it. There
// is no TTL on a hold or on its reopen marker; pruning either can resurrect it.
export class OwnerDirectiveIndex {
  constructor(raw) {
    this.rows = new Map();
    this.sourceReceipts = new Set((Array.isArray(raw?.sources) ? raw.sources : []).filter(id => /^[a-f0-9]{16}$/.test(id)));
    for (const row of Array.isArray(raw?.rows) ? raw.rows : []) {
      if (TYPES.has(row?.kind) && validScope(row.scope) && Number.isFinite(row.at) && typeof row.source === "string") {
        this.sourceReceipts.add(row.source);
        const key = `${row.scope.type}:${row.scope.key}`;
        const values = this.rows.get(key) ?? {};
        values[row.kind] = row;
        this.rows.set(key, values);
      }
    }
  }

  matching(target = {}, { aliases = [], organization = null, queuedAt = null } = {}) {
    if (!this.rows.size) return [];
    const rawPrRefs = target.prRef ? [target.prRef] : target.pr?.ref ? [target.pr.ref] : target.prRefs ?? [];
    const prRefs = distinct(rawPrRefs.map(normalizedPr));
    const threadKeys = new Set(distinct([target.threadKey ?? target.key ?? target.owner?.threadKey, ...aliases]));
    if (threadKeys.size) {
      let size;
      do {
        size = threadKeys.size;
        for (const [key, values] of this.rows) {
          if (!key.startsWith("thread:")) continue;
          for (const row of Object.values(values)) {
            const linked = [row.scope.key, ...(Array.isArray(row.scope.aliases) ? row.scope.aliases.filter(alias => THREAD.test(alias)) : [])];
            if (linked.some(alias => threadKeys.has(alias))) for (const alias of linked) threadKeys.add(alias);
          }
        }
      } while (threadKeys.size !== size);
    }
    const project = organization?.threadAssignments?.[target.threadKey ?? target.key ?? target.owner?.threadKey]?.project
      ?? canonicalizeProjectName({ project: target.project ?? target.projectName ?? target.contextSnapshot?.project, repo: target.repo ?? (prRefs.length === 1 ? parsePrRef(prRefs[0])?.repo : null), cwd: target.cwd, workspace: target.workspace, aliases: organization?.projectAliases, fallback: "" });
    const projectId = projectKey(project, organization?.projectAliases, target.repo);
    const scopeGroups = [
      [...threadKeys].map(k => `thread:${k}`),
      // A generic session action with several related PRs has no unique PR
      // scope. A PR-specific action must pass its actual PR instead.
      prRefs.length === 1 ? [`pr:${prRefs[0]}`] : [],
      projectId ? [`project:${projectId}`] : [],
      distinct([target.questionId, ...(target.questionKeys ?? [])]).map(k => `question:${k}`),
      distinct([target.requestId, target.rootMessageId, ...(target.requestIds ?? [])]).map(k => `request:${k}`)
    ];
    const out = [];
    const queuedMs = isoMs(queuedAt);
    for (const keys of scopeGroups) {
      const rows = keys.map(key => this.rows.get(key)).filter(Boolean);
      const reopenedAt = Math.max(-Infinity, ...rows.map(r => r.reopen?.at ?? -Infinity));
      for (const row of rows.flatMap(Object.values)) {
        // Reopen cannot release delivery that was already queued when the
        // owner told us to stop. A fresh handoff must pass ordinary approval.
        const invalidatedSend = Number.isFinite(queuedMs) && row.kind !== "quiet" && row.at >= queuedMs;
        if (row.kind !== "reopen" && (row.at >= reopenedAt || invalidatedSend)) out.push(row);
      }
    }
    return out.sort((a, b) => b.at - a.at);
  }
}

export class OwnerDirectiveStore extends OwnerDirectiveIndex {
  constructor({ dir }) {
    ensureDir(dir);
    const file = path.join(dir, "owner-directives.json");
    super(readJsonFile(file, null));
    this.file = file;
  }

  record(events) {
    let next = this.rows;
    const accepted = [];
    const sourceReceipts = new Set();
    for (const { kind, scope, at, source } of events) {
      if (!TYPES.has(kind) || !validScope(scope) || !Number.isFinite(at) || typeof source !== "string" || !source) continue;
      const key = `${scope.type}:${scope.key}`;
      const values = next.get(key) ?? {};
      const sourceHash = shortHash(source);
      if (this.sourceReceipts.has(sourceHash)) continue;
      sourceReceipts.add(sourceHash);
      if (values[kind] && values[kind].at >= at) continue;
      if (next === this.rows) next = new Map(this.rows);
      const aliases = scope.type === "thread"
        ? distinct((Array.isArray(scope.aliases) ? scope.aliases : []).filter(key => THREAD.test(key))).slice(0, 16)
        : [];
      const row = { kind, scope: { type: scope.type, key: scope.key, ...(aliases.length ? { aliases } : {}) }, at, source: sourceHash };
      next.set(key, { ...values, [kind]: row });
      accepted.push(row);
    }
    if (sourceReceipts.size) {
      const sources = new Set([...this.sourceReceipts, ...sourceReceipts]);
      writeJsonAtomic(this.file, { version: 1, rows: [...next.values()].flatMap(Object.values), sources: [...sources] });
      this.rows = next;
      this.sourceReceipts = sources;
    }
    return accepted;
  }
}

export function directiveFor(rows, purpose) {
  if (purpose === "act") return rows.find(r => r.kind === "handled" || r.kind === "hold") ?? null;
  if (purpose === "remind") return rows[0] ?? null;
  return null;
}

export function directiveTimestamp(value, now) {
  const ms = isoMs(value);
  // Source timestamps must be present and plausible; a broken source clock
  // cannot create an indefinite hold (or reopen) dated far in the future.
  return Number.isFinite(ms) && ms > 0 && ms <= now + 60_000 ? ms : null;
}
