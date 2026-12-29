// 3-Phase LLM-First Decision Compiler & Zero-Context Critic (`CompiledDecision` v3).
//
// Stage 1 (`harvestDecisionEvidence`): Full-evidence harvesting (up to 15 full turns,
//   zero 220-char clamping, goal/charter/precedents, PR resolution, local media
//   auto-publishing, broken-link detection, deterministic `sourceHash`).
// Stage 2 (`compileDecisionCard`): 1-card-per-call structured LLM compilation with
//   strict Codex schema (`toCodexStrictSchema` + `stripNulls`), zero deterministic
//   `sessionOutcome()` fallback, zero mid-sentence clamps, and deterministic
//   Hard Red-Line safety veto (`validateAutoHandleSafety`).
// Stage 3 (`critiqueCompiledDecision` + `runAskBackLoop`): Zero-context 2nd-pass
//   Critic grading 5 binary gates + 4-step recovery ladder (Step A self-fetch retry,
//   Step B non-approving ask-back + `enriching` hold across 5 transports, Step C
//   auto-recompile on agent reply, Step D `unreachable` fallback with transparent
//   unresolved gaps).

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parsePrRef, prRefKey, prUrlForRef, redactSecrets, toIso } from "./contracts.js";
import { readThreadConversation } from "./conversation.js";
import { HARD_RED_LINE_RULES, checkHardRedLine } from "./precedent-memory.js";
import { createStructuredModelRunner, stripNulls, toCodexStrictSchema } from "./review.js";

export const COMPILED_DECISION_VERSION = 3;
export const MAX_HARVEST_TURNS = 15;
export const MAX_COMPILE_CONCURRENCY = 2;
export const MAX_ASK_BACK_ATTEMPTS = 2;
export const ASK_BACK_DEADLINE_MS = 15 * 60 * 1000;
export const MIN_COMPILE_TIMEOUT_MS = 45_000;

export const SUPPORTED_THREAD_RUNTIMES = Object.freeze([
  "paseo",
  "coding",
  "workbench",
  "antigravity",
  "conductor",
  "codex",
  "claude"
]);

export const ASK_BACK_TRANSPORTS = Object.freeze([
  "paseo-send",
  "coding-send",
  "workbench-send",
  "antigravity-send",
  "peer-relay"
]);

export const HARD_RED_LINES = Object.freeze([
  "MERGE_MAIN",
  "ADMIN_MERGE",
  "PROD_DEPLOY",
  "SPEND_MONEY",
  "DELETE_SHARED",
  "DB_MUTATION",
  "EXTERNAL_PUBLISH",
  "SECRETS_CREDS",
  "SUBJECTIVE_UX"
]);

export const CRITIC_GATES = Object.freeze([
  "selfContained",
  "prContext",
  "mediaAccessible",
  "optionsClear",
  "noNoise"
]);

export const COMPILED_DECISION_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    version: { type: "number" },
    questionId: { type: "string" },
    threadKey: { type: ["string", "null"] },
    status: { type: "string", enum: ["ready", "enriching", "auto_handled", "unreachable"] },
    verdict: { type: "string", enum: ["needs_owner", "auto_handle", "duplicate_or_resolved"] },
    compiledAt: { type: "string" },
    sourceHash: { type: "string" },
    project: { type: "string" },
    subchannel: { type: ["string", "null"] },
    title: { type: "string" },
    situation: { type: "string" },
    blocker: { type: ["string", "null"] },
    ask: { type: "string" },
    goal: { type: ["string", "null"] },
    pr: {
      type: ["object", "null"],
      properties: {
        ref: { type: "string" },
        repo: { type: "string" },
        number: { type: "number" },
        url: { type: "string" },
        title: { type: ["string", "null"] },
        state: { type: ["string", "null"] },
        isDraft: { type: ["boolean", "null"] },
        headRef: { type: ["string", "null"] },
        baseRef: { type: ["string", "null"] },
        ciState: { type: ["string", "null"] },
        mergeStateStatus: { type: ["string", "null"] },
        reviewDecision: { type: ["string", "null"] },
        unresolvedThreads: { type: ["number", "null"] },
        userStory: { type: ["string", "null"] },
        diffSummary: { type: ["string", "null"] }
      },
      required: ["ref", "repo", "number", "url"],
      additionalProperties: false
    },
    options: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          value: { type: "string" },
          label: { type: "string" },
          summary: { type: "string" },
          tradeoffs: { type: "string" },
          consequence: { type: "string" },
          after: { type: "string" },
          undo: { type: ["string", "null"], enum: ["easy", "hard", "impossible", null] },
          undoHow: { type: ["string", "null"] },
          adminBypass: { type: "boolean" },
          recommended: { type: "boolean" },
          recommendedBecause: { type: ["string", "null"] },
          requiresInput: { type: "boolean" },
          inputPrompt: { type: ["string", "null"] }
        },
        required: ["id", "value", "label", "summary", "tradeoffs", "consequence", "after", "adminBypass", "recommended", "requiresInput"],
        additionalProperties: false
      }
    },
    recommendation: {
      type: "object",
      properties: {
        optionValue: { type: ["string", "null"] },
        label: { type: ["string", "null"] },
        rationale: { type: ["string", "null"] },
        confidence: { type: "string", enum: ["high", "medium", "low", "none"] }
      },
      required: ["confidence"],
      additionalProperties: false
    },
    media: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          mediaId: { type: ["string", "null"] },
          kind: { type: "string", enum: ["before", "after", "diff", "screenshot", "video", "html", "document"] },
          mediaType: { type: "string", enum: ["image", "video", "html", "document"] },
          mimeType: { type: "string" },
          label: { type: "string" },
          url: { type: "string" },
          tailscaleUrl: { type: ["string", "null"] },
          previewUrl: { type: ["string", "null"] },
          localPathHash: { type: ["string", "null"] },
          byteSize: { type: ["number", "null"] },
          pairGroupId: { type: ["string", "null"] }
        },
        required: ["id", "kind", "mediaType", "mimeType", "label", "url"],
        additionalProperties: false
      }
    },
    links: {
      type: "array",
      items: {
        type: "object",
        properties: {
          label: { type: "string" },
          url: { type: "string" },
          kind: { type: "string", enum: ["pr", "preview", "tailscale", "repo", "other"] }
        },
        required: ["label", "url", "kind"],
        additionalProperties: false
      }
    },
    autoHandle: {
      type: ["object", "null"],
      properties: {
        eligible: { type: "boolean" },
        action: { type: ["string", "null"] },
        reason: { type: ["string", "null"] },
        crossedRedLine: { type: "boolean" },
        redLineCode: { type: ["string", "null"] },
        executedAt: { type: ["string", "null"] },
        executionDetail: { type: ["string", "null"] }
      },
      required: ["eligible", "crossedRedLine"],
      additionalProperties: false
    },
    critic: {
      type: "object",
      properties: {
        passed: { type: "boolean" },
        passNumber: { type: "number" },
        gradedAt: { type: "string" },
        scores: {
          type: "object",
          properties: {
            selfContained: { type: "number" },
            prContext: { type: "number" },
            mediaAccessible: { type: "number" },
            optionsClear: { type: "number" },
            noNoise: { type: "number" }
          },
          required: ["selfContained", "prContext", "mediaAccessible", "optionsClear", "noNoise"],
          additionalProperties: false
        },
        failedGates: { type: "array", items: { type: "string", enum: [...CRITIC_GATES] } },
        issues: { type: "array", items: { type: "string" } },
        selfFetchAttempted: { type: "boolean" },
        askBackAttempted: { type: "boolean" },
        askBackCount: { type: "number" },
        askBackRoute: { type: ["string", "null"] },
        askBackAt: { type: ["string", "null"] },
        askBackQuestion: { type: ["string", "null"] },
        askBackDeadlineAt: { type: ["string", "null"] }
      },
      required: ["passed", "passNumber", "gradedAt", "scores", "failedGates", "issues", "selfFetchAttempted", "askBackAttempted", "askBackCount"],
      additionalProperties: false
    }
  },
  required: [
    "version",
    "questionId",
    "status",
    "verdict",
    "compiledAt",
    "sourceHash",
    "project",
    "title",
    "situation",
    "ask",
    "options",
    "recommendation",
    "media",
    "links",
    "critic"
  ],
  additionalProperties: false
});

export const COMPILED_DECISION_LLM_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["needs_owner", "auto_handle", "duplicate_or_resolved"] },
    project: { type: "string" },
    subchannel: { type: "string" },
    title: { type: "string" },
    situation: { type: "string" },
    blocker: { type: "string" },
    ask: { type: "string" },
    goal: { type: "string" },
    prUserStory: { type: "string" },
    prDiffSummary: { type: "string" },
    options: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          value: { type: "string" },
          label: { type: "string" },
          summary: { type: "string" },
          tradeoffs: { type: "string" },
          consequence: { type: "string" },
          after: { type: "string" },
          undo: { type: "string", enum: ["easy", "hard", "impossible"] },
          undoHow: { type: "string" },
          adminBypass: { type: "boolean" },
          recommended: { type: "boolean" },
          recommendedBecause: { type: "string" },
          requiresInput: { type: "boolean" },
          inputPrompt: { type: "string" }
        },
        required: ["value", "label", "summary", "tradeoffs", "consequence", "after", "adminBypass", "recommended", "requiresInput"],
        additionalProperties: false
      }
    },
    recommendation: {
      type: "object",
      properties: {
        optionValue: { type: "string" },
        label: { type: "string" },
        rationale: { type: "string" },
        confidence: { type: "string", enum: ["high", "medium", "low", "none"] }
      },
      required: ["confidence"],
      additionalProperties: false
    },
    autoHandle: {
      type: "object",
      properties: {
        eligible: { type: "boolean" },
        action: { type: "string" },
        reason: { type: "string" },
        crossedRedLine: { type: "boolean" },
        redLineCode: { type: "string" }
      },
      required: ["eligible", "crossedRedLine"],
      additionalProperties: false
    }
  },
  required: ["verdict", "project", "title", "situation", "ask", "options", "recommendation"],
  additionalProperties: false
});

export const COMPILED_DECISION_LLM_STRICT_SCHEMA = Object.freeze(toCodexStrictSchema(COMPILED_DECISION_LLM_SCHEMA));

export const COMPILED_DECISION_CRITIC_SCHEMA = Object.freeze({
  type: "object",
  properties: {
    passed: { type: "boolean" },
    scores: {
      type: "object",
      properties: {
        selfContained: { type: "number" },
        prContext: { type: "number" },
        mediaAccessible: { type: "number" },
        optionsClear: { type: "number" },
        noNoise: { type: "number" }
      },
      required: ["selfContained", "prContext", "mediaAccessible", "optionsClear", "noNoise"],
      additionalProperties: false
    },
    failedGates: { type: "array", items: { type: "string", enum: [...CRITIC_GATES] } },
    issues: { type: "array", items: { type: "string" } }
  },
  required: ["passed", "scores", "failedGates", "issues"],
  additionalProperties: false
});

export const COMPILED_DECISION_CRITIC_STRICT_SCHEMA = Object.freeze(toCodexStrictSchema(COMPILED_DECISION_CRITIC_SCHEMA));

// ---------------------------------------------------------------------------
// Internal helpers

const MEDIA_EXT_RE = /\.(png|jpe?g|webp|gif|mp4|mov|webm|m4v|html?|md|markdown|pdf)$/i;
const MEDIA_MIME_BY_EXT = Object.freeze({
  ".png": { mimeType: "image/png", mediaType: "image" },
  ".jpg": { mimeType: "image/jpeg", mediaType: "image" },
  ".jpeg": { mimeType: "image/jpeg", mediaType: "image" },
  ".webp": { mimeType: "image/webp", mediaType: "image" },
  ".gif": { mimeType: "image/gif", mediaType: "image" },
  ".mp4": { mimeType: "video/mp4", mediaType: "video" },
  ".mov": { mimeType: "video/quicktime", mediaType: "video" },
  ".webm": { mimeType: "video/webm", mediaType: "video" },
  ".m4v": { mimeType: "video/x-m4v", mediaType: "video" },
  ".html": { mimeType: "text/html; charset=utf-8", mediaType: "html" },
  ".htm": { mimeType: "text/html; charset=utf-8", mediaType: "html" },
  ".md": { mimeType: "text/markdown; charset=utf-8", mediaType: "document" },
  ".markdown": { mimeType: "text/markdown; charset=utf-8", mediaType: "document" },
  ".pdf": { mimeType: "application/pdf", mediaType: "document" }
});

const INTERNAL_NOISE_ID_RE = /\b(?:fq_[a-z0-9]{4,}|srv_[a-z0-9_-]+|wks_[a-z0-9_-]+|(?:paseo|coding|workbench|antigravity|conductor|codex|claude):[A-Za-z0-9_.-]{2,})\b/i;
const RAW_LOCAL_PATH_RE = /(?:file:\/\/\/?[^\s)"'<>]+|(?:^|[\s"'`(,<])\/(?:home|Users|var|tmp|opt|srv|workspace|workspaces|data)\/[^\s"'`),<>]+)/;
const BROKEN_MD_LINK_RE = /(!?\[[^\]\n]{1,200}\])\(\s*\)|(^|[^[\]\n])([A-Za-z0-9][^\]\n]{1,120}\]\(\s*\))/g;
const BOILERPLATE_RE = /Not checked:\s*supplied context missing|Open the thread for full context|\bWhere it stands\b|\bUI QA missing\b|A session-scoped Stop hook is now active|\[Project Charter:[^\]]*\]/i;
const MARKDOWN_TABLE_LINE_RE = /^\s*\|.*\|\s*$/m;
const HUB_MEDIA_RE = /((?:https?:\/\/[^\s)"'<>]+)?\/api\/media\/(med_[a-f0-9]{16,32})(?:\?mt=[A-Za-z0-9._-]+)?)/gi;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nowMs(nowFn) {
  if (typeof nowFn === "function") {
    const val = nowFn();
    return Number.isFinite(val) ? val : Date.now();
  }
  return Number.isFinite(nowFn) ? nowFn : Date.now();
}

function sha256Hex(value) {
  return createHash("sha256").update(String(value ?? "")).digest("hex");
}

function cleanNarrativeText(value) {
  if (typeof value !== "string") return "";
  return redactSecrets(value).replace(/\r\n?/g, "\n").trim();
}

function scrubInternalNoiseIds(value) {
  const str = cleanNarrativeText(value);
  if (!str) return "";
  return str
    .replace(/\b(?:paseo|coding|workbench|antigravity|conductor|codex|claude):[A-Za-z0-9_.-]{2,}\b/gi, "")
    .replace(/\b(?:fq_[a-z0-9]{4,}|srv_[a-z0-9_-]+|wks_[a-z0-9_-]+)\b/gi, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .trim();
}

function cleanDisplayLabel(value) {
  const str = cleanNarrativeText(value);
  if (!str) return "";
  return str
    .replace(/\*\*(?=\S)([^*\n]*?\S)\*\*(?!\*)/g, "$1")
    .replace(/(^|[\s(])__(?=[^\s_])([^_\n]*?[^\s_])__(?=$|[\s.,;:!?)])/gm, "$1$2")
    .replace(/^\*+|\*+$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function stripEmptyMarkdownLinks(value) {
  const str = String(value ?? "");
  if (!str) return "";
  return str
    .replace(/!?\[([^\]\n]{1,200})\]\(\s*\)/g, (_match, inner) => String(inner ?? "").trim())
    .replace(/(^|[\s(>:"'])([A-Za-z0-9][^[\]\n]{0,120})\]\(\s*\)/g, (_match, lead, label) => `${lead}${String(label ?? "").trim()}`);
}

function classifyMediaByExt(target) {
  const clean = String(target ?? "").split("?")[0].split("#")[0].trim();
  const ext = path.posix.extname(clean).toLowerCase();
  return MEDIA_MIME_BY_EXT[ext] ?? null;
}

function inferMediaKind(label, filePath, mediaType) {
  const combined = `${label ?? ""} ${filePath ?? ""}`.toLowerCase();
  if (mediaType === "video") return "video";
  if (mediaType === "html") return "html";
  if (mediaType === "document") return "document";
  if (/\bbefore\b/.test(combined)) return "before";
  if (/\bafter\b/.test(combined)) return "after";
  if (/\bdiff\b|\bcompare\b|\bcomparison\b|\bpaired\b/.test(combined)) return "diff";
  return "screenshot";
}

function normalizeLocalFilePath(rawRef) {
  let trimmed = String(rawRef ?? "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      const stripped = trimmed.replace(/^file:\/\//i, "");
      try { return decodeURIComponent(stripped); } catch { return stripped; }
    }
  }
  if (trimmed.startsWith("~/")) {
    return trimmed;
  }
  if (path.isAbsolute(trimmed)) {
    return trimmed;
  }
  return null;
}

export function extractBrokenMarkdownLinks(text) {
  const src = String(text ?? "");
  if (!src) return [];
  const found = [];
  const seen = new Set();
  // Match complete `[label]( )` and `![label]( )`
  const fullRe = /(!?\[([^\]\n]{1,200})\])\(\s*\)/g;
  const remainder = src.replace(fullRe, (match, _bracket, inner) => {
    const label = inner.trim();
    const key = `${label}::${match}`;
    if (!seen.has(key)) {
      seen.add(key);
      found.push({ label, raw: match });
    }
    return " ";
  });
  // Match clipped `label]( )` (where opening `[` was lost upstream)
  const clippedRe = /(?:^|[\s(>:"'])([A-Za-z0-9][^[\]\n]{0,120})\]\(\s*\)/g;
  for (const m of remainder.matchAll(clippedRe)) {
    const label = m[1].trim();
    const rawMatch = `${m[1]}](${/\(\s*\)/.exec(m[0])?.[0]?.slice(1, -1) ?? " "})`;
    const key = `${label}::${rawMatch}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ label, raw: rawMatch });
  }
  return found;
}

export function extractLocalMediaRefs(text) {
  const src = String(text ?? "");
  if (!src) return [];
  const out = [];
  const seen = new Set();
  const add = (rawRef, label = null, markdownMatch = null) => {
    const normalized = normalizeLocalFilePath(rawRef);
    if (!normalized) return;
    if (!MEDIA_EXT_RE.test(normalized)) return;
    // Never treat `/api/media/med_...` as a local filesystem path.
    if (normalized.startsWith("/api/media/")) return;
    const key = normalized;
    if (seen.has(key)) return;
    seen.add(key);
    const info = classifyMediaByExt(normalized);
    if (!info) return;
    out.push({
      raw: markdownMatch ?? rawRef,
      localPath: normalized,
      label: label ? label.trim() : path.basename(normalized),
      mediaType: info.mediaType,
      mimeType: info.mimeType
    });
  };

  // 1. Markdown links/images including angle-bracketed paths `[label](</home/.../a.png>)`
  const mdRe = /!?\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^)\s\n]+))\)/g;
  for (const m of src.matchAll(mdRe)) {
    const target = (m[2] ?? m[3] ?? "").trim();
    if (/^https?:\/\//i.test(target) || target.startsWith("/api/media/")) continue;
    add(target, m[1], m[0]);
  }

  // 2. Plain `file://` URLs
  const fileUrlRe = /file:\/\/\/[^\s)"'<>]+?\.(?:png|jpe?g|webp|gif|mp4|mov|webm|m4v|html?|md|markdown|pdf)(?=$|[\s"'`),.>\]!?;:])/gi;
  for (const m of src.matchAll(fileUrlRe)) {
    add(m[0], null, m[0]);
  }

  // 3. Bare absolute local paths (e.g. `/home/dev/.../preview.png`, `/Users/.../demo.mp4`, `/tmp/.../report.html`)
  const barePathRe = /(?:^|[\s"'`(,<])(\/(?:home|Users|tmp|var|opt|srv|workspace|workspaces|data)\/[^\s"'`),<>]+?\.(?:png|jpe?g|webp|gif|mp4|mov|webm|m4v|html?|md|markdown|pdf))(?=$|[\s"'`),.>\]!?;:])/gi;
  for (const m of src.matchAll(barePathRe)) {
    add(m[1], null, m[1]);
  }

  return out;
}

export function extractHubMediaUrls(text) {
  const src = String(text ?? "");
  if (!src) return [];
  const out = [];
  const seen = new Set();

  // Markdown media first to capture labels
  const mdRe = /!?\[([^\]\n]*)\]\((https?:\/\/[^\s)"'<>]+|\/api\/media\/med_[a-f0-9]{16,32}(?:\?mt=[A-Za-z0-9._-]+)?)\)/gi;
  for (const m of src.matchAll(mdRe)) {
    const url = m[2].trim();
    const isHub = /\/api\/media\/(med_[a-f0-9]{16,32})/i.exec(url);
    const info = classifyMediaByExt(url);
    if (!isHub && !info) continue;
    const key = isHub ? isHub[1] : url;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      url,
      mediaId: isHub ? isHub[1] : null,
      label: m[1].trim() || (isHub ? isHub[1] : path.basename(url.split("?")[0])),
      mediaType: info?.mediaType ?? "image",
      mimeType: info?.mimeType ?? "image/png"
    });
  }

  // Bare hub media URLs
  for (const m of src.matchAll(HUB_MEDIA_RE)) {
    const url = m[1];
    const mediaId = m[2];
    if (seen.has(mediaId)) continue;
    seen.add(mediaId);
    out.push({
      url,
      mediaId,
      label: mediaId,
      mediaType: "image",
      mimeType: "image/png"
    });
  }

  return out;
}

export function extractExternalLinks(text) {
  const src = String(text ?? "");
  if (!src) return [];
  const links = [];
  const seen = new Set();

  const classifyLinkKind = (url) => {
    if (/github\.com\/[^/]+\/[^/]+\/pull\/\d+/i.test(url)) return "pr";
    if (/github\.com\/[^/]+\/[^/]+/i.test(url)) return "repo";
    if (/\.ts\.net\b|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./i.test(url)) return "tailscale";
    if (/vercel\.app|netlify\.app|preview|staging/i.test(url)) return "preview";
    return "other";
  };

  const mdLinkRe = /(?<!!)\[([^\]\n]{1,120})\]\((https?:\/\/[^\s)"'<>]+)\)/g;
  for (const m of src.matchAll(mdLinkRe)) {
    const label = m[1].trim();
    const url = m[2].trim();
    if (/\/api\/media\/med_/i.test(url) || classifyMediaByExt(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    links.push({ label, url, kind: classifyLinkKind(url) });
  }

  const bareUrlRe = /https?:\/\/[^\s)"'<>]+/g;
  for (const m of src.matchAll(bareUrlRe)) {
    const url = m[0].replace(/[.,;:!?]+$/, "");
    if (/\/api\/media\/med_/i.test(url) || classifyMediaByExt(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    const kind = classifyLinkKind(url);
    links.push({ label: kind === "pr" ? "Pull Request" : "Link", url, kind });
  }
  return links;
}

function inferRepoFromThread(thread, question) {
  if (thread?.repo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(thread.repo)) return thread.repo;
  const fromQ = parsePrRef(question?.prRef);
  if (fromQ) return fromQ.repo;
  const fromT = parsePrRef(thread?.prRef) ?? parsePrRef(thread?.prRefs?.[0]);
  if (fromT) return fromT.repo;
  return null;
}

export function extractPrRefsFromEvidence({ question, thread, turns = [] }) {
  const refs = [];
  const seen = new Set();
  const addRef = (raw) => {
    const parsed = parsePrRef(raw);
    if (!parsed) return;
    const key = prRefKey(parsed.repo, parsed.number);
    if (seen.has(key.toLowerCase())) return;
    seen.add(key.toLowerCase());
    refs.push(key);
  };

  // Prioritize PR refs explicitly named in the current ask and newest assistant turn
  // so stale merged PRs on `thread.prRefs` do not hijack `primaryRef`.
  const itemTexts = Array.isArray(question?.meta?.items)
    ? question.meta.items.flatMap((it) => [it?.question, it?.context, ...(it?.options ?? [])])
    : [];
  const turnList = Array.isArray(turns) ? turns : [];
  let latestAssistantIdx = -1;
  for (let i = turnList.length - 1; i >= 0; i -= 1) {
    const role = String(turnList[i]?.role ?? "").toLowerCase();
    if (role === "assistant" && turnList[i]?.text) {
      latestAssistantIdx = i;
      break;
    }
  }
  const askTexts = [
    question?.title,
    question?.body,
    question?.askContext,
    question?.originalMessage,
    ...itemTexts,
    ...(latestAssistantIdx >= 0 ? [turnList[latestAssistantIdx]?.text] : [])
  ].filter(Boolean);
  const olderTurnTexts = turnList
    .filter((_, idx) => idx !== latestAssistantIdx)
    .map((t) => t?.text)
    .filter(Boolean);

  const addExplicitRefsFromTexts = (list) => {
    for (const txt of list) {
      for (const m of String(txt).matchAll(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d{1,7})\b/gi)) {
        addRef(`${m[1]}#${m[2]}`);
      }
      for (const m of String(txt).matchAll(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,7})\b/g)) {
        addRef(`${m[1]}#${m[2]}`);
      }
    }
  };
  const addBareRefsFromTexts = (list, repo) => {
    if (!repo) return;
    for (const txt of list) {
      for (const m of String(txt).matchAll(/(?<![A-Za-z0-9_./-])#(\d{3,6})(?!\d)/g)) {
        addRef(`${repo}#${m[1]}`);
      }
    }
  };

  addExplicitRefsFromTexts(askTexts);
  const inferredRepo = inferRepoFromThread(thread, question)
    ?? parsePrRef(refs[0])?.repo
    ?? parsePrRef(question?.prRef)?.repo
    ?? parsePrRef(thread?.prRef)?.repo
    ?? parsePrRef(thread?.prRefs?.[0])?.repo
    ?? null;
  addBareRefsFromTexts(askTexts, inferredRepo);

  addRef(question?.prRef);
  addExplicitRefsFromTexts(olderTurnTexts);
  addBareRefsFromTexts(olderTurnTexts, inferredRepo ?? parsePrRef(refs[0])?.repo ?? null);
  addRef(thread?.prRef);
  for (const r of thread?.prRefs ?? []) addRef(r);

  return refs;
}

function cleanPrUserStory(rawPr) {
  const raw = cleanNarrativeText(rawPr?.userStory ?? rawPr?.body ?? rawPr?.bodySummary ?? "");
  if (!raw) return null;
  const cleaned = raw
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\r?\n/)
    .filter((line) => !/^\s*\|.*(?:codex-pull-request-review|token usage|cost estimate)/i.test(line))
    .filter((line) => !/^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line))
    .map((line) => {
      if (/^\s*\|.*\|\s*$/.test(line)) {
        const cells = line.split("|").map((c) => c.trim()).filter(Boolean);
        if (!cells.length) return "";
        return (cells.length > 1 ? `${cells[0]}: ${cells.slice(1).join(", ")}` : cells[0])
          .replace(/\|/g, " ")
          .replace(/\s+/g, " ")
          .trim();
      }
      return line;
    })
    .filter((line, idx, arr) => line.trim() !== "" || (idx > 0 && arr[idx - 1].trim() !== ""))
    .join("\n")
    .trim();
  return cleaned || null;
}

function buildPrDiffSummary(rawPr) {
  if (typeof rawPr?.diffSummary === "string" && rawPr.diffSummary.trim()) {
    return cleanNarrativeText(rawPr.diffSummary);
  }
  const files = Array.isArray(rawPr?.files) ? rawPr.files.filter(Boolean) : [];
  const parts = [];
  if (Number.isFinite(rawPr?.changedFiles)) parts.push(`${rawPr.changedFiles} files changed`);
  else if (files.length) parts.push(`${files.length} files changed`);
  if (Number.isFinite(rawPr?.additions) || Number.isFinite(rawPr?.deletions)) {
    parts.push(`+${rawPr?.additions ?? 0}/-${rawPr?.deletions ?? 0}`);
  }
  if (files.length) parts.push(`Key files: ${files.slice(0, 8).join(", ")}`);
  return parts.length ? parts.join(" — ") : null;
}

export function normalizeCompiledPr(rawPr, fallbackRef = null) {
  if (!rawPr || typeof rawPr !== "object") return null;
  const parsed = parsePrRef(rawPr.ref ?? fallbackRef);
  const repo = rawPr.repo ?? parsed?.repo ?? null;
  const number = Number.isInteger(rawPr.number) ? rawPr.number : parsed?.number ?? null;
  if (!repo || !Number.isInteger(number)) return null;
  const ref = prRefKey(repo, number);
  const state = rawPr.state ?? null;
  const isMerged = String(state ?? "").toUpperCase() === "MERGED";
  return {
    ref,
    repo,
    number,
    url: rawPr.url ?? prUrlForRef(ref) ?? `https://github.com/${repo}/pull/${number}`,
    title: rawPr.title ? cleanNarrativeText(rawPr.title) : null,
    state,
    isDraft: isMerged ? false : (typeof rawPr.isDraft === "boolean" ? rawPr.isDraft : null),
    headRef: rawPr.headRef ?? rawPr.headRefName ?? null,
    baseRef: rawPr.baseRef ?? rawPr.baseRefName ?? null,
    ciState: rawPr.ciState ?? rawPr.ci?.state ?? null,
    mergeStateStatus: rawPr.mergeStateStatus ?? rawPr.mergeState ?? null,
    reviewDecision: rawPr.reviewDecision ?? null,
    unresolvedThreads: Number.isFinite(rawPr.unresolvedThreads) ? rawPr.unresolvedThreads : null,
    userStory: cleanPrUserStory(rawPr),
    diffSummary: buildPrDiffSummary(rawPr)
  };
}

function findThreadInStore(store, threadKey) {
  if (!store || !threadKey) return null;
  if (typeof store.getThread === "function") return store.getThread(threadKey) ?? null;
  const threads = store.state?.threads ?? store.threads ?? null;
  if (threads instanceof Map) return threads.get(threadKey) ?? null;
  if (Array.isArray(threads)) return threads.find((t) => t?.key === threadKey) ?? null;
  if (isObject(threads)) return threads[threadKey] ?? null;
  return null;
}

function findPrInStore(store, ref) {
  if (!store || !ref) return null;
  if (typeof store.getPr === "function") return store.getPr(ref) ?? null;
  const map = store.state?.lastPrReads ?? store.lastPrReads ?? null;
  if (map instanceof Map) return map.get(ref) ?? null;
  if (isObject(map)) return map[ref] ?? null;
  return null;
}

function defaultProjectFor(question, thread, pr) {
  const fromQ = String(question?.project ?? "").trim();
  if (fromQ) return fromQ;
  const fromMeta = String(question?.meta?.project ?? "").trim();
  if (fromMeta) return fromMeta;
  const fromThread = String(thread?.project ?? thread?.workspace ?? "").trim();
  if (fromThread) return fromThread;
  if (pr?.repo) return pr.repo.split("/").at(-1) ?? pr.repo;
  if (thread?.repo) return thread.repo.split("/").at(-1) ?? thread.repo;
  if (thread?.cwd) return path.basename(thread.cwd);
  return "OpenAGI";
}

function scanWorkspaceForMediaFiles(cwd) {
  if (!cwd || typeof cwd !== "string") return [];
  const found = [];
  const candidateDirs = [cwd, path.join(cwd, "logs"), path.join(cwd, "artifacts"), path.join(cwd, "screenshots"), path.join(cwd, "tmp")];
  for (const dir of candidateDirs) {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!MEDIA_EXT_RE.test(entry.name)) continue;
        found.push(path.join(dir, entry.name));
        if (found.length >= 12) return found;
      }
    } catch { /* dir missing or unreadable */ }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Stage 1: Full Evidence Harvester

export async function harvestDecisionEvidence(question, deps = {}, options = {}) {
  const store = deps.store ?? null;
  const threadKey = question?.threadKey ?? null;
  const thread = deps.thread ?? findThreadInStore(store, threadKey);
  const config = deps.config ?? null;
  const forceGithubRefresh = options.forceGithubRefresh === true;
  const deepWorkspaceMediaScan = options.deepWorkspaceMediaScan === true;

  // 1. Load up to 15 full chronological turns across all 7 supported runtimes
  let rawTurns = [];
  const loadMessagesFn = deps.loadThreadMessages ?? deps.harvesterDeps?.loadThreadMessages ?? null;
  if (typeof loadMessagesFn === "function" && thread) {
    try {
      const loaded = await loadMessagesFn(thread, { limit: MAX_HARVEST_TURNS, config, question });
      rawTurns = Array.isArray(loaded) ? loaded : (Array.isArray(loaded?.messages) ? loaded.messages : []);
    } catch {
      rawTurns = [];
    }
  } else if (thread && typeof deps.loadThreadMessages !== "function") {
    // Try conversation.js if thread has transcript hints, else inline thread snapshot
    const hasSnapshot = Array.isArray(thread.meta?.conversation) && thread.meta.conversation.length > 0;
    if (hasSnapshot) {
      rawTurns = thread.meta.conversation;
    } else if (thread.kind && SUPPORTED_THREAD_RUNTIMES.includes(thread.kind) && (thread.meta?.file || thread.cwd || thread.id)) {
      try {
        const res = await readThreadConversation(thread, config ?? {}, {
          limit: MAX_HARVEST_TURNS,
          codingStore: deps.codingStore ?? deps.harvesterDeps?.codingStore ?? null,
          workbenchClient: deps.workbenchClient ?? deps.harvesterDeps?.workbenchClient ?? null
        });
        rawTurns = Array.isArray(res?.messages) ? res.messages : [];
      } catch {
        rawTurns = [];
      }
    }
  }

  if (!rawTurns.length && Array.isArray(question?.contextSnapshot?.recentMessages)) {
    rawTurns = question.contextSnapshot.recentMessages;
  }
  if (!rawTurns.length && thread) {
    const fallbackTurns = [];
    if (thread.lastUserText) fallbackTurns.push({ role: "user", text: thread.lastUserText, at: toIso(thread.lastUserAt) });
    if (thread.lastAgentFull || thread.lastAgentText) {
      fallbackTurns.push({
        role: "assistant",
        text: thread.lastAgentFull || thread.lastAgentText,
        at: toIso(thread.lastAgentFullAt || thread.lastAgentAt)
      });
    }
    rawTurns = fallbackTurns;
  }

  const turns = rawTurns
    .filter((m) => m && typeof m.text === "string" && m.text.trim())
    .map((m) => ({
      role: m.role === "user" ? "user" : "assistant",
      text: cleanNarrativeText(m.text),
      at: toIso(m.at ?? m.ts) ?? null
    }))
    .sort((a, b) => {
      const am = Date.parse(a.at ?? "");
      const bm = Date.parse(b.at ?? "");
      if (Number.isFinite(am) && Number.isFinite(bm)) return am - bm;
      return 0;
    })
    .slice(-MAX_HARVEST_TURNS);

  // 2. Attach goal, charter, and standing precedents
  let goal = null;
  if (typeof deps.getGoalContract === "function") {
    try { goal = await deps.getGoalContract(thread, question); } catch { goal = null; }
  } else if (deps.activeWork?.findActiveGoalForThread) {
    try { goal = deps.activeWork.findActiveGoalForThread(threadKey, question?.prRef ?? null); } catch { goal = null; }
  } else if (question?.contextSnapshot?.goal) {
    goal = question.contextSnapshot.goal;
  }

  const projectHint = defaultProjectFor(question, thread, null);
  let charter = null;
  if (typeof deps.getCharter === "function") {
    try { charter = await deps.getCharter(projectHint, thread, question); } catch { charter = null; }
  } else if (typeof store?.org === "function") {
    try {
      const org = store.org();
      const proj = (org?.projects ?? []).find((p) => String(p?.name ?? "").toLowerCase() === projectHint.toLowerCase());
      charter = proj?.charter ?? null;
    } catch { charter = null; }
  }

  let precedents = [];
  if (typeof deps.getPrecedents === "function") {
    try {
      const res = await deps.getPrecedents(question, thread);
      precedents = Array.isArray(res) ? res : [];
    } catch { precedents = []; }
  }

  // 3. Resolve all PR refs + branch PR lookup
  const extractedRefs = extractPrRefsFromEvidence({ question, thread, turns });
  const githubReader = deps.githubReader ?? deps.harvesterDeps?.githubReader ?? null;
  if (thread?.repo && thread?.branch && typeof githubReader?.findPrForBranch === "function") {
    try {
      const branchPrRef = await githubReader.findPrForBranch(thread.repo, thread.branch, { forceRefresh: forceGithubRefresh, config });
      if (branchPrRef) {
        const parsed = parsePrRef(branchPrRef);
        const key = parsed ? prRefKey(parsed.repo, parsed.number) : null;
        if (key && !extractedRefs.some((r) => r.toLowerCase() === key.toLowerCase())) {
          extractedRefs.push(key);
        }
      }
    } catch { /* non-fatal */ }
  }

  const prs = [];
  const prByRef = new Map();
  const resolveSinglePr = async (ref) => {
    if (!forceGithubRefresh && deps.prsByKey instanceof Map && deps.prsByKey.has(ref)) {
      return deps.prsByKey.get(ref);
    }
    if (githubReader) {
      if (typeof githubReader.getPr === "function") {
        const res = await githubReader.getPr(ref, { forceRefresh: forceGithubRefresh, config });
        if (res) return res;
      }
      if (typeof githubReader.fetchPr === "function") {
        const res = await githubReader.fetchPr(ref, { forceRefresh: forceGithubRefresh, config });
        if (res) return res;
      }
      if (typeof githubReader.fetchPrStates === "function") {
        const map = await githubReader.fetchPrStates([ref], config ?? {});
        if (map instanceof Map && map.has(ref)) return map.get(ref);
      }
    }
    return findPrInStore(store, ref);
  };

  for (const ref of extractedRefs) {
    try {
      const rawPr = await resolveSinglePr(ref);
      const norm = normalizeCompiledPr(rawPr, ref);
      if (norm) {
        prs.push(norm);
        prByRef.set(norm.ref.toLowerCase(), norm);
      }
    } catch { /* ignore individual PR lookup error */ }
  }

  const primaryRef = extractedRefs[0] ?? question?.prRef ?? thread?.prRef ?? thread?.prRefs?.[0] ?? prs[0]?.ref ?? null;
  const primaryPr = (primaryRef && prByRef.get(String(primaryRef).toLowerCase()))
    ?? prs[0]
    ?? (primaryRef ? normalizeCompiledPr({ ref: primaryRef, title: null }, primaryRef) : null);

  // 4. Scan all text surfaces for broken links, local media, hub media, and links
  const itemTexts = Array.isArray(question?.meta?.items)
    ? question.meta.items.flatMap((it) => [it?.question, it?.context, ...(it?.options ?? [])])
    : [];
  const allTexts = [
    question?.title,
    question?.body,
    question?.askContext,
    question?.originalMessage,
    ...itemTexts,
    ...turns.map((t) => t.text)
  ].filter((v) => typeof v === "string" && v.trim());

  let latestAssistantIdx = -1;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (String(turns[i]?.role ?? "").toLowerCase() === "assistant" && turns[i]?.text) {
      latestAssistantIdx = i;
      break;
    }
  }
  const askTextsForMedia = [
    question?.title,
    question?.body,
    question?.askContext,
    question?.originalMessage,
    ...itemTexts,
    ...(latestAssistantIdx >= 0 ? [turns[latestAssistantIdx].text] : [])
  ].filter((v) => typeof v === "string" && v.trim());
  const olderTurnTextsForMedia = turns
    .filter((_, idx) => idx !== latestAssistantIdx)
    .map((t) => t.text)
    .filter((v) => typeof v === "string" && v.trim());

  // Only scan current ask surfaces + newest assistant turn for broken markdown links
  // so superseded pre-fix links in older history do not poison recovered cards.
  const brokenLinksRaw = [];
  const brokenSeen = new Set();
  for (const txt of askTextsForMedia) {
    for (const bl of extractBrokenMarkdownLinks(txt)) {
      const key = `${bl.label}::${bl.raw}`;
      if (brokenSeen.has(key)) continue;
      brokenSeen.add(key);
      brokenLinksRaw.push(bl);
    }
  }

  const localMediaCandidates = [];
  const localByPath = new Map();
  const addLocalCandidate = (cand, fromAskOrLatestTurn = false) => {
    if (!cand?.localPath) return;
    const existing = localByPath.get(cand.localPath);
    if (existing) {
      if (fromAskOrLatestTurn) existing.fromAskOrLatestTurn = true;
      return;
    }
    const entry = { ...cand, fromAskOrLatestTurn: Boolean(fromAskOrLatestTurn) };
    localByPath.set(cand.localPath, entry);
    localMediaCandidates.push(entry);
  };
  for (const txt of askTextsForMedia) {
    for (const ref of extractLocalMediaRefs(txt)) {
      addLocalCandidate(ref, true);
    }
  }
  for (const txt of olderTurnTextsForMedia) {
    for (const ref of extractLocalMediaRefs(txt)) {
      addLocalCandidate(ref, false);
    }
  }
  if (deepWorkspaceMediaScan && thread?.cwd) {
    for (const filePath of scanWorkspaceForMediaFiles(thread.cwd)) {
      const info = classifyMediaByExt(filePath);
      if (info) {
        addLocalCandidate({
          raw: filePath,
          localPath: filePath,
          label: path.basename(filePath),
          mediaType: info.mediaType,
          mimeType: info.mimeType
        }, false);
      }
    }
  }

  // Assign shared pairGroupId when before/after or paired comparison visuals exist
  const hasBeforeAfter = localMediaCandidates.some((m) => /\bbefore\b/i.test(`${m.label} ${m.localPath}`))
    && localMediaCandidates.some((m) => /\bafter\b/i.test(`${m.label} ${m.localPath}`));
  const sharedPairGroupId = hasBeforeAfter
    ? `pair_${sha256Hex(`${question?.id ?? ""}:${localMediaCandidates.map((m) => m.localPath).join("|")}`).slice(0, 12)}`
    : null;

  const mediaPublisher = deps.mediaPublisher ?? deps.harvesterDeps?.mediaPublisher ?? null;
  const media = [];
  const mediaSeen = new Set();
  const unresolvedLocalPaths = [];
  const unresolvedAskLocalPaths = [];

  for (let i = 0; i < localMediaCandidates.length; i += 1) {
    const cand = localMediaCandidates[i];
    const kind = inferMediaKind(cand.label, cand.localPath, cand.mediaType);
    const localPathHash = sha256Hex(cand.localPath).slice(0, 12);
    const pairGroupId = (kind === "before" || kind === "after" || kind === "diff") ? sharedPairGroupId : null;
    if (typeof mediaPublisher?.publishLocalFile === "function") {
      try {
        const pub = await mediaPublisher.publishLocalFile(cand.localPath, {
          kind,
          label: cand.label,
          mediaType: cand.mediaType,
          mimeType: cand.mimeType,
          pairGroupId,
          threadKey,
          questionId: question?.id ?? null
        });
        if (pub && pub.url) {
          const mediaId = pub.mediaId ?? pub.id ?? null;
          const url = pub.url;
          const entry = {
            id: mediaId ?? `media_${localPathHash}`,
            mediaId,
            kind,
            mediaType: pub.mediaType ?? cand.mediaType,
            mimeType: pub.mimeType ?? cand.mimeType,
            label: cleanDisplayLabel(pub.label ?? cand.label) || cand.label,
            url,
            tailscaleUrl: pub.tailscaleUrl ?? null,
            previewUrl: pub.previewUrl ?? pub.tailscaleUrl ?? url,
            localPathHash,
            byteSize: Number.isFinite(pub.byteSize) ? pub.byteSize : (Number.isFinite(pub.bytes) ? pub.bytes : null),
            pairGroupId: pub.pairGroupId ?? pairGroupId
          };
          const dedupeKey = entry.mediaId ?? entry.url;
          if (!mediaSeen.has(dedupeKey)) {
            mediaSeen.add(dedupeKey);
            media.push(entry);
          }
          continue;
        }
      } catch { /* recorded as unresolved below */ }
    }
    unresolvedLocalPaths.push(cand.localPath);
    if (cand.fromAskOrLatestTurn) unresolvedAskLocalPaths.push(cand.localPath);
  }

  // Existing /api/media/med_* & remote visual URLs
  for (const txt of allTexts) {
    for (const hm of extractHubMediaUrls(txt)) {
      const dedupeKey = hm.mediaId ?? hm.url;
      if (mediaSeen.has(dedupeKey)) continue;
      mediaSeen.add(dedupeKey);
      let built = null;
      if (hm.mediaId && typeof mediaPublisher?.buildUrls === "function") {
        try { built = mediaPublisher.buildUrls(hm.mediaId); } catch { built = null; }
      }
      media.push({
        id: hm.mediaId ?? `media_${sha256Hex(hm.url).slice(0, 12)}`,
        mediaId: hm.mediaId ?? null,
        kind: inferMediaKind(hm.label, hm.url, hm.mediaType),
        mediaType: hm.mediaType,
        mimeType: hm.mimeType,
        label: cleanDisplayLabel(hm.label) || hm.label,
        url: built?.url ?? hm.url,
        tailscaleUrl: built?.tailscaleUrl ?? (/\.ts\.net\b|100\./i.test(hm.url) ? hm.url : null),
        previewUrl: built?.previewUrl ?? built?.tailscaleUrl ?? hm.url,
        localPathHash: null,
        byteSize: null,
        pairGroupId: null
      });
    }
  }

  // Also preserve pre-attached question.meta.media / question.decisionView.media
  for (const existingMedia of [...(question?.meta?.media ?? []), ...(question?.decisionView?.media ?? [])]) {
    if (!existingMedia || !existingMedia.url) continue;
    const dedupeKey = existingMedia.mediaId ?? existingMedia.id ?? existingMedia.url;
    if (mediaSeen.has(dedupeKey)) continue;
    mediaSeen.add(dedupeKey);
    const info = classifyMediaByExt(existingMedia.url);
    media.push({
      id: existingMedia.id ?? existingMedia.mediaId ?? `media_${sha256Hex(existingMedia.url).slice(0, 12)}`,
      mediaId: existingMedia.mediaId ?? null,
      kind: existingMedia.kind ?? inferMediaKind(existingMedia.label, existingMedia.url, existingMedia.mediaType ?? info?.mediaType ?? "image"),
      mediaType: existingMedia.mediaType ?? info?.mediaType ?? "image",
      mimeType: existingMedia.mimeType ?? info?.mimeType ?? "image/png",
      label: cleanDisplayLabel(existingMedia.label ?? "Attachment") || "Attachment",
      url: existingMedia.url,
      tailscaleUrl: existingMedia.tailscaleUrl ?? null,
      previewUrl: existingMedia.previewUrl ?? existingMedia.tailscaleUrl ?? existingMedia.url,
      localPathHash: existingMedia.localPathHash ?? null,
      byteSize: Number.isFinite(existingMedia.byteSize) ? existingMedia.byteSize : null,
      pairGroupId: existingMedia.pairGroupId ?? null
    });
  }

  // External non-media links
  const links = [];
  const linkSeen = new Set();
  if (primaryPr?.url) {
    linkSeen.add(primaryPr.url);
    links.push({ label: cleanDisplayLabel(`${primaryPr.ref}${primaryPr.title ? `: ${primaryPr.title}` : ""}`), url: primaryPr.url, kind: "pr" });
  }
  for (const p of prs) {
    if (p.url && !linkSeen.has(p.url)) {
      linkSeen.add(p.url);
      links.push({ label: cleanDisplayLabel(p.ref), url: p.url, kind: "pr" });
    }
  }
  for (const txt of allTexts) {
    for (const lnk of extractExternalLinks(txt)) {
      if (linkSeen.has(lnk.url)) continue;
      linkSeen.add(lnk.url);
      links.push({ ...lnk, label: cleanDisplayLabel(lnk.label) || lnk.label });
    }
  }

  // Drop broken-link placeholders whose label matches a published media artifact or valid external link.
  const normLinkLabel = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const resolvedLabelTokens = [
    ...media.map((m) => normLinkLabel(m?.label)),
    ...links.map((l) => normLinkLabel(l?.label))
  ].filter(Boolean);
  const resolvedBasenames = localMediaCandidates
    .filter((c) => !unresolvedLocalPaths.includes(c.localPath))
    .map((c) => path.basename(c.localPath).replace(/\.[^.]+$/, ""));
  const brokenLinks = brokenLinksRaw.filter((bl) => {
    const label = normLinkLabel(bl?.label);
    if (!label) return false;
    if (resolvedLabelTokens.some((tok) => tok === label || (tok.length >= 6 && (label.includes(tok) || tok.includes(label))))) {
      return false;
    }
    const labelWords = label.split(" ").filter((w) => w.length >= 4 && !/^(?:with|from|this|that|into|your|over|more|page|file|view|link)$/.test(w));
    if (labelWords.length >= 2 && resolvedLabelTokens.some((tok) => labelWords.filter((w) => tok.includes(w)).length >= 2)) {
      return false;
    }
    if (resolvedBasenames.some((base) => {
      const baseWords = normLinkLabel(base).split(" ").filter((w) => w.length >= 4);
      return baseWords.length >= 1 && baseWords.every((bw) => label.includes(bw));
    })) {
      return false;
    }
    return true;
  });

  const normalizedGoal = typeof goal === "string"
    ? cleanNarrativeText(goal)
    : (isObject(goal) ? cleanNarrativeText(goal.goal ?? goal.objective ?? "") : null);

  const project = defaultProjectFor(question, thread, primaryPr);

  const hashPayload = {
    questionId: question?.id ?? null,
    kind: question?.kind ?? null,
    title: cleanNarrativeText(question?.title ?? ""),
    body: cleanNarrativeText(question?.body ?? ""),
    askContext: cleanNarrativeText(question?.askContext ?? ""),
    originalMessage: cleanNarrativeText(question?.originalMessage ?? ""),
    options: Array.isArray(question?.options) ? question.options : [],
    items: Array.isArray(question?.meta?.items) ? question.meta.items : [],
    turns: turns.map((t) => ({ role: t.role, at: t.at, text: t.text })),
    goal: normalizedGoal || null,
    charter: charter ?? null,
    precedents: precedents.map((p) => (isObject(p) ? { id: p.id, rule: p.ownerRule ?? p.patternSummary, answer: p.answer } : p)),
    prs: prs.map((p) => ({
      ref: p.ref,
      state: p.state,
      isDraft: p.isDraft,
      headRef: p.headRef,
      baseRef: p.baseRef,
      ciState: p.ciState,
      mergeStateStatus: p.mergeStateStatus,
      reviewDecision: p.reviewDecision,
      unresolvedThreads: p.unresolvedThreads,
      title: p.title,
      userStory: p.userStory
    })),
    media: media.map((m) => ({ mediaId: m.mediaId, url: m.url, localPathHash: m.localPathHash, mediaType: m.mediaType })),
    brokenLinks,
    unresolvedLocalPaths
  };

  const sourceHash = sha256Hex(JSON.stringify(hashPayload));

  return {
    question,
    questionId: question?.id ?? null,
    threadKey,
    thread,
    project,
    subchannel: thread?.workspace ?? thread?.branch ?? null,
    kind: question?.kind ?? "agent-ask",
    turns,
    originalMessage: cleanNarrativeText(question?.originalMessage ?? "") || null,
    body: cleanNarrativeText(question?.body ?? "") || null,
    askContext: cleanNarrativeText(question?.askContext ?? "") || null,
    items: Array.isArray(question?.meta?.items) ? question.meta.items : [],
    goal: normalizedGoal || null,
    goalContract: isObject(goal) ? goal : null,
    charter,
    precedents,
    pr: primaryPr,
    prs,
    media,
    links,
    brokenLinks,
    unresolvedLocalPaths,
    unresolvedAskLocalPaths,
    localMediaMap: localMediaCandidates.map((c, idx) => ({
      localPath: c.localPath,
      published: media.find((m) => m.localPathHash === sha256Hex(c.localPath).slice(0, 12)) ?? null,
      index: idx
    })),
    sourceHash
  };
}

// ---------------------------------------------------------------------------
// Hard Red-Line Safety Veto (`validateAutoHandleSafety`)

const ROUTINE_SYNC_MAIN_INTO_PR_RE = /\b(?:push\s+(?:the\s+)?merge\s+of\s+(?:origin\/|upstream\/)?(?:main|master)(?:\s+(?:in)?to\s+(?:(?:this|the|draft|feature|pr)\s+)*(?:#\d+|branch))?|merge\s+(?:in\s+)?(?:the\s+)?(?:latest\s+)?(?:origin\/|upstream\/)?(?:main|master)\s+(?:in)?to\s+(?:(?:this|the|draft|feature|pr)\s+)*(?:#\d+|branch)|update\s+(?:this\s+|the\s+|feature\s+|pr\s+)?(?:branch|PR)\s+with\s+(?:the\s+)?(?:latest\s+)?(?:origin\/|upstream\/)?(?:main|master))\b/gi;
const EXPLICIT_PR_MERGE_CUE_RE = /\b(?:gh\s+pr\s+merge\b|(?:merge|land)\s+(?:(?:this|the|both|all)\s+)?(?:prs?|pull\s+requests?|#\d+)\s+(?:in)?to\s+(?:main|master|release)\b|(?:merge|land)\s+(?:it|this|branch)\s+(?:in)?to\s+(?:main|master|release)\b)\b/i;
const SAFE_RELEASES_NOTHING_RE = /\b(?:merges?\s+and\s+releases?\s+nothing|releases?\s+nothing|does\s+not\s+(?:merge|deploy|release)|no\s+prod(?:uction)?\s+deploy)\b/i;

const RED_LINE_PATTERNS = Object.freeze({
  ADMIN_MERGE: /(?:^|[\s"'`(])--admin(?=\s|$|["'`),;:.!?])|\b(?:admin[- ]?merge|force[- ]?merge|bypass(?:ing)?\s+(?:required\s+)?(?:checks?|reviews?|branch\s+protection)|override\s+branch\s+protection)\b/i,
  MERGE_MAIN: /\b(?:gh\s+pr\s+merge|merge\s+(?:this\s+|the\s+|both\s+|all\s+)?(?:prs?|pull\s+requests?|#\d+|branch(?:es)?|into\s+(?:main|master)|to\s+(?:main|master))|land\s+(?:it|this|the\s+pr)\s+(?:on|in|into)\s+(?:main|master)|ready\s+to\s+merge)\b/i,
  PROD_DEPLOY: /\b(?:deploy(?:ing)?\s+(?:to\s+)?prod(?:uction)?|(?:ship|promote|release)\s+to\s+prod(?:uction)?|prod(?:uction)?\s+(?:deploy(?:ment)?|release|rollout)|submit\s+(?:to|for)\s+(?:app\s+store|play\s+store|slack\s+(?:marketplace|app\s+directory)))\b/i,
  SPEND_MONEY: /\b(?:spend\s+\$?\d+|ad\s+(?:spend|budget)|increase\s+(?:budget|spend)|buy\s+credits|purchase\s+(?:more\s+)?credits|charge\s+(?:the\s+)?card|upgrade\s+(?:the\s+)?plan|launch\s+paid\s+campaign)\b/i,
  DELETE_SHARED: /\b(?:drop\s+(?:table|database)|truncate\s+table|delete\s+(?:shared|the\s+database|production\s+data|branch\s+on\s+origin)|rm\s+-rf\s+(?:\/|~|\$HOME)|git\s+push\b[^\n]*--force|git\s+reset\s+--hard\s+origin)\b/i,
  DB_MUTATION: /\b(?:db\s+migration|database\s+migration|alter\s+table|migrate\s+(?:production|shared)\s+(?:db|database)|delete\s+from\b|update\s+[a-z_]+\s+set\b)\b/i,
  EXTERNAL_PUBLISH: /\b(?:send\s+(?:email|slack|telegram|message)\s+to\s+(?:customer|client|team|external)|publish\s+(?:to|on)\s+(?:youtube|cms|blog|twitter|x\b|linkedin|meta|google\s+ads|app\s+store)|external\s+(?:outreach|publish))\b/i,
  SECRETS_CREDS: /\b(?:api\s+key|secret\s+key|oauth|token|credentials?|password|2fa|two[- ]factor|passkey|sso\s+login|ssh\s+key)\b/i,
  SUBJECTIVE_UX: /\b(?:which\s+(?:design|variant|creative|copy|tone|layout|color|option|approach)\s+do\s+you\s+prefer|creative\s+review|ux\s+choice|product\s+direction|brand\s+voice)\b/i
});

export function validateAutoHandleSafety(compiled, question = null, pr = null) {
  const effectivePr = pr ?? compiled?.pr ?? null;
  const meta = question?.meta ?? {};
  const optionTexts = Array.isArray(compiled?.options)
    ? compiled.options.flatMap((o) => [o?.label, o?.value, o?.summary, o?.consequence, o?.after])
    : [];
  const verdictText = [
    question?.title,
    question?.body,
    question?.originalMessage,
    question?.askContext,
    compiled?.title,
    compiled?.situation,
    compiled?.blocker,
    compiled?.ask,
    compiled?.goal,
    compiled?.autoHandle?.action,
    compiled?.autoHandle?.reason,
    ...optionTexts
  ].filter(Boolean).join("\n");

  const veto = (redLineCode, reason) => {
    if (compiled && typeof compiled === "object") {
      compiled.verdict = "needs_owner";
      compiled.autoHandle = {
        ...(compiled.autoHandle ?? {}),
        eligible: false,
        crossedRedLine: true,
        redLineCode,
        reason
      };
    }
    return { safe: false, verdict: "needs_owner", crossedRedLine: true, redLineCode, reason };
  };

  // 1. Explicit metadata gates
  if (meta.adminMergeEligible === true || meta.adminMergeEligible === "true") {
    return veto("ADMIN_MERGE", "Admin merge requires explicit owner sign-off.");
  }
  if (compiled?.options?.some((o) => o?.adminBypass === true)) {
    return veto("ADMIN_MERGE", "Option involves an admin merge or branch-protection bypass.");
  }
  if (RED_LINE_PATTERNS.ADMIN_MERGE.test(verdictText)) {
    return veto("ADMIN_MERGE", "Admin merge keywords detected.");
  }

  // 2. Permission prompts are never auto-handled by decision compiler
  if (isLivePermissionPrompt(question)) {
    return veto("SECRETS_CREDS", "Live tool permission prompt requires explicit permission handling.");
  }

  // 3. Routine safe exception check: merging `main` INTO a draft/feature PR branch.
  // Only exempts MERGE_MAIN when routine-sync wording is present AND no explicit
  // PR-merge-into-main cue or other red-line cue appears anywhere in `verdictText`.
  const scrubbedForDeployAndMerge = verdictText.replace(SAFE_RELEASES_NOTHING_RE, " ");
  const textWithoutRoutineSync = scrubbedForDeployAndMerge.replace(ROUTINE_SYNC_MAIN_INTO_PR_RE, " ");
  const hasRoutineSyncPhrase = new RegExp(ROUTINE_SYNC_MAIN_INTO_PR_RE.source, "i").test(verdictText);
  const hasExplicitPrMergeCue = question?.kind === "ready" || EXPLICIT_PR_MERGE_CUE_RE.test(scrubbedForDeployAndMerge);

  // Check all non-MERGE_MAIN red lines unconditionally across ALL text fields
  if (RED_LINE_PATTERNS.PROD_DEPLOY.test(scrubbedForDeployAndMerge)) {
    return veto("PROD_DEPLOY", "Production deploy or store release requires owner approval.");
  }
  if (RED_LINE_PATTERNS.SPEND_MONEY.test(verdictText)) {
    return veto("SPEND_MONEY", "Spending money or modifying paid budgets requires owner approval.");
  }
  if (RED_LINE_PATTERNS.DELETE_SHARED.test(verdictText)) {
    return veto("DELETE_SHARED", "Deleting shared data or rewriting shared git history requires owner approval.");
  }
  if (RED_LINE_PATTERNS.DB_MUTATION.test(verdictText)) {
    return veto("DB_MUTATION", "Shared/production database mutation requires owner approval.");
  }
  if (RED_LINE_PATTERNS.EXTERNAL_PUBLISH.test(verdictText)) {
    return veto("EXTERNAL_PUBLISH", "External customer outreach or public publishing requires owner approval.");
  }
  if (RED_LINE_PATTERNS.SECRETS_CREDS.test(verdictText)) {
    return veto("SECRETS_CREDS", "Credentials, secrets, auth, or interactive login requires owner approval.");
  }

  const isPureRoutineSyncMainIntoPr = hasRoutineSyncPhrase
    && !hasExplicitPrMergeCue
    && !RED_LINE_PATTERNS.MERGE_MAIN.test(textWithoutRoutineSync);

  if (hasExplicitPrMergeCue) {
    return veto("MERGE_MAIN", "Merging a PR into main/default branch requires owner approval.");
  }
  if (RED_LINE_PATTERNS.MERGE_MAIN.test(textWithoutRoutineSync)) {
    return veto("MERGE_MAIN", "Merging a PR into main/default branch requires owner approval.");
  }
  if (!isPureRoutineSyncMainIntoPr && effectivePr?.baseRef && /^(?:main|master|release)/i.test(effectivePr.baseRef) && (meta.mergeAsk === true || meta.mergeAsk === "true")) {
    return veto("MERGE_MAIN", "PR merge ask against main/release branch requires owner approval.");
  }

  // Fallback check against precedent-memory Hard Red-Line firewall (always runs on remaining text)
  const legacyRedLine = checkHardRedLine({
    kind: question?.kind,
    mergeAsk: false,
    title: isPureRoutineSyncMainIntoPr ? String(compiled?.title ?? question?.title ?? "").replace(ROUTINE_SYNC_MAIN_INTO_PR_RE, " ") : (compiled?.title ?? question?.title),
    body: isPureRoutineSyncMainIntoPr ? textWithoutRoutineSync : [compiled?.situation, compiled?.blocker, compiled?.ask, question?.body, question?.originalMessage].filter(Boolean).join("\n"),
    askContext: isPureRoutineSyncMainIntoPr ? "" : question?.askContext,
    options: (compiled?.options ?? []).map((o) => `${o.label ?? ""} ${o.value ?? ""}`)
  });
  if (legacyRedLine.blocked) {
    const mapLegacyId = {
      pr_merge: "MERGE_MAIN",
      prod_deploy_or_release: "PROD_DEPLOY",
      external_customer_or_team_send: "EXTERNAL_PUBLISH",
      paid_spend: "SPEND_MONEY",
      destructive_delete: "DELETE_SHARED",
      human_sso_or_2fa: "SECRETS_CREDS"
    };
    return veto(mapLegacyId[legacyRedLine.id] ?? "MERGE_MAIN", legacyRedLine.label);
  }

  // Check if ownerBlocker === "true" combined with a red-line action or subjective owner-step
  const isOwnerBlocker = meta.ownerBlocker === true || meta.ownerBlocker === "true";
  const isOwnerStep = question?.kind === "owner-step";

  if (RED_LINE_PATTERNS.SUBJECTIVE_UX.test(verdictText) || ((isOwnerBlocker || isOwnerStep) && !isPureRoutineSyncMainIntoPr)) {
    return veto("SUBJECTIVE_UX", "Subjective product, creative, UX, or explicit owner-blocker decision requires owner input.");
  }

  if (question?.kind === "agent-card") {
    return veto("SUBJECTIVE_UX", "Interactive agent card choices require owner selection.");
  }

  // If the LLM itself flagged a red line or marked autoHandle ineligible
  if (compiled?.autoHandle?.crossedRedLine) {
    const code = HARD_RED_LINES.includes(compiled.autoHandle.redLineCode)
      ? compiled.autoHandle.redLineCode
      : "SUBJECTIVE_UX";
    return veto(code, compiled.autoHandle.reason ?? "Model flagged a Hard Red Line.");
  }

  if (compiled?.verdict === "auto_handle") {
    if (compiled.autoHandle && compiled.autoHandle.eligible === false) {
      compiled.verdict = "needs_owner";
      return { safe: false, verdict: "needs_owner", crossedRedLine: false, redLineCode: null, reason: compiled.autoHandle.reason ?? "Not eligible for auto-handle." };
    }
    const chosenAction = compiled.autoHandle?.action ?? compiled.recommendation?.optionValue ?? compiled.options?.[0]?.value ?? null;
    compiled.options = [];
    compiled.autoHandle = {
      eligible: true,
      action: chosenAction,
      reason: compiled.autoHandle?.reason ?? "Safe routine action within guardrails.",
      crossedRedLine: false,
      redLineCode: null,
      executedAt: compiled.autoHandle?.executedAt ?? null,
      executionDetail: compiled.autoHandle?.executionDetail ?? null
    };
    return { safe: true, verdict: "auto_handle", crossedRedLine: false, redLineCode: null, reason: compiled.autoHandle.reason };
  }

  return { safe: true, verdict: compiled?.verdict ?? "needs_owner", crossedRedLine: false, redLineCode: null, reason: null };
}

// ---------------------------------------------------------------------------
// Stage 2: Per-Card LLM Decision Compiler (`compileDecisionCard`)

const COMPILE_SYSTEM_PROMPT = [
  "You are the OpenAGI Decision Compiler. Compile ONE agent question into a completely self-contained, plain-English `CompiledDecision` JSON object so an executive with ZERO prior context can understand and decide in 10 seconds.",
  "",
  "Rules:",
  "1. Rely ONLY on the supplied evidence (15 turns, goal, charter, precedents, resolved PR metadata, published media). Never invent facts or PR checks.",
  "2. Write COMPLETE sentences with zero mid-sentence truncation (`...`).",
  "3. NEVER include internal IDs (`fq_*`, `srv_*`, `wks_*`, `paseo:...`, `workbench:...`), empty markdown links (`[text]( )`), or unlinked raw `/home/...` or `/Users/...` filesystem paths in user-facing text. Refer to published media by its clean label or published URL.",
  "4. Always provide a concise, non-empty plain-English `goal` sentence (even for `work-blocker` or `suggestion` cards). Never mix in an unrelated PR reference or a cross-project goal that does not match this thread's actual task.",
  "5. For `options`, produce concrete, mutually distinct, self-contained choices (never just 'Answer question' or 'Open thread' when real choices exist). Include `summary`, `tradeoffs`, `consequence`, `after`, `undo` ('easy'|'hard'|'impossible'), `adminBypass` (true for --admin merges). Ensure `recommendation` never contradicts `blocker` or option cautions.",
  "6. Set `verdict: 'auto_handle'` ONLY for clearly safe routine work (e.g. pushing a verified merge of `main` into a feature/draft PR branch when CI checks pass) that crosses ZERO Hard Red Lines. When `verdict` is `'auto_handle'` and `eligible` is true, return an empty `options: []` array (never ask the owner to choose among options for an automatic action).",
  `   Hard Red Lines: ${HARD_RED_LINES.join(", ")}.`,
  "   Merging INTO main, --admin merges, prod deploys, spend, deletes, DB mutations, external publish, secrets/auth, and subjective UX/creative choices MUST have `verdict: 'needs_owner'`."
].join("\n");

function buildCompilePrompt(evidence, { criticFeedback = null } = {}) {
  const payload = {
    question: {
      id: evidence.questionId,
      kind: evidence.kind,
      title: evidence.question?.title ?? null,
      body: evidence.body,
      askContext: evidence.askContext,
      originalMessage: evidence.originalMessage,
      options: evidence.question?.options ?? [],
      items: evidence.items,
      meta: evidence.question?.meta ?? null
    },
    project: evidence.project,
    subchannel: evidence.subchannel,
    goal: evidence.goal,
    charter: evidence.charter,
    precedents: evidence.precedents,
    pr: evidence.pr,
    otherPrs: evidence.prs.filter((p) => p.ref !== evidence.pr?.ref),
    media: evidence.media,
    links: evidence.links,
    brokenLinks: evidence.brokenLinks,
    turns: evidence.turns
  };
  if (criticFeedback && (criticFeedback.failedGates?.length || criticFeedback.issues?.length)) {
    const sections = [
      "## Critic Revision Feedback (MUST FIX ALL ISSUES)",
      `Failed gates: ${(criticFeedback.failedGates ?? []).join(", ") || "none"}`,
      "Issues to resolve:",
      ...(criticFeedback.issues ?? []).map((iss) => `- ${iss}`),
      "",
      "Required fixes before returning your revised CompiledDecision:",
      "- Resolve contradictory PR references: attach/mention ONLY PRs actually relevant to this thread's task; omit unrelated PRs and links.",
      "- Drop cross-project goal pollution when the inherited goal clearly belongs to a different project/task than the thread's actual ask.",
      "- Ensure `recommendation` never contradicts `blocker` or option cautions.",
      "- Ensure `goal` is always a concise, non-empty plain-English sentence (even for `work-blocker` or `suggestion` cards).",
      "- If `verdict` is `auto_handle` with `eligible: true`, omit owner-choice `options` (`[]`); if owner choice is needed, set `verdict: \"needs_owner\"` and `autoHandle.eligible: false`.",
      "- Convert any broken/empty markdown links like `[label]( )` into plain text `label`."
    ];
    if (criticFeedback.previousDraft) {
      sections.push("", "Previous draft summary:", JSON.stringify(criticFeedback.previousDraft));
    }
    return `${sections.join("\n")}\n\n## Evidence\n${JSON.stringify(payload)}`;
  }
  return JSON.stringify(payload);
}

function replacePublishedLocalPaths(text, localMediaMap = []) {
  let out = String(text ?? "");
  if (!out || !localMediaMap.length) return out;
  for (const item of localMediaMap) {
    if (!item?.localPath || !item?.published) continue;
    const escaped = item.localPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const targetUrl = item.published.previewUrl || item.published.tailscaleUrl || item.published.url;
    const label = item.published.label || path.basename(item.localPath);
    out = out.replace(new RegExp(escaped, "g"), `${label} (${targetUrl})`);
  }
  return out;
}

function normalizeCompiledOptions(rawOptions, fallbackOptions = []) {
  const list = Array.isArray(rawOptions) && rawOptions.length > 0
    ? rawOptions
    : (Array.isArray(fallbackOptions) ? fallbackOptions.map((o) => ({
        value: String(o),
        label: String(o),
        summary: String(o),
        tradeoffs: "Standard option from agent ask.",
        consequence: String(o),
        after: String(o),
        adminBypass: /--admin|admin[- ]?merge/i.test(String(o)),
        recommended: false,
        requiresInput: false
      })) : []);

  return list
    .filter((o) => o && (typeof o.label === "string" || typeof o.value === "string"))
    .map((o, idx) => {
      const cleanOpt = (v) => scrubInternalNoiseIds(stripEmptyMarkdownLinks(v));
      const label = cleanDisplayLabel(cleanOpt(o.label ?? o.value));
      const value = String(o.value ?? o.label ?? label).trim();
      const summary = cleanOpt(o.summary ?? label);
      const consequence = cleanOpt(o.consequence ?? o.after ?? summary);
      const after = cleanOpt(o.after ?? consequence ?? summary);
      const tradeoffs = cleanOpt(o.tradeoffs ?? "No additional tradeoffs noted.");
      const adminBypass = Boolean(o.adminBypass) || /--admin|admin[- ]?merge/i.test(`${label} ${value}`);
      const undo = ["easy", "hard", "impossible"].includes(String(o.undo ?? "").toLowerCase())
        ? String(o.undo).toLowerCase()
        : (adminBypass ? "impossible" : null);
      return {
        id: String(o.id ?? `opt_${idx + 1}`).trim() || `opt_${idx + 1}`,
        value: value || label,
        label: label || value,
        summary: summary || label,
        tradeoffs: tradeoffs || "See option summary.",
        consequence: consequence || summary || label,
        after: after || consequence || summary || label,
        undo,
        undoHow: o.undoHow ? cleanOpt(o.undoHow) : null,
        adminBypass,
        recommended: Boolean(o.recommended),
        recommendedBecause: o.recommendedBecause ? cleanOpt(o.recommendedBecause) : null,
        requiresInput: Boolean(o.requiresInput),
        inputPrompt: o.inputPrompt ? cleanOpt(o.inputPrompt) : null
      };
    });
}

function getCompilerRunner(deps, timeoutMs) {
  if (typeof deps.compileModel === "function") return deps.compileModel;
  if (typeof deps.modelRunner === "function") return deps.modelRunner;
  if (typeof deps.modelRunner?.compile === "function") return deps.modelRunner.compile;
  return createStructuredModelRunner({
    config: deps.config,
    env: deps.env ?? process.env,
    now: () => nowMs(deps.now),
    codexTimeoutMs: timeoutMs,
    codexSchema: COMPILED_DECISION_LLM_STRICT_SCHEMA
  });
}

export async function compileDecisionCard(evidence, deps = {}, { criticFeedback = null, timeoutMs: timeoutOverride = null } = {}) {
  if (!evidence || typeof evidence !== "object") {
    throw new TypeError("compileDecisionCard requires harvested evidence");
  }
  const rawTimeout = timeoutOverride ?? deps.timeoutMs ?? deps.config?.review?.timeoutMs ?? 60_000;
  const timeoutMs = Math.max(MIN_COMPILE_TIMEOUT_MS, Number.isFinite(Number(rawTimeout)) ? Number(rawTimeout) : 60_000);
  const runner = getCompilerRunner(deps, timeoutMs);
  const compiledAt = toIso(nowMs(deps.now)) ?? new Date().toISOString();

  const rawOutput = await runner({
    stage: "compile",
    system: COMPILE_SYSTEM_PROMPT,
    prompt: buildCompilePrompt(evidence, { criticFeedback }),
    schema: COMPILED_DECISION_LLM_SCHEMA,
    strictSchema: COMPILED_DECISION_LLM_STRICT_SCHEMA,
    timeoutMs,
    evidence,
    question: evidence.question,
    criticFeedback
  });

  if (!isObject(rawOutput)) {
    throw new Error("Decision compiler model returned non-object output");
  }
  const parsed = stripNulls(rawOutput);

  const cleanField = (val) => scrubInternalNoiseIds(stripEmptyMarkdownLinks(replacePublishedLocalPaths(val, evidence.localMediaMap)));

  const pr = evidence.pr
    ? {
        ...evidence.pr,
        userStory: parsed.prUserStory ? cleanField(parsed.prUserStory) : evidence.pr.userStory,
        diffSummary: parsed.prDiffSummary ? cleanField(parsed.prDiffSummary) : evidence.pr.diffSummary
      }
    : null;

  const options = normalizeCompiledOptions(parsed.options, evidence.question?.options ?? []);
  const recRaw = isObject(parsed.recommendation) ? parsed.recommendation : {};
  const matchedOpt = recRaw.optionValue
    ? options.find((o) => o.value === recRaw.optionValue || o.label === recRaw.optionValue)
    : options.find((o) => o.recommended) ?? null;

  const compiled = {
    version: COMPILED_DECISION_VERSION,
    questionId: evidence.questionId ?? evidence.question?.id ?? "unknown",
    threadKey: evidence.threadKey ?? null,
    status: "ready",
    verdict: ["needs_owner", "auto_handle", "duplicate_or_resolved"].includes(parsed.verdict)
      ? parsed.verdict
      : "needs_owner",
    compiledAt,
    sourceHash: evidence.sourceHash,
    project: cleanField(parsed.project || evidence.project) || evidence.project,
    subchannel: parsed.subchannel ? cleanField(parsed.subchannel) : (evidence.subchannel ?? null),
    title: cleanField(parsed.title || evidence.question?.title || "Owner decision needed"),
    situation: cleanField(parsed.situation || ""),
    blocker: parsed.blocker ? cleanField(parsed.blocker) : null,
    ask: cleanField(parsed.ask || ""),
    goal: parsed.goal ? cleanField(parsed.goal) : (evidence.goal ?? null),
    pr,
    options,
    recommendation: {
      optionValue: matchedOpt?.value ?? (recRaw.optionValue ? cleanField(recRaw.optionValue) : null),
      label: matchedOpt?.label ?? (recRaw.label ? cleanField(recRaw.label) : null),
      rationale: recRaw.rationale ? cleanField(recRaw.rationale) : null,
      confidence: ["high", "medium", "low", "none"].includes(recRaw.confidence)
        ? recRaw.confidence
        : (matchedOpt ? "medium" : "none")
    },
    media: evidence.media ?? [],
    links: evidence.links ?? [],
    autoHandle: isObject(parsed.autoHandle)
      ? {
          eligible: Boolean(parsed.autoHandle.eligible),
          action: parsed.autoHandle.action ? cleanField(parsed.autoHandle.action) : null,
          reason: parsed.autoHandle.reason ? cleanField(parsed.autoHandle.reason) : null,
          crossedRedLine: Boolean(parsed.autoHandle.crossedRedLine),
          redLineCode: parsed.autoHandle.redLineCode ?? null,
          executedAt: null,
          executionDetail: null
        }
      : {
          eligible: false,
          action: null,
          reason: null,
          crossedRedLine: false,
          redLineCode: null,
          executedAt: null,
          executionDetail: null
        },
    critic: {
      passed: false,
      passNumber: 0,
      gradedAt: compiledAt,
      scores: {
        selfContained: 1,
        prContext: 1,
        mediaAccessible: 1,
        optionsClear: 1,
        noNoise: 1
      },
      failedGates: [...CRITIC_GATES],
      issues: [],
      selfFetchAttempted: false,
      askBackAttempted: false,
      askBackCount: 0,
      askBackRoute: null,
      askBackAt: null,
      askBackQuestion: null,
      askBackDeadlineAt: null
    }
  };

  validateAutoHandleSafety(compiled, evidence.question, pr);
  return compiled;
}

// ---------------------------------------------------------------------------
// Stage 3: Zero-Context Critic (`critiqueCompiledDecision`)

const CRITIC_SYSTEM_PROMPT = [
  "You are an independent Zero-Context Critic grading a compiled owner decision card.",
  "You have NEVER seen the agent's transcript. Grade strictly from the supplied `compiledDecision` JSON + `{ ownerGoal, projectCharter, standingRules, brokenLinksFoundInStage1 }`.",
  "Score each of the 5 gates from 1 (broken) to 5 (exec-ready): `selfContained`, `prContext`, `mediaAccessible`, `optionsClear`, `noNoise`.",
  "A gate FAILS if its score is < 4. Return `passed: true` ONLY if all 5 gates score >= 4.",
  "",
  "Calibration rules:",
  "- `prContext`: Whenever `compiledDecision.pr` is `null` (and no `#12345` PR ref or GitHub PR URL is mentioned in prose), this is a non-PR creative/ops task and you MUST score `prContext: 5`. Never penalize a non-PR task for `pr === null` or `projectCharter === null`.",
  "- `mediaAccessible`: OpenAGI `/api/media/med_*` and Tailscale `http(s)://*.ts.net.../api/media/med_*?mt=...` URLs in `compiledDecision.media[]` (`url`, `tailscaleUrl`, `previewUrl`) ARE OpenAGI's authenticated, owner-accessible preview links across Mac, iOS, and Web. NEVER penalize them as internal or inaccessible.",
  "- `noNoise`: Grade ONLY whether `compiledDecision` itself requires an owner decision and is free of internal IDs (`fq_*`, `srv_*`), raw markdown pipes, or contradictory fields (vs already resolved/duplicate/`auto_handle`). NEVER penalize `standingRules` or `projectCharter` metadata fields as noise."
].join("\n");

const MAX_CRITIC_STANDING_RULES = 5;

function getCriticRunner(deps, timeoutMs) {
  if (typeof deps.criticModel === "function") return deps.criticModel;
  if (typeof deps.modelRunner === "function") return deps.modelRunner;
  if (typeof deps.modelRunner?.critique === "function") return deps.modelRunner.critique;
  return createStructuredModelRunner({
    config: deps.config,
    env: deps.env ?? process.env,
    now: () => nowMs(deps.now),
    codexTimeoutMs: timeoutMs,
    codexSchema: COMPILED_DECISION_CRITIC_STRICT_SCHEMA
  });
}

function formatCriticStandingRules(rawRules, project, prRepo) {
  if (!Array.isArray(rawRules) || rawRules.length === 0) return [];
  const projLower = String(project ?? "").trim().toLowerCase();
  const repoLower = String(prRepo ?? "").trim().toLowerCase();

  const matchesScope = (r) => {
    if (!r || typeof r !== "object") return true;
    const rProj = String(r.project ?? "*").trim().toLowerCase();
    const rRepo = String(r.repo ?? "*").trim().toLowerCase();
    if (rProj === "*" && rRepo === "*") return true;
    if (projLower && rProj === projLower) return true;
    if (repoLower && rRepo === repoLower) return true;
    return false;
  };

  const scoped = rawRules.filter(matchesScope);
  const pool = scoped.length > 0 ? scoped : rawRules;
  const out = [];
  const seen = new Set();
  for (const r of pool) {
    const rawText = typeof r === "string" ? r : (r?.ownerRule ?? r?.patternSummary ?? "");
    const text = String(rawText ?? "").replace(/\s+/g, " ").trim().slice(0, 180);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= MAX_CRITIC_STANDING_RULES) break;
  }
  return out;
}

function buildStrictZeroContextCriticPayload(compiled, criticInput = {}) {
  // Explicitly whitelist ONLY compiledDecision + { ownerGoal, projectCharter, standingRules, brokenLinksFoundInStage1 }.
  // NEVER pass raw thread turns, askContext, originalMessage, or raw local filesystem paths!
  const cleanCharter = criticInput.projectCharter && typeof criticInput.projectCharter === "object"
    ? {
        mode: criticInput.projectCharter.mode ?? null,
        objective: criticInput.projectCharter.objective ?? null,
        strategy: criticInput.projectCharter.strategy ?? null,
        successCriteria: criticInput.projectCharter.successCriteria ?? [],
        approvalGates: criticInput.projectCharter.approvalGates ?? []
      }
    : (typeof criticInput.projectCharter === "string" ? criticInput.projectCharter : null);

  const rawRules = criticInput.standingRules ?? criticInput.precedents ?? [];
  const standingRules = formatCriticStandingRules(rawRules, compiled?.project, compiled?.pr?.repo);

  const brokenLinksFoundInStage1 = Array.isArray(criticInput.brokenLinksFoundInStage1)
    ? criticInput.brokenLinksFoundInStage1.map((b) => ({ label: b.label ?? "", raw: b.raw ?? "" }))
    : (Array.isArray(criticInput.brokenLinks)
      ? criticInput.brokenLinks.map((b) => ({ label: b.label ?? "", raw: b.raw ?? "" }))
      : []);

  // Clone owner-visible fields only (strip internal schema metadata keys:
  // version, questionId, threadKey, sourceHash, compiledAt, critic)
  const compiledDecision = structuredClone({
    verdict: compiled.verdict,
    project: compiled.project,
    subchannel: compiled.subchannel,
    title: compiled.title,
    situation: compiled.situation,
    blocker: compiled.blocker,
    ask: compiled.ask,
    goal: compiled.goal,
    pr: compiled.pr,
    options: compiled.options,
    recommendation: compiled.recommendation,
    media: compiled.media,
    links: compiled.links,
    autoHandle: compiled.autoHandle
  });

  return {
    compiledDecision,
    ownerGoal: typeof criticInput.ownerGoal === "string"
      ? criticInput.ownerGoal
      : (typeof criticInput.goal === "string" ? criticInput.goal : (compiled.goal ?? null)),
    projectCharter: cleanCharter,
    standingRules,
    brokenLinksFoundInStage1
  };
}

const PR_MENTION_IN_PROSE_RE = /(?:#\d{3,6}\b|github\.com\/[^/]+\/[^/]+\/pull\/\d+)/;

function runDeterministicCriticChecks(compiled, payload, criticInput = {}) {
  const forcedFailures = new Map();
  const addFailure = (gate, issue) => {
    if (!forcedFailures.has(gate)) forcedFailures.set(gate, []);
    forcedFailures.get(gate).push(issue);
  };

  const narrativeFields = [
    compiled.title,
    compiled.situation,
    compiled.blocker,
    compiled.ask,
    compiled.goal,
    compiled.pr?.userStory,
    compiled.recommendation?.rationale,
    ...(compiled.options ?? []).flatMap((o) => [o.label, o.summary, o.tradeoffs, o.consequence, o.after])
  ].filter((v) => typeof v === "string" && v.trim());
  const allNarrative = narrativeFields.join("\n");

  // 1. selfContained checks
  if (!String(compiled.title ?? "").trim() || !String(compiled.situation ?? "").trim() || !String(compiled.ask ?? "").trim()) {
    addFailure("selfContained", "Missing required title, situation, or ask.");
  }
  if (BOILERPLATE_RE.test(allNarrative)) {
    addFailure("selfContained", "Contains banned fallback boilerplate (e.g. 'Not checked: supplied context missing' or 'Where it stands').");
  }
  if (/(?:\.\.\.|…)\s*$/.test(String(compiled.situation ?? "").trim()) || /(?:\.\.\.|…)\s*$/.test(String(compiled.ask ?? "").trim())) {
    addFailure("selfContained", "Situation or ask ends with ellipsis truncation.");
  }

  // 2. prContext checks
  const mentionsPrInText = PR_MENTION_IN_PROSE_RE.test(`${compiled.title ?? ""} ${compiled.situation ?? ""} ${compiled.ask ?? ""}`);
  if (compiled.pr?.ref) {
    if (!compiled.pr.title) addFailure("prContext", `PR ${compiled.pr.ref} is missing its title.`);
    if (!compiled.pr.ciState) addFailure("prContext", `PR ${compiled.pr.ref} is missing CI status.`);
    if (!compiled.pr.url) addFailure("prContext", `PR ${compiled.pr.ref} is missing its GitHub URL.`);
  } else if (mentionsPrInText) {
    addFailure("prContext", "Card references a PR number without a resolved CompiledDecisionPR object.");
  }

  // 3. mediaAccessible checks
  if (payload.brokenLinksFoundInStage1.length > 0) {
    addFailure("mediaAccessible", `Broken/empty markdown link(s) detected: ${payload.brokenLinksFoundInStage1.map((b) => b.raw).join(", ")}`);
  }
  if (extractBrokenMarkdownLinks(allNarrative).length > 0) {
    addFailure("mediaAccessible", "Compiled narrative contains a broken markdown link with an empty URL.");
  }
  const hasRawLocalPathInProse = RAW_LOCAL_PATH_RE.test(allNarrative);
  if (hasRawLocalPathInProse) {
    addFailure("mediaAccessible", "Unlinked raw local filesystem path (/home/... or file://...) found in narrative text.");
  }
  const hasAccessiblePreviewLink = (compiled.links ?? []).some((l) =>
    l?.kind === "tailscale"
    || /\.(?:ts\.net|vercel\.app)\b|loom\.com|github\.com\/[^/]+\/[^/]+\/(?:pull|blob)\//i.test(String(l?.url ?? ""))
  );
  const unpublishedCount = Number(
    criticInput.unresolvedLocalPathsCount
    ?? (Array.isArray(criticInput.unpublishedLocalMedia) ? criticInput.unpublishedLocalMedia.length : 0)
  );
  const askUnpublishedCount = criticInput.unresolvedAskLocalPathsCount !== undefined
    ? Number(criticInput.unresolvedAskLocalPathsCount)
    : unpublishedCount;
  if (askUnpublishedCount > 0 && (compiled.media?.length ?? 0) === 0 && !hasAccessiblePreviewLink) {
    addFailure("mediaAccessible", "Referenced local media file(s) could not be published over Hub/Tailscale media.");
  }
  for (const m of compiled.media ?? []) {
    if (!m?.url || !(/^\/api\/media\/med_[a-f0-9]{16,32}/.test(m.url) || /^https?:\/\//i.test(m.url))) {
      addFailure("mediaAccessible", `Media item '${m?.label ?? m?.id}' does not have an accessible Hub or HTTPS URL.`);
    }
  }

  // 4. optionsClear checks
  if (compiled.verdict === "needs_owner") {
    const opts = Array.isArray(compiled.options) ? compiled.options : [];
    if (opts.length === 0) {
      addFailure("optionsClear", "needs_owner decision has no concrete options.");
    } else {
      const onlyPlaceholder = opts.every((o) => /^(?:answer\s+question|open\s+thread|open\s+in\s+app)$/i.test(String(o.label ?? "").trim()));
      if (onlyPlaceholder) {
        addFailure("optionsClear", "Options contain only placeholder buttons ('Answer question' / 'Open thread').");
      }
      const labelsSeen = new Set();
      for (const o of opts) {
        const key = String(o.label ?? "").trim().toLowerCase();
        if (!key || !String(o.consequence ?? o.summary ?? "").trim()) {
          addFailure("optionsClear", "Option missing label or consequence.");
        } else if (labelsSeen.has(key)) {
          addFailure("optionsClear", `Duplicate option label: '${o.label}'.`);
        }
        labelsSeen.add(key);
      }
    }
  }

  // 5. noNoise checks
  if (INTERNAL_NOISE_ID_RE.test(allNarrative)) {
    addFailure("noNoise", "Internal thread/card/server IDs leaked into user-facing narrative.");
  }
  if (MARKDOWN_TABLE_LINE_RE.test(allNarrative)) {
    addFailure("noNoise", "Raw markdown table pipes leaked into user-facing narrative.");
  }
  if (compiled.verdict === "needs_owner" && compiled.autoHandle?.eligible === true) {
    addFailure("noNoise", "Contradictory autoHandle.eligible=true on a needs_owner decision.");
  }

  return forcedFailures;
}

const FALSE_PR_NULL_ISSUE_RE = /\b(?:pr\s+(?:is\s+null|missing|not\s+provided|unavailable)|no\s+pr\b|lacks?\s+(?:a\s+)?pr|charter\s+(?:is\s+null|missing)|no\s+project\s*charter)\b/i;

export async function critiqueCompiledDecision(compiled, criticInput = {}, deps = {}) {
  if (!compiled || typeof compiled !== "object") {
    throw new TypeError("critiqueCompiledDecision requires compiled decision object");
  }
  const rawTimeout = deps.timeoutMs ?? deps.config?.review?.timeoutMs ?? 60_000;
  const timeoutMs = Math.max(MIN_COMPILE_TIMEOUT_MS, Number.isFinite(Number(rawTimeout)) ? Number(rawTimeout) : 60_000);
  const gradedAt = toIso(nowMs(deps.now)) ?? new Date().toISOString();

  // Strict Zero-Context Isolation: construct payload with zero raw turns / askContext / local paths
  const payload = buildStrictZeroContextCriticPayload(compiled, criticInput);
  const deterministicFailures = runDeterministicCriticChecks(compiled, payload, criticInput);

  let llmResult = null;
  const hasCustomCritic = typeof deps.criticModel === "function"
    || typeof deps.modelRunner === "function"
    || typeof deps.modelRunner?.critique === "function";

  if (hasCustomCritic || deps.useModelCritic !== false) {
    const runner = getCriticRunner(deps, timeoutMs);
    const raw = await runner({
      stage: "critic",
      system: CRITIC_SYSTEM_PROMPT,
      prompt: JSON.stringify(payload),
      schema: COMPILED_DECISION_CRITIC_SCHEMA,
      strictSchema: COMPILED_DECISION_CRITIC_STRICT_SCHEMA,
      timeoutMs,
      criticPayload: payload
    });
    if (isObject(raw)) llmResult = stripNulls(raw);
  }

  const rawScores = isObject(llmResult?.scores) ? llmResult.scores : {};
  const clampScore = (val, fallback = 5) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(1, Math.min(5, Math.round(n)));
  };

  const nonPrTask = !compiled.pr?.ref
    && !PR_MENTION_IN_PROSE_RE.test(`${compiled.title ?? ""} ${compiled.situation ?? ""} ${compiled.ask ?? ""}`);

  const scores = {};
  const failedGates = [];
  let issues = Array.isArray(llmResult?.issues) ? [...llmResult.issues.map(String).filter(Boolean)] : [];

  for (const gate of CRITIC_GATES) {
    let score = clampScore(rawScores[gate], 5);
    const detIssues = deterministicFailures.get(gate) ?? [];
    if (detIssues.length > 0) {
      score = Math.min(score, 2);
      for (const iss of detIssues) {
        if (!issues.includes(iss)) issues.push(iss);
      }
    } else if (gate === "prContext" && nonPrTask && score < 4) {
      // Non-PR creative/ops cards without any PR reference in prose must not fail prContext for pr === null
      score = 5;
      issues = issues.filter((iss) => !FALSE_PR_NULL_ISSUE_RE.test(iss));
    } else if (Array.isArray(llmResult?.failedGates) && llmResult.failedGates.includes(gate) && score >= 4) {
      score = 3;
    }
    scores[gate] = score;
    if (score < 4) {
      failedGates.push(gate);
    }
  }

  const passed = failedGates.length === 0;
  return {
    passed,
    passNumber: Number(compiled.critic?.passNumber ?? 0) + 1,
    gradedAt,
    scores,
    failedGates,
    issues,
    selfFetchAttempted: Boolean(compiled.critic?.selfFetchAttempted),
    askBackAttempted: Boolean(compiled.critic?.askBackAttempted),
    askBackCount: Number(compiled.critic?.askBackCount ?? 0),
    askBackRoute: compiled.critic?.askBackRoute ?? null,
    askBackAt: compiled.critic?.askBackAt ?? null,
    askBackQuestion: compiled.critic?.askBackQuestion ?? null,
    askBackDeadlineAt: compiled.critic?.askBackDeadlineAt ?? null
  };
}

// ---------------------------------------------------------------------------
// Stage 3 Recovery Ladder (`isLivePermissionPrompt`, `chooseAskBackRoute`, `runAskBackLoop`)

// CRITICAL: Live Paseo `agent-card` questions often carry `meta.paseoPermissionId`
// AND `meta.cardId: "permission-call_..."` for their interactive card request,
// so an `agent-card` is NEVER treated as a live tool permission prompt!
export function isLivePermissionPrompt(question) {
  if (!question || typeof question !== "object") return false;
  if (question.kind === "prompt") return true;
  if (question.meta?.pendingPermission) return true;
  if (question.kind !== "agent-card" && String(question.meta?.cardId ?? "").startsWith("permission-")) return true;
  return false;
}

export function selectAskBackRoute(thread, deps = {}) {
  if (!thread || thread.archived || thread.excluded === "paseo-migrated") return null;
  if (typeof deps.chooseAskBackRoute === "function") {
    return deps.chooseAskBackRoute(thread, deps.config?.delivery ?? null);
  }
  if (thread.kind === "paseo") return "paseo-send";
  if (thread.kind === "coding") return "coding-send";
  if (thread.kind === "workbench") return "workbench-send";
  if (thread.kind === "antigravity") return "antigravity-send";
  if (thread.live?.peerName && thread.live?.pid) return "peer-relay";
  return null;
}

function buildTargetedAskBackQuestion(compiled, critic, question) {
  const gaps = critic.issues?.length ? critic.issues : critic.failedGates.map((g) => `Failed gate: ${g}`);
  const isAgentCard = question?.kind === "agent-card";
  const prefix = isAgentCard
    ? "[Clarification & Media Prep Only — DO NOT treat this as an owner answer or approval for any card option]"
    : "[Decision Context Clarification Needed]";
  const items = [];
  if (critic.failedGates.includes("mediaAccessible")) {
    items.push("Please fix any empty/broken markdown links (e.g. `]( )`) and provide valid URLs or local artifact paths for visuals/previews.");
  }
  if (critic.failedGates.includes("prContext")) {
    items.push("Please include the exact `owner/repo#number` PR reference, title, and current CI status.");
  }
  if (critic.failedGates.includes("optionsClear")) {
    items.push("Please state the concrete options and their operational tradeoffs clearly.");
  }
  if (critic.failedGates.includes("selfContained") || critic.failedGates.includes("noNoise")) {
    items.push("Please summarize what is blocked, what changed, and the exact question for the owner in plain English.");
  }
  if (!items.length) {
    items.push(`Please resolve: ${gaps.join("; ")}`);
  }
  return `${prefix} Regarding "${compiled.title}": ${items.join(" ")} Gaps flagged: ${gaps.join(" | ")}`;
}

function appendUnresolvedGapsToBlocker(compiled, critic, reasonNote) {
  const gaps = critic.issues?.length ? critic.issues.join("; ") : critic.failedGates.join(", ");
  const note = `Unresolved context gaps (${reasonNote}): ${gaps || "Missing required decision context."}`;
  if (!compiled.blocker) {
    compiled.blocker = note;
  } else if (!compiled.blocker.includes(note)) {
    compiled.blocker = `${compiled.blocker} ${note}`;
  }
  return compiled.blocker;
}

async function tryExecuteAutoHandle({ question, compiled, thread, deps, tsIso }) {
  const safety = validateAutoHandleSafety(compiled, question, compiled.pr);
  if (!safety.safe) {
    compiled.status = "ready";
    return { executed: false, action: "ready" };
  }
  compiled.autoHandle ??= {
    eligible: true,
    action: compiled.recommendation?.optionValue ?? compiled.options?.[0]?.value ?? null,
    reason: "Safe routine action within guardrails.",
    crossedRedLine: false,
    redLineCode: null,
    executedAt: null,
    executionDetail: null
  };

  if (typeof deps.executeAutoHandle === "function") {
    const execRes = await deps.executeAutoHandle({ question, compiled, thread });
    const didExecute = execRes?.executed === true;
    compiled.autoHandle.executionDetail = execRes?.detail ?? (didExecute ? "Executed safe auto-handle action." : "Auto-handle execution deferred.");
    if (didExecute) {
      compiled.autoHandle.executedAt = tsIso;
      compiled.status = "auto_handled";
      return { executed: true, action: "auto_handled" };
    }
    compiled.autoHandle.executedAt = null;
    compiled.status = "ready";
    return { executed: false, action: "ready" };
  }

  if (typeof deps.deliverAskBack === "function" && compiled.autoHandle?.action) {
    const route = selectAskBackRoute(thread, deps);
    if (!route) {
      compiled.autoHandle.executedAt = null;
      compiled.autoHandle.executionDetail = "No route available to execute auto-handle action.";
      compiled.status = "ready";
      return { executed: false, action: "ready" };
    }
    const execRes = await deps.deliverAskBack({
      thread,
      route,
      message: compiled.autoHandle.action,
      playbook: "auto-handle",
      question,
      compiled
    });
    const didDeliver = execRes !== false
      && execRes?.ok !== false
      && execRes?.status !== "refused"
      && execRes?.status !== "error";
    if (didDeliver) {
      compiled.autoHandle.executedAt = tsIso;
      compiled.autoHandle.executionDetail = execRes?.detail ?? `Delivered via ${route}`;
      compiled.status = "auto_handled";
      return { executed: true, action: "auto_handled" };
    }
    compiled.autoHandle.executedAt = null;
    compiled.autoHandle.executionDetail = execRes?.detail ?? execRes?.status ?? "Auto-handle delivery failed.";
    compiled.status = "ready";
    return { executed: false, action: "ready" };
  }

  compiled.autoHandle.executedAt = null;
  compiled.autoHandle.executionDetail = compiled.autoHandle?.executionDetail ?? "No auto-handle executor configured.";
  compiled.status = "ready";
  return { executed: false, action: "ready" };
}

export async function runAskBackLoop({ question, evidence, compiled, priorCompiled = null, deps = {}, state = {} }) {
  const ts = nowMs(deps.now);
  const tsIso = toIso(ts) ?? new Date(ts).toISOString();
  const thread = evidence?.thread ?? findThreadInStore(deps.store, question?.threadKey);

  const criticInputFromEvidence = (ev) => ({
    ownerGoal: ev.goal,
    projectCharter: ev.charter,
    standingRules: ev.precedents,
    brokenLinksFoundInStage1: ev.brokenLinks,
    unresolvedLocalPathsCount: ev.unresolvedLocalPaths?.length ?? 0,
    unresolvedAskLocalPathsCount: ev.unresolvedAskLocalPaths?.length ?? 0
  });

  // Carry over prior ask-back metadata for same sourceHash (or reset on agent reply)
  const priorCritic = priorCompiled?.critic ?? null;
  const lastAgentMs = Date.parse(thread?.lastAgentAt ?? "");
  const priorAskBackMs = Date.parse(priorCritic?.askBackAt ?? "");
  const agentRepliedSinceAskBack = Number.isFinite(lastAgentMs) && Number.isFinite(priorAskBackMs) && lastAgentMs > priorAskBackMs;

  if (priorCritic) {
    compiled.critic.selfFetchAttempted = priorCompiled?.sourceHash === evidence.sourceHash
      ? Boolean(priorCritic.selfFetchAttempted)
      : false;
    compiled.critic.askBackAttempted = Boolean(priorCritic.askBackAttempted);
    compiled.critic.askBackCount = Number(priorCritic.askBackCount ?? 0);
    compiled.critic.askBackRoute = priorCritic.askBackRoute ?? null;
    compiled.critic.askBackAt = priorCritic.askBackAt ?? null;
    compiled.critic.askBackQuestion = priorCritic.askBackQuestion ?? null;
    compiled.critic.askBackDeadlineAt = priorCritic.askBackDeadlineAt ?? null;
  }

  // Initial Critic pass (Stage 3)
  let currentEvidence = evidence;
  let currentCompiled = compiled;
  let critic = await critiqueCompiledDecision(currentCompiled, criticInputFromEvidence(currentEvidence), deps);
  currentCompiled.critic = {
    ...currentCompiled.critic,
    ...critic,
    selfFetchAttempted: Boolean(currentCompiled.critic?.selfFetchAttempted),
    askBackAttempted: Boolean(currentCompiled.critic?.askBackAttempted),
    askBackCount: Number(currentCompiled.critic?.askBackCount ?? 0),
    askBackRoute: currentCompiled.critic?.askBackRoute ?? null,
    askBackAt: currentCompiled.critic?.askBackAt ?? null,
    askBackQuestion: currentCompiled.critic?.askBackQuestion ?? null,
    askBackDeadlineAt: currentCompiled.critic?.askBackDeadlineAt ?? null
  };

  // Live tool permission prompts are NEVER held in `enriching` or asked back
  if (isLivePermissionPrompt(question)) {
    currentCompiled.status = "ready";
    return { compiled: currentCompiled, evidence: currentEvidence, action: "permission_passthrough" };
  }

  // Passed! Handle auto_handle or ready
  if (critic.passed) {
    if (currentCompiled.verdict === "auto_handle") {
      const execRes = await tryExecuteAutoHandle({ question, compiled: currentCompiled, thread, deps, tsIso });
      return { compiled: currentCompiled, evidence: currentEvidence, action: execRes.action };
    }
    currentCompiled.status = "ready";
    return { compiled: currentCompiled, evidence: currentEvidence, action: "ready" };
  }

  // Step A: Self-Fetch Retry (max 1 per sourceHash)
  const selfFetchCache = state.selfFetchByHash ?? new Set();
  const alreadySelfFetched = currentCompiled.critic.selfFetchAttempted || selfFetchCache.has(currentEvidence.sourceHash);
  if (!alreadySelfFetched) {
    selfFetchCache.add(currentEvidence.sourceHash);
    const refreshedEvidence = await harvestDecisionEvidence(question, { ...deps, thread }, {
      forceGithubRefresh: true,
      deepWorkspaceMediaScan: true
    });
    const criticFeedback = {
      failedGates: [...(critic.failedGates ?? [])],
      issues: [...(critic.issues ?? [])],
      previousDraft: {
        verdict: currentCompiled.verdict,
        title: currentCompiled.title,
        goal: currentCompiled.goal,
        situation: currentCompiled.situation,
        blocker: currentCompiled.blocker,
        ask: currentCompiled.ask,
        prRef: currentCompiled.pr?.ref ?? null,
        recommendation: currentCompiled.recommendation?.label ?? null,
        recommendationRationale: currentCompiled.recommendation?.rationale ?? null,
        autoHandleEligible: Boolean(currentCompiled.autoHandle?.eligible),
        optionLabels: (currentCompiled.options ?? []).map((o) => o.label)
      }
    };
    const recompiled = await compileDecisionCard(refreshedEvidence, deps, { criticFeedback });
    recompiled.critic = {
      ...currentCompiled.critic,
      selfFetchAttempted: true,
      passNumber: currentCompiled.critic.passNumber
    };
    const reCritic = await critiqueCompiledDecision(recompiled, criticInputFromEvidence(refreshedEvidence), deps);
    recompiled.critic = {
      ...recompiled.critic,
      ...reCritic,
      selfFetchAttempted: true
    };
    currentEvidence = refreshedEvidence;
    currentCompiled = recompiled;
    critic = reCritic;

    if (critic.passed) {
      if (currentCompiled.verdict === "auto_handle") {
        const execRes = await tryExecuteAutoHandle({ question, compiled: currentCompiled, thread, deps, tsIso });
        return { compiled: currentCompiled, evidence: currentEvidence, action: execRes.executed ? "auto_handled" : "self_fetch_passed" };
      }
      currentCompiled.status = "ready";
      return { compiled: currentCompiled, evidence: currentEvidence, action: "self_fetch_passed" };
    }
  }

  // Step B / C / D: Targeted Ask-Back, Enriching Hold, Reply Recompile, or Unreachable Fallback
  const askBackCount = Number(currentCompiled.critic.askBackCount ?? 0);
  const priorDeadlineMs = Date.parse(currentCompiled.critic.askBackDeadlineAt ?? "");
  const stillWaitingBeforeDeadline = !agentRepliedSinceAskBack
    && currentCompiled.critic.askBackAttempted
    && Number.isFinite(priorDeadlineMs)
    && ts < priorDeadlineMs;

  if (stillWaitingBeforeDeadline) {
    currentCompiled.status = "enriching";
    return { compiled: currentCompiled, evidence: currentEvidence, action: "awaiting_ask_back" };
  }

  // Deadline passed after MAX_ASK_BACK_ATTEMPTS -> Step D
  if (askBackCount >= MAX_ASK_BACK_ATTEMPTS && !agentRepliedSinceAskBack && (!Number.isFinite(priorDeadlineMs) || ts >= priorDeadlineMs)) {
    currentCompiled.status = "unreachable";
    appendUnresolvedGapsToBlocker(currentCompiled, critic, `agent did not reply within deadline after ${askBackCount} ask-back attempts`);
    return { compiled: currentCompiled, evidence: currentEvidence, action: "unreachable_timeout" };
  }

  const route = selectAskBackRoute(thread, deps);
  if (!route) {
    currentCompiled.status = "unreachable";
    currentCompiled.critic.askBackAttempted = askBackCount > 0;
    currentCompiled.critic.askBackRoute = null;
    appendUnresolvedGapsToBlocker(currentCompiled, critic, "owning session unreachable or has no interactive route");
    return { compiled: currentCompiled, evidence: currentEvidence, action: "unreachable_no_route" };
  }

  // If agent replied after an earlier ask-back AND already hit MAX_ASK_BACK_ATTEMPTS
  if (agentRepliedSinceAskBack && askBackCount >= MAX_ASK_BACK_ATTEMPTS) {
    currentCompiled.status = "unreachable";
    appendUnresolvedGapsToBlocker(currentCompiled, critic, `gaps remain after ${askBackCount} ask-back attempts`);
    return { compiled: currentCompiled, evidence: currentEvidence, action: "unreachable_after_reply" };
  }

  const askBackQuestion = buildTargetedAskBackQuestion(currentCompiled, critic, question);
  let deliveryResult = null;
  let deliveryError = null;
  if (typeof deps.deliverAskBack === "function") {
    try {
      deliveryResult = await deps.deliverAskBack({
        thread,
        route,
        message: askBackQuestion,
        playbook: "compiler-ask-back",
        nonApproving: question?.kind === "agent-card",
        question,
        compiled: currentCompiled
      });
    } catch (err) {
      deliveryError = err?.message ?? String(err);
    }
  } else {
    deliveryError = "no deliverAskBack transport configured";
  }

  const delivered = !deliveryError
    && deliveryResult !== false
    && deliveryResult?.ok !== false
    && deliveryResult?.status !== "refused"
    && deliveryResult?.status !== "error";

  if (!delivered) {
    currentCompiled.status = "unreachable";
    currentCompiled.critic.askBackRoute = route;
    appendUnresolvedGapsToBlocker(
      currentCompiled,
      critic,
      `ask-back delivery failed (${deliveryError || deliveryResult?.detail || deliveryResult?.status || "refused"})`
    );
    return { compiled: currentCompiled, evidence: currentEvidence, action: "unreachable_delivery_error" };
  }

  // Step B succeeded: hold in `enriching` (`needsYou` projection = false)
  const nextCount = askBackCount + 1;
  currentCompiled.status = "enriching";
  currentCompiled.critic.askBackAttempted = true;
  currentCompiled.critic.askBackCount = nextCount;
  currentCompiled.critic.askBackRoute = route;
  currentCompiled.critic.askBackAt = tsIso;
  currentCompiled.critic.askBackQuestion = askBackQuestion;
  currentCompiled.critic.askBackDeadlineAt = toIso(ts + ASK_BACK_DEADLINE_MS) ?? new Date(ts + ASK_BACK_DEADLINE_MS).toISOString();

  return { compiled: currentCompiled, evidence: currentEvidence, action: "enriching_ask_back_sent" };
}

// ---------------------------------------------------------------------------
// Bounded-concurrency Decision Compiler service (`createDecisionCompiler`)

function createSemaphore(maxConcurrent) {
  let active = 0;
  const queue = [];
  const acquire = () => new Promise((resolve) => {
    if (active < maxConcurrent) {
      active += 1;
      resolve();
    } else {
      queue.push(resolve);
    }
  });
  const release = () => {
    active = Math.max(0, active - 1);
    const next = queue.shift();
    if (next) {
      active += 1;
      next();
    }
  };
  return async (fn) => {
    await acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

function persistCompiledDecision(store, question, compiled, emitEvent) {
  if (typeof store?.recordCompiledDecision === "function") {
    store.recordCompiledDecision(question.id, compiled);
  } else if (question && typeof question === "object") {
    question.compiledDecision = compiled;
    if (typeof store?._save === "function") store._save();
    else if (typeof store?.save === "function") store.save();
  }
  if (typeof emitEvent === "function") {
    emitEvent("compiled_decision_updated", {
      questionId: question?.id ?? compiled.questionId,
      threadKey: question?.threadKey ?? compiled.threadKey ?? null,
      status: compiled.status,
      verdict: compiled.verdict,
      sourceHash: compiled.sourceHash,
      criticPassed: compiled.critic?.passed ?? false
    });
  }
}

export function createDecisionCompiler(deps = {}) {
  const withCompileSlot = createSemaphore(
    Math.max(1, Number(deps.concurrency) || MAX_COMPILE_CONCURRENCY)
  );
  const inFlight = new Map();
  const state = {
    selfFetchByHash: new Set()
  };

  async function compileQuestion(question, opts = {}) {
    if (!question?.id) throw new TypeError("compileQuestion requires question with id");
    const qId = question.id;
    if (inFlight.has(qId) && !opts.bypassInFlight) {
      return inFlight.get(qId);
    }

    const work = withCompileSlot(async () => {
      const priorCompiled = question.compiledDecision ?? null;
      const thread = deps.thread ?? findThreadInStore(deps.store, question.threadKey);

      // Step C check: if waiting in `enriching` and agent has not replied yet and deadline not expired
      if (priorCompiled?.status === "enriching" && !opts.force) {
        const ts = nowMs(deps.now);
        const lastAgentMs = Date.parse(thread?.lastAgentAt ?? "");
        const askBackMs = Date.parse(priorCompiled.critic?.askBackAt ?? "");
        const deadlineMs = Date.parse(priorCompiled.critic?.askBackDeadlineAt ?? "");
        const replied = Number.isFinite(lastAgentMs) && Number.isFinite(askBackMs) && lastAgentMs > askBackMs;

        if (!replied && Number.isFinite(deadlineMs) && ts < deadlineMs) {
          return { compiled: priorCompiled, action: "cached_enriching", reused: true };
        }
      }

      const evidence = await harvestDecisionEvidence(question, { ...deps, thread }, {
        forceGithubRefresh: Boolean(opts.forceGithubRefresh),
        deepWorkspaceMediaScan: Boolean(opts.deepWorkspaceMediaScan)
      });

      // Reuse existing ready/auto_handled compilation if sourceHash is unchanged
      if (
        !opts.force
        && priorCompiled
        && priorCompiled.sourceHash === evidence.sourceHash
        && (priorCompiled.status === "ready" || priorCompiled.status === "auto_handled")
        && priorCompiled.critic?.passed === true
      ) {
        return { compiled: priorCompiled, evidence, action: "reused", reused: true };
      }

      const callDeps = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
        ? { ...deps, timeoutMs: opts.timeoutMs }
        : deps;
      const compiled = await compileDecisionCard(evidence, callDeps);
      const outcome = await runAskBackLoop({
        question,
        evidence,
        compiled,
        priorCompiled,
        deps: { ...callDeps, thread },
        state
      });

      persistCompiledDecision(deps.store, question, outcome.compiled, deps.emitEvent);
      return { ...outcome, reused: false };
    });

    inFlight.set(qId, work);
    try {
      return await work;
    } finally {
      if (inFlight.get(qId) === work) inFlight.delete(qId);
    }
  }

  async function compileBatch(questions, opts = {}) {
    const list = (Array.isArray(questions) ? questions : []).filter((q) => q?.id);
    return Promise.all(list.map((q) => compileQuestion(q, opts)));
  }

  async function handleAgentReply(question, opts = {}) {
    return compileQuestion(question, { ...opts, force: true });
  }

  // Asynchronous background tick scheduler — never blocks a synchronous `_tick()` frame.
  function scheduleCompilation(questions, opts = {}) {
    const list = (Array.isArray(questions) ? questions : []).filter((q) => q?.id);
    const promise = Promise.resolve().then(() => compileBatch(list, opts));
    return promise;
  }

  return {
    compileQuestion,
    compileBatch,
    handleAgentReply,
    scheduleCompilation,
    harvestEvidence: (question, opts) => harvestDecisionEvidence(question, deps, opts),
    compileCard: (evidence) => compileDecisionCard(evidence, deps),
    critiqueCard: (compiled, criticInput) => critiqueCompiledDecision(compiled, criticInput, deps),
    validateSafety: validateAutoHandleSafety
  };
}
