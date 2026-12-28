// Adaptive check-in timer and deterministic stuck/blocker diagnosis for
// coding sessions and active tasks. Pure: no I/O, never echoes untrusted
// transcript text into prompts sent to other agents.

import { DEFAULTS, SUPERVISOR_PREFIX, clampText, msSince, redactSecrets } from "./contracts.js";

const MIN = 60_000;
const HOUR = 60 * MIN;

export const DEFAULT_LIVE_STALL_MS = 2 * HOUR;
export const DEFAULT_SNAG_MAX_AGE_MS = 7 * 24 * HOUR;
export const DEFAULT_WATCHDOG_MAX_AGE_MS = 3 * 24 * HOUR;

const LONG_HORIZON_WORK_RE = /\b(?:train(?:ing)?|fine[- ]?tun\w*|benchmark\w*|eval(?:uation)?|overnight|soak|full[- ]?suite|notari[sz]\w*|archive)\b/i;

const CLEAN_COMPLETION_RE = /\b(?:all (?:\d+ )?(?:tests?|checks?|suites?) pass(?:ed|ing)?|nothing (?:else |more |left )?(?:is )?(?:needed|required|to do)|ready for (?:your )?review|merged cleanly|shipped and verified|completed successfully)\b/i;

const HUMAN_AUTH_WALL_RE = new RegExp([
  String.raw`\btailscale ssh requires an additional check\b`,
  String.raw`\bto authenticate,\s*visit:\s*https?:\/\/`,
  String.raw`\b(?:requires?|waiting (?:on|for)|blocked (?:by|on))\s+(?:an?\s+|your\s+)?(?:interactive\s+|browser\s+|manual\s+|2fa\s+|two[- ]factor\s+|sso\s+)?(?:log[- ]?in|sign[- ]?in|authentication|re-?authentication|2fa|two[- ]factor)\b`,
  String.raw`\b(?:captcha|verify you are human|cloudflare turnstile|recaptcha|hcaptcha)\b`,
  String.raw`\b(?:apple id|app store connect|testflight|developer portal)\s+(?:log[- ]?in|sign[- ]?in|2fa|authentication|credentials?)\b`,
  String.raw`\bmissing\s+(?:production|prod|live|stripe|aws|gcp|cloudflare|twilio|slack|github|openai|anthropic)\s+(?:api[- ]?)?(?:secret|key|token|credentials?)\b`,
  String.raw`\b(?:expired|refresh(?:ing)?|re-?auth(?:enticat\w*)?)\s+(?:the\s+)?(?:expired\s+)?(?:production|prod|live|aws|kubernetes|k8s|gcp|cloud|sso|operator)\b[^.!?\n]{0,40}\b(?:credentials?|sessions?|tokens?|login|access)\b`,
  String.raw`\b(?:production|prod|aws|kubernetes|k8s)\s+(?:credentials?|sso|session)\b[^.!?\n]{0,30}\b(?:expired|invalid|needs?\s+refresh)\b`
].join("|"), "i");

const ACCESS_CLAIM_RE = /\b(?:i\s+(?:do not|don['’]?t|cannot|can['’]?t)\s+have\s+(?:write\s+)?(?:access|permissions?|credentials?)|lack(?:ing)?\s+(?:access|permissions?|credentials?)|blocked\s+(?:by|on)\s+(?:missing\s+)?(?:access|permissions?|credentials?|auth(?:entication)?))\b/i;
const EXTERNAL_HUMAN_GATE_NOUN_RE = /\b(?:prod(?:uction)?|secret|api[- ]?key|token|account|portal|dashboard|billing|stripe|tailscale|cloudflare|app store|testflight|1password|keychain|sudo|admin|oauth|pulumi|terraform|eks|ec2|iam|aws|gcp|infra(?:structure)?|operator|ci[- ]?role|cluster|node[- ]?group|deploy(?:ment)?|release|apply\s+(?:the\s+)?(?:shared\s+)?(?:pulumi|terraform|infra(?:structure)?|eks|iam|cluster|prod(?:uction)?))\b/i;

const OPERATOR_INFRA_WALL_RE = new RegExp([
  String.raw`\b(?:an?\s+)?(?:authorized\s+)?(?:infrastructure\s+|infra\s+|ops\s+|cloud\s+|aws\s+|human\s+)?(?:ci\s*\/\s*operator|operator(?:\s+or\s+ci\s+role)?|ci\s+role|admin(?:istrator)?)\s+(?:must|needs?\s+to|has\s+to|is\s+required\s+to)\s+(?:apply|run|approve|grant|unlock|deploy|reconcile|create|update|merge|fix)\b`,
  String.raw`\b(?:blocker\s+is\s+(?:authorization|permissions?|iam|access|credentials?)|no\s+authorized\s+(?:apply|deploy(?:ment)?|infra(?:structure)?|access)\s+route(?:\s+is\s+available)?)\b`,
  String.raw`\b[a-z0-9_.-]+\s+lacks\s+[` + "`'\"?" + String.raw`]?(?:[a-z0-9-]+:[A-Z][A-Za-z0-9]+|(?:iam|eks|ec2|s3|rds|kms|pulumi|terraform|admin|apply|deploy|write)\b[^.!?\n]{0,40}\bpermissions?)\b`
].join("|"), "i");

const DEPENDENCY_BLOCKER_RE = new RegExp([
  String.raw`\b(?:(?:origin\/)?main|master|default\s+branch)\s+(?:is|remains?)\s+(?:red|broken|failing)\b`,
  String.raw`\b(?:production\s+gate|deploy(?:ment)?|release|pipeline|pr|branch|workstream|task)\s+(?:is\s+)?blocked\s+(?:on|by)\s+(?:shared\s+)?(?:pulumi|terraform|infra(?:structure)?|staging|ci|another\s+(?:agent|pr|branch|session|workstream)|upstream|pr\s*#\d+|https?:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/pull\/\d+|buildbot\d?)\b`,
  String.raw`\b(?:couldn['’]?t|could\s+not|cannot|can['’]?t|unable\s+to)\s+(?:complete|finish|deploy|ship|merge|proceed|continue)\b[^.!?\n]{0,90}\bblocked\s+(?:on|by)\b`,
  String.raw`\bblocked\s+(?:on|by)\s+(?:another\s+(?:agent|session|pr|branch|workstream)|(?:shared\s+)?(?:pulumi|terraform|infra(?:structure)?)|upstream\s+(?:pr|fix|branch|ci)|red\s+main|main\s+being\s+red)\b`,
  String.raw`\b(?:the\s+)?(?:remote-dev|infra(?:structure)?|devops|ops|pulumi|terraform|release|ci|buildbot ?3|bb3|other|sibling)\s+(?:agent|session|owner|chat)\s+(?:will|is\s+going\s+to|has\s+to|needs?\s+to)\s+(?:(?:tell|notify|ping|let)\s+(?:me|us)(?:\s+know)?(?=\s+(?:when|once)\b)|(?:unblock|free|clear|fix|finish)\s+(?:the\s+)?(?:disk|space|cleanup|host|queue|blocker|buildbot ?3|bb3|main|ci|pipeline|deploy|infra|pulumi|terraform|pr)\b)`,
  String.raw`\bwaiting\s+(?:on|for)\s+(?:the\s+)?(?:remote-dev|infra(?:structure)?|devops|ops|pulumi|terraform|release|buildbot ?3|bb3|other|sibling)\s+(?:agent|session|owner|cleanup|recovery|host)\b`,
  String.raw`\b(?:buildbot ?3|bb3)\s+(?:(?:(?:disk\s+)?cleanup|recovery|reclaim)\s+(?:is\s+)?(?:running|in\s+progress|paused|blocked)|queue\s+(?:is\s+)?(?:paused|blocked|stalled|backed\s+up))\b`,
  String.raw`\b(?:buildbot ?3|bb3)\s+has\s+less\s+than\s+(?:the\s+required\s+)?\d+\s*(?:gb|gib)\s+free\b`
].join("|"), "i");

const LOCAL_PERMISSION_SNAG_RE = /\b(?:i\s+(?:do not|don['’]?t)\s+have\s+(?:write\s+)?(?:access|permission)|permission denied|operation not permitted|\beacces\b|\beperm\b|read[- ]only file system|blocked by (?:a |the )?(?:sandbox|hook|guard)|outside (?:your |the )?(?:workspace|allowed|sandbox))\b/i;

const CI_OR_BUILD_SNAG_RE = /\b(?:ci|checks?|unit tests?|integration tests?|test suite|xcodebuild|swift build|swift test|npm test|build|compile|typecheck|lint)\b[^.!?\n]{0,50}\b(?:failed|is failing|are failing|is red|timed out|errored|broken)\b/i;
const CI_FIXED_RE = /\b(?:fixed|resolved|cleared)\s+(?:the\s+)?(?:failing|red|broken)\b|\b(?:now|all)\s+(?:green|passing|passes|succeeded)\b/i;
const DEPENDENCY_RESOLVED_RE = new RegExp([
  String.raw`\b(?:fixed|resolved|cleared|repaired)\s+(?:the\s+)?(?:failing\s+|red\s+|broken\s+)?(?:(?:origin\/)?main|master|pipeline|deploy(?:ment)?|pulumi|terraform|infra(?:structure)?|upstream|dependency|blocker|pr\s*#?\d+)\b`,
  String.raw`\b(?:(?:origin\/)?main|master|pipeline|deploy(?:ment)?|pulumi|terraform|infra(?:structure)?|upstream|dependency|pr\s*#?\d+|branch)\b[^.!?\n]{0,40}\b(?:is\s+now\s+|are\s+now\s+|now\s+|back\s+to\s+)?(?:green|fixed|resolved|passing|healthy|unblocked|merged|applied|cleared)\b`,
  String.raw`\b(?:is\s+now\s+unblocked|repaired\s+(?:origin\/)?main|(?:upstream\s+|dependency\s+)?blocker\s+(?:is\s+|has\s+been\s+)?(?:resolved|cleared|fixed))\b`
].join("|"), "i");
const HOST_CLEANUP_RESOLVED_RE = /\b(?:disk\s+(?:is\s+|has\s+been\s+)?(?:freed|cleared|reclaimed)|(?:disk\s+)?cleanup\s+(?:is\s+|has\s+)?(?:finished|completed|done)|(?:buildbot ?3|bb3|host)\s+(?:(?:now\s+has|is\s+up\s+to)\s+(?:[5-9]\d|\d{3,})\s*(?:gb|gib)\s+free|(?:is\s+|is\s+now\s+)?(?:taking\s+work\s+again|back\s+online|healthy\s+again))|queue\s+is\s+moving\s+again)\b/i;
const HOST_OR_DISK_BLOCKER_RE = /\b(?:buildbot ?3|bb3|remote-dev|disk|enospc|cleanup|space|queue|host|50\s*gib)\b/i;

const PENDING_AFTER_CONDITION_RE = /\b(?:approv(?:es?|al)|confirm(?:s|ation)?|signs?\s*off|sign-?off|allows?|grants?|finish(?:es)?|completes?|clears?|frees?|runs?|applies?|apply|merges?|unblocks?|reclaims?|recovers?|resolves?|fixes?|fix|passes?|pass|succeeds?|succeed|gives?|says?|say|go[- ]?ahead|permission|review)\b/i;
const COMPLETED_PAST_AFTER_RE = /\b(?:approved|confirmed|signed\s*off|allowed|granted|finished|completed|cleared|freed|ran|applied|merged|unblocked|reclaimed|recovered|resolved|fixed|passed|succeeded|gave|said|reviewed|was|were|had|did)\b/i;

function matchNonConditionalResolution(line, regex) {
  const s = String(line ?? "");
  if (!s) return false;
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  const re = new RegExp(regex.source, flags);
  let m;
  while ((m = re.exec(s)) !== null) {
    const prefix = s.slice(Math.max(0, m.index - 80), m.index);
    const clausePrefix = prefix.split(/[.;!?\n]/).at(-1) ?? prefix;
    const suffix = s.slice(m.index + m[0].length, m.index + m[0].length + 80);
    const clauseSuffix = suffix.split(/[.;!?\n]/)[0] ?? suffix;
    const nextPunct = s.slice(m.index + m[0].length).match(/[.;!?\n]/);
    const endsWithQuestion = nextPunct?.[0] === "?";
    const interrogativeBefore = /^\s*(?:is|are|was|were|has|have|had|did|do|does|can|could|will|would|should|whether)\b/i.test(clausePrefix)
      || /\b(?:whether|asking\s+if|wondering\s+if|check(?:ing)?\s+if|verify(?:ing)?\s+if)\b/i.test(clausePrefix);
    const conditionalBefore = endsWithQuestion
      || interrogativeBefore
      || /\b(?:when|once|until|if|before|will\s+(?:tell|notify|ping|let|report))\b/i.test(clausePrefix)
      || /\bafter\b[^,]*$/i.test(clausePrefix);
    let conditionalAfter = /^\s*,?\s*(?:(?:only\s+)?(?:once|when|if)\b|unless\b|pending\b|waiting\s+(?:on|for)\b)/i.test(clauseSuffix);
    if (!conditionalAfter) {
      const afterMatch = /^\s*,?\s*(only\s+)?after\b([^,.;!?]{0,80})/i.exec(clauseSuffix);
      if (afterMatch) {
        const isOnlyAfter = Boolean(afterMatch[1]);
        const afterClause = afterMatch[2] ?? "";
        const hasFutureModal = /\b(?:will|must|needs?\s+to|has\s+to|should|pending|waiting)\b/i.test(afterClause);
        const isCompletedPast = !hasFutureModal && COMPLETED_PAST_AFTER_RE.test(afterClause);
        if (!isCompletedPast && (isOnlyAfter || hasFutureModal || PENDING_AFTER_CONDITION_RE.test(afterClause))) {
          conditionalAfter = true;
        }
      }
    }
    if (!conditionalBefore && !conditionalAfter) {
      return true;
    }
  }
  return false;
}

export function dependencyResolvedByLine(depLine, line) {
  const s = String(line ?? "");
  if (!s) return false;
  const dep = String(depLine ?? "");
  const matchedGeneral = matchNonConditionalResolution(s, DEPENDENCY_RESOLVED_RE);
  const isHostDiskBlocker = HOST_OR_DISK_BLOCKER_RE.test(dep);
  const matchedHostCleanup = isHostDiskBlocker && matchNonConditionalResolution(s, HOST_CLEANUP_RESOLVED_RE);
  if (!matchedGeneral && !matchedHostCleanup) return false;
  if (matchedHostCleanup) return true;
  const mentionsBlockerResolved = /\b(?:is\s+now\s+unblocked|(?:upstream|dependency|blocker)\b[^.!?\n]{0,30}\b(?:resolved|cleared|fixed|merged|unblocked))\b/i.test(s);
  const depPrNums = [...new Set([
    ...[...dep.matchAll(/#(\d{1,7})\b/g)].map((m) => m[1]),
    ...[...dep.matchAll(/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/(\d{1,7})\b/gi)].map((m) => m[1])
  ])];
  if (depPrNums.length > 0) {
    const mentionsSamePr = depPrNums.some((num) => new RegExp(`(?:#${num}\\b|\\bpr\\s*#?${num}\\b|/pull/${num}\\b)`, "i").test(s));
    return mentionsSamePr || mentionsBlockerResolved;
  }
  const depIsMain = /\b(?:(?:origin\/)?main|master|default\s+branch|red\s+main)\b/i.test(dep);
  const depIsInfraIac = /\b(?:pulumi|terraform)\b/i.test(dep);
  if (isHostDiskBlocker && !depIsMain && !depIsInfraIac) {
    return mentionsBlockerResolved || HOST_OR_DISK_BLOCKER_RE.test(s);
  }
  if (depIsMain && !isHostDiskBlocker && !depIsInfraIac) {
    return mentionsBlockerResolved || /\b(?:(?:origin\/)?main|master|default\s+branch|ci|workflow|pipeline)\b/i.test(s);
  }
  if (depIsInfraIac && !isHostDiskBlocker && !depIsMain) {
    return mentionsBlockerResolved || /\b(?:pulumi|terraform|infra(?:structure)?|deploy(?:ment)?|eks|cluster|iam)\b/i.test(s);
  }
  return true;
}

export function replyClearedDependencyWithoutRelapse(depLine, text) {
  const s = String(text ?? "").trim();
  if (!s) return false;
  const dep = String(depLine ?? "");
  const rawSentences = s.split(/(?<=[.!?])\s+|\n+/).map((line) => line.trim()).filter(Boolean);
  const statements = [];
  for (const sent of rawSentences) {
    if (sent.endsWith("?")) {
      statements.push(sent);
      continue;
    }
    const clauses = sent
      .split(/(?<=;)\s+|\s*,\s*(?=(?:but|however|yet|though|although|while|still|and|except)\b)|\s+\b(?=(?:but|however)\b)/i)
      .map((c) => c.trim())
      .filter(Boolean);
    statements.push(...clauses);
  }
  let lastResolvedIdx = -1;
  for (let i = 0; i < statements.length; i += 1) {
    if (dependencyResolvedByLine(dep, statements[i])) lastResolvedIdx = i;
  }
  if (lastResolvedIdx < 0) return false;
  const relapseRe = /\b(?:blocked\s+again|still\s+blocked|remains?\s+blocked|(?:disk\s+)?cleanup\s+(?:is\s+)?(?:blocked|paused)|disk\s+(?:is\s+)?(?:still\s+)?full|out\s+of\s+(?:disk\s+)?space)\b/i;
  const depPrNums = [...new Set([
    ...[...dep.matchAll(/#(\d{1,7})\b/g)].map((m) => m[1]),
    ...[...dep.matchAll(/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/(\d{1,7})\b/gi)].map((m) => m[1])
  ])];
  const depIsHostDisk = HOST_OR_DISK_BLOCKER_RE.test(dep);
  const depIsMain = /\b(?:(?:origin\/)?main|master|default\s+branch|red\s+main)\b/i.test(dep);
  const depIsInfraIac = /\b(?:pulumi|terraform)\b/i.test(dep);
  const stmtMatchesWatchedDomain = (stmt) => {
    if (depPrNums.length > 0) {
      const mentionsSamePr = depPrNums.some((num) => new RegExp(`(?:#${num}\\b|\\bpr\\s*#?${num}\\b|/pull/${num}\\b)`, "i").test(stmt));
      const mentionsOtherPr = /(?:#\d{1,7}\b|\bpr\s*#?\d{1,7}\b|\/pull\/\d{1,7}\b)/i.test(stmt);
      if (mentionsOtherPr && !mentionsSamePr) return false;
    }
    const stmtIsHostDisk = HOST_OR_DISK_BLOCKER_RE.test(stmt);
    const stmtIsMain = /\b(?:(?:origin\/)?main|master|default\s+branch|red\s+main)\b/i.test(stmt);
    const stmtIsInfraIac = /\b(?:pulumi|terraform|eks|iam|aws|gcp|ec2|s3|rds|kms|cluster|k8s|kubernetes|helm|cloudflare|vercel)\b/i.test(stmt);
    const stmtGenericRelapse = /\b(?:blocked\s+again|still\s+blocked|remains?\s+blocked)\b/i.test(stmt)
      && !stmtIsHostDisk
      && !stmtIsMain
      && !stmtIsInfraIac;
    if (stmtGenericRelapse) return true;
    if (depIsHostDisk && !depIsMain && !depIsInfraIac) {
      return stmtIsHostDisk || (!stmtIsMain && !stmtIsInfraIac && (OPERATOR_INFRA_WALL_RE.test(stmt) || HUMAN_AUTH_WALL_RE.test(stmt)));
    }
    if (depIsMain && !depIsHostDisk && !depIsInfraIac) {
      return stmtIsMain || (!stmtIsHostDisk && !stmtIsInfraIac && (OPERATOR_INFRA_WALL_RE.test(stmt) || HUMAN_AUTH_WALL_RE.test(stmt)));
    }
    if (depIsInfraIac && !depIsHostDisk && !depIsMain) {
      return stmtIsInfraIac || (!stmtIsHostDisk && !stmtIsMain && (OPERATOR_INFRA_WALL_RE.test(stmt) || HUMAN_AUTH_WALL_RE.test(stmt)));
    }
    return true;
  };
  for (let j = lastResolvedIdx + 1; j < statements.length; j += 1) {
    const stmt = statements[j];
    const hasBlocker = DEPENDENCY_BLOCKER_RE.test(stmt) || OPERATOR_INFRA_WALL_RE.test(stmt) || HUMAN_AUTH_WALL_RE.test(stmt) || relapseRe.test(stmt);
    if (hasBlocker && stmtMatchesWatchedDomain(stmt)) {
      return false;
    }
  }
  return true;
}
const AUTH_RESOLVED_RE = new RegExp([
  String.raw`\b(?:auth(?:entication|orization)?|login|sign[- ]?in|credentials?|token|access|iam|aws|gcp|pulumi|terraform)\b[^.!?\n]{0,40}\b(?:succeeded|successful(?:ly)?|now\s+works?|working|fixed|resolved|cleared|granted|restored|verified|passed|passing)\b`,
  String.raw`\b(?:successfully\s+(?:authenticated|logged\s+in|signed\s+in|authorized|applied\s+(?:the\s+)?(?:shared\s+)?(?:pulumi|terraform|infra)|verified\s+(?:aws|gcp|iam|auth))|successful\s+(?:auth(?:entication)?|aws|gcp|pulumi|terraform|iam)\s+\w+|(?:aws|gcp|auth|login)\s+check\s+(?:passed|succeeded))\b`
].join("|"), "i");

const PHYSICAL_DEVICE_WALL_RE = new RegExp([
  String.raw`\b(?:couldn['’]?t|could\s+not|cannot|can['’]?t|unable\s+to|failed\s+to)\s+(?:discover|find|detect|connect\s+to|reach|pair(?:\s+with)?)\s+(?:the\s+|your\s+)?(?:(?:android|ios|physical|test)\s+)?(?:phone|device|handset|pixel|galaxy(?:\s+fold)?|iphone|ipad)\b(?:\s+over\s+adb)?`,
  String.raw`\badb\b[^.!?\n]{0,80}\bwireless\s+debugging\b|\bwireless\s+debugging\b[^.!?\n]{0,80}\badb\b`,
  String.raw`\breconnect\s+(?:the\s+|your\s+)?(?:(?:android|ios|physical|test)\s+)?(?:phone|device|handset|galaxy(?:\s+fold)?|iphone|ipad)\b`,
  String.raw`\b(?:the\s+)?(?:phone|device)\s+is\s+the\s+only\s+thing\s+blocking\b`,
  String.raw`\b(?:no\s+)?devices\/emulators\s+found\b|\badb\s+device\s+(?:is\s+)?(?:offline|unauthorized)\b`,
  String.raw`\bgalaxy\s+fold\b[^.!?\n]{0,80}\b(?:adb|not\s+discovered|offline|reconnect|disconnected|unreachable)\b`
].join("|"), "i");

const PHYSICAL_DEVICE_RESOLVED_RE = new RegExp([
  String.raw`(?<!\b(?:not|never|isn['’]?t|wasn['’]?t|hasn['’]?t|still\s+not|not\s+yet|be|being|get|stay)\s+)\b(?:reconnected|adb\s+(?:re)?connected|device\s+(?:is\s+|was\s+|now\s+)?discovered|(?:phone|device|handset|galaxy(?:\s+fold)?)\s+(?:is\s+|was\s+|now\s+)?(?:reconnected|connected|discovered|back\s+online|online))\b`,
  String.raw`\b(?:on[- ]device\s+|device\s+)?smoke\s+tests?\s+(?:passed|succeeded|green|completed)\b`
].join("|"), "i");

const ENV_OR_TOOL_SNAG_RE = new RegExp([
  String.raw`\b(?:couldn['’]?t|could not|unable to|failed to)\s+(?:get past|complete|finish|run|execute|connect|reach|resolve|build|compile|install|push|rebase|start)\b`,
  String.raw`\b(?:hit a wall|stuck (?:on|at)|cannot get past|can['’]?t get past)\b`,
  String.raw`\b(?:database is locked|err_sqlite_error|err_module_not_found|cannot find package|address already in use|eaddrinuse|merge conflicts?|command failed|api error:\s*[45]\d\d)\b`,
  String.raw`\b(?:build\s+was\s+cancel(?:l)?ed|cancel(?:l)?ed\s+during\s+xcode|before\s+it\s+could\s+create\s+an\s+archive|rerun\s+the\s+archive)\b`,
  String.raw`\bno\s+space\s+left\s+on\s+device\b`,
  String.raw`\b(?:archive\s+failed|xcodebuild\b[^.!?\n]{0,80}\bfailed|runner\s+unavailable)\b`
].join("|"), "i");

export function formatDurationCompact(ms) {
  const mins = Math.max(1, Math.round(Number(ms || 0) / MIN));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 && hours < 10 ? `${hours}h ${rem}m` : `${hours}h`;
}

function stripMarkdown(raw) {
  return String(raw ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function splitStatements(raw) {
  const cleaned = String(raw ?? "")
    .replace(/```[\s\S]*?```/g, "\n")
    .replace(/[\u2018\u2019]/g, "'");
  return cleaned
    .split(/(?<=[^\d\s][.?!])\s+|\n+/)
    .map((line) => line.replace(/^[-*>#\d.)\s]+|\*\*|__|`/g, "").trim())
    .filter((line) => line && !/^\|/.test(line));
}

function closingStatements(raw) {
  return splitStatements(raw).slice(-5);
}

// Lead + closing statements (deduped) so a bulleted report never drops its
// opening "I couldn't complete... blocked on..." summary line.
function reportStatements(raw) {
  const all = splitStatements(raw);
  if (all.length <= 12) return all;
  const picked = [...all.slice(0, 2), ...all.slice(-10)];
  return [...new Set(picked)];
}

function agentSpokeLastForWatchdog(thread) {
  const agentAt = Date.parse(thread?.lastAgentAt ?? "");
  const userAt = Date.parse(thread?.lastUserAt ?? "");
  if (!Number.isFinite(agentAt) || !Number.isFinite(userAt)) return true;
  if (String(thread?.lastUserText ?? "").startsWith(SUPERVISOR_PREFIX)) return true;
  return agentAt >= userAt;
}

/**
 * Latest real progress on a linked task. Deliberately not `updatedAt`: the
 * watchdog persists its own bookkeeping through TaskStore.update(), which
 * bumps updatedAt, so anchoring on it would reset the check-in timer on
 * every scan and an overdue session could never become stuck.
 */
function taskProgressAt(task) {
  if (!task) return null;
  const meta = task.sourceMeta ?? {};
  return [
    task.createdAt,
    task.reopenedAt,
    task.completedAt,
    Array.isArray(task.statusHistory) ? task.statusHistory.at(-1)?.at : null,
    meta.agentLease?.claimedAt,
    meta.awaitingReview?.since
  ]
    .filter((iso) => Number.isFinite(Date.parse(iso ?? "")))
    .sort()
    .at(-1) ?? null;
}

// When the thread last showed progress. A source that knows its newest
// timeline event (lastProgressAt) is trusted over lastActivityAt: for Paseo,
// lastActivityAt is the record's updatedAt, refreshed while an open turn
// produces nothing (a tool call hung 10 h 44 m that way on 2026-11-25).
function activityAt(thread) {
  return thread.lastProgressAt ?? thread.lastActivityAt;
}

/**
 * Estimates how long Supervisor should wait before checking in on an active
 * coding session or linked task, and whether that check-in window has elapsed.
 */
export function estimateExpectedCheckIn(thread, { classified = null, pr = null, task = null, stallReview = null, superseded = false, now = Date.now(), limits = DEFAULTS } = {}) {
  if (!thread || thread.archived || thread.excluded) return null;
  if (superseded === true) return null;
  const state = classified?.state ?? null;
  const status = thread.agentStatus ?? "idle";
  const hasActiveTask = Boolean(task && task.status === "in_progress");
  const reviewVerdict = String(stallReview?.verdict ?? "").toLowerCase();
  if (status !== "running" && !hasActiveTask && (reviewVerdict === "finished" || reviewVerdict === "replaced")) return null;
  const prState = String(pr?.state ?? "").toUpperCase();
  if (status !== "running" && !hasActiveTask && (prState === "MERGED" || prState === "CLOSED")) return null;
  if (status !== "running" && !hasActiveTask && state === "needs-human") return null;
  const explicitMinutes = Number(
    task?.sourceMeta?.checkInMinutes
    ?? task?.sourceMeta?.watchdog?.expectedMinutes
    ?? thread?.meta?.checkInMinutes
  );

  let expectedMinutes = null;
  let phase = null;

  if (Number.isFinite(explicitMinutes) && explicitMinutes > 0) {
    expectedMinutes = Math.min(720, Math.max(5, Math.round(explicitMinutes)));
    phase = "configured";
  } else if (status === "stalled" || state === "stopped") {
    expectedMinutes = Math.max(10, Math.round((limits.idleBeforeNudgeMs ?? 15 * MIN) / MIN));
    phase = "stalled";
  } else if (status === "running" || state === "running") {
    const contextText = `${thread.title ?? ""} ${thread.lastUserText ?? ""}`;
    expectedMinutes = LONG_HORIZON_WORK_RE.test(contextText) ? 45 : 25;
    phase = "running";
  } else if (state === "waiting-ci" || status === "waiting") {
    const taskKind = classified?.wait?.taskKind ?? null;
    expectedMinutes = taskKind === "full" ? 45 : taskKind === "quick" ? 15 : 30;
    phase = "waiting-ci";
  } else if (state === "pr-not-ready" && pr?.state === "OPEN") {
    expectedMinutes = 20;
    phase = "pr-fixup";
  } else if (hasActiveTask) {
    expectedMinutes = 45;
    phase = "active-task";
  } else if (classified?.snag) {
    expectedMinutes = 15;
    phase = "snag-recovery";
  }

  if (expectedMinutes === null) return null;

  const anchorIso = [activityAt(thread), thread.lastAgentAt, thread.lastUserAt, taskProgressAt(task)]
    .filter((iso) => Number.isFinite(Date.parse(iso ?? "")))
    .sort()
    .at(-1) ?? null;
  const anchorMs = anchorIso ? Date.parse(anchorIso) : now;
  const elapsedMs = Math.max(0, now - anchorMs);
  const maxAgeMs = Number(limits.watchdogMaxAgeMs) > 0 ? Number(limits.watchdogMaxAgeMs) : DEFAULT_WATCHDOG_MAX_AGE_MS;
  if (status !== "running" && !hasActiveTask && elapsedMs > maxAgeMs) return null;
  const dueMs = anchorMs + expectedMinutes * MIN;
  const overdue = now >= dueMs;
  const silentMinutes = Math.round(elapsedMs / MIN);
  const overdueMinutes = overdue ? Math.max(0, Math.round((now - dueMs) / MIN)) : 0;
  const severelyStuck = overdue && elapsedMs >= (limits.liveServerStallMs ?? DEFAULT_LIVE_STALL_MS);

  return {
    phase,
    expectedMinutes,
    silentMinutes,
    anchorAt: new Date(anchorMs).toISOString(),
    checkInDueAt: new Date(dueMs).toISOString(),
    overdue,
    overdueMinutes,
    severelyStuck,
    status: overdue ? (severelyStuck ? "stuck" : "overdue") : "on_track"
  };
}

/**
 * Diagnoses silent hung turns (e.g. Antigravity / Paseo stuck 2-16h) and
 * declarative walls/snags where an agent stopped without asking a `?` question.
 */
export function diagnoseAgentBlocker(thread, { pr = null, now = Date.now(), limits = DEFAULTS } = {}) {
  if (!thread || thread.archived || thread.excluded) return null;

  const latestAt = [activityAt(thread), thread.lastAgentAt, thread.lastUserAt]
    .filter((iso) => Number.isFinite(Date.parse(iso ?? "")))
    .sort()
    .at(-1) ?? null;
  const quietMs = msSince(latestAt, now);

  // 1. Silent hung turn (e.g. Antigravity or Paseo stuck mid-run or not_fully_idle for hours).
  if (thread.meta?.silentStuck === true) {
    const duration = formatDurationCompact(quietMs ?? (limits.liveServerStallMs ?? DEFAULT_LIVE_STALL_MS));
    return {
      kind: "silent-turn",
      subkind: thread.meta?.notFullyIdle ? "silent-background-work" : "silent-running-turn",
      resolution: "auto-nudge",
      playbook: "status-check",
      snagLabel: `silent ${duration} with no progress`,
      summary: `No agent step or reply for ${duration} while session remained marked busy.`,
      silentMinutes: Math.max(1, Math.round((quietMs ?? 0) / MIN))
    };
  }

  // Only inspect declarative snags on idle threads where the agent spoke last.
  if (thread.agentStatus !== "idle" || !agentSpokeLastForWatchdog(thread)) return null;
  const maxAgeMs = limits.snagMaxAgeMs ?? DEFAULT_SNAG_MAX_AGE_MS;
  const agentAgeMs = msSince(thread.lastAgentAt ?? thread.lastActivityAt, now);
  if (agentAgeMs !== null && agentAgeMs > maxAgeMs) return null;

  // If an open PR already has tracked readiness blockers, let pr-not-ready drive it.
  if (pr?.state === "OPEN") return null;

  const tailSource = thread.lastAgentFull || thread.lastAgentTail || thread.lastAgentText || "";
  if (!tailSource.trim()) return null;

  const closing = closingStatements(tailSource);
  if (!closing.length) return null;
  // Explicit questions are handled by detectAsk in classify.js.
  if (closing.some((line) => /\?\s*$/.test(line))) return null;

  const statements = reportStatements(tailSource);
  const closingJoined = closing.join(" ");
  const reportJoined = statements.join(" ");
  if (
    CLEAN_COMPLETION_RE.test(closingJoined)
    && !HUMAN_AUTH_WALL_RE.test(closingJoined)
    && !PHYSICAL_DEVICE_WALL_RE.test(closingJoined)
    && !OPERATOR_INFRA_WALL_RE.test(closingJoined)
    && !DEPENDENCY_BLOCKER_RE.test(closingJoined)
    && !ENV_OR_TOOL_SNAG_RE.test(closingJoined)
  ) {
    return null;
  }

  // 2. Genuine human-only credential / login / 2FA / external access gate.
  // Honor subsequent recovery evidence so historical auth failures resolved
  // later in the same report never trigger a spurious credential wall.
  let authIdx = -1;
  for (let i = 0; i < statements.length; i += 1) {
    const line = statements[i];
    if (HUMAN_AUTH_WALL_RE.test(line) || (ACCESS_CLAIM_RE.test(line) && EXTERNAL_HUMAN_GATE_NOUN_RE.test(line))) {
      authIdx = i;
    }
  }
  const authLine = authIdx >= 0 ? statements[authIdx] : null;
  const authResolvedAfter = authIdx >= 0 && (
    statements.slice(authIdx + 1).some((line) => AUTH_RESOLVED_RE.test(line))
    || AUTH_RESOLVED_RE.test(statements[authIdx].replace(HUMAN_AUTH_WALL_RE, " ").replace(ACCESS_CLAIM_RE, " "))
  );
  if (authLine && !authResolvedAfter) {
    return {
      kind: "owner-wall",
      subkind: "credentials-or-access",
      resolution: "ask-owner",
      topic: "credentials",
      snagLabel: "login or access wall",
      summary: clampText(redactSecrets(stripMarkdown(authLine)), 220),
      options: ["retry", "later"],
      ownerBlocker: true
    };
  }

  // 2a. Physical device / ADB / wireless debugging wall (e.g. phone offline or
  // not discovered over ADB, requiring the owner to reconnect the handset).
  // Honor subsequent non-conditional resolution statements so already-resolved
  // device issues never false-trigger.
  let deviceIdx = -1;
  for (let i = 0; i < statements.length; i += 1) {
    if (PHYSICAL_DEVICE_WALL_RE.test(statements[i])) {
      deviceIdx = i;
    }
  }
  const deviceLine = deviceIdx >= 0 ? statements[deviceIdx] : null;
  let deviceResolvedAfter = false;
  if (deviceIdx >= 0) {
    const wallGlobal = new RegExp(PHYSICAL_DEVICE_WALL_RE.source, "gi");
    let lastWallEnd = 0;
    for (const m of statements[deviceIdx].matchAll(wallGlobal)) {
      lastWallEnd = m.index + m[0].length;
    }
    const sameLineTail = statements[deviceIdx].slice(lastWallEnd);
    deviceResolvedAfter = statements.slice(deviceIdx + 1).some((line) => matchNonConditionalResolution(line, PHYSICAL_DEVICE_RESOLVED_RE))
      || matchNonConditionalResolution(sameLineTail, PHYSICAL_DEVICE_RESOLVED_RE);
  }
  if (deviceLine && !deviceResolvedAfter) {
    return {
      kind: "owner-wall",
      subkind: "physical-device",
      resolution: "ask-owner",
      topic: "device",
      snagLabel: "physical device connection wall",
      summary: clampText(redactSecrets(stripMarkdown(deviceLine)), 220),
      options: ["Reconnected — retry", "Skip device QA", "Later"],
      ownerBlocker: true
    };
  }

  // 2b. Confirmed operator / IAM / shared-infrastructure authorization wall
  // (e.g. BuildBot3 lacks ec2:CreateLaunchTemplate; operator/CI role must apply).
  let lastOpIdx = -1;
  const operatorLines = [];
  for (let i = 0; i < statements.length; i += 1) {
    if (OPERATOR_INFRA_WALL_RE.test(statements[i])) {
      operatorLines.push(statements[i]);
      lastOpIdx = i;
    }
  }
  const opResolvedAfter = lastOpIdx >= 0 && statements.slice(lastOpIdx + 1).some((line) => AUTH_RESOLVED_RE.test(line));
  if (operatorLines.length && !opResolvedAfter) {
    const actionableOp = operatorLines.find((line) => !/:$/.test(line.trim())) ?? operatorLines[0];
    const specificPerm = operatorLines.find((line) => line !== actionableOp && !/:$/.test(line.trim()) && /\blacks\b/i.test(line));
    const leadBlocked = statements.find((line) => DEPENDENCY_BLOCKER_RE.test(line) && line !== actionableOp && line !== specificPerm);
    const summaryParts = [leadBlocked, specificPerm, actionableOp].filter(Boolean).map(stripMarkdown);
    const combinedSummary = [...new Set(summaryParts)].slice(0, 2).join(" ");
    return {
      kind: "owner-wall",
      subkind: "operator-or-infra-wall",
      resolution: "ask-owner",
      topic: "operator",
      snagLabel: "operator or infra authorization wall",
      summary: clampText(redactSecrets(combinedSummary), 260),
      options: ["retry", "later"],
      ownerBlocker: true
    };
  }

  // 2c. External or cross-session dependency blocker (main is red, shared Pulumi,
  // another PR/agent) where Supervisor should first try precedents or an owning
  // sibling Paseo agent before escalating to the owner. Honor subsequent
  // resolution statements so historical failures repaired in the same report
  // are never treated as active blockers.
  let depIdx = -1;
  for (let i = 0; i < statements.length; i += 1) {
    if (DEPENDENCY_BLOCKER_RE.test(statements[i])) depIdx = i;
  }
  const depLine = depIdx >= 0 ? statements[depIdx] : null;
  const depResolvedAfter = depIdx >= 0 && (
    statements.slice(depIdx + 1).some((line) => dependencyResolvedByLine(depLine, line))
    || dependencyResolvedByLine(depLine, statements[depIdx].replace(DEPENDENCY_BLOCKER_RE, " "))
  );
  if (depLine && !depResolvedAfter) {
    const waitingOnSibling = /\b(?:remote-dev|infra(?:structure)?|devops|ops|pulumi|terraform|release|ci|buildbot ?3|bb3|other|sibling)\s+(?:agent|session|owner|chat)\b/i.test(reportJoined);
    return {
      kind: "dependency-blocker",
      subkind: /\bmain\b.*\b(?:red|broken|failing)\b|\bred\s+main\b/i.test(depLine)
        ? "main-red"
        : /\b(?:pulumi|terraform|infra(?:structure)?|staging|buildbot ?3|bb3|remote-dev)\b/i.test(depLine)
          ? "shared-infra"
          : "cross-agent-dependency",
      resolution: "coordinate-or-ask",
      playbook: "unblock-dependency",
      waitingOnSibling,
      snagLabel: /\bmain\b.*\b(?:red|broken|failing)\b|\bred\s+main\b/i.test(depLine)
        ? "red main branch"
        : /\b(?:buildbot ?3|bb3|remote-dev)\b/i.test(depLine)
          ? "BuildBot3 / remote-dev dependency"
          : "external or shared-infra blocker",
      summary: clampText(redactSecrets(stripMarkdown(depLine)), 240),
      ownerBlocker: true
    };
  }

  // 3. Agent-solvable snag: local permission/path/sandbox snag, CI/test failure, or tool/env wall.
  const permSnagLine = closing.find((line) => LOCAL_PERMISSION_SNAG_RE.test(line));
  if (permSnagLine) {
    return {
      kind: "agent-snag",
      subkind: "permission-or-sandbox-snag",
      resolution: "auto-nudge",
      playbook: "unblock-snag",
      snagLabel: "local permission or path snag",
      summary: clampText(redactSecrets(stripMarkdown(permSnagLine)), 220)
    };
  }

  const ciSnagLine = !CI_FIXED_RE.test(closingJoined)
    ? closing.find((line) => CI_OR_BUILD_SNAG_RE.test(line))
    : null;
  if (ciSnagLine) {
    return {
      kind: "agent-snag",
      subkind: "ci-or-test-snag",
      resolution: "auto-nudge",
      playbook: "unblock-snag",
      snagLabel: "CI or test failure",
      summary: clampText(redactSecrets(stripMarkdown(ciSnagLine)), 220)
    };
  }

  const isResolvedDeviceLine = (line) => Boolean(deviceResolvedAfter && PHYSICAL_DEVICE_WALL_RE.test(line));
  const envSnagLine = closing.find((line) => !isResolvedDeviceLine(line) && ENV_OR_TOOL_SNAG_RE.test(line));
  if (envSnagLine) {
    return {
      kind: "agent-snag",
      subkind: "env-or-tool-snag",
      resolution: "auto-nudge",
      playbook: "unblock-snag",
      snagLabel: "tool or environment snag",
      summary: clampText(redactSecrets(stripMarkdown(envSnagLine)), 220)
    };
  }

  return null;
}
