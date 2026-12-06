// Proactive blocker analysis, sibling-agent discovery, and unblock planning for
// the OpenAGI Fleet Supervisor. Pure: no disk, network, clock, or model calls.
// Never injects raw untrusted agent transcripts into prompts sent to sibling agents.

import { clampText, parsePaseoThreadKey, redactSecrets, shortHash } from "./contracts.js";
import { checkHardRedLine } from "./precedent-memory.js";

const DOMAIN_SPEC = Object.freeze([
  { tag: "pulumi", label: "shared Pulumi infrastructure", re: /\bpulumi\b/i, weight: 22 },
  { tag: "terraform", label: "Terraform infrastructure", re: /\bterraform\b/i, weight: 22 },
  { tag: "eks", label: "EKS cluster/node-group", re: /\b(?:eks|node[- ]?groups?|k8s|kubernetes|kubectl)\b/i, weight: 18 },
  { tag: "iam", label: "IAM / AWS permissions", re: /\b(?:iam|ec2:[A-Za-z]+|eks:[A-Za-z]+|s3:[A-Za-z]+|sts:[A-Za-z]+|kms:[A-Za-z]+|launch[- ]?template|ci\s+role|authorization)\b/i, weight: 18 },
  { tag: "main_red", label: "red main branch", re: /\b(?:(?:origin\/)?main|master|default\s+branch)\s+(?:is|remains?)\s+(?:red|broken|failing)\b|\bred\s+main\b|\bmain\s+being\s+red\b|\brestore\b[^.\n]{0,40}\bmain\b[^.\n]{0,20}\bgreen\b/i, weight: 24 },
  { tag: "buildbot3", label: "BuildBot3 host/runner", re: /\b(?:buildbot ?3|bb3|remote-dev)\b/i, weight: 16 },
  { tag: "infra", label: "shared infrastructure", re: /\b(?:shared\s+infra(?:structure)?|infra(?:structure)?\s+(?:apply|reconcile|gate|stack|operator|ci)|devops)\b/i, weight: 15 },
  { tag: "staging", label: "staging environment", re: /\bstaging\b/i, weight: 10 },
  { tag: "ci", label: "CI / workflow pipeline", re: /\b(?:ci\s+(?:pipeline|workflow|outage|red|failing)|github\s+actions|verification[- ]certificate|bb-quick|bb-verify)\b/i, weight: 12 },
  { tag: "deploy", label: "deployment / release gate", re: /\b(?:production\s+gate|deploy(?:ment)?\s+(?:gate|pipeline|blocked)|release\s+workflow)\b/i, weight: 10 },
  { tag: "testflight", label: "TestFlight / App Store", re: /\b(?:testflight|app\s+store\s+connect|provisioning\s+profile|xcodebuild|signing)\b/i, weight: 16 },
  { tag: "database", label: "database / migration", re: /\b(?:postgres(?:ql)?|prisma|migration|database\s+lock|pgvector|vector[- ]capacity)\b/i, weight: 14 }
]);

const ALREADY_CONSULTED_SIBLING_RE = /\b(?:worked\s+with|checked\s+with|talked\s+to|coordinated\s+with|asked|consulted|confirmed\s+with)\s+(?:the\s+)?(?:infra(?:structure)?|pulumi|devops|ops|release|main|ci|sibling)\s+(?:agent|session|owner)\b/i;
const WAITING_ON_SIBLING_RE = /\b(?:(?:the\s+)?(?:remote-dev|infra(?:structure)?|devops|ops|pulumi|terraform|release|ci|buildbot ?3|bb3|other|sibling)\s+(?:agent|session|owner|chat)\s+(?:will|is\s+going\s+to)\s+(?:tell|notify|ping|let|report|unblock|free|clear|fix|finish)|waiting\s+(?:on|for)\s+(?:the\s+)?(?:remote-dev|infra(?:structure)?|devops|ops|pulumi|terraform|release|buildbot ?3|bb3|other|sibling)\s+(?:agent|session|owner|cleanup|recovery))\b/i;
const SHARED_HOST_OR_INFRA_DOMAINS = new Set(["buildbot3", "pulumi", "terraform", "eks", "iam", "infra", "ci", "database", "testflight"]);
const PAST_RESOLUTION_RE = /\b(?:fixed|resolved|freed|cleared|reclaimed|cleaned|restored|applied|merged|completed|succeeded|unblocked|hardened)\b/i;

const REQUIRES_OPERATOR_RE = new RegExp([
  String.raw`\b(?:an?\s+)?(?:authorized\s+)?(?:infrastructure\s+|infra\s+|ops\s+|cloud\s+|aws\s+|human\s+)?(?:ci\s*\/\s*operator|operator(?:\s+or\s+ci\s+role)?|ci\s+role|admin(?:istrator)?)\s+(?:must|needs?\s+to|has\s+to|is\s+required\s+to)\s+(?:apply|run|approve|grant|unlock|deploy|reconcile|create|update|merge|fix)\b`,
  String.raw`\b(?:blocker\s+is\s+(?:authorization|permissions?|iam|access|credentials?)|no\s+authorized\s+(?:apply|deploy(?:ment)?|infra(?:structure)?|access)\s+route(?:\s+is\s+available)?)\b`,
  String.raw`\b[a-z0-9_.-]+\s+lacks\s+[` + "`'\"?" + String.raw`]?(?:[a-z0-9-]+:[A-Z][A-Za-z0-9]+|(?:iam|eks|ec2|s3|rds|kms|pulumi|terraform|admin|apply|deploy|write)\b[^.!?\n]{0,40}\bpermissions?)\b`,
  String.raw`\b(?:tailscale\s+ssh\s+requires\s+an\s+additional\s+check|to\s+authenticate,\s*visit:\s*https?:\/\/|2fa|two[- ]factor|captcha|verify\s+you\s+are\s+human)\b`
].join("|"), "i");

const STANDING_OR_OWNER_TITLE_RE = /^(?:remote-dev|ops|infra(?:structure)?|devops|steward|monitor(?:ing)?|release|owner\s+directive)\s*[:—–-]/i;
const MAIN_GREEN_OWNER_RE = /\b(?:restore|fix|unblock|keep)\b[^.\n]{0,45}\bmain\b[^.\n]{0,25}\b(?:green|ci|passing|healthy)\b/i;

const AWS_ACTION_RE = /\b([a-z][a-z0-9-]{1,20}:[A-Z][A-Za-z0-9]{2,48})\b/g;
const PR_URL_RE = /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d{1,7})\b/gi;
const PR_REF_RE = /(?:^|[\s([{"'`])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#(\d{1,7})\b/g;
const RESOURCE_SLUG_RE = /\b([a-z][a-z0-9]+(?:-[a-z0-9]+){2,6})\b/g;

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "has", "had", "not", "but",
  "are", "was", "were", "will", "can", "could", "would", "should", "must", "into", "onto",
  "about", "after", "before", "because", "blocked", "blocker", "agent", "session", "thread",
  "work", "task", "issue", "error", "failed", "failing", "still", "only", "first", "then",
  "need", "needs", "requires", "required", "available", "host", "repo", "repository", "change",
  "code", "check", "checks", "rerun", "retry", "later", "open", "completed", "complete"
]);

function cleanLabel(value, max = 96) {
  return clampText(redactSecrets(String(value ?? "").replace(/\s+/g, " ").trim()), max);
}

function tokenize(text) {
  const tokens = String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9/_:-]+/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^[:/_-]+|[:/_-]+$/g, ""))
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
  return [...new Set(tokens)];
}

export function extractBlockerSignals(text, { thread = null, pr = null } = {}) {
  const raw = String(text ?? "").trim();
  const domains = [];
  for (const spec of DOMAIN_SPEC) {
    if (spec.re.test(raw)) domains.push(spec.tag);
  }
  const awsActions = [...new Set([...raw.matchAll(AWS_ACTION_RE)].map((m) => m[1]))].slice(0, 4);
  const resourceSlugs = [...new Set([...raw.matchAll(RESOURCE_SLUG_RE)].map((m) => m[1]))]
    .filter((slug) => !/^(?:non-interactive|read-only|pull-request|end-to-end|follow-up)$/i.test(slug))
    .slice(0, 4);

  // Exclude only the session's verified own PR (`pr?.ref` / `thread?.pr?.ref`),
  // NOT every conversational reference scraped into `thread.prRefs` by Paseo's
  // transcript scanner (which includes dependency PRs mentioned in blocker text).
  const ownPrRefs = new Set([
    pr?.ref,
    thread?.pr?.ref
  ].filter(Boolean).map((r) => String(r).toLowerCase()));
  const ownRepo = thread?.repo ?? pr?.repo ?? null;

  const prRefs = [];
  const pushPrRef = (ref) => {
    if (!ref || ownPrRefs.has(ref.toLowerCase())) return;
    if (!prRefs.some((existing) => existing.toLowerCase() === ref.toLowerCase())) {
      prRefs.push(ref);
    }
  };
  for (const match of raw.matchAll(PR_URL_RE)) {
    pushPrRef(`${match[1]}#${match[2]}`);
  }
  for (const match of raw.matchAll(PR_REF_RE)) {
    const ref = match[1] ? `${match[1]}#${match[2]}` : (ownRepo ? `${ownRepo}#${match[2]}` : `#${match[2]}`);
    pushPrRef(ref);
  }

  const alreadyConsultedSibling = ALREADY_CONSULTED_SIBLING_RE.test(raw);
  const waitingOnSibling = WAITING_ON_SIBLING_RE.test(raw);
  const requiresOperator = REQUIRES_OPERATOR_RE.test(raw);

  let category = "unknown";
  if (requiresOperator) category = "operator_auth";
  else if (domains.includes("main_red")) category = "main_red";
  else if (domains.some((d) => ["pulumi", "terraform", "eks", "iam", "infra"].includes(d))) category = "shared_infra";
  else if (prRefs.length > 0 || /\banother\s+(?:agent|session|pr|branch|workstream)\b/i.test(raw)) category = "cross_pr_or_agent";
  else if (domains.some((d) => ["ci", "buildbot3", "staging", "testflight"].includes(d))) category = "ci_or_env";

  const keywords = tokenize(raw).slice(0, 24);
  const fingerprint = shortHash(JSON.stringify({
    category,
    domains: [...domains].sort(),
    awsActions: [...awsActions].sort(),
    prRefs: [...prRefs].sort(),
    resourceSlugs: [...resourceSlugs].sort(),
    repo: ownRepo ?? null
  }));

  return {
    category,
    domains,
    awsActions,
    resourceSlugs,
    prRefs: prRefs.slice(0, 4),
    keywords,
    alreadyConsultedSibling,
    waitingOnSibling,
    requiresOperator,
    fingerprint
  };
}

function hostOfThread(thread) {
  return thread?.meta?.paseoServerId
    ?? thread?.meta?.serverId
    ?? parsePaseoThreadKey(thread?.key ?? "")?.serverId
    ?? null;
}

function isThreadExcludedFromSiblings(thread) {
  if (!thread?.key) return true;
  if (thread.archived || thread.excluded || thread.watchOnly || thread.meta?.watchOnly) return true;
  if (thread.meta?.isSelf === true) return true;
  return false;
}

function normalizeRepo(value) {
  const s = String(value ?? "").trim().toLowerCase();
  return s || null;
}

function prRefMatches(candidateRefs, targetRefs) {
  if (!candidateRefs.length || !targetRefs.length) return [];
  const hits = [];
  for (const target of targetRefs) {
    const tLow = String(target).toLowerCase();
    const tNum = /#(\d+)$/.exec(tLow)?.[1] ?? null;
    for (const cand of candidateRefs) {
      const cLow = String(cand).toLowerCase();
      if (cLow === tLow || (tNum && tLow.startsWith("#") && cLow.endsWith(`#${tNum}`))) {
        hits.push(cand);
      }
    }
  }
  return [...new Set(hits)];
}

/**
 * Discovers live or indexed sibling Paseo/coding sessions that own or previously
 * worked on the dependency blocking `blockedThread`.
 */
export function findUnblockingSiblings({
  blockerText,
  blockedThread = null,
  pr = null,
  threadsByKey = null,
  knownThreads = null,
  activeWorkItems = [],
  indexedSessions = [],
  mutedKeys = null,
  limit = 3
} = {}) {
  const signals = extractBlockerSignals(blockerText, { thread: blockedThread, pr });
  if (!signals.domains.length && !signals.prRefs.length && !signals.resourceSlugs.length && !signals.awsActions.length) {
    return { signals, siblings: [] };
  }

  const excludeKey = blockedThread?.key ?? null;
  const blockedRepo = normalizeRepo(blockedThread?.repo ?? pr?.repo ?? null);
  const blockedHost = hostOfThread(blockedThread);

  // Merge candidates keyed by threadKey across live scan, knownThreads, activeWork, and sessionIndex.
  const merged = new Map();
  const upsert = (key, patch) => {
    if (!key || key === excludeKey) return;
    if (mutedKeys?.has?.(key)) return;
    const prev = merged.get(key) ?? {
      threadKey: key,
      kind: key.startsWith("paseo:") ? "paseo" : key.split(":")[0],
      title: "",
      repo: null,
      branch: null,
      host: null,
      agentStatus: null,
      prRefs: [],
      prTitle: null,
      prFiles: [],
      goal: null,
      responsibilities: [],
      workKind: null,
      lastAgentText: "",
      outcome: "",
      deliverables: [],
      live: false,
      routable: false,
      excluded: false,
      lastActivityAt: null,
      thread: null
    };
    const next = {
      ...prev,
      ...patch,
      title: patch.title || prev.title,
      repo: patch.repo || prev.repo,
      branch: patch.branch || prev.branch,
      host: patch.host || prev.host,
      agentStatus: patch.agentStatus || prev.agentStatus,
      ownedPrRefs: [...new Set([...(prev.ownedPrRefs ?? []), ...(patch.ownedPrRefs ?? [])])],
      prRefs: [...new Set([...prev.prRefs, ...(patch.prRefs ?? [])])],
      prTitle: patch.prTitle || prev.prTitle,
      prFiles: [...new Set([...prev.prFiles, ...(patch.prFiles ?? [])])],
      goal: patch.goal || prev.goal,
      responsibilities: [...new Set([...prev.responsibilities, ...(patch.responsibilities ?? [])])],
      workKind: patch.workKind || prev.workKind,
      lastAgentText: patch.lastAgentText || prev.lastAgentText,
      outcome: patch.outcome || prev.outcome,
      deliverables: [...new Set([...prev.deliverables, ...(patch.deliverables ?? [])])],
      live: prev.live || Boolean(patch.live),
      routable: prev.routable || Boolean(patch.routable),
      excluded: prev.excluded || Boolean(patch.excluded),
      lastActivityAt: patch.lastActivityAt || prev.lastActivityAt,
      thread: patch.thread || prev.thread
    };
    merged.set(key, next);
  };

  const ingestThread = (t, isLiveScan) => {
    if (!t?.key) return;
    const excluded = isThreadExcludedFromSiblings(t);
    const status = String(t.agentStatus ?? t.state ?? "").toLowerCase();
    const routable = !excluded && t.kind === "paseo" && !["archived", "closed"].includes(status);
    upsert(t.key, {
      kind: t.kind ?? (t.key.startsWith("paseo:") ? "paseo" : t.key.split(":")[0]),
      title: t.title || t.workspace || "",
      repo: t.repo ?? t.pr?.repo ?? null,
      branch: t.branch ?? null,
      host: hostOfThread(t),
      agentStatus: status || null,
      ownedPrRefs: [
        ...(t.pr?.ref ? [t.pr.ref] : []),
        ...(t.branchPrRef ? [t.branchPrRef] : []),
        ...(Array.isArray(t.createdPrRefs) ? t.createdPrRefs : [])
      ],
      prRefs: Array.isArray(t.prRefs) ? t.prRefs : [],
      prTitle: t.pr?.title ?? null,
      prFiles: Array.isArray(t.pr?.files) ? t.pr.files : [],
      lastAgentText: t.lastAgentText ?? "",
      live: isLiveScan || status === "running" || status === "idle" || status === "waiting",
      routable,
      excluded,
      lastActivityAt: t.lastActivityAt ?? null,
      thread: t
    });
  };

  if (knownThreads && typeof knownThreads.values === "function") {
    for (const t of knownThreads.values()) ingestThread(t, false);
  }
  if (threadsByKey && typeof threadsByKey.values === "function") {
    for (const t of threadsByKey.values()) ingestThread(t, true);
  }
  for (const item of activeWorkItems ?? []) {
    const key = item?.owner?.threadKey ?? item?.threadKey ?? null;
    if (!key) continue;
    upsert(key, {
      title: item.title || item.goal || "",
      repo: item.repo ?? null,
      ownedPrRefs: item.prRef ? [item.prRef] : [],
      prRefs: item.prRef ? [item.prRef] : [],
      goal: item.goal ?? null,
      workKind: item.workKind ?? item.kind ?? null,
      responsibilities: Array.isArray(item.responsibilities) ? item.responsibilities : []
    });
  }
  for (const rec of indexedSessions ?? []) {
    if (!rec?.key || rec.archived) continue;
    const audit = rec.audit && typeof rec.audit === "object" ? rec.audit : null;
    const status = String(rec.status ?? audit?.status ?? "").toLowerCase();
    // Completed historical sessions belong in past-resolution recall (`findPastResolutionHint`),
    // not active sibling coordination candidates (unless already live in `merged`).
    if (/^(?:done|completed|closed|archived)$/i.test(status) && !merged.has(rec.key)) continue;
    const deliverables = Array.isArray(rec.deliverables) && rec.deliverables.length
      ? rec.deliverables
      : (Array.isArray(audit?.deliverables) ? audit.deliverables : []);
    upsert(rec.key, {
      kind: rec.kind ?? (rec.key.startsWith("paseo:") ? "paseo" : rec.key.split(":")[0]),
      title: rec.title ?? "",
      repo: rec.repo ?? null,
      branch: rec.branch ?? null,
      host: rec.meta?.serverId ?? parsePaseoThreadKey(rec.key)?.serverId ?? null,
      agentStatus: status || null,
      prRefs: Array.isArray(rec.prRefs) ? rec.prRefs : [],
      prTitle: rec.prTitle ?? null,
      goal: rec.goal ?? rec.jobToBeDone ?? audit?.goal ?? audit?.jobToBeDone ?? null,
      outcome: rec.outcome || audit?.outcome || "",
      deliverables,
      lastActivityAt: rec.lastActivityAt ?? null,
      routable: rec.kind === "paseo" && !rec.archived && status !== "archived"
    });
  }

  const scored = [];
  for (const cand of merged.values()) {
    if (cand.excluded) continue;
    const candRepo = normalizeRepo(cand.repo);
    const isStanding = cand.workKind === "standing" || STANDING_OR_OWNER_TITLE_RE.test(cand.title);
    const candidateIsBlockedConsumer = /\b(?:blocked\s+(?:on|by|because)|waiting\s+(?:on|for)\s+(?:main|pulumi|terraform|infra|upstream|another|(?:the\s+)?(?:remote-dev|infra(?:structure)?|devops|ops|pulumi|terraform|release|ci|buildbot ?3|bb3|other|sibling)\s+(?:agent|session|owner|cleanup|recovery|host))|(?:cannot|can['’]?t|couldn['’]?t|unable\s+to)\s+(?:proceed|complete|deploy|ship|merge)\s+(?:because|while|until)|(?:the\s+)?(?:remote-dev|infra(?:structure)?|devops|ops|pulumi|terraform|release|ci|buildbot ?3|bb3|other|sibling)\s+(?:agent|session|owner|chat)\s+(?:will|is\s+going\s+to|has\s+to|needs?\s+to)\s+(?:(?:tell|notify|ping|let)\s+(?:me|us)(?:\s+know)?(?=\s+(?:when|once)\b)|(?:unblock|free|clear|fix|finish)\s+(?:the\s+)?(?:disk|space|cleanup|host|queue|blocker|buildbot ?3|bb3|main|ci|pipeline|deploy|infra|pulumi|terraform|pr)\b)|(?:buildbot ?3|bb3)\s+(?:(?:(?:disk\s+)?cleanup|recovery|reclaim)\s+(?:is\s+)?(?:running|in\s+progress|paused|blocked)|queue\s+(?:is\s+)?(?:paused|blocked|stalled|backed\s+up))|(?:buildbot ?3|bb3)\s+has\s+less\s+than\s+(?:the\s+required\s+)?\d+\s*(?:gb|gib)\s+free)\b/i.test(cand.lastAgentText);
    const verifiedPrHits = prRefMatches(cand.ownedPrRefs, signals.prRefs);
    // Conversational `thread.prRefs` (scraped by Paseo from assistant messages)
    // can include dependency PRs cited by another blocked consumer. Never treat
    // incidental references from a blocked consumer as PR ownership unless backed
    // by verified work-PR ownership (`ownedPrRefs`).
    const conversationalPrHits = candidateIsBlockedConsumer
      ? []
      : prRefMatches(cand.prRefs, signals.prRefs).filter((ref) => {
          const refNum = ref.match(/#(\d+)$/)?.[1];
          if (!refNum) return true;
          const citedAsBlocker = new RegExp(`\\b(?:blocked\\s+(?:on|by)|waiting\\s+(?:on|for)|depends?\\s+on)\\b[^.!?\n]{0,60}(?:#${refNum}\\b|/pull/${refNum}\\b)`, "i").test(cand.lastAgentText);
          if (!citedAsBlocker) return true;
          const refRepo = ref.includes("#") ? normalizeRepo(ref.split("#")[0]) : null;
          return Boolean(refRepo && candRepo && refRepo === candRepo);
        });
    const prHits = [...new Set([...verifiedPrHits, ...conversationalPrHits])];
    // Reject explicitly unrelated repos unless candidate owns an explicitly
    // referenced cross-repo dependency PR or is a standing host/infra owner
    // (either on the same host, or explicitly owning a shared host/infra domain
    // such as BuildBot3, Pulumi, EKS, or IAM across hosts).
    const ownershipPreview = `${cand.title} ${cand.goal ?? ""} ${cand.responsibilities.join(" ")}`;
    const ownsSharedInfraDomain = isStanding && signals.domains.some((tag) => {
      if (!SHARED_HOST_OR_INFRA_DOMAINS.has(tag)) return false;
      const spec = DOMAIN_SPEC.find((d) => d.tag === tag);
      return Boolean(spec?.re.test(ownershipPreview));
    });
    if (prHits.length === 0 && blockedRepo && candRepo && blockedRepo !== candRepo) {
      const sameHostStanding = isStanding && (!blockedHost || !cand.host || blockedHost === cand.host);
      if (!sameHostStanding && !ownsSharedInfraDomain) continue;
    }

    const ownershipBlob = [
      cand.title,
      cand.branch,
      cand.prTitle,
      cand.goal,
      cand.outcome,
      cand.prFiles.join(" "),
      cand.deliverables.join(" "),
      cand.responsibilities.join(" ")
    ].filter(Boolean).join(" \n ");
    const searchBlob = [
      ownershipBlob,
      candidateIsBlockedConsumer ? "" : cand.lastAgentText.slice(0, 600)
    ].filter(Boolean).join(" \n ");
    const lowerBlob = searchBlob.toLowerCase();

    let score = 0;
    const reasons = [];
    let strongMatch = false;

    if (prHits.length) {
      score += 65;
      strongMatch = true;
      reasons.push(`owns ${prHits[0]}`);
    }

    const domainHits = [];
    for (const tag of signals.domains) {
      const spec = DOMAIN_SPEC.find((d) => d.tag === tag);
      if (!spec) continue;
      // For `main_red`, mentioning a broken main branch does not imply ownership;
      // ownership requires explicit main-green / fix-main evidence below.
      if (tag === "main_red") continue;
      if (spec.re.test(searchBlob)) {
        domainHits.push(tag);
        score += spec.weight;
        if (spec.weight >= 14) strongMatch = true;
      }
    }
    if (domainHits.length) reasons.push(`domain: ${domainHits.slice(0, 3).join(", ")}`);

    if (signals.category === "main_red" && MAIN_GREEN_OWNER_RE.test(searchBlob)) {
      score += 35;
      strongMatch = true;
      reasons.push("owns main-green recovery");
    }

    for (const slug of signals.resourceSlugs) {
      if (lowerBlob.includes(slug.toLowerCase())) {
        score += 18;
        strongMatch = true;
        reasons.push(`matches ${slug}`);
      }
    }

    for (const action of signals.awsActions) {
      if (lowerBlob.includes(action.toLowerCase())) {
        score += 18;
        strongMatch = true;
        reasons.push(`references ${action}`);
      }
    }

    if (!strongMatch) continue;
    // Another blocked consumer without explicit ownership evidence (PR match,
    // standing infra/ops title, main-green repair title, or domain ownership
    // metadata) must never be selected as a delegation target.
    const hasOwnershipEvidence = prHits.length > 0
      || isStanding
      || MAIN_GREEN_OWNER_RE.test(ownershipBlob)
      || domainHits.some((tag) => {
        const spec = DOMAIN_SPEC.find((d) => d.tag === tag);
        return Boolean(spec?.re.test(ownershipBlob));
      });
    if (candidateIsBlockedConsumer && !hasOwnershipEvidence) continue;

    if (blockedRepo && candRepo === blockedRepo) {
      score += 20;
    }
    if (blockedHost && cand.host === blockedHost) {
      score += 8;
    }
    if (isStanding) {
      score += 20;
      reasons.push("standing infra/ops owner");
    }
    if (cand.routable) {
      score += 10;
    }
    if (cand.agentStatus === "idle") {
      score += 4;
    }

    if (score < 38) continue;

    scored.push({
      threadKey: cand.threadKey,
      label: cleanLabel(cand.title || cand.goal || cand.threadKey, 88),
      repo: cand.repo,
      prRef: cand.prRefs[0] ?? null,
      prTitle: cand.prTitle ? cleanLabel(cand.prTitle, 80) : null,
      status: cand.agentStatus ?? "unknown",
      score,
      reasons: reasons.slice(0, 3),
      routable: cand.routable,
      isStanding,
      thread: cand.thread
    });
  }

  scored.sort((a, b) => b.score - a.score || (b.routable ? 1 : 0) - (a.routable ? 1 : 0));
  return { signals, siblings: scored.slice(0, Math.max(1, limit)) };
}

/**
 * Finds the best matching past owner precedent hint for an owner-alert or blocker
 * summary (used to remind the owner of their prior answer even when a Hard Red
 * Line forbids automatic execution).
 */
export function findRelevantPrecedentHint(blockerText, precedents = [], { repo = null } = {}) {
  const tokens = tokenize(blockerText);
  if (!tokens.length || !Array.isArray(precedents) || !precedents.length) return null;
  const normRepo = normalizeRepo(repo);
  let best = null;
  for (const item of precedents) {
    if (!item) continue;
    // Never surface low-level tool-permission approvals (`allow CodexBash?` /
    // `allow CodexMcpElicitation?`) as a "Past rule" on deployment or owner-blocker cards.
    if (String(item.category ?? "").toLowerCase() === "prompt") continue;
    const answer = String(item.ownerRule ?? item.directive ?? item.answer ?? item.decision ?? item.reply ?? "").trim();
    const ask = String(item.patternSummary ?? item.ask ?? item.question ?? item.prompt ?? item.title ?? item.context ?? "").trim();
    if (!answer || answer.length < 6) continue;
    // Skip bare one-word approvals like "Allow" / "yes" and noisy auto-recorded prompt rules.
    if (/^(?:allow|yes|ok|okay|got it|approve|merged|done|retry)$/i.test(answer)) continue;
    if (/^Owner answered ["']?(?:allow|deny)["']? on:.*allow\s+Codex(?:Bash|Mcp|FileChange)/i.test(answer)) continue;
    const itemRepo = item.repo && item.repo !== "*" ? normalizeRepo(item.repo) : null;
    if (normRepo && itemRepo && itemRepo !== normRepo) continue;
    const hay = `${ask} ${answer}`.toLowerCase();
    let overlap = 0;
    for (const tok of tokens) {
      if (hay.includes(tok)) overlap += 1;
    }
    if (overlap < 2) continue;
    const score = (overlap / Math.max(3, Math.min(tokens.length, 10))) + (item.builtIn ? 0 : 0.15);
    if (score >= 0.25 && (!best || score > best.score)) {
      best = {
        id: item.id ?? null,
        score,
        answer: cleanLabel(answer, 140),
        ask: cleanLabel(ask, 100)
      };
    }
  }
  return best;
}

/**
 * Finds the best matching resolved/historical session from `sessionIndex` that
 * handled a similar blocker in the past ("how we resolved this in the past").
 * Never leaks raw untrusted transcripts into sibling prompts: returns only a
 * sanitized title/repo/outcome metadata hint.
 */
export function findPastResolutionHint(
  blockerText,
  { indexedSessions = [], excludeKeys = null, repo = null, signals = null } = {}
) {
  if (!Array.isArray(indexedSessions) || !indexedSessions.length) return null;
  const sig = signals ?? extractBlockerSignals(blockerText);
  const tokens = sig.keywords ?? tokenize(blockerText);
  if (!tokens.length && !sig.domains.length) return null;
  const normRepo = normalizeRepo(repo);
  let best = null;
  for (const rec of indexedSessions) {
    if (!rec?.key) continue;
    if (excludeKeys?.has?.(rec.key)) continue;
    const audit = rec.audit && typeof rec.audit === "object" ? rec.audit : null;
    const status = String(rec.status ?? audit?.status ?? "").toLowerCase();
    const outcome = String(rec.outcome ?? audit?.outcome ?? "").trim();
    const rawDeliverables = Array.isArray(rec.deliverables) && rec.deliverables.length
      ? rec.deliverables
      : (Array.isArray(audit?.deliverables) ? audit.deliverables : []);
    const deliverables = rawDeliverables.join(" ");
    const title = String(rec.title ?? "").trim();
    const goal = String(rec.goal ?? rec.jobToBeDone ?? audit?.goal ?? audit?.jobToBeDone ?? "").trim();
    const resolvedMeta = `${outcome} ${deliverables}`.trim();
    const looksUnresolvedOutcome = Boolean(
      resolvedMeta
      && /\b(?:blocked\s+(?:on|by)|still\s+blocked|unresolved|failed|aborted|waiting\s+(?:on|for)|pending\s+(?:owner|approval))\b/i.test(resolvedMeta)
      && !PAST_RESOLUTION_RE.test(resolvedMeta)
    );
    if (looksUnresolvedOutcome) continue;
    const looksResolved = Boolean(
      status === "done"
      || status === "completed"
      || (resolvedMeta && PAST_RESOLUTION_RE.test(resolvedMeta))
    );
    if (!looksResolved) continue;
    const hay = `${title} ${goal} ${resolvedMeta}`.toLowerCase();
    if (!hay.trim()) continue;
    // Skip historical sessions that themselves ended unresolved/blocked without a fix.
    if (!PAST_RESOLUTION_RE.test(hay) && /\b(?:blocked\s+(?:on|by)|still\s+blocked|unresolved|failed|aborted)\b/i.test(hay)) continue;
    const recRepo = normalizeRepo(rec.repo);
    let score = 0;
    let domainMatches = 0;
    for (const tag of sig.domains) {
      const spec = DOMAIN_SPEC.find((d) => d.tag === tag);
      if (spec?.re.test(hay)) {
        domainMatches += 1;
        score += spec.weight;
      }
    }
    let tokenOverlap = 0;
    for (const tok of tokens) {
      if (hay.includes(tok)) tokenOverlap += 1;
    }
    if (domainMatches === 0 && tokenOverlap < 3) continue;
    if (domainMatches > 0 && tokenOverlap < 1) continue;
    score += tokenOverlap * 6;
    if (normRepo && recRepo && normRepo === recRepo) score += 10;
    if (PAST_RESOLUTION_RE.test(resolvedMeta)) score += 12;
    if (score >= 28 && (!best || score > best.score)) {
      best = {
        threadKey: rec.key,
        label: cleanLabel(title || goal || rec.key, 72),
        repo: rec.repo ?? null,
        summary: resolvedMeta ? cleanLabel(resolvedMeta, 120) : null,
        score
      };
    }
  }
  return best;
}

/**
 * Builds a safe, structured unblock message for a sibling Paseo agent.
 * Never embeds raw untrusted transcript text from the blocked agent.
 */
export function buildSiblingUnblockMessage({
  blockedLabel,
  signals,
  sibling,
  precedentHint = null,
  pastResolutionHint = null
}) {
  const domainDesc = signals.domains.length
    ? signals.domains
      .map((tag) => DOMAIN_SPEC.find((d) => d.tag === tag)?.label ?? tag)
      .slice(0, 3)
      .join(", ")
    : "a shared dependency";
  const detailParts = [];
  if (signals.prRefs.length) detailParts.push(`PR ${signals.prRefs.slice(0, 2).join(", ")}`);
  if (signals.resourceSlugs.length) detailParts.push(`resource ${signals.resourceSlugs.slice(0, 2).join(", ")}`);
  if (signals.awsActions.length) detailParts.push(`permission ${signals.awsActions.slice(0, 2).join(", ")}`);
  const specifics = detailParts.length ? ` (${detailParts.join("; ")})` : "";
  const safeBlocked = cleanLabel(blockedLabel || "another session", 72);
  const safeSibling = sibling?.label ? ` (${cleanLabel(sibling.label, 60)})` : "";
  const contextParts = [];
  if (precedentHint?.answer && !checkHardRedLine({ body: precedentHint.answer }).blocked) {
    contextParts.push(`Prior owner precedent for similar blockers: "${cleanLabel(precedentHint.answer, 110)}" (still respect all safety/approval guardrails).`);
  }
  if (pastResolutionHint?.label) {
    contextParts.push(`A prior resolved session ("${cleanLabel(pastResolutionHint.label, 64)}") handled a similar issue if you need historical reference.`);
  }
  const historyNote = contextParts.length ? ` ${contextParts.join(" ")}` : "";
  return `[OpenAGI supervisor] Cross-session unblock request: "${safeBlocked}" is blocked on ${domainDesc}${specifics}, which overlaps with your work${safeSibling}.${historyNote} Please check whether you can safely unblock or clarify the status using documented paths in this workspace — without merging PRs, deploying to production, spending money, or bypassing IAM/auth boundaries. If an operator or owner step is genuinely required, reply with \`Blocked on: <exact minimal owner step>\` so OpenAGI notifies the owner immediately.`;
}

/**
 * Enriches an owner-alert body with structured sibling-agent & past-precedent context
 * without duplicating lines if already present.
 */
export function formatOwnerBlockerEnrichment({
  sibling = null,
  precedent = null,
  pastResolution = null,
  alreadyConsultedSibling = false,
  blockedRepo = null
} = {}) {
  const parts = [];
  if (sibling) {
    const shortPr = sibling.prRef
      ? (blockedRepo && sibling.prRef.toLowerCase().startsWith(`${String(blockedRepo).toLowerCase()}#`)
        ? sibling.prRef.slice(String(blockedRepo).length)
        : sibling.prRef)
      : null;
    const prNote = shortPr ? ` (${shortPr})` : "";
    const prefix = alreadyConsultedSibling ? "Consulted sibling" : "Owning sibling";
    parts.push(`${prefix}: ${cleanLabel(sibling.label, 52)}${prNote}`);
  }
  if (precedent?.answer) {
    parts.push(`Past rule: "${cleanLabel(precedent.answer, 80)}"`);
  }
  if (pastResolution?.label) {
    parts.push(`Past fix: ${cleanLabel(pastResolution.label, 56)}`);
  }
  return parts.join(" · ");
}

/**
 * Decides the next action for a blocked session:
 * - "delegate_sibling": safe, non-red-line dependency blocker with a routable owning sibling
 * - "alert_owner": genuine operator/auth wall, Hard Red Line, already consulted/coordinated, or no sibling
 * - "nudge_self": ordinary local agent snag
 */
export function planBlockerUnblock({
  blockedThread = null,
  diagnosis = null,
  blockerText = "",
  pr = null,
  siblings = [],
  signals = null,
  precedents = [],
  indexedSessions = [],
  alreadyCoordinated = false
} = {}) {
  const resolvedSignals = signals ?? extractBlockerSignals(blockerText, { thread: blockedThread, pr });
  const topSibling = siblings[0] ?? null;
  const routableSibling = siblings.find((s) => s.routable && s.score >= 45) ?? null;
  const precedentHint = findRelevantPrecedentHint(blockerText, precedents, { repo: blockedThread?.repo ?? pr?.repo ?? null });
  const excludePastKeys = new Set(
    [
      blockedThread?.key,
      ...siblings
        .filter((s) => s?.threadKey && !/^(?:done|completed|closed|archived)$/i.test(String(s.status ?? "").trim()))
        .map((s) => s.threadKey)
    ].filter(Boolean)
  );
  const pastResolutionHint = findPastResolutionHint(blockerText, {
    indexedSessions,
    excludeKeys: excludePastKeys,
    repo: blockedThread?.repo ?? pr?.repo ?? null,
    signals: resolvedSignals
  });
  const redLine = checkHardRedLine({
    title: blockedThread?.title ?? "",
    body: blockerText,
    summary: diagnosis?.summary ?? ""
  });

  const isOwnerWall = diagnosis?.kind === "owner-wall" || resolvedSignals.requiresOperator;
  if (isOwnerWall) {
    return {
      strategy: "alert_owner",
      reason: diagnosis?.snagLabel || "operator or authorization wall requires owner action",
      signals: resolvedSignals,
      sibling: topSibling,
      precedentHint,
      pastResolutionHint,
      enrichment: formatOwnerBlockerEnrichment({
        sibling: topSibling,
        precedent: precedentHint,
        pastResolution: pastResolutionHint,
        alreadyConsultedSibling: resolvedSignals.alreadyConsultedSibling,
        blockedRepo: blockedThread?.repo ?? pr?.repo ?? null
      }),
      ownerBlocker: true,
      ownerWall: true,
      redLineBlocked: Boolean(redLine.blocked)
    };
  }

  if (diagnosis?.kind === "dependency-blocker") {
    if (!alreadyCoordinated && !resolvedSignals.alreadyConsultedSibling && !redLine.blocked && routableSibling) {
      return {
        strategy: "delegate_sibling",
        reason: `coordinating ${resolvedSignals.category.replace(/_/g, " ")} unblock with ${routableSibling.label}`,
        signals: resolvedSignals,
        sibling: routableSibling,
        siblingMessage: buildSiblingUnblockMessage({
          blockedLabel: blockedThread?.title || blockedThread?.workspace || blockedThread?.key,
          signals: resolvedSignals,
          sibling: routableSibling,
          precedentHint,
          pastResolutionHint
        }),
        precedentHint,
        pastResolutionHint,
        ownerBlocker: false,
        ownerWall: false,
        redLineBlocked: false
      };
    }
    return {
      strategy: "alert_owner",
      reason: redLine.blocked
        ? `blocked dependency crosses owner red line (${redLine.label})`
        : alreadyCoordinated
          ? "sibling unblock coordination did not clear blocker"
          : "external blocker has no safe automatic unblock path",
      signals: resolvedSignals,
      sibling: topSibling,
      precedentHint,
      pastResolutionHint,
      enrichment: formatOwnerBlockerEnrichment({
        sibling: topSibling,
        precedent: precedentHint,
        pastResolution: pastResolutionHint,
        alreadyConsultedSibling: resolvedSignals.alreadyConsultedSibling || alreadyCoordinated,
        blockedRepo: blockedThread?.repo ?? pr?.repo ?? null
      }),
      ownerBlocker: true,
      ownerWall: false,
      redLineBlocked: Boolean(redLine.blocked)
    };
  }

  return {
    strategy: "nudge_self",
    reason: diagnosis?.snagLabel || "local agent snag",
    signals: resolvedSignals,
    sibling: topSibling,
    precedentHint,
    pastResolutionHint,
    ownerBlocker: false
  };
}
