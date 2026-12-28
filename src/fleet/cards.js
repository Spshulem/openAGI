// Synthesizes the Claude-Duet-style SupervisorCard deck, compact active
// session summary, coalesced catch-up brief, and Scrutinizer autonomy banner
// from the fleet supervisor's state. Existing FleetState fields remain intact
// so Android, push extensions, and older clients stay 100% compatible.

import { groupSweepResults } from "./session-outcomes.js";
import { followupChoice, hasFollowupChoice } from "./terminal-prs.js";
import { clampTailLines, clampText, clampTextLines, parsePaseoThreadKey, parsePrRef, prUrlForRef, redactSecrets } from "./contracts.js";
import { buildDecisionView, alignActionsWithDecisionView, cleanSuggestedReplies, cleanDecisionProse, isInputSeekingActionLabel, buildInputPromptForAction, buildInputPlaceholderForAction } from "./decision-view.js";
import { extractProjectFromCwd, isJunkProjectName, normalizeProjectAlias } from "./project-normalize.js";

export { isInputSeekingActionLabel, buildInputPromptForAction, buildInputPlaceholderForAction };
import { inferChoices, questionItemsFor, withItemState, mainDecisionItem, GROUP_OPTION_RE, enrichQuestionItemsWithPrContext, isBoilerplateLeadIn } from "./decision-items.js";
import { asksToMergePr } from "./policy.js";
import { classifyErrorText } from "./errors.js";
import {
  buildDecisionContext, conflictsWithDecisionSource, decisionSource, decisionTranscript, groupItemName, isClosedOrContradictoryDecision, isDecisionBoilerplate, isDecisionRecap,
  isFailoverHold, isGenericAsk, isInternalCheckpoint, isSupervisorFollowThrough, renderDecisionContext, shouldHoldForContext, withoutConflictingPr
} from "./decision-context.js";
import { buildProgressivePreferenceCards, isSuppressedByQuietCadence, normalizePreferences, SAFE_SLICES } from "./preferences.js";
import {
  ASKS_OR_AWAITS_DEPLOY_RE,
  isAlreadyDeployedAndVerified,
  contradictsDeployMerge,
  isDeployApprovalGoalGate,
  isExternallyMergedCompleteWithoutDeployAsk,
  isGoalGateQuestion,
  isNonDeployGoalGate,
  isNonDeployPrTitle
} from "./goal-contract.js";

const SETTLED_PR = new Set(["MERGED", "CLOSED"]);
const DAY_MS = 24 * 60 * 60 * 1000;

const ISSUE_PREFIX_RE = /\b(?:issue|issues|bug|ticket|epic|task|story|closes|fixes|resolves|ref)\s*$/i;
const NOUN_FIXES_PREFIX_RE = /\b(?:merge|review|ship|deploy|land|approve|speed|perf|performance|ui|ux|ci|build|test|deploy|security|bug|auth|sync|memory|latency|crash|hot|quick|small|minor|two|both|all|these|those|the)\s+fixes\s*$/i;

function isIssuePrefixBefore(before, num = null, knownPrByNumber = null) {
  if (!ISSUE_PREFIX_RE.test(before)) return false;
  if (NOUN_FIXES_PREFIX_RE.test(before)) return false;
  if (/\bfixes\s*$/i.test(before) && num && knownPrByNumber?.has(num)) return false;
  return true;
}

const NON_REPO_PR_PREFIX_WORDS = new Set([
  "pr", "pull", "request", "issue", "issues", "bug", "ticket", "epic", "task", "story",
  "closes", "fixes", "resolves", "ref", "no", "number", "num", "step", "item", "option",
  "phase", "round", "part", "run", "build", "check", "attempt", "line", "row", "col",
  "merge", "deploy", "review", "fix", "close", "reopen", "approve", "ship", "draft",
  "open", "closed", "merged", "ready", "for", "on", "in", "of", "to", "at", "with",
  "from", "about", "see", "and", "or", "the", "a", "an", "is", "are", "was", "were",
  "be", "been", "has", "have", "had", "this", "that", "its", "my", "your", "our", "their",
  "via", "into", "onto", "after", "before", "since", "until", "past", "against", "under",
  "over", "between", "per", "vs", "question", "card", "ask", "thread", "session", "commit",
  "branch", "release", "version", "batch", "group", "chunk", "pass", "try", "test", "suite",
  "job", "workflow", "pipeline", "stage", "gate", "blocked", "blocking", "unblock", "holding",
  "hold", "wait", "waiting", "watch", "watching", "push", "pushed", "rebase", "rebased",
  "update", "updated", "land", "landed", "checking", "verify", "verified", "qa", "ci", "live",
  "prod", "production", "staging", "still", "both", "all", "only", "new", "old", "next"
]);

function buildKnownRepoByLeaf(knownRepos = null) {
  const byLeaf = new Map();
  if (!knownRepos) return byLeaf;
  for (const raw of knownRepos) {
    const slug = typeof raw === "string" ? raw.trim() : "";
    if (!/^[^/\s]+\/[^/\s]+$/.test(slug)) continue;
    const leaf = slug.split("/").pop().toLowerCase();
    let map = byLeaf.get(leaf);
    if (!map) {
      map = new Map();
      byLeaf.set(leaf, map);
    }
    const slugLower = slug.toLowerCase();
    if (!map.has(slugLower)) map.set(slugLower, slug);
  }
  return byLeaf;
}

function addKnownPrRef(targetSet, rawRef) {
  const parsed = parsePrRef(rawRef);
  if (!parsed?.repo || !parsed.repo.includes("/") || !Number.isFinite(parsed.number)) return;
  targetSet.add(`${parsed.repo}#${parsed.number}`);
}

// Adds to repos and prRefs (canonical owner/repo#n) every repo and PR these
// PRs, rows and threads name, in this order. A deck builds its sets with it
// once and hands them to each card (buildSupervisorCard's knownSets); a card
// built on its own runs it itself, so the two cannot drift apart.
function addKnownFromSources(repos, prRefs, { prsByKey = null, rowsByKey = null, threadsByKey = null } = {}) {
  for (const [k, v] of prsByKey ?? []) {
    const ref = v?.ref ?? k;
    addKnownPrRef(prRefs, ref);
    const r = parsePrRef(ref)?.repo;
    if (r) repos.add(r);
  }
  for (const r of rowsByKey?.values?.() ?? []) {
    if (r?.repo) repos.add(r.repo);
    addKnownPrRef(prRefs, r?.pr?.ref);
    const prRepo = parsePrRef(r?.pr?.ref)?.repo;
    if (prRepo) repos.add(prRepo);
    for (const ref of r?.prRefs ?? []) {
      addKnownPrRef(prRefs, ref);
      const pRepo = parsePrRef(ref)?.repo;
      if (pRepo) repos.add(pRepo);
    }
    for (const pr of r?.openPrs ?? []) {
      const ref = typeof pr === "string" ? pr : (pr?.ref ?? pr?.prRef ?? (pr?.repo && pr?.number ? `${pr.repo}#${pr.number}` : null));
      addKnownPrRef(prRefs, ref);
      const pRepo = parsePrRef(ref)?.repo;
      if (pRepo) repos.add(pRepo);
    }
  }
  for (const t of threadsByKey?.values?.() ?? []) {
    if (t?.repo) repos.add(t.repo);
    addKnownPrRef(prRefs, t?.pr?.ref);
    const tPrRepo = parsePrRef(t?.pr?.ref)?.repo;
    if (tPrRepo) repos.add(tPrRepo);
    for (const ref of t?.prRefs ?? []) {
      addKnownPrRef(prRefs, ref);
      const prRepo = parsePrRef(ref)?.repo;
      if (prRepo) repos.add(prRepo);
    }
  }
}

function buildKnownPrByNumber(knownPrRefs = null) {
  const byNumber = new Map();
  if (!knownPrRefs) return byNumber;
  for (const raw of knownPrRefs) {
    const parsed = parsePrRef(raw);
    if (!parsed?.repo || !parsed.repo.includes("/") || !Number.isFinite(parsed.number)) continue;
    const num = String(parsed.number);
    const canonical = `${parsed.repo}#${parsed.number}`;
    let map = byNumber.get(num);
    if (!map) {
      map = new Map();
      byNumber.set(num, map);
    }
    const lower = canonical.toLowerCase();
    if (!map.has(lower)) map.set(lower, canonical);
  }
  return byNumber;
}

function isLikelyRepoLeafPrefix(prefix, { text = "", matchIndex = 0, fallbackLeaf = null, knownRepoByLeaf = null } = {}) {
  const clean = String(prefix ?? "").trim();
  if (!clean) return false;
  const lower = clean.toLowerCase();
  if (NON_REPO_PR_PREFIX_WORDS.has(lower)) return false;
  if (fallbackLeaf && lower === fallbackLeaf) return true;
  if (knownRepoByLeaf?.has(lower)) return true;
  // Tokens with repo-style punctuation (`bb-website`, `ai-seo`, `my_repo`) or
  // camelCase/PascalCase (`openAGI`, `BuildBetter`) are repo names.
  if (/[-_.]/.test(clean) || /[a-z][A-Z]/.test(clean)) return true;
  // A non-stopword identifier at the very start of the title/clause before `#N`
  // (e.g. "website #376: deploy?") also names a repository.
  const before = text.slice(0, matchIndex).trim();
  if (!before || /[:(\[·—–-]$/.test(before)) return true;
  return false;
}

// Supervisor enrichment is useful display context, not evidence that this
// question belongs to the PR of a sibling, precedent or dependent. The store
// may have folded the separating newline into a space.
function prEvidenceBody(question) {
  const body = String(question?.body ?? "").slice(0, 600);
  const meta = question?.meta;
  if (!(meta?.siblingThreadKey || meta?.precedentId || meta?.precedentRule
    || meta?.pastResolutionThreadKey || meta?.unblocksCount)) return body;
  return body.split(/\s+(?:Owning sibling|Consulted sibling(?: session)?|Related owning session|Past owner guidance|Past rule|Past fix|Unblocks):/i, 1)[0];
}

export function prOnlyInRecoveryContext(question, ref) {
  if (question?.kind !== "stuck" || !ref) return false;
  const number = parsePrRef(ref)?.number;
  if (!number) return false;
  const body = String(question.body ?? "").slice(0, 600);
  const own = prEvidenceBody(question);
  const marker = new RegExp("#" + number + "\\b");
  if (marker.test([question.title, own].join(" "))) return false;
  if (marker.test(body.slice(own.length))) return true;
  // A provider failure may inherit an old PR from the thread itself. Its
  // recovery belongs to the provider path, not the PR completion sweep.
  return question.meta?.blockerKind === "env-or-tool-snag"
    && classifyErrorText(question.contextSnapshot?.agentSummary ?? "")?.kind === "provider-auth";
}

export function hasConflictingNamedRepoPr(question, prRef) {
  const parsed = parsePrRef(prRef);
  if (!parsed) return false;
  const targetRepoLower = parsed.repo.toLowerCase();
  const targetLeafLower = parsed.repo.split("/").pop().toLowerCase();
  const targetNum = String(parsed.number);
  const title = String(question?.title ?? "");
  const body = prEvidenceBody(question);
  for (const text of [title, body]) {
    if (!text) continue;
    for (const full of text.matchAll(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,7})\b/g)) {
      if (full[2] !== targetNum) continue;
      const before = text.slice(Math.max(0, full.index - 24), full.index);
      if (isIssuePrefixBefore(before, full[2], null)) continue;
      if (full[1].toLowerCase() !== targetRepoLower) return true;
    }
    for (const named of text.matchAll(/\b([A-Za-z][A-Za-z0-9_.-]{1,48})\s+#(\d{1,7})\b/g)) {
      if (named[2] !== targetNum) continue;
      const prefix = named[1];
      const before = text.slice(Math.max(0, named.index - 24), named.index);
      if (isIssuePrefixBefore(`${before}${prefix} `, named[2], null)) continue;
      if (isLikelyRepoLeafPrefix(prefix, { text, matchIndex: named.index, fallbackLeaf: targetLeafLower })) {
        if (prefix.toLowerCase() !== targetLeafLower) return true;
      }
    }
  }
  return false;
}

function inferWorkspaceRepoFromTitle(title, knownRepoByLeaf) {
  if (!title || !knownRepoByLeaf?.size) return null;
  const m = /^\s*([A-Za-z][A-Za-z0-9_.-]{1,48})(?:\s+workspace)?\s*:/i.exec(title);
  if (!m) return null;
  const leaf = m[1].toLowerCase();
  if (NON_REPO_PR_PREFIX_WORDS.has(leaf)) return null;
  const matches = knownRepoByLeaf.get(leaf);
  return matches && matches.size === 1 ? [...matches.values()][0] : null;
}

// Extracts all explicit PR refs named in a question's title/body (e.g.
// "owner/repo#10523", "repo #10523", "PR #10523", or "#701/#702") so a stale
// merged branch PR inherited from a shared checkout cannot hijack a card about
// a newer PR, and multi-PR merge asks poll and settle every referenced PR.
// Ignores issue-qualified numbers (e.g. "Resolve issue #123"), never slaps an
// unrelated workspace fallback repo onto an explicitly named `<otherRepo> #N`,
// and resolves `<repoLeaf> #N` against known org/repo slugs when available.
export function extractExplicitQuestionPrRefs(question, fallbackRepo = null, { knownRepos = null, knownPrRefs = null } = {}) {
  const title = String(question?.title ?? "");
  const body = prEvidenceBody(question);
  const knownRepoByLeaf = buildKnownRepoByLeaf(knownRepos);
  const knownPrByNumber = buildKnownPrByNumber(knownPrRefs);
  const fallbackSlug = typeof fallbackRepo === "string" && /^[^/\s]+\/[^/\s]+$/.test(fallbackRepo.trim())
    ? fallbackRepo.trim()
    : null;
  const repoSlug = fallbackSlug ?? inferWorkspaceRepoFromTitle(title, knownRepoByLeaf);
  const repoLeaf = repoSlug ? repoSlug.split("/").pop().toLowerCase() : null;
  const conflictingNumbers = new Set();
  const out = [];
  const seen = new Set();
  const pushRef = (candidate) => {
    if (!candidate || !parsePrRef(candidate)) return;
    const key = candidate.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(candidate);
  };
  const resolveBarePrNumber = (num) => {
    const fleetMatches = knownPrByNumber.get(num);
    if (fleetMatches && fleetMatches.size === 1) {
      return [...fleetMatches.values()][0];
    }
    if (fleetMatches && fleetMatches.size > 1 && repoSlug) {
      const targetLower = `${repoSlug}#${num}`.toLowerCase();
      if (fleetMatches.has(targetLower)) return fleetMatches.get(targetLower);
      return null;
    }
    return repoSlug ? `${repoSlug}#${num}` : null;
  };

  // Pass 1a: Explicit `owner/repo#N` across title then body.
  for (const text of [title, body]) {
    if (!text) continue;
    for (const full of text.matchAll(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,7})\b/g)) {
      const before = text.slice(Math.max(0, full.index - 24), full.index);
      if (isIssuePrefixBefore(before, full[2], knownPrByNumber)) continue;
      pushRef(`${full[1]}#${full[2]}`);
    }
  }

  // Pass 1b: Named `<repoLeaf> #N` across title then body.
  for (const text of [title, body]) {
    if (!text) continue;
    for (const named of text.matchAll(/\b([A-Za-z][A-Za-z0-9_.-]{1,48})\s+#(\d{1,7})\b/g)) {
      const prefix = named[1];
      const prefixLower = prefix.toLowerCase();
      const num = named[2];
      const before = text.slice(Math.max(0, named.index - 24), named.index);
      if (isIssuePrefixBefore(`${before}${prefix} `, num, knownPrByNumber)) continue;
      if (!isLikelyRepoLeafPrefix(prefix, { text, matchIndex: named.index, fallbackLeaf: repoLeaf, knownRepoByLeaf })) {
        continue;
      }
      if (repoSlug && prefixLower === repoLeaf) {
        pushRef(`${repoSlug}#${num}`);
        continue;
      }
      const matchedKnown = knownRepoByLeaf.get(prefixLower);
      if (matchedKnown && matchedKnown.size === 1) {
        pushRef(`${[...matchedKnown.values()][0]}#${num}`);
        continue;
      }
      // Explicitly named another repository leaf that does not match `fallbackRepo`:
      // never let Pass 1c or Pass 2 attach `fallbackRepo` to this PR number.
      conflictingNumbers.add(num);
    }
  }

  // Pass 1c: Explicit `PR #N` / `pull request #N` / `pull #N`.
  for (const text of [title, body]) {
    if (!text) continue;
    for (const named of text.matchAll(/\b(?:pr|pull\s+request|pull)\s+#(\d{1,7})\b/gi)) {
      const num = named[1];
      if (conflictingNumbers.has(num)) continue;
      pushRef(resolveBarePrNumber(num));
    }
  }

  // Pass 2: Bare `#NNNN` (including `#701/#702`, `#701, #702`, `#701 and #702`)
  // fallback in title only when NOT preceded by issue keywords and NOT
  // explicitly attributed to a different repository leaf.
  if (title) {
    for (const bare of title.matchAll(/(?:^|[\s(:\/,&])#(\d{1,7})\b/g)) {
      const num = bare[1];
      if (conflictingNumbers.has(num)) continue;
      const hashPos = bare.index + bare[0].indexOf("#");
      const before = title.slice(Math.max(0, hashPos - 24), hashPos);
      if (isIssuePrefixBefore(before, num, knownPrByNumber)) continue;
      pushRef(resolveBarePrNumber(num));
    }
  }
  return out;
}

export function extractExplicitQuestionPrRef(question, fallbackRepo = null, { knownRepos = null, knownPrRefs = null } = {}) {
  return extractExplicitQuestionPrRefs(question, fallbackRepo, { knownRepos, knownPrRefs })[0] ?? null;
}

const OWNER_BLOCKER_RE = /\b(?:you|your|owner)\b[^.?!\n]{0,80}\b(?:decision|call|approv\w*|authori[sz]\w*|sign[ -]?off|credentials?|sign[ -]?in|log[ -]?in|choice|pick|go[ -]?ahead)\b|\b(?:explicit|owner|your)\s+(?:release\s+)?(?:authorization|approval|sign[ -]?off)\b/i;
const NO_ACTION_COMPLETION_RE = /\b(?:nothing|no action|all done|completed successfully|finished successfully|done)\b[^.?!\n]{0,80}\b(?:needed|required|left|else|more)\b/i;

const GENERIC_QUESTION_TITLE_RE = /^(?:needs?\s+your\s+(?:call|decision|approval|input)|review\s+this\s+decision|approval\s+(?:needed|required)|action\s+(?:needed|required)|decision\s+(?:needed|required)|question\s+\d+|approve\s+deployment\s*&\s*qa|sign\s+in\s+to\s+the\s+(?:requested|publisher)\s+portals?)[.?!:\s]*$/i;

function shortenLongShas(text) {
  return String(text ?? "").replace(/\b([0-9a-f]{40})\b/gi, (_, sha) => sha.slice(0, 8));
}

function cleanOwnerCopy(value, max = 220) {
  return clampText(shortenLongShas(redactSecrets(cleanBriefProse(String(value ?? "")))), max) || null;
}

function firstUsefulSentence(value) {
  const raw = String(value ?? "")
    // Strip trailing numbered option lists ("1. Foo 2. Bar") before splitting sentences.
    .replace(/\n\s*\d{1,2}[.)]\s+[\s\S]*$/, "")
    .replace(/\s+1[.)]\s+\S[\s\S]*$/, "");
  const text = cleanOwnerCopy(raw, 360);
  if (!text) return null;
  return (text.split(/(?<=[.!?])\s+/).find((part) => part.trim()) ?? text).replace(/\s+\d{1,2}[.)]\s*$/, "").trim();
}

function ownerActionHeadline(question, { kind = null } = {}) {
  const title = cleanOwnerCopy(question?.title, 160);
  if (question?.kind === "completed" && !question?.compiledDecision && title) {
    const strippedCompletedTitle = title.replace(/^finished:\s*|:?\s+finished[.!]?$/gi, "").trim();
    if (strippedCompletedTitle && !GENERIC_QUESTION_TITLE_RE.test(strippedCompletedTitle)) {
      return clampText(strippedCompletedTitle, 200);
    }
  }
  const body = cleanOwnerCopy(question?.body, 360);
  const activeItem = Array.isArray(question?.meta?.items) && question?.meta?.itemId != null
    ? question.meta.items.find((item) => String(item?.itemId ?? "") === String(question.meta.itemId))
    : null;
  const itemQuestion = cleanOwnerCopy(activeItem?.question, 360);
  const source = itemQuestion || `${title ?? ""} ${body ?? ""}`.trim();
  if (!source) return "Review this decision";

  // Preserve a specific project/PR-scoped question title (e.g.
  // "BuildBetter workspace: approve desktop release", "BuildBetter #11142: provide Windows QA access")
  // instead of downgrading it to a generic label.
  const specificCandidate = (itemQuestion || title || "")
    .replace(/^(?:please|can you|could you|would you)\s+/i, "")
    .replace(/\s*\(\d+\s+open\)\s*$/i, "")
    .replace(/^(?:question\s+\d+|needs? your (?:call|decision))[: -]*/i, "")
    .replace(/\s+\d{1,2}[.)]\s*$/, "")
    .trim();
  const isProjectOrPrScoped = kind !== "completed" && (/:/.test(specificCandidate) || /#\d+\b/.test(specificCandidate));
  if (specificCandidate && isProjectOrPrScoped && !GENERIC_QUESTION_TITLE_RE.test(specificCandidate)) {
    return clampText(specificCandidate, 200);
  }

  // Only treat as a sign-in headline when the blocker itself asks for a login/passkey/CAPTCHA,
  // never when a project is merely named "Sign in with ChatGPT" on a usage-limit card.
  const isUsageLimitCard = question?.kind === "work-blocker" && /\busage\s+limit|out\s+of\s+credits|rate\s+limit\b/i.test(`${body ?? ""} ${question?.askContext ?? ""}`);
  const signIn = !isUsageLimitCard && /\b(?:browser\s+)?(?:sign[ -]?in|log[ -]?in|passkey|recaptcha|captcha|2fa)\b/i.test(`${body ?? ""} ${itemQuestion ?? ""}`);
  if (signIn) {
    if (/\bgoogle\b.*\bpasskey\b|\bpasskey\b.*\bgoogle\b/i.test(source)) {
      return /\bgmail\b/i.test(source) ? "Complete Google passkey sign-in for Gmail" : "Complete Google passkey sign-in";
    }
    if (/\bslack\b/i.test(source)) return "Complete Slack sign-in / CAPTCHA";
    return /\b(?:publisher|listing|submission)s?\b/i.test(source)
      ? "Sign in to the publisher portals"
      : "Sign in to the requested portal";
  }
  const release = /\b(?:release|deploy|cut)\b/i.test(source) && /\b(?:authori[sz]\w*|approv\w*|sign[ -]?off|owner)\b/i.test(source);
  if (release) {
    const explicitNonProd = question?.meta?.requiresProdDeploy === "false" || question?.meta?.requiresProdDeploy === false;
    const targetsProd = !explicitNonProd && (
      question?.meta?.requiresProdDeploy === "true"
      || question?.meta?.requiresProdDeploy === true
      || /\bprod(?:uction)?\b/i.test(source)
      || (/\brelease\b/i.test(source) && !/\b(?:staging|preview|qa|deploy\w*)\b/i.test(source))
    );
    const targetsStaging = !targetsProd && /\bstaging\b/i.test(source);
    if (targetsProd) return "Authorize the production release";
    if (targetsStaging) return "Approve staging deployment";
    return "Approve deployment & QA";
  }
  const stripped = (firstUsefulSentence(body) || "Review this decision")
    .replace(/^(?:please|can you|could you|would you)\s+/i, "")
    .replace(/\s*\(\d+\s+open\)\s*$/i, "")
    .replace(/^(?:question\s+\d+|needs? your (?:call|decision))[: -]*/i, "")
    .replace(/\s+\d{1,2}[.)]\s*$/, "")
    .trim();
  return clampText(stripped || "Review this decision", 200);
}

function ownerDecisionFact(question, { kind = null, hasVerifiedOwnerBlocker = false } = {}) {
  const cleanRaw = (v) => cleanOwnerCopy(String(v ?? "").replace(/\n\s*\d{1,2}[.)]\s+[\s\S]*$/, "").replace(/\s+\d{1,2}[.)]\s*$/, ""), 500);
  const body = cleanRaw(question?.body);
  const context = cleanRaw(question?.askContext);
  const candidates = [body, context].filter(Boolean);
  for (const source of candidates) {
    const sentences = source.split(/(?<=[.!?])\s+/).map((part) => part.replace(/\s+\d{1,2}[.)]\s*$/, "").trim()).filter(Boolean);
    const consequence = sentences.find((part) => part.length >= 16 && !/^\d{1,2}[.)]\s/.test(part)
      && /\b(?:can't|cannot|won't|stops?|blocked|paused|waiting|until|requires?|needs?|failing|failed|error|hanging|approval|approve|confirm|provide)\b/i.test(part));
    if (consequence) return clampText(consequence, 260);
  }
  // Never replace substantive body/askContext prose with empty generic boilerplate.
  const bestSource = body || context;
  if (bestSource && bestSource.length >= 12) {
    return clampText(bestSource, 260);
  }
  if (hasVerifiedOwnerBlocker) return "The session is waiting for your authorization before it can continue.";
  if (kind === "prompt" || kind === "agent-card") return "The agent is paused on this permission card; your choice controls the next action.";
  if (kind === "merge_ready") return "This decision changes the repository; the current checks and head are shown in Context.";
  if (kind === "ci_failed") return "The pull request cannot move forward until the failing checks or rebase are resolved.";
  if (kind === "session-error") return "The session reported an error and needs your direction before work can resume.";
  if (kind === "completed") return "The session finished without a verified owner blocker.";
  return "The agent is waiting for your answer before it can continue.";
}

export function questionHasVerifiedOwnerBlocker(question, { kind = null } = {}) {
  if (isInternalCheckpoint(question)) return false;
  if (
    question?.meta?.ownerBlocker === true
    || question?.meta?.ownerBlocker === "true"
    || question?.meta?.wall === true
    || question?.meta?.wall === "true"
    || question?.ownerBlocker === true
  ) return true;
  if (kind !== "completed") return false;
  const source = [question?.title, question?.body, question?.askContext, question?.card].filter(Boolean).join(" ");
  return OWNER_BLOCKER_RE.test(source) && !NO_ACTION_COMPLETION_RE.test(source);
}

// isSupervisorFollowThrough and isFailoverHold live in decision-context.js,
// so notifications (classifyAsk) and Needs You read the same rule.
export { isSupervisorFollowThrough };

// Errors the Supervisor retries on its own, with backoff (policy resume):
// the provider was busy or the connection dropped. A sign-in, provider auth,
// a usage or model cap, a full disk, a load-balancer account problem or an
// error it cannot classify stays the owner's.
const RETRIED_ERROR_KINDS = new Set(["overloaded", "network"]);

// These are operational questions the Supervisor can resolve from the live
// session and its supported choices. They must not occupy Needs You as if the
// owner had to choose a product or release outcome. The explicit-action guard
// below keeps genuine owner gates (refunds, deployment, credentials, host
// selection, and external sends) visible.
const AGENT_RECOVERY_ACTION_RE = /\b(?:repair|fix|retry|re-?run|resume|restart|reconnect|reconcile|diagnos(?:e|is)|investigate|audit|verify|rebuild|rebase|recover|unblock|switch|fallback|continue|check(?:ing)?|pick(?:ing)?\s+up)\b/i;
const AGENT_RECOVERY_FAILURE_RE = /\b(?:broken|failed|failure|error|failing|unavailable|unknown provider|model_not_found|unsupported model|timed out|timeout|overloaded|capacity|crash(?:ed)?|stalled|blocked|denied|permission denied|sandbox|bubblewrap|shell|terminal|workspace|provider|model|proxy|load balancer|ci|environment|network|api)\b/i;
const OWNER_RECOVERY_GATE_RE = /\b(?:credentials?|password|api[- ]?key|secret|token|refund|reimburse|chargeback|sign[ -]?in|log[ -]?in|sso|oauth|2fa|two[- ]?factor|passkey|customer|external|production|prod(?:uction)?|deploy(?:ment)?|release|publish|submit|send|spend|budget|billing|delete|destroy|choose\s+(?:a|an|the|which)|which\s+(?:host|machine|device|provider|model|option|approach)|approved\s+(?:build\s+)?host|qa\s+host)\b/i;

function hasAutomaticRecoveryPath(question) {
  if (!question) return false;
  if (question.meta?.autoRecoveryExhausted === true || question.meta?.autoRecoveryExhausted === "true") return false;
  const attempts = Number(question.meta?.autoRecoveryAttempts);
  if (Number.isFinite(attempts) && attempts >= 2) return false;
  if (question.meta?.recoveryOwner === "supervisor"
    || question.meta?.fallbackAvailable === true
    || question.meta?.autoResume === true
    || question.meta?.autoRetry === true) return true;
  const options = Array.isArray(question.options) ? question.options.map((item) => String(item ?? "")).join(" ") : "";
  return /\b(?:switch\s+(?:model|provider|to\s+fast)|try\s+another\s+provider|retry|re-?run|resume|keep\s+going|fix\s+ci)\b/i.test(options);
}

function isAgentOwnedRecovery(question, { kind = question?.kind ?? null } = {}) {
  if (!question || kind !== "agent-ask") return false;
  if (question.risky || question.mergeAsk || question.meta?.ownerGate || question.meta?.wall
    || question.meta?.ownerBlocker || question.ownerBlocker || isFailoverHold(question)) return false;
  const text = [question.title, question.body, question.askContext, question.originalMessage].filter(Boolean).join("\n");
  if (!text) return false;
  // A prose agent question is still an owner question. Automatic routine
  // slices answer only structured agent options after the preference gate has
  // accepted them; text that merely mentions fixing tests must not disappear
  // from Needs You when the slice is set to "ask" or the Supervisor is not in
  // auto mode.
  if (question.kind === "agent-ask"
    && !question.meta?.errorKind
    && /\b(?:test(?:s|ing)?|lint(?:ing)?|typecheck|tsc|ci|checks?|build)\b/i.test(text)) return false;
  // A provider-auth card with a recorded alternate model/provider/speed path
  // is recoverable by the Supervisor. A card without that metadata remains a
  // real sign-in or credential blocker and stays visible below.
  if (question.meta?.errorKind === "provider-auth" && hasAutomaticRecoveryPath(question)) {
    return !OWNER_RECOVERY_GATE_RE.test(text) || /\b(?:switch\s+(?:model|provider|to\s+fast)|try\s+another\s+provider)\b/i.test(text);
  }
  if (OWNER_RECOVERY_GATE_RE.test(text)) return false;
  if (question.meta?.errorKind && ["model-limit", "overloaded", "network"].includes(String(question.meta.errorKind))) {
    return hasAutomaticRecoveryPath(question);
  }
  if (question.kind === "session-error") return false;
  return AGENT_RECOVERY_ACTION_RE.test(text) && AGENT_RECOVERY_FAILURE_RE.test(text);
}

// Routine recovery, owned by the agent and the Supervisor, not the owner:
// - a PR whose checks failed or that needs a rebase (card kind ci_failed):
//   the agent fixes or rebases and re-verifies, and the Supervisor nudges it
//   there (ci-finished, Fix CI). A merge ask on a red head is not a merge
//   decision yet; it comes back as one once the head is green again.
// - a session that stopped on a transient provider error: retried.
// A held provider failover stays the owner's whatever the PR's checks say.
export function isRoutineRecovery(question, { kind = question?.kind ?? null } = {}) {
  if (!question || isFailoverHold(question)) return false;
  // Only shared blockers left (main's own CI is red for every PR): the
  // agent cannot clear it and the Supervisor stopped nudging it (policy
  // ownerHoldDecision). That is the owner's.
  if (String(question.dedupeKey ?? "").startsWith("held:")) return false;
  // A red or conflicting head still needs CI or rebase work even when
  // the author asked to merge. The scan routes it back through PR recovery.
  if (kind === "ci_failed") return !hasFollowupChoice(question);
  if (isAgentOwnedRecovery(question, { kind })) return true;
  if (question.kind === "session-error") {
    const text = [question.title, question.body, question.askContext, question.originalMessage].filter(Boolean).join("\n");
    const error = classifyErrorText([question.body, question.askContext].filter(Boolean).join("\n"));
    if (RETRIED_ERROR_KINDS.has(error?.kind)) return true;
    // Model/provider failures are agent-owned only when a supported fallback
    // or retry route is recorded. A bare auth/login failure remains visible.
    if (["model-limit", "overloaded", "network", "provider-auth"].includes(error?.kind)) {
      return hasAutomaticRecoveryPath(question)
        && (!OWNER_RECOVERY_GATE_RE.test(text) || /\b(?:switch\s+(?:model|provider|to\s+fast)|try\s+another\s+provider)\b/i.test(text));
    }
    // Some Paseo adapters report a generic `session-error` after the agent
    // had already produced a concrete continuation (for example, “I’ll
    // resume the verification…”). Those turns have the same safe retry and
    // failover controls as a typed provider error, but the old classifier
    // left them in Needs You forever. Keep real credential, production,
    // external-send, and approval gates visible while treating an explicit
    // recovery continuation as supervisor-owned.
    if (hasAutomaticRecoveryPath(question)
      && !OWNER_RECOVERY_GATE_RE.test(text)
      && AGENT_RECOVERY_ACTION_RE.test(text)) return true;
  }
  return false;
}

// Where an owner's dismissal of a notice holds (store.holdNotices): a chat's
// finished notices and transient session errors (each turn's notice has its
// own key). Null for everything else: those hold on their own key, as
// before. Never send failures: holding them would acknowledge streaks the
// owner never saw, and an acknowledgment resumes sends.
export function noticeHoldScope(question) {
  const kind = question?.kind ?? null;
  if ((kind === "completed" || kind === "session-error") && question?.threadKey) return `${kind}:${question.threadKey}`;
  return null;
}

// Reviewer assignment and verification are work for the responsible team.
// Requiring an actual merge, release, access change, or separate decision
// is different: keep those asks for the owner.
const REVIEW_WORK = /\b(?:non[- ]author\s+(?:github\s+)?(?:identity|reviewer)|(?:independent|third[- ]party|second|another)\s+(?:approving\s+)?review(?:er)?|(?:pick|choose|name|assign|request|find|route to|provide)\s+(?:(?:a|an|the|another|independent|human|code|github)\s+){0,4}reviewer|(?:awaiting|waiting (?:on|for)|needs?|requires?)\s+(?:an?\s+)?(?:approving|human|non[- ]author)\s+review(?:er)?|review required)\b/i;
const EXPLICIT_OWNER_CHOICE = /\b(?:your (?:explicit |personal )?(?:approval|sign[- ]off|decision)|review (?:it|this|the pr) yourself|(?:should (?:we|i)|approve (?:the |this )?|authorize (?:the |this )?|go ahead and |yes,? )\s*(?:merge|deploy|release|publish|submit|ship|delete|spend)|(?:and|also|plus)\s+(?:should|can|would|whether|choose|decide|confirm)\b|(?:sign in|sso|credentials?|production deploy|customer data|admin merge))\b/i;
const REVIEW_OPTION = /^(?:yes|no|approve|hold|wait|later|dismiss|cancel|continue|proceed|open thread|answer question|got it)$/i;

export function isReviewerWork(question) {
  if (!question || !["agent-ask", "agent-card", "completed"].includes(question.kind)) return false;
  if (question.meta?.ownerGate || question.meta?.wall || question.meta?.ownerBlocker || question.ownerBlocker) return false;
  const { title, body, askContext, originalMessage } = question;
  const sources = [title, body, askContext, originalMessage].filter(Boolean);
  const text = sources.join("\n");
  if (!REVIEW_WORK.test(text) || EXPLICIT_OWNER_CHOICE.test(text)) return false;
  if (question.mergeAsk || question.meta?.items?.length > 1 || questionItemsFor(sources).length > 1) return false;
  for (const source of sources) {
    // A question on another topic preserves the whole ask for the owner.
    const questions = String(source).match(/[^.!?\n]+\?/g) ?? [];
    if (questions.some((q) => !REVIEW_WORK.test(q) && !/^(?:.*?:\s*)?(?:what next|who (?:can |should )?review|who (?:is|should be) (?:the )?reviewer|how should (?:i|we) proceed|proceed|continue)\?$/i.test(q.trim()))) return false;
  }
  return (question.options ?? []).every((o) => REVIEW_OPTION.test(String(o).trim()) || /\breview(?:er)?\b/i.test(o));
}

// Urgency never makes internal work an owner decision. Explicit tiers take
// precedence; verified authority gates and ready merges warrant P1.
export function ownerInterruptionTier(question, { priority = null, kind = question?.kind } = {}) {
  if (!needsOwnerDecision(question, { kind })) return null;
  const explicit = String(question?.meta?.priority ?? question?.priority ?? "").toLowerCase();
  const projectPriority = String(priority ?? question?.meta?.projectPriority ?? "").toLowerCase();
  if (explicit === "p0" || explicit === "p1") return explicit.toUpperCase();
  if (explicit === "quiet") return null;
  if (projectPriority === "asap" || projectPriority === "p0") return "P0";
  if (projectPriority === "high" || projectPriority === "p1") return "P1";
  if (question.risky || question.mergeAsk || ["ready", "prompt", "storage"].includes(question.kind)
    || question.meta?.ownerGate || questionHasVerifiedOwnerBlocker(question, { kind }) || isFailoverHold(question)) return "P1";
  return null;
}

export function needsOwnerDecision(question, { kind = question?.kind ?? null } = {}) {
  if (!question || (question.status && question.status !== "open")) return false;
  if (question.suppressed === true || question.needsYou === false || isInternalCheckpoint(question) || isReviewerWork(question) || isDecisionRecap(question.originalMessage ?? question.askContext ?? question.body)) return false;
  const compiled = question.compiledDecision;
  if (compiled && typeof compiled === "object") {
    if (compiled.status === "enriching" || compiled.status === "auto_handled" || compiled.verdict === "duplicate_or_resolved") return false;
    if ((compiled.status === "ready" || compiled.status === "unreachable") && (compiled.verdict === "needs_owner" || compiled.verdict === "auto_handle")) return true;
  }
  const verifiedBlocker = questionHasVerifiedOwnerBlocker(question, { kind });
  if (kind === "completed" && !verifiedBlocker) return false;
  if ((question.askType === "fyi" || question.meta?.askType === "fyi") && !verifiedBlocker) return false;
  // By the question's own kind: a card passes its display kind (blocker,
  // ci_failed), which does not say where the question came from.
  if (isSupervisorFollowThrough(question, { kind: question?.kind ?? kind }) && !verifiedBlocker) return false;
  if ((question.stewardDelegation?.at || isRoutineRecovery(question, { kind })) && !verifiedBlocker) return false;
  return true;
}

export function buildOwnerDecision(question, { kind = question?.kind ?? null, primaryAction = null } = {}) {
  const verifiedBlocker = questionHasVerifiedOwnerBlocker(question, { kind: question?.kind ?? kind });
  const needsYou = needsOwnerDecision(question, { kind });
  const itemIds = Array.isArray(question?.meta?.itemIds) ? question.meta.itemIds.map(String) : [];
  const activeItemId = question?.meta?.itemId ? String(question.meta.itemId) : null;
  const source = {
    questionId: question?.id ?? null,
    threadKey: question?.threadKey ?? null,
    threadKeys: Array.isArray(question?.threadKeys) ? question.threadKeys : [],
    ...(question?.meta?.app ? { app: String(question.meta.app) } : {}),
    ...(question?.meta?.cardId ? { cardId: String(question.meta.cardId) } : {}),
    ...(activeItemId ? { itemId: activeItemId } : {})
  };
  const action = primaryAction ? {
    op: primaryAction.op ?? null,
    ...(primaryAction.value != null ? { value: primaryAction.value } : {}),
    ...(primaryAction.label ? { label: primaryAction.label } : {}),
    ...(primaryAction.requiresInput ? {
      requiresInput: true,
      ...(primaryAction.inputPrompt ? { inputPrompt: primaryAction.inputPrompt } : {}),
      ...(primaryAction.inputPlaceholder ? { inputPlaceholder: primaryAction.inputPlaceholder } : {})
    } : {})
  } : null;
  const remaining = itemIds.filter((id) => id !== activeItemId);
  const decisionItems = Array.isArray(question?.meta?.items)
    ? question.meta.items.map((item) => ({
        itemId: item?.itemId ? String(item.itemId) : null,
        source: item?.source && typeof item.source === "object" ? item.source : source,
        headline: cleanOwnerCopy(item?.question, 180) || ownerActionHeadline(question, { kind }),
        options: Array.isArray(item?.options) ? item.options.map((option) => String(option)).filter(Boolean) : [],
        multiSelect: item?.multiSelect === true,
        freeText: item?.freeText === true,
        active: item?.itemId != null && String(item.itemId) === activeItemId
      }))
    : [];
  return {
    needsYou,
    ownerBlocker: verifiedBlocker,
    decisionHeadline: ownerActionHeadline(question, { kind }),
    decisionFact: ownerDecisionFact(question, { kind, hasVerifiedOwnerBlocker: verifiedBlocker }),
    decisionSource: source,
    decisionAction: action,
    ...(decisionItems.length ? { decisionItems } : {}),
    ...(remaining.length ? { remainingItemIds: remaining } : {})
  };
}

const OPTION_LABELS = Object.freeze({
  yes: "Approve",
  no: "Decline",
  approve: "Approve",
  allow: "Allow",
  "allow once": "Allow once",
  merged: "Mark merged",
  later: "Later",
  dismiss: "Dismiss",
  skip: "Skip",
  wait: "Wait",
  added: "Added capacity",
  retry: "Retry",
  restart: "Restart app",
  done: "Done",
  "got it": "Got it",
  "mark done": "Mark Done",
  archive: "Archive",
  proceed: "Proceed",
  opened: "Opened",
  "open thread": "Open chat",
  "keep going": "Keep going",
  stop: "Stop thread",
  fixed: "Fixed"
});

function humanOptionLabel(option) {
  const raw = String(option ?? "").trim();
  if (!raw) return "Select";
  const mapped = OPTION_LABELS[raw.toLowerCase()];
  if (mapped) return mapped;
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

const DRAFT_STATUS_ACTION = /\b(?:mark|convert|turn|move|change|switch|promote|set)\b[^.?!\n]{0,28}\b(?:draft|ready\s+for\s+review)\b|\b(?:keep|leave)\b[^.?!\n]{0,24}\bdraft\b|\bdraft\s+(?:ready|to\s+ready)\b/i;
const CONVERT_TO_DRAFT_ACTION = /\b(?:mark|convert|turn|move|change|switch|set)\b[^.?!\n]{0,28}\b(?:as\s+|to\s+|into\s+|back\s+to\s+)?draft\b|\b(?:keep|leave)\b[^.?!\n]{0,24}\bdraft\b/i;
const DRAFT_STATUS_OPTION = /^(?:mark\s+(?:as\s+)?(?:ready|draft)|ready\s+for\s+review|convert\s+to\s+draft|keep\s+(?:as\s+)?draft)$/i;
const UNKNOWN_DRAFT_PR_STATE = /\b(?:still|currently)\s+(?:in\s+|a\s+)?draft\b|\bdraft\s+(?:pr|pull\s+request)\b|\b(?:pr|pull\s+request)(?:\s+#?\d+)?\s+is\s+(?:still\s+)?(?:in\s+|a\s+)?draft\b/i;

function isMergeReadyQuestion(question, row, prRef, prMeta = null) {
  if (hasFollowupChoice(question)) return false;
  if (!prRef || !parsePrRef(prRef)) return false;
  const rowMatchesPr = Boolean(row?.pr && (!row.pr.ref || row.pr.ref === prRef));
  const knownIsDraft = typeof prMeta?.isDraft === "boolean"
    ? prMeta.isDraft
    : (rowMatchesPr && typeof row?.pr?.isDraft === "boolean" ? row.pr.isDraft : null);
  const firstOpt = Array.isArray(question.options) ? String(question.options[0] ?? "").trim() : "";
  const askText = `${question.title ?? ""} ${question.body ?? ""}`;
  const evidenceText = `${askText}\n${prMeta?.bodySummary ?? ""}\n${question.originalMessage ?? ""}`;
  // Never classify a PR as merge-ready when its body/review explicitly says do not merge
  // or flags real personal data/privacy cleanup before merging.
  if (/\b(?:do\s+not\s+merge|neither\s+is\s+ready\s+to\s+merge|fix\s+before\s+merge|real\s+(?:lead|customer|contact)\s+(?:profiles?|details?|data))\b/i.test(evidenceText)) {
    return false;
  }
  // Non-merge explicit choices (e.g. "close and open sanitized PR" / "clean worktree") mean
  // the agent is asking for a cleanup path, not a Merge button.
  if (question.kind === "agent-ask" && Array.isArray(question.options) && question.options.some((o) => /\b(?:sanitized|clean\s+worktree|close\s+and\s+open)\b/i.test(String(o ?? "")))) {
    return false;
  }
  const statusActionMatch = knownIsDraft === false
    ? CONVERT_TO_DRAFT_ACTION.test(askText)
    : DRAFT_STATUS_ACTION.test(askText);
  const isDraftAsk = knownIsDraft === true
    || (rowMatchesPr && Array.isArray(row?.blockers) && row.blockers.includes("draft"))
    || statusActionMatch
    || DRAFT_STATUS_OPTION.test(firstOpt)
    || (knownIsDraft === null && UNKNOWN_DRAFT_PR_STATE.test(askText));
  if (isDraftAsk) return false;
  if (question.kind === "ready" || question.mergeAsk) return true;
  if (question.kind !== "agent-ask") return false;
  if (!/^(?:approve(?: and)? merge|merge(?: now| pr)?|ship(?: pr| it)?)$/i.test(firstOpt)) return false;
  return asksToMergePr(askText);
}

function classifyCardKind(question, row = null, prRef = null, prMeta = null) {
  if (question.kind === "work-blocker") return { kind: "blocker", kindLabel: "Project blocked", rank: 0 };
  const ciState = prMeta?.ciState ?? row?.pr?.ci?.state ?? null;
  const mergeState = prMeta?.mergeState ?? row?.pr?.mergeState ?? null;
  if (question.kind === "native-command-handoff") {
    const tier = question.meta.priority;
    return { kind: "permission", kindLabel: tier === "quiet" ? "Command approval" : `${tier} command approval`, rank: tier === "P0" ? 0 : tier === "P1" ? 1 : 3 };
  }
  if (isMergeReadyQuestion(question, row, prRef, prMeta)) {
    if (ciState === "FAILURE" || ciState === "ERROR") {
      return { kind: "ci_failed", kindLabel: "CI Failed", rank: 1 };
    }
    if (mergeState === "DIRTY") {
      return { kind: "ci_failed", kindLabel: "Needs Rebase", rank: 1 };
    }
    if (ciState === "PENDING" || ciState === "IN_PROGRESS") {
      return { kind: "merge_ready", kindLabel: "Checks Running", rank: 0 };
    }
    return { kind: "merge_ready", kindLabel: "PR Ready", rank: 0 };
  }
  if (question.kind === "stuck" && (ciState === "FAILURE" || ciState === "ERROR")) {
    return { kind: "ci_failed", kindLabel: "CI Failed", rank: 1 };
  }
  if (question.kind === "owner-step") {
    return { kind: "blocker", kindLabel: "Owner blocker", rank: 0 };
  }
  if (question.kind === "completed") {
    if (questionHasVerifiedOwnerBlocker(question, { kind: "completed" })) {
      return { kind: "blocker", kindLabel: "Owner blocker", rank: 0 };
    }
    return { kind: "completed", kindLabel: "Result", rank: 2 };
  }
  if (question.kind === "session-error") {
    return { kind: "blocker", kindLabel: "Session Error", rank: 0 };
  }
  if (question.meta?.hasPlanArtifact || (Array.isArray(question.options) && question.options.some((o) => /^proceed$/i.test(String(o))))) {
    return { kind: "approval", kindLabel: "Plan Ready", rank: 0 };
  }
  if (["prompt", "agent-ask", "agent-card", "self-fix"].includes(question.kind)) {
    return { kind: "approval", kindLabel: "Needs Decision", rank: 1 };
  }
  if (["stuck", "limit", "open", "deliver"].includes(question.kind)) {
    return { kind: "blocker", kindLabel: "Blocker", rank: 2 };
  }
  if (question.kind === "suggestion") {
    return { kind: "suggestion", kindLabel: "Improvement", rank: 4 };
  }
  return { kind: "infra", kindLabel: "System", rank: 3 };
}

// Filters questions whose underlying condition resolved since the question
// was opened, or routine updates suppressed by "quiet_until_ready" cadence.
export function isQuestionLiveForDeck(question, row, prefs, { pr = null } = {}) {
  if (!question || question.status !== "open") return false;
  if (row?.muted) return false;
  const prRef = question.prRef ?? row?.prRef ?? pr?.ref ?? null;
  const rowPrMatches = Boolean(
    row?.pr
    && (!prRef || !row.pr.ref || String(row.pr.ref).trim().toLowerCase() === String(prRef).trim().toLowerCase())
  );
  const effectivePr = pr ?? (rowPrMatches ? row.pr : null) ?? question.contextSnapshot?.pr ?? null;
  const settledPr = effectivePr && SETTLED_PR.has(effectivePr.state)
    && !prOnlyInRecoveryContext(question, prRef)
    && (!prRef || !effectivePr.ref || String(effectivePr.ref).trim().toLowerCase() === String(prRef).trim().toLowerCase())
    ? effectivePr
    : null;
  if (settledPr && !["completed", "owner-step"].includes(question.kind)) {
    const isPrBoundMergeOrError = question.kind === "ready"
      || question.kind === "session-error"
      || question.mergeAsk
      || isMergeReadyQuestion(question, row, prRef, settledPr);
    if (isPrBoundMergeOrError) return false;
    if (question.prRef) {
      if (settledPr.state === "CLOSED") return false;
      const mergedMs = Date.parse(settledPr.mergedAt ?? "");
      const askedMs = Date.parse(question.agentAskedAt ?? question.createdAt ?? "");
      const mergedAfterAsk = Number.isFinite(mergedMs) && Number.isFinite(askedMs) && mergedMs >= askedMs;
      const isPreMergeActionAsk = /\b(?:merge|close|rebuild|rebase|fix ci|push|review|approve pr)\b/i.test(`${question.title ?? ""} ${question.body ?? ""}`);
      if (mergedAfterAsk || isPreMergeActionAsk) return false;
    }
  }
  // Never surface a bogus "Deployment requires owner approval" goal-gate ask
  // for a draft or explicitly `[do not merge]` PR (nothing is ready to deploy),
  // a non-deploy goal-gate (e.g. implement_and_verify) whose PR is already
  // MERGED/CLOSED, a deploy_approval gate on a CI/chore/docs/test-only merged
  // PR, or when the agent's latest turn already confirms the merge is deployed
  // live or completed & merged externally without asking to deploy.
  if (isGoalGateQuestion(question)) {
    const prState = effectivePr?.state ?? null;
    const prTitle = effectivePr?.title ?? null;
    if (isNonDeployGoalGate(question) && prState && SETTLED_PR.has(prState)) {
      return false;
    }
    if (
      /\bdeployment\s+requires\s+owner\s+approval\b/i.test(`${question.body ?? ""} ${question.title ?? ""}`)
      && (effectivePr?.isDraft === true || /\[\s*do\s+not\s+merge\s*\]/i.test(String(prTitle ?? "")))
    ) {
      return false;
    }
    if (isDeployApprovalGoalGate(question)) {
      if (contradictsDeployMerge(question, effectivePr)) return false;
      const replyText = row?.lastAgentFull || row?.lastAgentText || question.askContext || "";
      if (isAlreadyDeployedAndVerified(replyText)) return false;
      if (prState === "OPEN" && !ASKS_OR_AWAITS_DEPLOY_RE.test(replyText) && !ASKS_OR_AWAITS_DEPLOY_RE.test(String(question.body ?? ""))) return false;
      if (prState === "CLOSED") return false;
      if (prState === "MERGED" && isNonDeployPrTitle(prTitle)) return false;
      if (prState !== "OPEN" && isExternallyMergedCompleteWithoutDeployAsk(replyText)) return false;
    }
  }
  const isEnrichingAskBack = question.compiledDecision?.status === "enriching" && Boolean(question.compiledDecision?.critic?.askBackAt);
  if (question.kind === "agent-ask" && !question.mergeAsk && row && !isEnrichingAskBack) {
    const askedMs = Date.parse(question.agentAskedAt ?? question.createdAt ?? "");
    const agentMs = Date.parse(row.lastAgentAt ?? "");
    if (row.agentStatus === "running" && Number.isFinite(askedMs) && Number.isFinite(agentMs) && agentMs > askedMs + 2000) {
      return false;
    }
  }
  if (isSuppressedByQuietCadence(question, prefs)) return false;
  return true;
}

const OPAQUE_SESSION_ID_RE = /^(?:paseo chat|(?:wks|agent|sess|session|thr|thread|wt|worktree)[-_][0-9a-f]{6,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{6,}|[0-9a-f]{12,64}|(?=[0-9a-f]*\d)[0-9a-f]{4,11})$/i;
const LEADING_OPAQUE_PREFIX_RE = /^(?:(?:wks|agent|sess|session|thr|thread|wt|worktree)[-_][0-9a-f]{6,}|Paseo chat|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{6,})\s*[:—–-]/i;
const INLINE_OPAQUE_WORKSPACE_ID_RE = /\b(?:wks|agent|sess|session|thr|thread|wt|worktree)[-_][0-9a-f]{6,}\b/gi;

function cleanWorkspaceName(workspace) {
  const raw = typeof workspace === "string" ? workspace.trim() : "";
  if (!raw || OPAQUE_SESSION_ID_RE.test(raw)) return null;
  return raw;
}

function cleanSessionTitle(raw, max = 120) {
  let text = String(raw ?? "").trim();
  if (!text) return null;
  text = text
    .replace(/<(?:system_instruction|system-reminder|EXTREMELY_IMPORTANT|TASK_INSTRUCTION)\b[\s\S]*?(?:<\/(?:system_instruction|system-reminder|EXTREMELY_IMPORTANT|TASK_INSTRUCTION)>|$)/gi, " ")
    .replace(/<[^>]{1,120}>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text || OPAQUE_SESSION_ID_RE.test(text)) return null;
  if (/^you are working inside conductor\b/i.test(text)) return null;
  return clampText(redactSecrets(text), max) || null;
}

function stripAttachmentMarkdown(text) {
  return String(text ?? "")
    .replace(/!\[[^\]]*\]\(file:\/\/[^)\s]+\)/gi, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function stripStrayMarkdown(text) {
  return String(text ?? "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/\*{2,}/g, "")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function cleanBriefProse(text) {
  return stripStrayMarkdown(
    stripAttachmentMarkdown(text)
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/(?:^|\n)##+\s+Words in this PR[\s\S]*?(?=\n##+\s|\s*$)/gi, "\n")
      .replace(/(?:^|\n)\s*\|[^\n]*\|(?=\s*(?:\n|$))/g, " ")
      .replace(/(?:^|\n)\s*---+\s*(?=\n|$)/g, "\n")
  )
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Later snoozes the card (the hub's default, or a time or hours the client
// sends as its value) and it comes back on its own; Dismiss closes it for
// good. Each label goes with its own op, so a button says what it does.
const LATER_ACTION = Object.freeze({ op: "defer", label: "Later", value: null, destructive: false });
const DISMISS_ACTION = Object.freeze({ op: "dismiss", label: "Dismiss", value: "dismiss", destructive: false });

function buildActionsForQuestion(question, row, prRef, prMeta = null, { canReply = true } = {}) {
  if (question.kind === "work-blocker") {
    if (!canReply) {
      return {
        primaryAction: { op: "dismiss", label: "Dismiss stale blocker", value: "dismiss", destructive: false },
        secondaryAction: { ...LATER_ACTION },
        extraActions: []
      };
    }
    return {
      primaryAction: { op: "answer", label: "Ask Supervisor to fix", value: "Ask Supervisor to fix", destructive: false },
      secondaryAction: { ...LATER_ACTION },
      extraActions: []
    };
  }
  const options = Array.isArray(question.options) ? question.options.filter(Boolean) : [];
  const ciState = prMeta?.ciState ?? row?.pr?.ci?.state ?? null;
  const mergeState = prMeta?.mergeState ?? row?.pr?.mergeState ?? null;
  const hasCompiledChoices = Boolean(question.compiledDecision && Array.isArray(question.compiledDecision.options) && question.compiledDecision.options.length > 0);
  const appOnlyCard = !hasCompiledChoices && (question.answerIn === "agent app" || (question.kind === "agent-card" && question.answerIn !== "here"));

  if (appOnlyCard) {
    const chatLabel = question.openChat?.app
      ? `Open in ${question.openChat.app.charAt(0).toUpperCase() + question.openChat.app.slice(1)}`
      : "Open in app";
    return {
      primaryAction: { op: "open_chat", label: chatLabel, value: options.includes("open thread") ? "open thread" : "opened", destructive: false },
      secondaryAction: { ...LATER_ACTION },
      extraActions: []
    };
  }

  if (question.kind === "completed") {
    const isPaseo = Boolean(parsePaseoThreadKey(question.threadKey ?? row?.key));
    if (isPaseo && !prRef) {
      return {
        primaryAction: { op: "archive_session", label: "Archive Chat…", value: "archive_session", destructive: true },
        secondaryAction: { ...DISMISS_ACTION },
        extraActions: [{ op: "open_chat", label: "View Chat", value: "open thread", destructive: false }]
      };
    }
    const extraActions = isPaseo
      ? [{ op: "archive_session", label: "Archive Chat…", value: "archive_session", destructive: true }]
      : [];
    return {
      primaryAction: { op: "open_chat", label: "View Chat", value: "open thread", destructive: false },
      secondaryAction: { ...DISMISS_ACTION },
      extraActions
    };
  }

  if (question.kind === "session-error") {
    const threadKey = question.threadKey ?? row?.key ?? null;
    const keyStr = String(threadKey ?? "");
    const isPaseo = Boolean(parsePaseoThreadKey(threadKey));
    const isSwitchable = isPaseo || keyStr.startsWith("coding:");
    const extraActions = [];
    if (isSwitchable) {
      extraActions.push({ op: "answer", label: "Retry", value: "Retry", destructive: false });
      extraActions.push({ op: "open_chat", label: "View Chat", value: "open thread", destructive: false });
      if (isPaseo) {
        extraActions.push({ op: "archive_session", label: "Archive Chat…", value: "archive_session", destructive: true });
      }
      extraActions.push({ ...DISMISS_ACTION });
      return {
        primaryAction: { op: "answer", label: "Switch model", value: "Switch model", destructive: false },
        secondaryAction: { op: "answer", label: "Try another provider", value: "Try another provider", destructive: false },
        extraActions
      };
    }
    if (threadKey) {
      extraActions.push({ op: "open_chat", label: "View Chat", value: "open thread", destructive: false });
    }
    return {
      primaryAction: threadKey
        ? { op: "answer", label: "Retry", value: "Retry", destructive: false }
        : { op: "open_chat", label: "View Chat", value: "open thread", destructive: false },
      secondaryAction: { ...DISMISS_ACTION },
      extraActions
    };
  }

  if (isMergeReadyQuestion(question, row, prRef, prMeta)) {
    if (ciState === "FAILURE" || ciState === "ERROR" || mergeState === "DIRTY") {
      return {
        primaryAction: { op: "fix_ci", label: mergeState === "DIRTY" ? "Have agent rebase" : "Have agent fix CI", value: "fix_ci", destructive: false },
        secondaryAction: { ...LATER_ACTION },
        extraActions: []
      };
    }
    if (ciState === "PENDING" || ciState === "IN_PROGRESS") {
      return {
        primaryAction: { op: "merge", label: "Watch CI", value: prRef, destructive: false },
        secondaryAction: { ...LATER_ACTION },
        extraActions: []
      };
    }
    const extraActions = [];
    if (question.threadKey || row?.key) {
      extraActions.push({ op: "merge_and_deploy", label: "Merge & Deploy", value: prRef, destructive: false });
    }
    return {
      primaryAction: { op: "merge", label: "Merge PR", value: prRef, destructive: false },
      secondaryAction: { ...LATER_ACTION },
      extraActions
    };
  }

  const realOptions = options.filter((opt) => !["dismiss", "open thread"].includes(String(opt).toLowerCase()));
  const first = realOptions[0] ?? null;
  const second = realOptions[1] ?? null;
  const hasOpenThread = options.some((opt) => String(opt).toLowerCase() === "open thread");
  const makeAnswerAction = (opt, destructiveRe, idx = -1) => {
    let label = humanOptionLabel(opt);
    if (question.kind === "agent-card" && Array.isArray(question.meta?.labels) && question.meta.labels.length > 0) {
      const optStr = String(opt ?? "").trim();
      const numPrefix = /^(\d+[.)]\s+)/.exec(optStr)?.[1] ?? "";
      const optCore = optStr.slice(numPrefix.length).replace(/…$/, "").trim().toLowerCase();
      const matchedFull = (idx >= 0 && idx < question.meta.labels.length && String(question.meta.labels[idx] ?? "").trim().toLowerCase().startsWith(optCore.slice(0, 12)))
        ? String(question.meta.labels[idx]).trim()
        : question.meta.labels.map((l) => String(l ?? "").trim()).find((l) => optCore.length >= 6 && l.toLowerCase().startsWith(optCore));
      if (matchedFull) {
        const parenIdx = matchedFull.indexOf(" (");
        const concise = (parenIdx >= 10 && matchedFull.endsWith(")"))
          ? matchedFull.slice(0, parenIdx).trim()
          : matchedFull;
        label = numPrefix && !/^\d+[.)]\s/.test(concise) ? `${numPrefix}${concise}` : concise;
      }
    }
    const requiresInput = isInputSeekingActionLabel(opt) || isInputSeekingActionLabel(label);
    return {
      op: "answer",
      label,
      value: opt,
      destructive: destructiveRe.test(opt),
      ...(requiresInput ? {
        requiresInput: true,
        inputPrompt: buildInputPromptForAction(label, {
          headline: ownerActionHeadline(question),
          decisionFact: ownerDecisionFact(question),
          askContext: question?.askContext ?? question?.body ?? null
        }),
        inputPlaceholder: buildInputPlaceholderForAction(label)
      } : {})
    };
  };
  const primaryAction = first
    ? makeAnswerAction(first, /^(?:delete|destroy|wipe|close pr|stop)$/i, 0)
    : hasOpenThread
      ? { op: "open_chat", label: "Open chat", value: "open thread", destructive: false }
      : { ...DISMISS_ACTION };

  const secondaryAction = second && !["later", "dismiss"].includes(second.toLowerCase())
    ? makeAnswerAction(second, /^(?:delete|destroy|wipe)$/i, 1)
    : { ...LATER_ACTION };

  const isModelRecoveryCard = ["limit", "infra", "stuck", "deliver"].includes(question.kind)
    && realOptions.some((opt) => /^(?:Switch model|Try another provider|Switch model & retry)$/i.test(String(opt)));
  const extraActions = realOptions
    .slice(2, isModelRecoveryCard ? 6 : 4)
    .map((opt, sliceIdx) => ({ opt, idx: sliceIdx + 2 }))
    .filter(({ opt }) => !["later", "dismiss"].includes(opt.toLowerCase()))
    .map(({ opt, idx }) => makeAnswerAction(opt, /^(?:delete|destroy|wipe|stop)$/i, idx));
  const mentionsFixCi = [primaryAction, secondaryAction, ...extraActions]
    .some((a) => a && (a.op === "fix_ci" || /\bfix\s*ci\b/i.test(String(a.label ?? ""))));
  if ((ciState === "FAILURE" || ciState === "ERROR") && prRef && (question.threadKey || row?.key) && !mentionsFixCi && question.kind !== "prompt") {
    extraActions.unshift({ op: "fix_ci", label: "Have agent fix CI", value: "fix_ci", destructive: false });
  }
  if (isModelRecoveryCard) {
    const threadKey = question.threadKey ?? row?.key ?? null;
    if (threadKey && !extraActions.some((a) => a.op === "open_chat")) {
      extraActions.push({ op: "open_chat", label: "View Chat", value: "open thread", destructive: false });
    }
    if (!extraActions.some((a) => a.op === "dismiss")) {
      extraActions.push({ ...DISMISS_ACTION });
    }
  } else if (second && !["later", "dismiss"].includes(second.toLowerCase())) {
    extraActions.push({ ...LATER_ACTION });
  }

  return { primaryAction, secondaryAction, extraActions };
}

function activeReviewBrief(question) {
  const rb = question?.reviewBrief;
  if (!rb || typeof rb !== "object") return null;
  if (!(question?.reviewedAt || rb.deterministic === true)) return null;
  const cleanField = (val) => (typeof val === "string" ? stripStrayMarkdown(val) : val);
  const rec = typeof rb.recommendation === "string" && /inspect the error details or retry in paseo\.?/i.test(rb.recommendation)
    ? "Retry the session or inspect the error details in chat."
    : cleanField(rb.recommendation);
  return {
    ...rb,
    ...(typeof rb.context === "string" ? { context: cleanField(rb.context) } : {}),
    ...(typeof rb.whatChanged === "string" ? { whatChanged: cleanField(rb.whatChanged) } : {}),
    ...(typeof rb.decision === "string" ? { decision: cleanField(rb.decision) } : {}),
    ...(typeof rec === "string" ? { recommendation: rec } : {})
  };
}

const TRIVIAL_CONTINUATION_USER_MSG_RE = /^(?:\[openagi supervisor\]|continue\b|resume(?:\s+working)?\.?$|yes\.?$|no\.?$|ok(?:ay)?\.?$|go ahead\.?$|proceed\.?$|status\??$|what(?:'s| is) the status\??$|done\.?$|got it\.?$|allow\.?$)/i;

function extractSubstantiveGoalMessage(messages = []) {
  const userMsgs = messages
    .filter((m) => m && m.role === "user" && typeof m.text === "string" && m.text.trim() && !isDecisionBoilerplate(m.text))
    .map((m) => cleanBriefProse(m.text))
    .filter((txt) => txt && !/^The previous turn stopped because of a temporary provider/i.test(txt) && !TRIVIAL_CONTINUATION_USER_MSG_RE.test(txt.trim()));
  if (!userMsgs.length) return null;
  // Prefer the earliest substantive goal prompt in the window over short follow-ups.
  const substantial = userMsgs.find((txt) => txt.length >= 28) ?? userMsgs[0];
  return substantial || null;
}

function extractPermissionDetail(question, thread = null) {
  const perm = thread?.meta?.pendingPermission;
  const cmd = perm?.input?.command ?? perm?.command ?? question?.meta?.paseoPermissionCommand ?? question?.meta?.command ?? null;
  const toolName = perm?.toolName ?? perm?.name ?? question?.meta?.paseoPermissionTool ?? null;
  const rawDescription = perm?.description ?? question?.meta?.paseoPermissionDescription ?? null;
  const description = typeof rawDescription === "string" && rawDescription.trim()
    ? clampText(redactSecrets(rawDescription.trim().replace(/\s+/g, " ")), 260)
    : null;
  const rawCwd = perm?.cwd ?? perm?.input?.cwd ?? question?.meta?.paseoPermissionCwd ?? null;
  const cwd = typeof rawCwd === "string" && rawCwd.trim()
    ? clampText(redactSecrets(rawCwd.trim()), 160)
    : null;
  const currentModeId = thread?.meta?.paseoModeId ?? question?.meta?.paseoCurrentModeId ?? null;
  const fullAccessModeId = question?.meta?.paseoFullAccessModeId ?? null;
  const extra = {
    ...(description ? { description } : {}),
    ...(cwd ? { cwd } : {}),
    ...(currentModeId ? { currentModeId: String(currentModeId) } : {}),
    ...(fullAccessModeId ? { fullAccessModeId: String(fullAccessModeId) } : {})
  };
  if (typeof cmd === "string" && cmd.trim()) {
    return {
      toolName: toolName ? String(toolName) : "Bash",
      command: clampText(redactSecrets(cmd.trim().replace(/\s+/g, " ")), 220),
      ...extra
    };
  }
  const rawSource = String(question?.card || question?.body || "");
  const backtickCmd = /`([^`\n]{4,220})`/.exec(rawSource)?.[1] ?? null;
  if (backtickCmd) {
    return {
      toolName: toolName ? String(toolName) : null,
      command: clampText(redactSecrets(backtickCmd.trim()), 220),
      ...extra
    };
  }
  return (toolName || description) ? { toolName: toolName ? String(toolName) : null, command: null, ...extra } : null;
}

function buildCurrentStateSummary(question, row, { kind, prMeta = null, thread = null } = {}) {
  const ci = prMeta?.ciState ?? row?.pr?.ci?.state ?? null;
  const mergeState = prMeta?.mergeState ?? row?.pr?.mergeState ?? null;
  const prLabel = prMeta?.ref ? (prMeta.ref.includes("#") ? `PR #${prMeta.ref.split("#").pop()}` : prMeta.ref) : null;
  const diffStat = formatDiffSummary(prMeta);

  if (kind === "merge_ready") {
    if (ci === "PENDING" || ci === "IN_PROGRESS") {
      return `${prLabel ?? "Pull request"} is open${diffStat ? ` (${diffStat})` : ""} · CI checks still running — waiting before merge.`;
    }
    const threads = Number(prMeta?.unresolvedThreads ?? row?.pr?.unresolvedThreads ?? 0);
    return `Code complete · ${prLabel ?? "PR"} open${diffStat ? ` (${diffStat})` : ""} · CI green${threads > 0 ? ` · ${threads} open review thread(s)` : ""} — paused at your merge gate.`;
  }
  if (kind === "ci_failed") {
    if (mergeState === "DIRTY") {
      return `${prLabel ?? "Pull request"} has merge conflicts against base — blocked until rebased and re-verified.`;
    }
    const failing = (prMeta?.failingChecks ?? row?.pr?.ci?.failing ?? []).slice(0, 2).join(", ");
    return `${prLabel ?? "Pull request"} stopped with failing CI${failing ? ` (${failing})` : ""} — needs fix before merge.`;
  }
  if (question.kind === "prompt") {
    const perm = extractPermissionDetail(question, thread);
    const toolLabel = perm?.toolName || (/bash/i.test(String(question.title ?? "")) ? "shell command" : "tool");
    return `Paused mid-task waiting for ${toolLabel} approval${prLabel ? ` (${prLabel})` : ""} — has not executed this step yet.`;
  }
  if (question.kind === "session-error") {
    return `Stopped on a runtime/tool error${prLabel ? ` (${prLabel})` : ""} — waiting on recovery or your direction.`;
  }
  if (kind === "blocker" || ["stuck", "limit", "open", "deliver"].includes(String(question.kind ?? ""))) {
    if (prLabel && prMeta?.title) {
      const draftTag = prMeta.isDraft ? "Draft " : "";
      const ciTag = ci === "FAILURE" || ci === "ERROR" ? " · CI failing" : (ci === "SUCCESS" ? " · CI green" : "");
      return `${draftTag}${prLabel} ("${clampText(cleanBriefProse(prMeta.title), 90)}")${ciTag} — blocked pending your decision.`;
    }
    return `Blocked at an external/environment gate${prLabel ? ` (${prLabel})` : ""} — cannot advance without your unblock.`;
  }
  if (prLabel && prMeta?.title) {
    const draftTag = prMeta.isDraft ? "Draft " : "";
    const failing = (prMeta?.failingChecks ?? row?.pr?.ci?.failing ?? []).slice(0, 2).join(", ");
    const ciTag = ci === "FAILURE" || ci === "ERROR"
      ? ` · CI failing${failing ? ` (${failing})` : ""}`
      : (ci === "PENDING" || ci === "IN_PROGRESS" ? " · CI running" : (ci === "SUCCESS" ? " · CI green" : ""));
    return `${draftTag}${prLabel}: ${clampText(cleanBriefProse(prMeta.title), 110)}${ciTag}.`;
  }
  return `Paused at a decision checkpoint${prLabel ? ` (${prLabel})` : ""} — waiting for your call before continuing.`;
}

function clampSentenceText(raw, max) {
  const cleaned = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned || !max || cleaned.length <= max) return cleaned;
  const slice = cleaned.slice(0, max - 1);
  const minSentencePos = Math.floor(max * 0.4);
  let bestEnd = -1;
  const endRe = /[.!?](?=\s|$)/g;
  let m;
  while ((m = endRe.exec(slice)) !== null) {
    if (m.index + 1 >= minSentencePos) bestEnd = m.index + 1;
  }
  if (bestEnd > 0) return slice.slice(0, bestEnd).trim();
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(max * 0.5) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:\-–—\s]+$/, "")}…`;
}

function buildRecommendation(question, row, prRef, prefs, prMeta = null, thread = null) {
  const ci = prMeta?.ciState ?? row?.pr?.ci?.state ?? null;
  const mergeDirty = prMeta?.mergeState === "DIRTY" || row?.pr?.mergeState === "DIRTY";
  const mergeReadyAsk = isMergeReadyQuestion(question, row, prRef, prMeta);
  const prShort = prRef && String(prRef).includes("#") ? `PR #${String(prRef).split("#").pop()}` : (prRef || "this PR");
  if (mergeReadyAsk) {
    if (ci === "FAILURE" || ci === "ERROR") {
      const failing = (prMeta?.failingChecks ?? row?.pr?.ci?.failing ?? []).slice(0, 2).join(", ");
      return `Recommend: Do not merge yet — CI failed${failing ? ` (${failing})` : ""}; send back to the coding session first.`;
    }
    if (mergeDirty) {
      return `Recommend: Do not merge yet — have the session rebase ${prShort} onto base and re-verify.`;
    }
    if (ci === "PENDING" || ci === "IN_PROGRESS") {
      return `Recommend: Hold merge while CI finishes — tap Watch CI to get notified once checks turn green.`;
    }
  }
  const rb = activeReviewBrief(question);
  if (rb?.recommendation) {
    const cleanRec = clampSentenceText(redactSecrets(rb.recommendation), 420);
    if (cleanRec && !/^reply right below\b/i.test(cleanRec) && !/^tap view chat\b/i.test(cleanRec)) {
      return cleanRec;
    }
  }
  if (mergeReadyAsk) {
    const threads = Number(prMeta?.unresolvedThreads ?? row?.pr?.unresolvedThreads ?? 0);
    const gatePass = Array.isArray(prMeta?.gates) && prMeta.gates.length > 0 && prMeta.gates.every((g) => g.state === "SUCCESS")
      ? ` (${prMeta.gates.map((g) => g.label).join(", ")} green)`
      : "";
    if (threads > 0) {
      return `Recommend: Inspect the ${threads} open review thread(s) on ${prShort} before merging; CI is green${gatePass}.`;
    }
    return `Recommend: Merge ${prShort} after a quick diff check — CI is green${gatePass} with 0 open review threads.`;
  }

  if (question.kind === "session-error") {
    return "Session hit an unrecovered error — reply with recovery instructions, switch provider, or Dismiss.";
  }
  if (question.kind === "prompt") {
    const perm = extractPermissionDetail(question, thread);
    const cmd = perm?.command ?? "";
    if (cmd && /\b(?:kubectl\b[^;\n]*\bexec\b|gh\s+workflow\s+run\b|merge|push\s+--force|reset\s+--hard|deploy|prod(?:uction)?)/i.test(cmd)) {
      return `Recommend: Review carefully before allowing — this command touches production, CI dispatch, or destructive state. Check what it does below before tapping Allow.`;
    }
    const hasFullAccessOpt = Array.isArray(question?.options) && question.options.some((o) => /^allow\s*&\s*full\s+access$/i.test(String(o ?? "").trim()));
    if (hasFullAccessOpt) {
      return `Recommend: Tap "Allow & Full Access" if this routine workspace step fits the task (approves now and stops future CodexBash nags on this agent), or "Allow" for one-time approval.`;
    }
    if (cmd) {
      return `Recommend: Allow if this step matches the goal above, or Deny to steer another way.`;
    }
    return "Recommend: Allow if this local step matches the workspace goal above, or Deny with instructions.";
  }
  const bodyText = String(question?.card || question?.body || "");
  const labelSources = [
    ...(Array.isArray(question?.meta?.labels) ? question.meta.labels.map((l) => String(l ?? "")) : []),
    ...(Array.isArray(question?.meta?.items?.[0]?.options) ? question.meta.items[0].options.map((o) => String(typeof o === "string" ? o : (o?.label ?? ""))) : [])
  ];
  const recSources = [...labelSources, ...bodyText.split(/\n+/)];
  for (const line of recSources) {
    const match = /^\s*(?:[-*•]|\d+[.)])?\s*\*{0,2}([^*(\n]{3,110}?)\s*\(recommended(?:[;:,]\s*([^)\n]{1,180}))?\)\*{0,2}/i.exec(line);
    if (match?.[1]?.trim()) {
      const optName = match[1].trim().replace(/[.:\s]+$/, "");
      const optWhy = match[2]?.trim().replace(/[.:\s]+$/, "");
      return `Recommend: ${clampSentenceText(redactSecrets(optWhy ? `${optName} — ${optWhy}` : optName), 300)}.`;
    }
  }
  const realOptions = (Array.isArray(question?.options) ? question.options : [])
    .map((o) => String(o ?? "").trim())
    .filter((o) => o && !["dismiss", "later", "open thread", "opened", "wait", "skip", "got it"].includes(o.toLowerCase()));
  const failingChecks = (prMeta?.failingChecks ?? row?.pr?.ci?.failing ?? []).filter(Boolean).slice(0, 2);
  const concreteBlockerSnippet = (() => {
    const rawErr = thread?.error?.text ? cleanBriefProse(thread.error.text) : "";
    if (rawErr) return clampText(redactSecrets(rawErr), 120);
    const rawReason = typeof row?.reason === "string"
      ? row.reason.replace(/^(?:agent asks:|stuck:|blocked on|stopped on|agent blocked:)\s*/i, "").trim()
      : "";
    if (rawReason && !/^(?:needs? owner decision|waiting on you|decision needed|approval|decision|question card|structured question|permission prompt|permission card|owner decision|agent asked|needs? your call)$/i.test(rawReason)) {
      return clampText(redactSecrets(rawReason), 120);
    }
    const sourceText = cleanBriefProse(String(question?.body || question?.askContext || ""));
    if (sourceText) {
      const sentences = sourceText.split(/\n+|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
      const blockerLine = sentences.find((s) => /\b(?:blocked|failed|failing|error|snag|missing|expired|required|requires|cannot|can't|waiting|denied|conflict|timeout|unverified)\b/i.test(s) && !/\?\s*$/.test(s));
      if (blockerLine) return clampText(redactSecrets(blockerLine.replace(/^Blocked on:\s*/i, "")), 120);
    }
    return null;
  })();

  if (ci === "FAILURE" || ci === "ERROR") {
    const checkList = failingChecks.length ? ` (${failingChecks.join(", ")})` : "";
    return `Recommend: Have the agent fix failing CI${checkList} on ${prShort} before proceeding.`;
  }
  if (mergeDirty && prRef) {
    return `Recommend: Have the agent rebase ${prShort} onto base and re-verify before proceeding.`;
  }
  if (realOptions.length > 0) {
    const primaryLabel = humanOptionLabel(realOptions[0]);
    const altLabel = realOptions[1] ? humanOptionLabel(realOptions[1]) : null;
    if (question?.meta?.ownerGate === "deploy_approval") {
      const targetEnv = question.meta.requiresProdDeploy === "true" ? "production" : "staging";
      const targetRef = prRef ? `${prShort}` : "the merged changes";
      return `Recommend: "${primaryLabel}" once you've verified ${targetRef} for ${targetEnv}${altLabel ? `, or "${altLabel}" to inspect first` : ""}.`;
    }
    if (question?.kind === "stuck" || question?.kind === "deliver") {
      const cleanedBlocker = concreteBlockerSnippet && !/^PR\s+(?:merged|closed)$/i.test(concreteBlockerSnippet.trim())
        ? concreteBlockerSnippet
        : null;
      const why = cleanedBlocker
        ? `to clear "${cleanedBlocker}"`
        : "to resume work after unblocking the session";
      const altClause = !altLabel
        ? ""
        : /\b(?:skip|stop|halt|dismiss|later|cancel)\b/i.test(altLabel)
          ? `, or "${altLabel}" to halt this session`
          : /\bretry\b/i.test(altLabel)
            ? `, or "${altLabel}" to retry on the current session`
            : `, or "${altLabel}" as an alternative`;
      return `Recommend: "${primaryLabel}" ${why}${altClause}.`;
    }
    if (concreteBlockerSnippet) {
      const isHoldAlt = altLabel && /\b(?:hold|wait|later|defer|pause|skip|no|decline|keep|stop|cancel)\b/i.test(altLabel);
      return `Recommend: "${primaryLabel}" to resolve ${concreteBlockerSnippet}${altLabel ? (isHoldAlt ? `, or choose "${altLabel}" to hold` : `, or choose "${altLabel}" instead`) : ""}.`;
    }
  }
  if (concreteBlockerSnippet) {
    return `Recommend: Unblock ${concreteBlockerSnippet} so the session can continue.`;
  }
  if (row?.reason && !/^agent asks:/i.test(row.reason)) {
    return `Recommend: Review blocker (${clampText(redactSecrets(row.reason), 140)}) and provide the unblock step.`;
  }
  const fallbackTopic = cleanBriefProse(String(prMeta?.title || ""));
  if (fallbackTopic) {
    return `Recommend: Review the latest context on "${clampText(redactSecrets(fallbackTopic), 100)}" and confirm the next step.`;
  }
  return null;
}

function extractUserStoryFromPrBody(bodySummary) {
  const raw = String(bodySummary ?? "");
  if (!raw.trim()) return null;
  const match = /(?:^|\n)##+\s*(?:User\s+story|Why|Goal|Problem|Context)\s*\n+([\s\S]*?)(?=\n##+\s|\s*$)/i.exec(raw);
  if (match?.[1]) {
    const cleaned = cleanBriefProse(match[1]);
    if (cleaned) return clampText(cleaned, 280);
  }
  return null;
}

function isProcessOnlyWhatChanged(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return true;
  if (raw.length > 260) return false;
  return /\b(?:verification\s+run|certificate\s+passed|open\s+review\s+threads|independent\s+human\s+review|no\s+later\s+merge)\b/i.test(raw)
    && !/\b(?:adds?|fixes?|updates?|routes?|changes?|replaces?|introduces?|supports?)\b/i.test(raw);
}

function buildDecisionBrief(question, row, { kind, headline = "", sessionTitle = null, prMeta = null, agentSummary = null, recentMessages = [], activeGoal = null, thread = null } = {}) {
  const rb = activeReviewBrief(question);
  const substantiveUserGoal = extractSubstantiveGoalMessage(recentMessages);
  const prUserStory = extractUserStoryFromPrBody(prMeta?.rawBody ?? prMeta?.bodySummary);
  const rawDoneCriteria = activeGoal?.doneCriteria ? cleanBriefProse(activeGoal.doneCriteria) : "";
  const isGenericDoneCriteria = /^(?:Complete all in-scope work and verification until ready for owner review\/sign-off\.?|Direct outcome evidence and owner-visible follow-up verified against the exact request scope\.?)$/i.test(rawDoneCriteria.trim());
  const goalStory = activeGoal?.goal && !isDecisionBoilerplate(activeGoal.goal)
    ? `${clampText(cleanBriefProse(activeGoal.goal), 500)}${rawDoneCriteria && !isGenericDoneCriteria ? ` (Done when: ${clampText(rawDoneCriteria, 180)})` : ""}`
    : null;
  const combinedGoalAndStory = [goalStory, prUserStory].filter(Boolean).join(" — ") || null;
  const cleanRbContext = rb?.context && !TRIVIAL_CONTINUATION_USER_MSG_RE.test(String(rb.context).replace(/^You asked:\s*["']?|["']$/gi, "").trim())
    ? cleanBriefProse(rb.context)
    : null;
  const fallbackContext = combinedGoalAndStory
    || cleanRbContext
    || (substantiveUserGoal ? clampText(substantiveUserGoal, 240) : null)
    || (prMeta?.title ? `${clampText(cleanBriefProse(prMeta.title), 200)}` : null)
    || (sessionTitle ? `${sessionTitle}` : null);

  const currentState = buildCurrentStateSummary(question, row, { kind, prMeta, thread });
  const permDetail = question.kind === "prompt" ? extractPermissionDetail(question, thread) : null;
  const permPrefix = permDetail?.command
    ? `Requested ${permDetail.toolName || "command"}: \`${permDetail.command}\``
    : (permDetail?.toolName ? `Requested tool: ${permDetail.toolName}` : null);

  let fallbackWhatChanged = null;
  if (prMeta?.bodySummary) {
    const cleanPr = clampTextLines(cleanBriefProse(prMeta.bodySummary), 520);
    const cleanAgent = agentSummary ? clampTailLines(cleanBriefProse(agentSummary), 260) : "";
    fallbackWhatChanged = cleanAgent && !cleanPr.includes(cleanAgent.slice(0, 32))
      ? clampTextLines(`${cleanPr}\n\nLatest progress & caveats: ${cleanAgent}`, 780)
      : cleanPr;
  } else if (prMeta?.title) {
    const diffStat = formatDiffSummary(prMeta);
    const header = [prMeta.title, diffStat].filter(Boolean).join(" · ");
    const cleanAgent = agentSummary ? clampTailLines(cleanBriefProse(agentSummary), 420) : "";
    fallbackWhatChanged = [header, cleanAgent].filter(Boolean).join("\n\n");
  } else if (agentSummary) {
    fallbackWhatChanged = clampTailLines(cleanBriefProse(agentSummary), 520);
  } else if (question.askContext && cleanBriefProse(question.askContext)) {
    fallbackWhatChanged = clampTailLines(cleanBriefProse(question.askContext), 520);
  } else if (question.body && !isMechanicalReadyBody(question.body)) {
    fallbackWhatChanged = clampTextLines(cleanBriefProse(question.body), 480);
  }
  if (permPrefix) {
    fallbackWhatChanged = fallbackWhatChanged && !fallbackWhatChanged.includes(permDetail?.command ?? "___")
      ? clampTextLines(`${permPrefix}\n\n${fallbackWhatChanged}`, 780)
      : (fallbackWhatChanged || permPrefix);
  }

  const activeDecisionItem = Array.isArray(question?.meta?.items) && question.meta.items.length > 0
    ? (question.meta.items.find((it) => String(it?.itemId ?? "") === String(question?.meta?.itemId ?? "")) ?? question.meta.items[0])
    : null;
  const fullChoicesBlock = Array.isArray(activeDecisionItem?.options) && activeDecisionItem.options.length > 0
    ? [
        activeDecisionItem.question,
        ...activeDecisionItem.options.map((opt, idx) => (/^\d+[.)]\s/.test(String(opt)) ? String(opt) : `${idx + 1}. ${opt}`))
      ].filter(Boolean).join("\n")
    : null;
  const isStructuredAgentCard = question.kind === "agent-card" && Boolean(fullChoicesBlock);

  if (isStructuredAgentCard && !prMeta?.bodySummary && !agentSummary) {
    const latestReply = Array.isArray(recentMessages)
      ? [...recentMessages].reverse().find((m) => m?.role !== "user" && String(m?.text ?? "").trim())?.text ?? null
      : null;
    if (latestReply) {
      fallbackWhatChanged = clampTailLines(cleanBriefProse(latestReply), 520);
    } else {
      fallbackWhatChanged = null;
    }
  }

  let fallbackDecision = null;
  if (kind === "merge_ready") {
    const reviewNote = prMeta?.mergeState === "BLOCKED" ? " (GitHub notes required reviewer approval)" : "";
    fallbackDecision = (prMeta?.ciState === "PENDING" || prMeta?.ciState === "IN_PROGRESS")
      ? `Checks are still running on ${prMeta?.ref ?? "this PR"}. Tap Watch CI or wait before merging.`
      : `Approve & merge ${prMeta?.ref ?? "this PR"}${reviewNote} now, merge & deploy, or reply with changes.`;
  } else if (kind === "ci_failed") {
    fallbackDecision = prMeta?.mergeState === "DIRTY"
      ? `Have the session rebase ${prMeta?.ref ?? "this PR"} onto base and re-verify, or reply with guidance.`
      : `Have the session fix failing checks on ${prMeta?.ref ?? "this PR"}, or reply with specific instructions.`;
  } else if (kind === "completed") {
    fallbackDecision = "Review the session result.";
  } else if (question.kind === "suggestion" && question.meta?.plan?.nextAction) {
    fallbackDecision = clampTextLines(cleanBriefProse(question.meta.plan.nextAction), 800);
  } else if (fullChoicesBlock) {
    fallbackDecision = clampTextLines(cleanBriefProse(fullChoicesBlock), 1400);
  } else if (question.card) {
    fallbackDecision = clampTextLines(cleanBriefProse(question.card), 900);
  } else if (question.body && !isMechanicalReadyBody(question.body)) {
    fallbackDecision = clampTextLines(cleanBriefProse(question.body), 1100);
  } else {
    fallbackDecision = headline;
  }

  const liveMergeBlocked = kind === "ci_failed"
    || (kind === "merge_ready" && (prMeta?.ciState === "PENDING" || prMeta?.ciState === "IN_PROGRESS"));
  let resolvedWhatChanged = (rb?.whatChanged && !isProcessOnlyWhatChanged(rb.whatChanged))
    ? (prMeta?.bodySummary && !String(rb.whatChanged).includes(prMeta.title ?? "___")
        ? clampTextLines(`${cleanBriefProse(prMeta.bodySummary).slice(0, 420)}\n\nVerified status & caveats: ${rb.whatChanged}`, 840)
        : clampTextLines(rb.whatChanged, 740))
    : (fallbackWhatChanged
        ? (rb?.whatChanged ? clampTextLines(`${fallbackWhatChanged}\n\nReview check: ${rb.whatChanged}`, 840) : fallbackWhatChanged)
        : (rb?.whatChanged ?? null));
  if (permPrefix && resolvedWhatChanged && !resolvedWhatChanged.includes(permDetail?.command ?? "___")) {
    resolvedWhatChanged = clampTextLines(`${permPrefix}\n\n${resolvedWhatChanged}`, 860);
  }

  let resolvedDecision = (!liveMergeBlocked && rb?.decision && !fullChoicesBlock)
    ? clampTextLines(rb.decision, 900)
    : (fallbackDecision || "Needs your decision.");

  const normalizeSameText = (v) => String(v ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  const decisionRepeatsTitle = Boolean(
    resolvedDecision
    && (
      (headline && normalizeSameText(resolvedDecision) === normalizeSameText(headline))
      || (question?.title && normalizeSameText(resolvedDecision) === normalizeSameText(question.title))
    )
  );
  if (decisionRepeatsTitle) {
    const failing = (prMeta?.failingChecks ?? row?.pr?.ci?.failing ?? []).filter(Boolean).slice(0, 2);
    const contextSource = cleanBriefProse(String(question?.askContext || agentSummary || row?.lastAgentText || ""));
    const contextSentences = contextSource
      ? contextSource.split(/\n+|(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s.length >= 12 && normalizeSameText(s) !== normalizeSameText(headline))
      : [];
    const actionableSentence = contextSentences.find((s) => /\?\s*$/.test(s))
      ?? contextSentences.find((s) => /\b(?:blocked|failed|failing|error|snag|missing|requires?|needs?|waiting|approve|confirm|choose|decide|unblock)\b/i.test(s))
      ?? contextSentences[0]
      ?? null;
    const cleanReason = typeof row?.reason === "string"
      ? row.reason.replace(/^(?:agent asks:|stuck:|blocked on|stopped on)\s*/i, "").trim()
      : "";
    const meaningfulReason = cleanReason
      && !/^(?:needs? owner decision|waiting on you|decision needed)$/i.test(cleanReason)
      && normalizeSameText(cleanReason) !== normalizeSameText(headline)
      ? cleanReason
      : null;
    const choiceList = (Array.isArray(question?.options) ? question.options : [])
      .map((o) => String(o ?? "").trim())
      .filter((o) => o && !["dismiss", "later", "open thread", "opened", "skip", "got it"].includes(o.toLowerCase()))
      .slice(0, 3)
      .map(humanOptionLabel);
    if (failing.length > 0 && prMeta?.ref) {
      resolvedDecision = `Failing CI (${failing.join(", ")}) is blocking ${prMeta.ref}; choose whether to have the agent fix checks or reply with instructions.`;
    } else if (actionableSentence) {
      resolvedDecision = clampText(redactSecrets(actionableSentence), 260);
    } else if (meaningfulReason) {
      resolvedDecision = `Blocked on ${clampText(redactSecrets(meaningfulReason), 180)}${choiceList.length ? ` — choose ${choiceList.join(" / ")} or reply with guidance.` : "; confirm how to proceed."}`;
    } else if (choiceList.length > 0) {
      resolvedDecision = `Choose how to proceed: ${choiceList.join(" or ")}.`;
    }
  }

  const finalGoal = combinedGoalAndStory || cleanRbContext || fallbackContext;
  return {
    context: finalGoal ? clampText(redactSecrets(finalGoal), 420) : null,
    currentState: currentState ? clampText(redactSecrets(currentState), 420) : null,
    whatChanged: resolvedWhatChanged ? redactSecrets(resolvedWhatChanged) : null,
    decision: redactSecrets(clampTextLines(resolvedDecision, 1100))
  };
}

function buildSuggestedReplies(question, { kind, canReply = false, recommendation = null } = {}) {
  if (!canReply || kind === "preference") return [];
  const hasConcreteRec = Boolean(
    recommendation
    && !/^Session finished/i.test(recommendation)
    && !/^Recommend:\s*Open details/i.test(recommendation)
  );
  const rb = kind === "ci_failed" ? null : activeReviewBrief(question);
  if (Array.isArray(rb?.suggestedReplies) && rb.suggestedReplies.length > 0) {
    return rb.suggestedReplies
      .slice(0, 4)
      .map((s) => clampText(redactSecrets(s), 110))
      .filter((s) => Boolean(s) && (hasConcreteRec || !/recommendation/i.test(s)));
  }
  if (kind === "merge_ready") {
    return [
      "Rebase on latest main and re-verify",
      "Run a quick staging smoke check first",
      "Hold merge for now — I'll review shortly"
    ];
  }
  if (kind === "ci_failed") {
    return [
      "Fix the failing checks and push an updated commit",
      "Rebase onto latest main and re-run verification"
    ];
  }
  if (question.kind === "prompt") {
    return [
      "Allow",
      "Skip that command and use a read-only / non-destructive path"
    ];
  }
  // When the ask already carries explicit decision options (e.g. "Deploy & QA"
  // / "Hold deploy"), do not tack generic approval/hold boilerplate pills on
  // top of the real option buttons.
  const explicitOptions = (Array.isArray(question.options) ? question.options : [])
    .map((o) => String(o ?? "").trim().toLowerCase())
    .filter((o) => o && !["later", "dismiss", "open thread", "got it", "wait", "skip", "opened", "view chat"].includes(o));
  if (explicitOptions.length > 0) return [];
  return [
    ...(hasConcreteRec ? ["Proceed with the recommended option above"] : []),
    "Approved — finish all remaining in-scope items",
    "Hold off — tell me what's still unverified first"
  ];
}

function isMechanicalReadyBody(text) {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+\s+at\s+[0-9a-f]{7,40}:\s*CI\s+/i.test(String(text ?? "").trim());
}

function formatDiffSummary(prMeta) {
  if (!prMeta) return null;
  const hasCounts = Number.isFinite(prMeta.additions) && Number.isFinite(prMeta.deletions);
  const counts = hasCounts ? `+${prMeta.additions} / -${prMeta.deletions}` : null;
  const files = Number.isFinite(prMeta.changedFiles) && prMeta.changedFiles > 0
    ? `${prMeta.changedFiles} file${prMeta.changedFiles === 1 ? "" : "s"}`
    : null;
  return [counts, files].filter(Boolean).join(" · ") || null;
}

function expandFragmentFromAgent(rawBody, cleanAgent, maxLen = 440) {
  const bodyAnchor = rawBody.slice(0, Math.min(28, rawBody.length));
  if (!bodyAnchor) return null;
  const anchorIdx = cleanAgent.lastIndexOf(bodyAnchor);
  if (anchorIdx === -1) return null;
  const availBefore = anchorIdx;
  const availAfter = Math.max(0, cleanAgent.length - (anchorIdx + rawBody.length));
  const half = Math.max(0, Math.floor((maxLen - rawBody.length) / 2));
  let takeBefore = Math.min(availBefore, half);
  let takeAfter = Math.min(availAfter, half);
  if (takeBefore < half) {
    takeAfter = Math.min(availAfter, Math.max(0, maxLen - rawBody.length - takeBefore));
  } else if (takeAfter < half) {
    takeBefore = Math.min(availBefore, Math.max(0, maxLen - rawBody.length - takeAfter));
  }
  const start = Math.max(0, anchorIdx - takeBefore);
  const end = Math.min(cleanAgent.length, anchorIdx + rawBody.length + takeAfter);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < cleanAgent.length ? "…" : "";
  return `${prefix}${cleanAgent.slice(start, end).trim()}${suffix}`;
}

function buildSummary(question, row, { headline = "", prMeta = null, agentSummary = null } = {}) {
  const parts = [];
  if (prMeta?.title && !String(headline).includes(prMeta.title) && !String(question.title ?? "").includes(prMeta.title)) {
    parts.push(prMeta.title);
  }
  const diffStat = formatDiffSummary(prMeta);
  if (diffStat) parts.push(diffStat);

  const mechanicalBody = isMechanicalReadyBody(question.body);
  const rawBody = stripAttachmentMarkdown(question.body);
  const cleanAgent = agentSummary ? stripAttachmentMarkdown(agentSummary) : "";
  const expandedFragment = (
    rawBody
    && cleanAgent
    && cleanAgent.length > rawBody.length + 40
    && (rawBody.length < 140 || /^(?:\d+[.)]|[a-c][.)]|[-*•])\s/i.test(rawBody))
  )
    ? expandFragmentFromAgent(rawBody, cleanAgent, 430)
    : null;

  const rb = activeReviewBrief(question);
  if (rb?.whatChanged) {
    parts.push(clampText(rb.whatChanged, 380));
  } else if (question.card) {
    parts.push(cleanBriefProse(question.card));
  } else if (prMeta?.bodySummary) {
    parts.push(clampText(cleanBriefProse(prMeta.bodySummary), 360));
  } else if (expandedFragment) {
    parts.push(expandedFragment);
  } else if (rawBody && !mechanicalBody) {
    parts.push(rawBody);
  } else if (cleanAgent) {
    parts.push(clampText(cleanBriefProse(cleanAgent), 340));
  } else if (rawBody) {
    parts.push(rawBody);
  } else if (question.askContext) {
    parts.push(cleanBriefProse(question.askContext));
  } else if (row?.lastAgentText) {
    parts.push(cleanBriefProse(row.lastAgentText));
  }
  const joined = parts.filter(Boolean).join(" — ");
  const signInHint = buildSignInActionHint(question, row, joined);
  const withHint = signInHint && !joined.toLowerCase().includes(signInHint.marker.toLowerCase())
    ? `${joined}${joined ? " — " : ""}${signInHint.text}`
    : joined;
  if (expandedFragment && parts.length === 1 && !signInHint) {
    return clampTextLines(redactSecrets(withHint), 460);
  }
  return clampText(redactSecrets(withHint || row?.reason || "Waiting for your decision."), 460);
}

const SIGN_IN_ASK_RE = /\b(?:sign[- ]?in|log[- ]?in|sso|credentials?|2fa|re-?auth(?:enticat\w*)?|captcha|recaptcha|cloudflare|passkey|human\s+verification|paseo\s+browser|browser\s+tabs?|signed-in\s+session|verify[^.\n]{0,40}dashboard)\b/i;

export function extractSignInMeta(question, row) {
  const blob = [question?.title, question?.body, question?.askContext, row?.lastAgentFull, row?.lastAgentText]
    .filter((v) => typeof v === "string" && v.trim())
    .join("\n");
  if (!blob || (!SIGN_IN_ASK_RE.test(blob) && !/\b(?:youtube\s+studio|studio\s+access|app\s+store\s+connect)\b/i.test(blob))) return null;
  // Never treat a GitHub PR/issue/commit/actions link as a sign-in portal URL.
  const allUrls = [...blob.matchAll(/https:\/\/[^\s)>\]"'`]+/gi)]
    .map((m) => m[0].replace(/[.,;!?]+$/, ""))
    .filter((u) => !/github\.com\/[^/]+\/[^/]+\/(?:pull|issues|commit|actions)\//i.test(u));
  const ssoCodeMatch = /\b([A-Z]{4}-[A-Z]{4})\b/.exec(blob);
  const emailMatch = /\b([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})\b/i.exec(blob);
  const isGoogle = /\b(?:google|gmail)\b[^.\n]{0,60}\b(?:sign[- ]?in|log[- ]?in|passkey|reconnect|oauth)\b|\bpasskey\b[^.\n]{0,40}\b(?:google|gmail)\b/i.test(blob);
  const isPlayConsole = /\bplay\s+console|google\s+play|closed[- ]test\s+(?:submission|upload)\b/i.test(blob);
  const isAwsSso = /\baws\s+sso|buildbetterprodoperator|awsapps\.com\b/i.test(blob);
  const isYouTubeStudio = /\byoutube\s+studio|studio\.youtube\.com|studio\s+access|@buildbetterai\b/i.test(blob);
  const isAppStoreConnect = /\bapp\s+store\s+connect|appstoreconnect\.apple\.com\b/i.test(blob);
  const isSlackApps = /\bslack\b[^.\n]{0,60}\b(?:marketplace|app|submission|recaptcha|captcha|dashboard|api\.slack\.com)\b|\bapi\.slack\.com\b/i.test(blob);
  const isOpenAI = /\bopenai\b[^.\n]{0,60}\b(?:auth|cloudflare|verification|dashboard|platform\.openai\.com)\b|\bplatform\.openai\.com\b/i.test(blob);
  const isAnthropic = /\banthropic\b[^.\n]{0,60}\b(?:auth|cloudflare|verification|dashboard|console\.anthropic\.com)\b|\bconsole\.anthropic\.com\b/i.test(blob);
  const isGoodreads = /\bgoodreads\b/i.test(blob);
  const isZoomMarketplace = /\bzoom\b[^.\n]{0,60}\b(?:marketplace|declaration|review|app)\b|\bmarketplace\.zoom\.us\b/i.test(blob);
  const defaultUrl = isPlayConsole
    ? "https://play.google.com/console"
    : (isGoogle ? "https://accounts.google.com"
      : (isYouTubeStudio ? "https://studio.youtube.com"
        : (isAppStoreConnect ? "https://appstoreconnect.apple.com"
          : (isSlackApps ? "https://api.slack.com/apps"
            : (isOpenAI ? "https://platform.openai.com"
              : (isAnthropic ? "https://console.anthropic.com"
                : (isGoodreads ? "https://www.goodreads.com/ap/signin"
                  : (isZoomMarketplace ? "https://marketplace.zoom.us" : null))))))));
  const url = allUrls[0] ?? defaultUrl;
  const ssoCode = ssoCodeMatch ? ssoCodeMatch[1] : null;
  const email = emailMatch ? emailMatch[1] : null;
  const host = (typeof row?.host === "string" && row.host.trim() ? row.host.trim() : null)
    ?? (/\bpaseo\s+(?:browser|tab)\b/i.test(blob) ? "Paseo browser"
      : (/\bchrome\b/i.test(blob) ? "Chrome on your Mac"
        : (/\bsafari\b/i.test(blob) ? "Safari on your Mac" : null)));
  if (!url && !ssoCode && !email && !host && !isGoogle && !isPlayConsole && !isAwsSso && !isYouTubeStudio && !isAppStoreConnect && !isSlackApps && !isOpenAI && !isAnthropic && !isGoodreads && !isZoomMarketplace) return null;
  const requiresBrowserTakeover = /\b(?:sign[- ]?in|log[- ]?in|captcha|recaptcha|cloudflare|passkey|human\s+verification|2fa|re-?auth|paseo\s+browser|browser\s+tabs?|signed-in\s+session|verify[^.\n]{0,40}dashboard)\b/i.test(blob);
  const site = isPlayConsole ? "play-console"
    : (isGoogle ? (/\bgmail\b/i.test(blob) ? "google-gmail" : "google")
      : (isAwsSso ? "aws-sso"
        : (isYouTubeStudio ? "youtube-studio"
          : (isAppStoreConnect ? "app-store-connect"
            : (isSlackApps ? "slack-apps"
              : (isOpenAI ? "openai"
                : (isAnthropic ? "anthropic"
                  : (isGoodreads ? "goodreads"
                    : (isZoomMarketplace ? "zoom-marketplace"
                      : (url ? (() => { try { return new URL(url).hostname.toLowerCase(); } catch { return null; } })() : null))))))))));
  const label = isPlayConsole
    ? "Open Google Play Console"
    : (isGoogle
      ? (/\bpasskey\b/i.test(blob) ? "Complete Google sign-in" : "Open Google sign-in")
      : (isAwsSso
        ? `Open AWS SSO${ssoCode ? ` (${ssoCode})` : ""}`
        : (isYouTubeStudio ? "Open YouTube Studio"
          : (isAppStoreConnect ? "Open App Store Connect"
            : (isSlackApps ? "Open Slack Apps"
              : (isOpenAI ? "Open OpenAI Console"
                : (isAnthropic ? "Open Anthropic Console"
                  : (isGoodreads ? "Open Goodreads Sign-in"
                    : (isZoomMarketplace ? "Open Zoom Marketplace" : "Open sign-in page")))))))));
  const dedupeKey = site ? `${site}:${String(email ?? "").toLowerCase()}` : null;
  return { url, ssoCode, email, host, site, dedupeKey, isPlayConsole, isAwsSso, isYouTubeStudio, isAppStoreConnect, requiresBrowserTakeover, label };
}

function buildSignInActionHint(question, row) {
  const meta = extractSignInMeta(question, row);
  if (!meta) return null;
  const bits = [];
  if (meta.isPlayConsole) bits.push("Open Play Console");
  else if (meta.isAwsSso) bits.push("Run aws sso login on buildbot3");
  if (meta.email) bits.push(`as ${meta.email}`);
  if (meta.host && !meta.isAwsSso) bits.push(`in ${meta.host}`);
  if (meta.ssoCode) bits.push(`(code ${meta.ssoCode})`);
  if (meta.url) bits.push(`(${meta.url})`);
  if (!bits.length) return null;
  return { marker: meta.ssoCode || meta.url || meta.email || "Play Console", text: bits.join(" ") };
}

function buildTimeline(question, row, actions = [], prMeta = null) {
  const raw = [];
  const threadKey = question.threadKey ?? null;
  const relevant = threadKey
    ? actions.filter((a) => a && a.threadKey === threadKey && ["sent", "done", "proposed", "blocked"].includes(a.status)).slice(0, 4).reverse()
    : [];
  for (const act of relevant) {
    raw.push({
      at: act.at ?? null,
      label: act.playbook ? `Playbook: ${act.playbook}` : (act.kind ?? "Update"),
      detail: clampText(redactSecrets(act.reason || act.detail || act.message || act.status), 160)
    });
  }
  const ciState = prMeta?.ciState ?? row?.pr?.ci?.state ?? null;
  if (ciState) {
    const ref = prMeta?.ref ?? row?.pr?.ref ?? question.prRef ?? null;
    const head = prMeta?.head ?? row?.pr?.head ?? null;
    raw.push({
      at: question.updatedAt ?? question.createdAt ?? null,
      label: `GitHub CI: ${ciState}`,
      detail: ref ? `${ref}${head ? ` @ ${head}` : ""}` : "Pull request checks"
    });
  }
  raw.push({
    at: question.askedAt ?? question.createdAt ?? null,
    label: question.kind === "ready" ? "Ready for review" : "Needs your call",
    detail: clampText(redactSecrets(question.title), 160)
  });
  if (question.reviewedAt && question.reviewReason) {
    raw.push({
      at: question.reviewedAt,
      label: "Scrutinizer verified",
      detail: clampText(redactSecrets(question.reviewReason), 160)
    });
  }
  const timeline = [];
  const seenEntries = new Set();
  for (const item of raw) {
    const sig = `${item.label}\0${item.detail ?? ""}`;
    if (seenEntries.has(sig)) continue;
    seenEntries.add(sig);
    timeline.push(item);
  }
  return timeline;
}

function resolveOpenChat(question, row, primaryKey, sessionTitle) {
  const existing = question.openChat ?? row?.openChat ?? null;
  const parsedPaseo = parsePaseoThreadKey(primaryKey);
  if (existing) {
    const cleanLabel = typeof existing.label === "string" && /<(?:system_instruction|system-reminder)/i.test(existing.label)
      ? `${sessionTitle || "Paseo chat"}${parsedPaseo ? " (Paseo)" : ""}`
      : existing.label;
    if (parsedPaseo && (!existing.serverId || !existing.agentId)) {
      return { ...existing, label: cleanLabel, app: existing.app ?? "paseo", serverId: existing.serverId ?? parsedPaseo.serverId, agentId: existing.agentId ?? parsedPaseo.agentId };
    }
    return cleanLabel !== existing.label ? { ...existing, label: cleanLabel } : existing;
  }
  if (parsedPaseo) {
    return {
      app: "paseo",
      url: null,
      label: `${sessionTitle || "Paseo chat"} (Paseo)`,
      serverId: parsedPaseo.serverId,
      agentId: parsedPaseo.agentId,
      note: "Open this existing chat on its Paseo host."
    };
  }
  return null;
}

function buildResources(question, row, prRef, { openChat = null, sessionTitle = null, prUrlOverride = null } = {}) {
  const resources = [];
  const threadKey = question.threadKey ?? question.threadKeys?.[0] ?? null;
  const parsedPaseo = parsePaseoThreadKey(threadKey);
  const serverId = openChat?.serverId ?? parsedPaseo?.serverId ?? null;
  const agentId = openChat?.agentId ?? parsedPaseo?.agentId ?? null;
  const cleanChatLabel = question.chatLabel ? cleanSessionTitle(question.chatLabel) : null;
  if (threadKey) {
    resources.push({
      kind: "conversation",
      label: cleanChatLabel || sessionTitle || cleanWorkspaceName(row?.workspace) || "Agent conversation",
      url: null,
      threadKey,
      ...(serverId && agentId ? { serverId, agentId } : {})
    });
  }
  const parsedPr = parsePrRef(prRef);
  const prUrl = prUrlOverride ?? row?.pr?.url ?? (parsedPr ? `https://github.com/${parsedPr.repo}/pull/${parsedPr.number}` : null);
  if (prUrl || prRef) {
    resources.push({
      kind: "pr",
      label: parsedPr ? `Pull Request #${parsedPr.number} (${parsedPr.repo})` : String(prRef),
      url: prUrl,
      threadKey: null
    });
  }
  if (openChat?.url) {
    resources.push({
      kind: "app",
      label: openChat.label ? `Open ${openChat.label}` : `Open in ${openChat.app ?? "app"}`,
      url: openChat.url,
      threadKey,
      ...(serverId && agentId ? { serverId, agentId } : {})
    });
  }
  const signIn = extractSignInMeta(question, row);
  if (signIn?.url && !resources.some((r) => r.url === signIn.url)) {
    resources.push({
      kind: "link",
      label: signIn.label || (signIn.isPlayConsole
        ? "Open Google Play Console"
        : (signIn.isAwsSso ? `Open AWS SSO${signIn.ssoCode ? ` (${signIn.ssoCode})` : ""}` : "Open sign-in page")),
      url: signIn.url,
      threadKey: null
    });
  }
  return resources;
}

// Folds the decision context into the brief fields every client already
// renders (Goal / state / what changed / decision), without dropping what the
// brief already said, and exposes the structured parts beside them.
const BOILERPLATE_CURRENT_STATE_RE = /^(?:Paused at a decision checkpoint|Blocked at an external\/environment gate|Stopped on a runtime\/tool error)/i;

function enrichBriefWithDecisionContext(brief, ctx) {
  if (!brief || !ctx) return brief;
  if (isDecisionBoilerplate(brief.context)) brief.context = null;
  if (!brief.context && ctx.goal) brief.context = clampText(ctx.goal, 420);
  // "Where it stands" is factual status; never let generic boilerplate
  // ("Paused at a decision checkpoint...") stand when we have real status.
  const fullDetails = [brief.whatChanged, ctx.details].filter(Boolean).join("\n\n");
  if (ctx.status) {
    if (!brief.currentState || BOILERPLATE_CURRENT_STATE_RE.test(String(brief.currentState).trim())) {
      brief.currentState = clampText(ctx.status, 480);
    }
    brief.whatChanged = ctx.status;
  }
  brief.details = fullDetails ? clampTextLines(fullDetails, 2400) : null;
  // The recovered decision replaces a generic one ("Proceed?"): clients and
  // the Fleet tool read brief.decision, not the context.
  const briefFirstLine = String(brief.decision ?? "").split(/\n/)[0].trim();
  if (ctx.decision && (ctx.agentSupplied || !briefFirstLine || isGenericAsk(briefFirstLine))) {
    brief.decision = ctx.decision;
  }
  const withConsequence = ctx.options.filter((o) => o.consequence);
  if (withConsequence.length && !/\bOptions:/.test(String(brief.decision ?? ""))) {
    brief.decision = clampTextLines(`${brief.decision ?? ctx.decision ?? ""}\n\nOptions:\n${ctx.options.map((o) => `- ${o.label}${o.consequence ? ` — ${o.consequence}` : ""}`).join("\n")}`.trim(), 1400);
  }
  brief.goal = ctx.goal;
  brief.assignment = ctx.assignment;
  brief.whereItStands = ctx.status || (brief.currentState && !BOILERPLATE_CURRENT_STATE_RE.test(brief.currentState) ? brief.currentState : null);
  brief.verified = ctx.verified;
  brief.blocked = ctx.blocked;
  brief.options = ctx.options;
  brief.sources = ctx.sources;
  brief.missing = ctx.missing;
  return brief;
}

// Every string in an owner-facing structure, redacted (decision context
// fields come from transcripts too).
function redactStringsInPlace(value) {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (typeof value[i] === "string") value[i] = redactSecrets(value[i]);
      else redactStringsInPlace(value[i]);
    }
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === "string") value[k] = redactSecrets(v);
      else redactStringsInPlace(v);
    }
  }
  return value;
}

export function buildSupervisorCard(
  question,
  { rowsByKey = new Map(), threadsByKey = new Map(), prsByKey = new Map(), prCatalog = null, knownRepos = null, knownPrRefs = null, knownSets = null, actions = [], prefs = normalizePreferences(null), blockingResolver = null, activeGoalResolver = null, organizationProjects = [], projectAliases = null, orgOverride = null, now = Date.now() } = {}
) {
  const primaryKey = question.threadKey ?? question.threadKeys?.[0] ?? null;
  let row = primaryKey ? rowsByKey.get(primaryKey) ?? null : null;
  const thread = primaryKey ? threadsByKey.get(primaryKey) ?? null : null;
  const origin = decisionSource(question, thread);
  if (question.kind === "completed" && !question.compiledDecision) {
    const completedSourceBody = String(thread?.lastAgentFull || thread?.lastAgentText || row?.lastAgentText || question.body || "").trim();
    const completedVerifiedBlocker = questionHasVerifiedOwnerBlocker({ ...question, askContext: null, card: null, body: completedSourceBody }, { kind: "completed" });
    const hasPrHint = Boolean(question.prRef || row?.pr?.ref || thread?.prRefs?.[0]);
    const cleanedReceiptCheck = completedSourceBody
      .replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi, "")
      .replace(/\*\*/g, "")
      .trim();
    const emptyCompletedReceipt = /^(?:(?:everything|task|session|work|sweep|turn|all)\s+)?(?:done|finished|complete[d]?|got it|ok|success)(?: successfully| cleanly)?[.!;,\s]*(?:(?:no (?:further )?action|nothing)(?: is)? (?:needed|required|waits on you)[.!\s]*)?$|^everything completed successfully;?\s*no action (?:is )?needed[.!\s]*$/i;
    if (!completedVerifiedBlocker && (!cleanedReceiptCheck || (emptyCompletedReceipt.test(cleanedReceiptCheck) && !hasPrHint))) {
      return null;
    }
  }
  const snap = question.contextSnapshot && typeof question.contextSnapshot === "object" ? question.contextSnapshot : null;
  // knownSets ({ repos, prRefs }): a deck's sets, already built from these
  // same PRs, rows and threads and more (buildSupervisorDeck), so they are
  // not rebuilt for each card.
  const allKnownRepos = new Set(knownSets ? knownSets.repos : knownRepos ?? []);
  const allKnownPrRefs = new Set(knownSets ? knownSets.prRefs : []);
  if (!knownSets) {
    for (const ref of knownPrRefs ?? []) addKnownPrRef(allKnownPrRefs, ref);
    addKnownFromSources(allKnownRepos, allKnownPrRefs, { prsByKey, rowsByKey, threadsByKey });
  }
  const storedRef = question.prRef ?? row?.pr?.ref ?? snap?.pr?.ref ?? thread?.prRefs?.[0] ?? null;
  const rawCandidatePrRef = prOnlyInRecoveryContext(question, storedRef) ? null : storedRef;
  const uniqueRepoForSlug = (rawName) => {
    const slug = String(rawName ?? "").trim().toLowerCase();
    if (!slug || slug.includes("/")) return null;
    const matches = [...allKnownRepos].filter((repo) => {
      const parts = String(repo ?? "").split("/");
      return parts.length === 2 && parts[1].toLowerCase() === slug;
    });
    return matches.length === 1 ? matches[0] : null;
  };
  const fallbackRepo = row?.repo
    ?? thread?.repo
    ?? snap?.repo
    ?? parsePrRef(rawCandidatePrRef)?.repo
    ?? uniqueRepoForSlug(question.project)
    ?? uniqueRepoForSlug(thread?.project)
    ?? uniqueRepoForSlug(thread?.workspace)
    ?? null;
  const explicitPrRef = extractExplicitQuestionPrRef(question, fallbackRepo, { knownRepos: allKnownRepos, knownPrRefs: allKnownPrRefs });
  const rawPrConflictsWithNamedRepo = Boolean(rawCandidatePrRef && hasConflictingNamedRepoPr(question, rawCandidatePrRef));
  const rawThreadPr = primaryKey ? prsByKey.get(primaryKey) : null;
  const rawPrState = (rawCandidatePrRef ? prsByKey.get(rawCandidatePrRef)?.state : null)
    ?? (row?.pr?.ref === rawCandidatePrRef ? row?.pr?.state : null)
    ?? (snap?.pr?.ref === rawCandidatePrRef ? snap?.pr?.state : null)
    ?? (rawThreadPr?.ref === rawCandidatePrRef ? rawThreadPr?.state : null)
    ?? null;
  const preferExplicitPr = Boolean(
    explicitPrRef
    && (
      !rawCandidatePrRef
      || rawPrConflictsWithNamedRepo
      || (rawCandidatePrRef !== explicitPrRef && (SETTLED_PR.has(rawPrState) || !question.prRef || explicitPrRef === extractExplicitQuestionPrRef({ title: question.title }, fallbackRepo, { knownRepos: allKnownRepos, knownPrRefs: allKnownPrRefs })))
    )
  );
  const proposedRef = preferExplicitPr
    ? explicitPrRef
    : (rawPrConflictsWithNamedRepo ? null : rawCandidatePrRef);
  const conflict = conflictsWithDecisionSource(question, proposedRef ?? rawThreadPr?.ref, origin);
  const candidatePrRef = conflict ? null : proposedRef;
  if (conflict) {
    // Presentation only. Don't re-target an action to a PR mentioned in
    // the reply. Discard the stale review and its quick approval buttons.
    question = withoutConflictingPr(question, origin);
    if (row) row = { ...row, pr: null, prRef: null };
  }
  const matchesPrRef = (candidate) => Boolean(!conflict && candidate && !prOnlyInRecoveryContext(question, candidate.ref)
    && (!candidatePrRef || !candidate.ref || candidate.ref.toLowerCase() === candidatePrRef.toLowerCase()));
  const threadKeyedPr = primaryKey ? prsByKey.get(primaryKey) : null;
  let candidatePrLookup = candidatePrRef ? prsByKey.get(candidatePrRef) : null;
  if (!candidatePrLookup && candidatePrRef && prsByKey?.entries) {
    const lowerTarget = candidatePrRef.toLowerCase();
    for (const [k, v] of prsByKey.entries()) {
      if (String(k ?? "").toLowerCase() === lowerTarget || String(v?.ref ?? "").toLowerCase() === lowerTarget) {
        candidatePrLookup = v;
        break;
      }
    }
  }
  const livePr = candidatePrLookup ?? (matchesPrRef(threadKeyedPr) ? threadKeyedPr : null) ?? null;
  const rowPr = matchesPrRef(row?.pr) ? row.pr : null;
  const snapPr = matchesPrRef(snap?.pr) ? snap.pr : null;
  const prState = livePr?.state ?? rowPr?.state ?? snapPr?.state ?? null;
  const remainingChoice = SETTLED_PR.has(prState) ? followupChoice(question) : null;
  if (remainingChoice) {
    question = { ...question, mergeAsk: false, title: `Choose the next step: ${remainingChoice.replace(/^.*?next step:\s*/i, "")}`, body: `${candidatePrRef} is ${prState.toLowerCase()}. The next step still needs a choice.`, options: question.options?.filter(opt => !/\bmerge\b/i.test(String(opt))) };
  }
  const hideSettledPr = Boolean(prState && SETTLED_PR.has(prState) && !["ready", "completed", "owner-step"].includes(question.kind) && !question.mergeAsk);
  const prRef = hideSettledPr ? null : candidatePrRef;
  const parsedPr = parsePrRef(prRef);

  const pickNum = (...vals) => vals.find((v) => Number.isFinite(v)) ?? null;
  const prTitle = hideSettledPr
    ? null
    : (clampText(redactSecrets(livePr?.title || rowPr?.title || snapPr?.title || ""), 180) || null);
  const rawPrBody = hideSettledPr
    ? null
    : (livePr?.bodySummary ?? livePr?.body ?? rowPr?.bodySummary ?? rowPr?.body ?? snapPr?.bodySummary ?? snapPr?.body ?? null);
  const prBodySummary = rawPrBody ? clampTextLines(redactSecrets(cleanBriefProse(rawPrBody)), 2200) : null;
  const additions = hideSettledPr ? null : pickNum(livePr?.additions, rowPr?.additions, snapPr?.additions);
  const deletions = hideSettledPr ? null : pickNum(livePr?.deletions, rowPr?.deletions, snapPr?.deletions);
  const changedFiles = hideSettledPr ? null : pickNum(livePr?.changedFiles, rowPr?.changedFiles, snapPr?.changedFiles);
  const files = hideSettledPr ? [] : (livePr?.files?.length ? livePr.files : (rowPr?.files?.length ? rowPr.files : (snapPr?.files ?? []))).slice(0, 12);
  const rawGates = hideSettledPr ? [] : (livePr?.gates?.length ? livePr.gates : (rowPr?.gates?.length ? rowPr.gates : (snapPr?.gates ?? [])));
  const gates = Array.isArray(rawGates)
    ? rawGates.slice(0, 4).map((g) => ({ label: String(g?.label || g?.name || ""), state: g?.state ?? null })).filter((g) => g.label)
    : [];
  const rawQa = hideSettledPr ? null : (livePr?.qa ?? rowPr?.qa ?? snapPr?.qa ?? null);
  const qa = rawQa ? { required: rawQa.required ?? null, freshOnHead: rawQa.freshOnHead ?? null } : null;
  const ciState = hideSettledPr ? null : (livePr?.ci?.state ?? rowPr?.ci?.state ?? snapPr?.ciState ?? null);
  const mergeState = hideSettledPr ? null : (livePr?.mergeState ?? rowPr?.mergeState ?? snapPr?.mergeState ?? null);
  const headSha = hideSettledPr ? null : ((livePr?.headOid ? String(livePr.headOid).slice(0, 10) : null)
    ?? rowPr?.head
    ?? snapPr?.head
    ?? question.askedHead
    ?? null);
  const prUrl = hideSettledPr ? null : (livePr?.url ?? rowPr?.url ?? snapPr?.url ?? prUrlForRef(prRef));
  const isDraft = hideSettledPr ? null : (typeof livePr?.isDraft === "boolean"
    ? livePr.isDraft
    : (typeof rowPr?.isDraft === "boolean"
        ? rowPr.isDraft
        : (typeof snapPr?.isDraft === "boolean" ? snapPr.isDraft : null)));
  const prMeta = prRef ? {
    ref: prRef,
    url: prUrl,
    title: prTitle,
    rawBody: rawPrBody ? redactSecrets(String(rawPrBody)) : null,
    bodySummary: prBodySummary,
    isDraft,
    additions,
    deletions,
    changedFiles,
    files,
    gates,
    qa,
    ciState,
    mergeState,
    head: headSha,
    unresolvedThreads: livePr?.unresolvedThreads ?? rowPr?.unresolvedThreads ?? snapPr?.unresolvedThreads ?? 0,
    failingChecks: livePr?.ci?.failing ?? rowPr?.ci?.failing ?? snapPr?.failingChecks ?? []
  } : null;

  const { kind, kindLabel, rank } = classifyCardKind(question, row, prRef, prMeta);
  const answerIn = question.answerIn ?? "here";
  const canReply = Boolean(primaryKey)
    && question.canReply !== false
    && !["suggestion", "self-fix", "preference"].includes(String(question.kind ?? ""))
    && !((question.threadKeys ?? []).length > 1)
    && answerIn === "here";
  const { primaryAction, secondaryAction, extraActions } = buildActionsForQuestion(question, row, prRef, prMeta, { canReply });
  const ownerDecision = buildOwnerDecision(question, { kind, primaryAction });
  const distinctTitle = cleanSessionTitle(row?.title)
    || cleanSessionTitle(thread?.title)
    || cleanSessionTitle(snap?.threadTitle);
  const sessionTitle = distinctTitle
    || cleanWorkspaceName(row?.workspace ?? thread?.workspace ?? snap?.workspace)
    || (prTitle ? clampText(prTitle, 90) : null)
    || null;
  const projectInput = {
    ...question,
    repo: row?.repo ?? thread?.repo ?? snap?.repo ?? parsedPr?.repo ?? null,
    workspace: row?.workspace ?? thread?.workspace ?? snap?.workspace ?? null,
    project: question?.project ?? row?.project ?? null,
    prRef: prRef ?? candidatePrRef ?? question?.prRef ?? null,
    cwd: row?.cwd ?? thread?.cwd ?? null
  };
  const fallbackProjectForTitle = resolveCanonicalCardProject(projectInput, {
    organizationProjects,
    thread: thread ?? row,
    projectAliases,
    orgOverride
  });
  const humanProjectFallback = fallbackProjectForTitle && fallbackProjectForTitle !== "general" ? fallbackProjectForTitle : null;
  const labelForOpaquePrefix = distinctTitle || sessionTitle || humanProjectFallback;

  const rawTitle = String(question.title ?? "");
  let cleanTitle = rawTitle;
  if (/<(?:system_instruction|system-reminder)/i.test(rawTitle)) {
    cleanTitle = rawTitle.replace(/^(?:<[^>]+>\s*[^:]{0,120}):/i, `${labelForOpaquePrefix || "Coding session"}:`);
  } else if (LEADING_OPAQUE_PREFIX_RE.test(rawTitle)) {
    const rest = rawTitle.replace(LEADING_OPAQUE_PREFIX_RE, "").trim();
    cleanTitle = labelForOpaquePrefix
      ? (rest ? `${labelForOpaquePrefix}: ${rest}` : labelForOpaquePrefix)
      : (rest || "Coding session");
  }
  if (INLINE_OPAQUE_WORKSPACE_ID_RE.test(cleanTitle)) {
    const replacement = labelForOpaquePrefix || "Coding session";
    cleanTitle = cleanTitle.replace(INLINE_OPAQUE_WORKSPACE_ID_RE, replacement).replace(/\s{2,}/g, " ").trim();
  }
  if (/:\s*Question\s+\d+(?:\s*\(\d+\s+open\))?$/i.test(cleanTitle.trim())) {
    const firstLine = (cleanBriefProse(question.card || question.body || "").split(/\n+/)[0] ?? "").trim();
    const firstAsk = (/^([^?]+\?)(?:\s|$)/.exec(firstLine)?.[1] ?? firstLine).trim();
    if (firstAsk) {
      cleanTitle = cleanTitle.replace(/:\s*Question\s+\d+(\s*\(\d+\s+open\))?$/i, (_, suffix = "") => `: ${clampText(firstAsk, 68)}${suffix || ""}`);
    }
  }
  if ((kind === "merge_ready" || kind === "ci_failed") && parsedPr && prTitle && /#\d+\s+ready(?:\.\s*(?:needs\s+approve\.?|merge\??)|\s+to\s+merge\??)?$/i.test(cleanTitle.trim())) {
    cleanTitle = `#${parsedPr.number} · ${prTitle}`;
  }
  if (question.kind === "prompt" && /\ballow\s+[A-Za-z0-9_.-]+\?$/i.test(cleanTitle.trim())) {
    const perm = extractPermissionDetail(question, thread);
    const cmdSnippet = perm?.command ? clampText(perm.command, 56) : null;
    if (cmdSnippet && !cleanTitle.includes(cmdSnippet)) {
      cleanTitle = cleanTitle.trim().replace(/\?$/, ` (${cmdSnippet})?`);
    }
  }
  let headline = clampText(redactSecrets(cleanTitle), 140);

  const rawAgentSummary = stripAttachmentMarkdown(origin?.originalMessage || thread?.lastAgentFull || row?.lastAgentText || question.askContext || snap?.agentSummary || "")
    .replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/gi, "")
    .trim();
  const agentSummary = clampTailLines(redactSecrets(rawAgentSummary), 1600) || null;

  const candidateMessages = Array.isArray(thread?.meta?.conversation) && thread.meta.conversation.length
    ? thread.meta.conversation
    : (Array.isArray(snap?.recentMessages) && snap.recentMessages.length
        ? snap.recentMessages
        : [
            ...((thread?.lastUserText || snap?.lastUserText) ? [{ role: "user", text: thread?.lastUserText || snap?.lastUserText, at: thread?.lastUserAt ?? snap?.lastUserAt ?? null }] : []),
            ...((thread?.lastAgentFull || row?.lastAgentText || snap?.agentSummary) ? [{ role: "assistant", text: thread?.lastAgentFull || row?.lastAgentText || snap?.agentSummary, at: thread?.lastAgentAt ?? row?.lastAgentAt ?? snap?.lastAgentAt ?? null }] : [])
          ]);
  const recentMessages = candidateMessages
    .map((m) => {
      if (!m || typeof m.text !== "string") return null;
      const cleaned = stripAttachmentMarkdown(m.text);
      if (!cleaned) return null;
      return {
        role: m.role === "user" ? "user" : "assistant",
        text: clampTailLines(redactSecrets(cleaned), 700),
        at: m.at ?? null
      };
    })
    .filter(Boolean)
    .slice(-4);

  const prContext = prMeta ? {
    ref: prRef,
    url: prUrl,
    title: prTitle,
    bodySummary: prBodySummary,
    additions,
    deletions,
    changedFiles,
    files,
    gates,
    qa,
    ciState
  } : null;

  const openChat = resolveOpenChat(question, row, primaryKey, sessionTitle);
  const activeGoal = !conflict && typeof activeGoalResolver === "function"
    ? activeGoalResolver(primaryKey, prRef)
    : null;
  if (kind === "completed" && !question.compiledDecision) {
    const completedGoalTitle = String(activeGoal?.goal ?? thread?.lastUserText ?? snap?.lastUserText ?? "").replace(/\s+/g, " ").trim();
    if (
      completedGoalTitle
      && completedGoalTitle.length <= 90
      && !/^(?:you are|own|this is an intentional|continue owning|act as)\b/i.test(completedGoalTitle)
      && !/\.\s+[A-Z]/.test(completedGoalTitle)
    ) {
      headline = clampText(redactSecrets(completedGoalTitle), 140);
    }
  }
  let recommendation = buildRecommendation(question, row, prRef, prefs, prMeta, thread);
  const brief = buildDecisionBrief(question, row, { kind, headline, sessionTitle, prMeta, agentSummary, recentMessages, activeGoal, thread });
  let suggestedReplies = buildSuggestedReplies(question, { kind, canReply, recommendation });
  const rawPlan = question.meta?.plan && typeof question.meta.plan === "object" ? question.meta.plan : null;
  const plan = rawPlan ? {
    remedy: clampText(redactSecrets(String(rawPlan.remedy ?? "")), 40) || null,
    label: clampText(redactSecrets(String(rawPlan.label ?? "")), 80) || null,
    nextAction: clampTextLines(redactSecrets(String(rawPlan.nextAction ?? "")), 1200) || null,
    acceptance: clampTextLines(redactSecrets(String(rawPlan.acceptance ?? "")), 1200) || null,
    issueDraft: rawPlan.issueDraft
      ? clampTextLines(redactSecrets(typeof rawPlan.issueDraft === "string" ? rawPlan.issueDraft : JSON.stringify(rawPlan.issueDraft, null, 2)), 2000) || null
      : null
  } : null;

  const project = resolveCanonicalCardProject(projectInput, {
    organizationProjects,
    thread: thread ?? row,
    projectAliases,
    orgOverride
  });
  const actorLabel = deriveActorLabel(row, thread);
  const subchannel = deriveSubchannel(row, thread, project);
  const blockingImpact = computeBlockingImpact({
    threadKey: primaryKey,
    prRef,
    branch: row?.branch ?? thread?.branch ?? snap?.branch ?? livePr?.headRef ?? null,
    rowsByKey,
    blockingResolver
  });
  const labels = deriveBoardLabels({
    row,
    thread,
    question,
    prRef,
    prState: prMeta?.state ?? null,
    ciState,
    subchannel,
    blockingCount: blockingImpact.blockingCount
  });

  // The shared decision-ready standard: goal, assignment, verified/changed/
  // blocked, and the decision with options, consequences and recommendation.
  // A grouped question ("4 stopped") is not about its first member: no
  // member's chat, title or goal is used as the group's context.
  const groupedQuestion = !question.threadKey && Array.isArray(question.threadKeys) && question.threadKeys.length > 0;
  const groupName = groupedQuestion
    ? groupItemName(question, (k) => rowsByKey.get(k) ?? threadsByKey.get(k) ?? null)
    : null;
  const transcript = decisionTranscript(question, thread, origin, recentMessages);
  const decisionContext = buildDecisionContext({
    question,
    itemName: groupName,
    project: groupedQuestion ? null : (project && project !== "general" ? project : null),
    sessionTitle: groupedQuestion ? null : sessionTitle,
    prMeta: prMeta ? { ...prMeta, url: prUrl } : null,
    recentMessages: groupedQuestion ? [] : transcript.messages,
    agentSummary: groupedQuestion ? null : transcript.summary,
    contextSupplement: groupedQuestion ? null : transcript.supplement,
    activeGoal: groupedQuestion ? null : activeGoal,
    openChat,
    currentState: brief.currentState,
    recommendation,
    reviewBrief: activeReviewBrief(question),
    permission: question.kind === "prompt" ? extractPermissionDetail(question, thread) : null,
    contextRequest: question.contextRequest ?? null,
    now: Number(now) || Date.now()
  });
  enrichBriefWithDecisionContext(brief, decisionContext);
  // The agent's own recommendation, recovered from its context reply, is the
  // one clients show (they read card.recommendation, not the context).
  if (decisionContext.agentSupplied && decisionContext.recommendation) {
    recommendation = clampText(redactSecrets(decisionContext.recommendation), 240);
    suggestedReplies = buildSuggestedReplies(question, { kind, canReply, recommendation });
  }
  const heldForContext = shouldHoldForContext(question, decisionContext, Number(now) || Date.now());
  const signInMeta = extractSignInMeta(question, row);
  // The Needs You contract (goal, status, decision, recommendation, plus v2 ask/today/options/blocker), with
  // actions and replies made consistent with it for every client.
  const decisionView = buildDecisionView({
    ctx: decisionContext,
    options: Array.isArray(question.options) ? question.options : [],
    recommendation: decisionContext.recommendation || recommendation,
    prContext,
    prRef,
    knownPrRefs: allKnownPrRefs,
    // Redacted like every other owner-facing field: transcript text never
    // reaches the decision view with credentials in it.
    agentTexts: groupedQuestion ? [] : [...new Set([
      transcript.supplement,
      origin?.originalMessage ?? question.askContext ?? transcript.summary
    ].filter((t) => typeof t === "string" && !isDecisionRecap(t)).map((t) => redactSecrets(t)))],
    statusTexts: groupedQuestion ? [] : transcript.statusTexts
      .filter((text) => typeof text === "string" && !isDecisionRecap(text)).map(redactSecrets),
    itemName: decisionContext.itemName ?? sessionTitle,
    reviewBrief: activeReviewBrief(question),
    signIn: signInMeta,
    questionBody: redactSecrets(String(question.body ?? "")),
    questionKind: kind,
    cardActions: [primaryAction, secondaryAction, ...extraActions].filter(Boolean)
  });
  redactStringsInPlace(decisionView);
  let aligned = (kind === "completed" && !question.compiledDecision)
    ? { primaryAction, secondaryAction, extraActions }
    : alignActionsWithDecisionView(decisionView, { primaryAction, secondaryAction, extraActions }, {
        headline,
        decisionQuestion: decisionView?.decision?.question ?? null,
        decisionFact: ownerDecision?.decisionFact ?? null,
        askContext: question?.askContext ?? question?.body ?? null
      });

  if (question.kind === "native-command-handoff") {
    aligned = { primaryAction, secondaryAction: null, extraActions: [] };
    suggestedReplies = [];
    decisionView.decision = { question: question.body, options: [], unknown: false };
    decisionView.recommendation = { unknown: true, why: null };
  }

  // An ask carrying several independent questions is shown as those
  // questions (each with choices or free text, recommendation and what it
  // unblocks), answered one at a time in a walkthrough. A blanket "Answer all
  // questions" / "Approve recommended choices" is never an answer.
  const itemsEligible = !groupedQuestion && ["agent-ask", "stuck"].includes(String(question.kind ?? ""));
  const structuredAgentCardItems = !groupedQuestion
    && question.kind === "agent-card"
    && Array.isArray(question.meta?.items)
    && question.meta.items.length >= 1
      ? question.meta.items
          .filter((item) => item && typeof item === "object" && String(item.question ?? "").trim())
          .map((item, idx) => {
            const choices = Array.isArray(item.options)
              ? item.options.map((o) => String(typeof o === "string" ? o : (o?.label ?? o?.value ?? "")).trim()).filter(Boolean)
              : (Array.isArray(item.choices) ? item.choices.map((o) => String(o ?? "").trim()).filter(Boolean) : []);
            const recommendedChoice = item.recommendedChoice
              ?? choices.find((c) => /^\s*(?:\(recommended\)|recommended\s*:)/i.test(c) || /\(recommended\)\s*$/i.test(c))
              ?? null;
            return {
              itemId: String(item.itemId ?? `${question.meta?.cardId ?? question.id}:${idx}`),
              title: String(item.header || item.title || `Question ${idx + 1}`).trim(),
              question: String(item.question).trim(),
              choices,
              freeText: item.freeText !== false,
              multiSelect: Boolean(item.multiSelect),
              ...(recommendedChoice ? { recommendedChoice, recommendation: recommendedChoice } : {}),
              ...(item.context ? { context: String(item.context) } : {}),
              ...(item.unblocks ? { unblocks: String(item.unblocks) } : {})
            };
          })
      : null;
  // Questions saved with the ask (once answering started) win over a
  // re-parse of excerpts that may no longer hold the whole list. Backfill
  // inferred Yes/No choices onto legacy saved defs that stored choices: [].
  const isReviewSavedDefs = question.meta?.questionItemDefsSource === "review";
  const savedDefs = Array.isArray(question.meta?.questionItemDefs)
    && (isReviewSavedDefs ? question.meta.questionItemDefs.length >= 1 : question.meta.questionItemDefs.length >= 2)
    ? question.meta.questionItemDefs.map((it) => {
        const cleanedCtx = it?.context && !isBoilerplateLeadIn(it.context) ? it.context : null;
        const choices = Array.isArray(it?.choices) && it.choices.length > 0 ? it.choices : inferChoices(it?.question ?? "");
        return { ...it, context: cleanedCtx, choices };
      })
    : null;
  const parsedItems = structuredAgentCardItems && structuredAgentCardItems.length >= 1
    ? structuredAgentCardItems
    : (savedDefs ?? (itemsEligible
      ? questionItemsFor((origin && !origin.originalMessageTruncated ? [origin.originalMessage]
        : transcript.itemTexts)
        .filter((t) => typeof t === "string" && !isDecisionRecap(t)).map((t) => redactSecrets(t)))
      : []));
  let questionItems = null;
  const hasStructuredCardItems = Boolean(structuredAgentCardItems && structuredAgentCardItems.length >= 1);
  if (hasStructuredCardItems || (isReviewSavedDefs && savedDefs && savedDefs.length >= 1) || (itemsEligible && parsedItems.length >= 2)) {
    const main = (hasStructuredCardItems || savedDefs) ? null : mainDecisionItem(decisionContext, parsedItems);
    const totalQuestions = hasStructuredCardItems ? parsedItems.length : (savedDefs ? (question.meta?.questionItemsTotal ?? null) : (parsedItems.truncated ?? null));
    const { items: rawItems, summary } = withItemState(main ? [main, ...parsedItems] : parsedItems, question.meta?.itemAnswers ?? {}, { totalQuestions: totalQuestions ? totalQuestions + (main ? 1 : 0) : null });
    const items = enrichQuestionItemsWithPrContext(rawItems, prCatalog ?? prsByKey, { defaultRepo: fallbackRepo });
    redactStringsInPlace(items);
    questionItems = { items, summary };
    const hasCompiledChoices = Boolean(question.compiledDecision && Array.isArray(question.compiledDecision.options) && question.compiledDecision.options.length > 0);
    const isAppOnlyCard = !hasCompiledChoices && (question.answerIn === "agent app" || (question.kind === "agent-card" && question.answerIn !== "here"));
    if (items.length >= 2 && !isAppOnlyCard) {
      const review = { op: "review_items", label: `Review ${summary.open || summary.total} question${(summary.open || summary.total) === 1 ? "" : "s"}`, value: question.id, destructive: false };
      const later = { ...LATER_ACTION };
      aligned = { primaryAction: review, secondaryAction: later, extraActions: [] };
      suggestedReplies = [];
      const hasReviewedDecision = Boolean(question.reviewBrief?.decision && String(question.reviewBrief.decision).trim());
      if (hasReviewedDecision) {
        decisionView.decision = {
          question: decisionView.decision?.question || String(question.reviewBrief.decision).trim(),
          options: [],
          unknown: false
        };
      } else {
        decisionView.decision = {
          question: summary.truncated
            ? `${summary.totalQuestions} separate questions need your answers; the first ${summary.total} are here. Answer them one at a time, then reply in the chat for the rest.`
            : `${summary.total} separate questions need your answers${main ? ", starting with the agent's main decision" : ""}. Answer them one at a time; any you skip stay open.`,
          options: [],
          unknown: false
        };
      }
      // Recommendations belong to each question; a card-level "approve the
      // recommended choices" is never an option or an answer.
      const recText = decisionView.recommendation?.why ?? "";
      const bulk = !recText || GROUP_OPTION_RE.test(recText) || /recommend(?:ed|ations?)\s+(?:choices|options)|where\s+stated|approve\s+(?:all|the)/i.test(recText);
      decisionView.recommendation = {
        option: null,
        label: null,
        why: bulk ? "Each question shows the agent's recommendation where it gave one. Nothing is approved in bulk." : recText,
        unknown: false
      };
      decisionView.unknowns = (decisionView.unknowns ?? []).filter((u) => !/^(?:Decision|Consequences|Recommendation):/.test(u));
    }
  }
  const rawCardOptions = (kind === "completed" && !question.compiledDecision)
    ? []
    : (Array.isArray(question.options)
        ? question.options.filter((o) => !(questionItems && GROUP_OPTION_RE.test(String(o))))
        : []);
  // Keep card.options aligned with the recommended option first so clients
  // that render raw options never highlight an unrecommended choice as primary.
  const recOptVal = decisionView?.recommendation?.option
    ? String(decisionView.recommendation.option).toLowerCase()
    : null;
  const recOptIdx = recOptVal ? rawCardOptions.findIndex((o) => String(o ?? "").toLowerCase() === recOptVal) : -1;
  const cardOptions = recOptIdx > 0
    ? [rawCardOptions[recOptIdx], ...rawCardOptions.slice(0, recOptIdx), ...rawCardOptions.slice(recOptIdx + 1)]
    : rawCardOptions;
  suggestedReplies = cleanSuggestedReplies(suggestedReplies, decisionView);
  for (const field of ["context", "goal", "whatChanged", "whereItStands", "currentState", "decision", "details", "verified", "blocked"]) {
    if (typeof brief[field] === "string" && brief[field]) brief[field] = cleanDecisionProse(brief[field], { max: field === "details" ? 2400 : 1100, keepLines: true }) ?? brief[field];
  }
  if (recommendation) recommendation = cleanDecisionProse(recommendation, { max: 600 }) ?? recommendation;
  // Boilerplate that would steer the owner to an admin bypass is not shown
  // as the recommendation.
  if (decisionView.recommendation.unknown && decisionView.decision.options.some((o) => o.adminBypass)) recommendation = null;

  const allowAdminMerge = prefs.allowAdminMergeOnOwnerApproval === true
    || prefs.mergePolicy === "admin_when_owner_approves"
    || prefs.mergePolicy === "auto_admin_when_green";
  const mergeOrReviewerText = [question.title, question.body, ...(question.options ?? [])].filter(Boolean).join(" ");
  const asksMergeOrReviewer = isMergeReadyQuestion(question, row, prRef, prMeta)
    || Boolean(
      prRef
      && ["agent-ask", "agent-card", "ready"].includes(String(question.kind ?? ""))
      && /\b(?:merge|reviewer|non[- ]?author|approv(?:e|ing)\s+(?:human\s+)?review|release|ship)\b/i.test(mergeOrReviewerText)
    );
  const mergeCandidate = Boolean(
    prRef
    && parsedPr
    && !hideSettledPr
    && prMeta?.isDraft !== true
    && (kind === "merge_ready" || (allowAdminMerge && asksMergeOrReviewer))
  );

  const effectiveAskType = (question?.askType === "fyi" || question?.meta?.askType === "fyi")
    ? "fyi"
    : decisionContext.askType;
  const fyiSuppressed = effectiveAskType === "fyi" && !ownerDecision.ownerBlocker;
  const checksStillRunning = kind === "merge_ready" && ["PENDING", "IN_PROGRESS", "QUEUED"].includes(ciState)
    && !ownerDecision.ownerBlocker && !hasFollowupChoice(question);

  const card = {
    id: question.id,
    questionId: question.id,
    // A snapshot can request live inspection, never authorize a waiver.
    mergeCandidate,
    adminMergeCandidate: mergeCandidate && allowAdminMerge,
    adminMergeEligible: false,
    kind,
    kindLabel,
    rank,
    headline,
    ...ownerDecision,
    // The decision's default action is the aligned (recommended) one.
    ...(aligned.primaryAction && ownerDecision.decisionAction ? { decisionAction: buildOwnerDecision(question, { kind, primaryAction: aligned.primaryAction }).decisionAction } : {}),
    // Held for context, passive FYIs, or Supervisor delivery recovery ("N stopped.
    // Nudges can't get through"): none wait on the owner, so no Done is needed.
    // (a send that may have landed stays the owner's: needsOwnerDecision).
    ...(heldForContext || fyiSuppressed || checksStillRunning ? { needsYou: false } : {}),
    askType: effectiveAskType,
    contextStatus: decisionContext.complete ? "complete" : (heldForContext ? "requested" : "incomplete"),
    decisionContext: { ...decisionContext, text: renderDecisionContext(decisionContext, { markdown: true }) },
    decisionView,
    ...(questionItems ? { questionItems: questionItems.items, questionItemsSummary: questionItems.summary } : {}),
    sessionTitle,
    // A reply that never reached the agent says so first, so the owner does
    // not re-answer blind (an unconfirmed one may already have landed).
    summary: question.deliveryNote
      ? clampText(redactSecrets(`${question.deliveryNote} — ${buildSummary(question, row, { headline, prMeta, agentSummary })}`), 700)
      : buildSummary(question, row, { headline, prMeta, agentSummary }),
    ...(question.deliveryNote ? { deliveryNote: question.deliveryNote } : {}),
    recommendation,
    brief,
    ...(plan ? { plan } : {}),
    suggestedReplies,
    canReply,
    agentSummary,
    ...origin,
    prContext,
    recentMessages,
    threadKey: primaryKey,
    threadKeys: question.threadKeys ?? (primaryKey ? [primaryKey] : []),
    repo: row?.repo ?? thread?.repo ?? snap?.repo ?? parsedPr?.repo ?? null,
    branch: row?.branch ?? thread?.branch ?? snap?.branch ?? livePr?.headRef ?? null,
    workspace: cleanWorkspaceName(row?.workspace ?? thread?.workspace ?? snap?.workspace),
    prRef: prRef ?? null,
    prUrl,
    prNumber: parsedPr?.number ?? null,
    headSha,
    ciState,
    mergeState,
    noticedAt: question.askedAt ?? question.createdAt ?? null,
    answerIn: question.answerIn ?? "here",
    risky: Boolean(question.risky),
    options: cardOptions,
    primaryAction: aligned.primaryAction,
    secondaryAction: aligned.secondaryAction,
    extraActions: aligned.extraActions,
    timeline: buildTimeline(question, row, actions, prMeta),
    resources: buildResources(question, row, prRef, { openChat, sessionTitle, prUrlOverride: prUrl }),
    signIn: signInMeta ? {
      url: signInMeta.url ?? null,
      ssoCode: signInMeta.ssoCode ?? null,
      email: signInMeta.email ?? null,
      host: signInMeta.host ?? null,
      site: signInMeta.site ?? null,
      dedupeKey: signInMeta.dedupeKey ?? null,
      label: signInMeta.label ?? "Open sign-in page",
      requiresBrowserTakeover: Boolean(signInMeta.requiresBrowserTakeover)
    } : null,
    browserTakeover: (signInMeta && signInMeta.requiresBrowserTakeover) ? {
      url: signInMeta.url ?? null,
      label: signInMeta.label ?? "Take Over Browser",
      requiresBrowserTakeover: true
    } : null,
    openChat,
    project,
    actorLabel,
    subchannel,
    labels,
    blockingCount: blockingImpact.blockingCount,
    blockingSummary: blockingImpact.blockingSummary
  };
  return projectCompiledDecisionOntoCard(card, question, { primaryKey, fyiSuppressed });
}

function projectCompiledDecisionOntoCard(card, question, { primaryKey = null, fyiSuppressed = false } = {}) {
  const rawCd = question?.compiledDecision;
  if (!rawCd || typeof rawCd !== "object") return card;
  const cd = structuredClone(rawCd);
  const needsYou = (cd.status === "ready" || cd.status === "unreachable")
    && (cd.verdict === "needs_owner" || cd.verdict === "auto_handle")
    && !fyiSuppressed;

  const rawOpts = Array.isArray(cd.options) ? cd.options : [];
  const recValue = cd.recommendation?.optionValue ? String(cd.recommendation.optionValue).toLowerCase() : null;
  const recIdx = rawOpts.findIndex((o) => o?.recommended === true || (recValue && (String(o?.value ?? "").toLowerCase() === recValue || String(o?.label ?? "").toLowerCase() === recValue)));
  const orderedOpts = recIdx > 0
    ? [rawOpts[recIdx], ...rawOpts.slice(0, recIdx), ...rawOpts.slice(recIdx + 1)]
    : rawOpts;

  const mappedActions = orderedOpts
    .filter((o) => o && (o.label || o.value))
    .map((o) => {
      const label = String(o.label || o.value).trim();
      const value = String(o.value || o.label).trim();
      return {
        op: "answer",
        label,
        value,
        destructive: Boolean(o.adminBypass),
        ...(o.requiresInput ? {
          requiresInput: true,
          inputPrompt: o.inputPrompt || buildInputPromptForAction(label, {
            headline: cd.title,
            decisionFact: cd.blocker,
            askContext: cd.situation
          })
        } : {})
      };
    });

  const primaryAction = mappedActions[0] ?? card.primaryAction;
  const secondaryAction = mappedActions[1] ?? (mappedActions.length === 1 ? { ...LATER_ACTION } : card.secondaryAction);
  const extraActions = mappedActions.length > 2
    ? [...mappedActions.slice(2), { ...LATER_ACTION }]
    : (mappedActions.length === 2 ? [{ ...LATER_ACTION }] : card.extraActions);

  const compiledMedia = Array.isArray(cd.media) ? cd.media : [];
  const compiledLinks = Array.isArray(cd.links) ? cd.links : [];
  const compiledEvidence = [
    ...compiledLinks.map((l) => ({ label: l.label, url: l.url, kind: l.kind })),
    ...compiledMedia.map((m) => ({ label: m.label, url: m.previewUrl || m.tailscaleUrl || m.url }))
  ];

  const projectedDecisionView = {
    version: 2,
    kind: card.kind,
    ask: cd.ask,
    today: cd.situation,
    heldUp: cd.blocker ?? null,
    goal: {
      title: cd.project,
      text: cd.goal ?? null,
      unknown: !cd.goal
    },
    blocker: {
      text: cd.blocker ?? cd.situation,
      unknown: !cd.blocker
    },
    status: {
      done: cd.situation ? [cd.situation] : [],
      blocked: cd.blocker ? [cd.blocker] : [],
      unverified: [],
      prs: cd.pr ? [{
        ref: cd.pr.ref,
        title: cd.pr.title ?? null,
        facts: [cd.pr.ciState, cd.pr.reviewDecision, cd.pr.userStory].filter(Boolean)
      }] : [],
      unknown: false
    },
    decision: {
      question: cd.ask,
      options: orderedOpts.map((o) => ({
        id: o.id,
        value: o.value,
        label: o.label,
        summary: o.summary,
        consequence: o.consequence,
        after: o.after,
        tradeoff: o.tradeoffs,
        tradeoffs: o.tradeoffs,
        undo: o.undo ?? null,
        undoHow: o.undoHow ?? null,
        adminBypass: Boolean(o.adminBypass),
        recommended: Boolean(o.recommended),
        recommendedBecause: o.recommendedBecause ?? null,
        requiresInput: Boolean(o.requiresInput),
        inputPrompt: o.inputPrompt ?? null,
        effects: []
      })),
      unknown: false
    },
    recommendation: {
      option: cd.recommendation?.optionValue ?? null,
      label: cd.recommendation?.label ?? null,
      why: cd.recommendation?.rationale ?? null,
      reason: cd.recommendation?.rationale ?? null,
      confidence: cd.recommendation?.confidence ?? "none",
      unknown: !cd.recommendation?.optionValue
    },
    evidence: compiledEvidence,
    media: compiledMedia.map((m) => ({
      id: m.id,
      mediaId: m.mediaId ?? null,
      kind: m.kind,
      mediaType: m.mediaType,
      mimeType: m.mimeType,
      label: m.label,
      url: m.url,
      tailscaleUrl: m.tailscaleUrl ?? null,
      previewUrl: m.previewUrl ?? null,
      pairGroupId: m.pairGroupId ?? null
    }))
  };

  const headline = cd.title || card.headline;
  const hasCompiledChoices = mappedActions.length > 0;
  return {
    ...card,
    compiledDecision: cd,
    needsYou,
    headline,
    decisionHeadline: headline,
    summary: cd.situation || card.summary,
    decisionFact: cd.blocker ?? card.decisionFact ?? null,
    recommendation: cd.recommendation?.rationale ?? cd.recommendation?.label ?? card.recommendation ?? null,
    brief: {
      ...(card.brief ?? {}),
      context: cd.project,
      goal: cd.goal ?? null,
      currentState: cd.situation,
      whatChanged: cd.situation,
      decision: cd.ask,
      blocked: cd.blocker ?? null,
      details: cd.pr?.userStory ?? card.brief?.details ?? null,
      options: orderedOpts,
      sources: compiledLinks,
      missing: []
    },
    options: hasCompiledChoices ? orderedOpts.map((o) => String(o.label || o.value).trim()).filter(Boolean) : card.options,
    primaryAction,
    secondaryAction,
    extraActions,
    ...(primaryAction ? { decisionAction: primaryAction } : {}),
    ...(hasCompiledChoices && question.kind === "agent-card" ? {
      answerIn: "here",
      canReply: Boolean(primaryKey) && !((question.threadKeys ?? []).length > 1)
    } : {}),
    ...(cd.pr ? {
      prRef: cd.pr.ref,
      prUrl: cd.pr.url,
      ciState: cd.pr.ciState ?? card.ciState,
      mergeState: cd.pr.mergeStateStatus ?? card.mergeState,
      prContext: {
        ...(card.prContext ?? {}),
        ref: cd.pr.ref,
        url: cd.pr.url,
        title: cd.pr.title ?? card.prContext?.title ?? null,
        bodySummary: cd.pr.userStory ?? card.prContext?.bodySummary ?? null,
        diffSummary: cd.pr.diffSummary ?? null,
        ciState: cd.pr.ciState ?? card.prContext?.ciState ?? null
      }
    } : {}),
    ...(cd.project ? { project: cd.project } : {}),
    ...(cd.subchannel ? { subchannel: cd.subchannel } : {}),
    decisionView: projectedDecisionView
  };
}

export function buildActiveSummary(snapshot, liveCards = []) {
  const threads = Array.isArray(snapshot?.threads) ? snapshot.threads.filter((row) => row?.key) : [];
  let running = 0;
  let waitingCi = 0;
  let blocked = 0;
  let quiet = 0;
  const activeThreads = [];

  for (const row of threads) {
    const group = row.watch?.group ?? null;
    const isRunning = row.agentStatus === "running" || row.state === "running" || group === "working";
    const isCi = row.state === "waiting-ci" || group === "waiting" || row.pr?.ci?.state === "PENDING";
    const isAttention = row.requiresAttention === true;
    const isBlocked = row.health === "red" || group === "you" || group === "blocked";
    if (isRunning) running += 1;
    else if (isCi) waitingCi += 1;
    else if (isBlocked) blocked += 1;
    else quiet += 1;

    if (isRunning || isCi || isBlocked || isAttention || group === "push") {
      activeThreads.push({
        key: row.key,
        kind: row.kind ?? null,
        title: cleanSessionTitle(row.title) || cleanWorkspaceName(row.workspace) || (row.pr?.title ? clampText(redactSecrets(row.pr.title), 120) : null) || row.key,
        repo: row.repo ?? null,
        branch: row.branch ?? null,
        state: row.state ?? "unknown",
        health: row.health ?? "gray",
        watchGroup: group,
        requiresAttention: isAttention,
        attentionReason: row.attentionReason ?? null,
        pushAvailable: Boolean(row.pushPreview),
        muted: Boolean(row.muted),
        reason: row.reason ?? null,
        lastAgentText: row.lastAgentText ? clampText(redactSecrets(row.lastAgentText), 220) : null,
        prRef: row.pr?.ref ?? null,
        ciState: row.pr?.ci?.state ?? null,
        lastActivityAt: row.lastActivityAt ?? null,
        openChat: row.openChat ?? null,
        actorLabel: row.actorLabel ?? null,
        subchannel: row.subchannel ?? null,
        labels: Array.isArray(row.labels) ? row.labels : [],
        nextCheckAt: row.nextCheckAt ?? null
      });
    }
  }

  return {
    total: threads.length,
    running,
    waitingCi,
    needsYou: liveCards.filter((c) => c.kind !== "preference").length,
    blocked,
    quiet,
    activeThreads: activeThreads.slice(0, 60)
  };
}

export function buildAutonomySummary(actions = [], rawPrefs = null, openQuestionCount = 0, now = Date.now()) {
  const prefs = normalizePreferences(rawPrefs);
  const since = now - DAY_MS;
  const recentSent = actions.filter((a) => {
    const at = Date.parse(a?.at ?? "");
    return Number.isFinite(at) && at >= since && !String(a?.playbook ?? "").startsWith("auto-slice:") && (
      (a.kind === "nudge" && a.status === "sent")
      || (a.kind === "review" && a.status === "done")
    );
  });
  const sliceActionsToday = prefs.autonomousActions.filter((a) => {
    const at = Date.parse(a?.at ?? "");
    return Number.isFinite(at) && at >= since && !a.reverted;
  });
  const handledToday = recentSent.length + sliceActionsToday.length;
  const denominator = handledToday + Math.max(0, openQuestionCount);
  const autonomyPercent = denominator > 0 ? Math.round((handledToday / denominator) * 100) : 0;

  const recentActions = [
    ...prefs.autonomousActions.slice(-5).reverse().map((item) => ({
      id: item.id,
      at: item.at,
      slice: item.slice,
      sliceLabel: item.slice === "auto_admin_when_green" ? "Auto Admin-merge" : (item.slice ? (SAFE_SLICES[item.slice]?.label ?? item.slice) : "Routine"),
      threadKey: item.threadKey,
      summary: item.summary,
      reverted: item.reverted === true,
      vetoed: item.reverted === true,
      canVeto: !item.reverted && Boolean(item.slice)
    })),
    ...recentSent.slice(0, 5).map((act) => ({
      id: act.id,
      at: act.at,
      slice: null,
      sliceLabel: act.playbook ?? act.kind ?? "Supervisor",
      threadKey: act.threadKey ?? null,
      summary: clampText(redactSecrets(act.reason || act.detail || act.playbook || "Handled routine check"), 140),
      reverted: false,
      vetoed: false,
      canVeto: false
    }))
  ].slice(0, 6);

  const activeAutoSlices = Object.entries(prefs.autoSlices)
    .filter(([, mode]) => mode === "auto")
    .map(([key]) => ({ id: key, label: SAFE_SLICES[key]?.label ?? key }));

  return {
    handledToday,
    handledCount: handledToday,
    totalDecisions: denominator,
    autonomyPercent,
    autonomousPercent: autonomyPercent,
    mergePolicy: prefs.mergePolicy,
    cadence: prefs.cadence,
    activeAutoSlices,
    recentActions
  };
}

// The cards the deck's summaries are built from (buildSupervisorDeck): the
// ones that wait on the owner, plus preference cards. Finished notices stay
// in deck.cards for Context and archive, never in a summary.
export function summaryCards(cards = []) {
  return (Array.isArray(cards) ? cards : []).filter((card) => card && card.needsYou !== false);
}

export function buildCatchUpSummary(cards = [], activeSummary = null) {
  const actionable = cards.filter((c) => c.kind !== "preference");
  // A merge card whose PR evidence is not live (freshness.js readyLive:
  // false) is not counted as ready now.
  const readyCount = actionable.filter((c) => c.kind === "merge_ready" && c.readyLive !== false).length;
  const unverifiedCount = actionable.filter((c) => c.kind === "merge_ready" && c.readyLive === false).length;
  const decisionCount = actionable.length - readyCount - unverifiedCount;
  const parts = [];
  if (readyCount > 0) parts.push(`${readyCount} PR${readyCount === 1 ? "" : "s"} ready to merge`);
  if (unverifiedCount > 0) parts.push(`${unverifiedCount} PR${unverifiedCount === 1 ? "" : "s"} last seen ready, not rechecked`);
  if (decisionCount > 0) parts.push(`${decisionCount} decision${decisionCount === 1 ? "" : "s"} waiting on you`);
  if (parts.length > 0) {
    return `${parts.join(" and ")}.`;
  }
  if (activeSummary) {
    if (activeSummary.running > 0 || activeSummary.waitingCi > 0) {
      const sub = [];
      if (activeSummary.running > 0) sub.push(`${activeSummary.running} running`);
      if (activeSummary.waitingCi > 0) sub.push(`${activeSummary.waitingCi} on CI`);
      return `All clear—${sub.join(" · ")}, nothing needs your input right now.`;
    }
  }
  return "All clear—no coding sessions need you right now.";
}

function isJunkProjectToken(token) {
  return isJunkProjectName(token);
}

function applyProjectAlias(name, aliases = null) {
  const clean = String(name ?? "").trim().replace(/^#/, "");
  if (!clean) return "general";
  return normalizeProjectAlias(clean, aliases) || "general";
}

function extractProjectFromPath(rawPath) {
  return extractProjectFromCwd(rawPath);
}

const GENERIC_CONTAINER_PROJECT_KEYS = new Set(["buildbetter", "openagi", "general"]);

export const SANDBOX_BWRAP_GROUP_KEY = "infra:sandbox-bwrap";
const SANDBOX_BWRAP_FAILURE_RE = /\bbwrap\b|no\s+permissions?\s+to\s+create\s+(?:a\s+)?new\s+namespace|bubblewrap|unprivileged\s+user\s+namespaces?|user\s+namespace\s+(?:creation|permission)|operation\s+not\s+permitted[^\n]{0,80}namespace/i;

export function isSandboxBwrapFailure(question = null, card = null) {
  if (String(question?.dedupeKey ?? card?.dedupeKey ?? "").trim().toLowerCase() === SANDBOX_BWRAP_GROUP_KEY) {
    return true;
  }
  const combined = [
    question?.title,
    question?.body,
    question?.askContext,
    question?.card,
    question?.meta?.error,
    card?.headline,
    card?.summary,
    card?.decisionFact
  ].filter(Boolean).join(" ");
  return Boolean(combined && SANDBOX_BWRAP_FAILURE_RE.test(combined));
}

function escapeProjectRegex(str) {
  return String(str ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compactProjectKey(str) {
  return String(str ?? "").trim().replace(/^#/, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function projectTokenMatches(haystack, token) {
  const clean = String(token ?? "").trim();
  if (!clean || clean.length < 2 || !haystack) return false;
  if (clean.includes("/") || clean.includes("#")) {
    return haystack.toLowerCase().includes(clean.toLowerCase());
  }
  try {
    return new RegExp(`(?:^|[^a-z0-9])${escapeProjectRegex(clean)}(?:$|[^a-z0-9])`, "i").test(haystack);
  } catch {
    return haystack.toLowerCase().includes(clean.toLowerCase());
  }
}

function repoFromOrgProject(proj) {
  if (typeof proj?.repo === "string" && /^[^/\s]+\/[^/\s]+$/.test(proj.repo.trim())) {
    return proj.repo.trim();
  }
  for (const m of Array.isArray(proj?.matchers) ? proj.matchers : []) {
    if (typeof m === "string" && /^[^/\s]+\/[^/\s]+$/.test(m.trim())) {
      return m.trim();
    }
  }
  return null;
}

// Resolves a question/card's canonical project name against organization.projects[]
// (name, repo, matchers, aliases) so every card and projected question shares the
// exact same canonical pinned project name instead of raw repo slugs or container
// buckets like openAGI / BuildBetter swallowing subprojects such as Paid Ads or Strictly.
export function resolveCanonicalCardProject(
  question = null,
  { organizationProjects = [], thread = null, projectAliases = null, orgOverride = null } = {}
) {
  const effectiveAliases = projectAliases ?? orgOverride?.projectAliases ?? null;
  const effectiveOrgOverride = orgOverride ?? (effectiveAliases ? { projectAliases: effectiveAliases } : null);
  const orgList = Array.isArray(organizationProjects)
    ? organizationProjects.filter((p) => p && typeof p.name === "string" && p.name.trim())
    : [];

  const matchByDirectToken = (rawValue) => {
    const clean = String(rawValue ?? "").trim().replace(/^#/, "");
    if (!clean || isJunkProjectToken(clean)) return null;
    const cleanLower = clean.toLowerCase();
    const cleanCompact = compactProjectKey(clean);
    if (!cleanCompact) return null;
    let best = null;
    let bestScore = -1;
    for (const proj of orgList) {
      const name = proj.name.trim();
      const nameLower = name.toLowerCase();
      const nameCompact = compactProjectKey(name);
      const cfgRepo = repoFromOrgProject(proj)?.toLowerCase() ?? null;
      const cfgRepoLeaf = cfgRepo ? cfgRepo.split("/").pop() : null;
      const aliases = Array.isArray(proj.aliases) ? proj.aliases : [];
      const matchers = Array.isArray(proj.matchers) ? proj.matchers : [];
      const pinnedBonus = proj.pinned === true ? 10 : 0;
      const specificBonus = GENERIC_CONTAINER_PROJECT_KEYS.has(nameCompact) ? 0 : 20;
      let score = -1;
      if (cleanLower === nameLower || cleanCompact === nameCompact) {
        score = 100 + specificBonus + pinnedBonus;
      } else if (cfgRepo && (cleanLower === cfgRepo || (cfgRepoLeaf && (cleanLower === cfgRepoLeaf || cleanCompact === compactProjectKey(cfgRepoLeaf))))) {
        score = 95 + specificBonus + pinnedBonus;
      } else {
        for (const token of [...aliases, ...matchers]) {
          const t = String(token ?? "").trim();
          if (!t || t.length < 2) continue;
          const tLower = t.toLowerCase();
          const tCompact = compactProjectKey(t);
          if (cleanLower === tLower || (tCompact && cleanCompact === tCompact)) {
            score = Math.max(score, 90 + specificBonus + pinnedBonus);
          } else if (projectTokenMatches(clean, t)) {
            score = Math.max(score, 75 + specificBonus + pinnedBonus + Math.min(10, t.length));
          }
        }
      }
      if (score > bestScore) {
        bestScore = score;
        best = name;
      }
    }
    return best;
  };

  // Explicit per-thread owner assignment wins first (canonicalized through org projects if possible).
  const overrideProj = typeof orgOverride?.project === "string" ? orgOverride.project.trim().replace(/^#/, "") : "";
  if (overrideProj && overrideProj.toLowerCase() !== "general") {
    return matchByDirectToken(overrideProj) ?? applyProjectAlias(overrideProj, effectiveAliases);
  }

  if (orgList.length > 0) {
    const prRef = String(
      question?.prRef ?? thread?.pr?.ref ?? thread?.prRefs?.[0] ?? question?.contextSnapshot?.pr?.ref ?? ""
    ).trim();
    const parsedPr = parsePrRef(prRef);
    const prRepoLower = parsedPr?.repo?.toLowerCase() ?? null;
    const prNum = parsedPr?.number ?? null;
    const explicitRepoLower = String(
      question?.repo ?? thread?.repo ?? question?.contextSnapshot?.repo ?? prRepoLower ?? ""
    ).trim().toLowerCase() || null;
    const rawProject = String(question?.project ?? thread?.project ?? "").trim().replace(/^#/, "");
    const rawWorkspace = String(question?.workspace ?? thread?.workspace ?? question?.contextSnapshot?.workspace ?? "").trim();
    const paseoProjectName = String(thread?.meta?.paseoProjectName ?? "").trim();
    const cwdProject = extractProjectFromPath(
      thread?.cwd ?? thread?.meta?.paseoProjectRoot ?? thread?.meta?.paseoCwd ?? thread?.meta?.agentLabels?.["migration.originalCwd"] ?? question?.cwd ?? null
    );
    const titleHaystack = [
      question?.title,
      question?.headline,
      thread?.title,
      thread?.pr?.title,
      thread?.branch,
      prRef,
      rawWorkspace,
      rawProject
    ].filter(Boolean).join(" | ");
    const bodyHaystack = [
      question?.body,
      question?.summary,
      question?.askContext
    ].filter(Boolean).join(" | ").slice(0, 1200);

    const directCandidates = [rawProject, rawWorkspace, paseoProjectName, cwdProject]
      .filter((v) => v && !isJunkProjectToken(v));

    let bestName = null;
    let bestScore = 0;

    for (const proj of orgList) {
      const name = proj.name.trim();
      const nameLower = name.toLowerCase();
      const nameCompact = compactProjectKey(name);
      const isGeneric = GENERIC_CONTAINER_PROJECT_KEYS.has(nameCompact);
      const pinnedBonus = proj.pinned === true ? 10 : 0;
      const cfgRepoLower = repoFromOrgProject(proj)?.toLowerCase() ?? null;
      const cfgRepoLeaf = cfgRepoLower ? cfgRepoLower.split("/").pop() : null;
      const cfgRepoLeafCompact = cfgRepoLeaf ? compactProjectKey(cfgRepoLeaf) : null;
      const rawTokens = [
        ...(Array.isArray(proj.aliases) ? proj.aliases : []),
        ...(Array.isArray(proj.matchers) ? proj.matchers : []),
        name
      ].map((t) => String(t ?? "").trim()).filter((t) => t.length >= 2);

      let score = 0;

      // 1. Direct identity match on project / workspace / paseoProjectName / cwd leaf.
      for (const cand of directCandidates) {
        const cLower = cand.toLowerCase();
        const cCompact = compactProjectKey(cand);
        if (!cCompact) continue;
        const baseDirect = isGeneric ? 45 : 120;
        if (cLower === nameLower || cCompact === nameCompact) {
          score = Math.max(score, baseDirect + pinnedBonus);
        } else if (cfgRepoLower && (cLower === cfgRepoLower || cLower === cfgRepoLeaf || (cfgRepoLeafCompact && cCompact === cfgRepoLeafCompact))) {
          score = Math.max(score, baseDirect + pinnedBonus);
        } else {
          for (const t of rawTokens) {
            const tl = t.toLowerCase();
            const tc = compactProjectKey(t);
            if (isGeneric && GENERIC_CONTAINER_PROJECT_KEYS.has(tc)) continue;
            if (cLower === tl || (tc && cCompact === tc)) {
              score = Math.max(score, (isGeneric ? 42 : 118) + pinnedBonus);
            } else if (!isGeneric && projectTokenMatches(cand, t)) {
              score = Math.max(score, 108 + pinnedBonus + Math.min(10, t.length));
            }
          }
        }
      }

      // 2. Repo match from PR ref or thread/question repo.
      if (cfgRepoLower) {
        if (prRepoLower && cfgRepoLower === prRepoLower) {
          score = Math.max(score, (isGeneric ? 40 : 115) + pinnedBonus);
        } else if (explicitRepoLower && cfgRepoLower === explicitRepoLower) {
          score = Math.max(score, (isGeneric ? 38 : 110) + pinnedBonus);
        }
      }

      // 3. Matcher / alias / name match in title, branch, PR ref, workspace, body.
      for (const t of rawTokens) {
        const tl = t.toLowerCase();
        const tc = compactProjectKey(t);
        if (tl === "buildbetter" || tl === "buildbetter-app/buildbetter" || tl === "general") continue;
        if (isGeneric && GENERIC_CONTAINER_PROJECT_KEYS.has(tc)) {
          if (titleHaystack && projectTokenMatches(titleHaystack, t)) {
            score = Math.max(score, 30 + pinnedBonus);
          }
          continue;
        }
        if (prNum && (tl === String(prNum) || tl.endsWith(`#${prNum}`))) {
          score = Math.max(score, 130 + pinnedBonus);
          continue;
        }
        if (titleHaystack && projectTokenMatches(titleHaystack, t)) {
          score = Math.max(score, (isGeneric ? 35 : 95) + pinnedBonus + Math.min(15, t.length));
        } else if (bodyHaystack && projectTokenMatches(bodyHaystack, t)) {
          score = Math.max(score, (isGeneric ? 25 : 75) + pinnedBonus + Math.min(10, t.length));
        }
      }

      if (score > bestScore) {
        bestScore = score;
        bestName = name;
      }
    }

    if (bestName && bestScore > 0) {
      return bestName;
    }
  }

  return deriveCardProject(question, thread, effectiveOrgOverride);
}

export function deriveCardProject(card = null, thread = null, orgOverride = null) {
  const aliases = orgOverride?.projectAliases ?? null;
  const overrideProj = typeof orgOverride?.project === "string" ? orgOverride.project.trim().replace(/^#/, "") : "";
  if (overrideProj && overrideProj.toLowerCase() !== "general") return applyProjectAlias(overrideProj, aliases);
  const explicit = typeof card?.project === "string" ? card.project.trim().replace(/^#/, "") : "";
  if (explicit && !isJunkProjectToken(explicit)) return applyProjectAlias(explicit, aliases);
  const rawLabels = Array.isArray(thread?.meta?.paseoLabels) ? thread.meta.paseoLabels : [];
  for (const label of rawLabels) {
    const slash = String(label ?? "").indexOf("/");
    if (slash > 0) {
      const prefix = String(label).slice(0, slash).trim();
      if (prefix && !isJunkProjectToken(prefix) && prefix.toLowerCase() !== "infrastructure") {
        return applyProjectAlias(prefix, aliases);
      }
    }
  }
  const repo = String(card?.repo ?? thread?.repo ?? "").trim();
  if (repo) {
    const seg = repo.split("/").filter(Boolean).at(-1);
    if (seg && !isJunkProjectToken(seg)) return applyProjectAlias(seg, aliases);
  }
  const paseoProjectName = String(thread?.meta?.paseoProjectName ?? "").trim();
  if (paseoProjectName && !isJunkProjectToken(paseoProjectName)) {
    return applyProjectAlias(paseoProjectName, aliases);
  }
  const origCwd = thread?.meta?.agentLabels?.["migration.originalCwd"] ?? null;
  for (const candidate of [thread?.cwd, thread?.meta?.paseoProjectRoot, thread?.meta?.paseoCwd, origCwd, card?.cwd, card?.workspace, thread?.workspace]) {
    const extracted = extractProjectFromPath(candidate);
    if (extracted) return applyProjectAlias(extracted, aliases);
  }
  const agentTheme = String(thread?.meta?.agentLabels?.theme ?? thread?.meta?.theme ?? "").trim();
  if (agentTheme && !isJunkProjectToken(agentTheme) && agentTheme.toLowerCase() !== "misc") {
    return applyProjectAlias(agentTheme, aliases);
  }
  return "general";
}

function cleanSubAreaSlug(raw) {
  const clean = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^#/, "")
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/\/{2,}/g, "/")
    .replace(/^[-/]+|[-/]+$/g, "");
  if (!clean || OPAQUE_SESSION_ID_RE.test(clean) || clean === "general" || clean === "workspace") return null;
  return clean.slice(0, 32);
}

export function deriveActorLabel(row = null, thread = null) {
  const rawKind = String(thread?.kind ?? row?.kind ?? parsePaseoThreadKey(row?.key ?? thread?.key)?.kind ?? "").trim().toLowerCase();
  const isPaseo = rawKind === "paseo" || Boolean(parsePaseoThreadKey(row?.key ?? thread?.key));
  const providerRaw = String(thread?.meta?.provider ?? row?.provider ?? rawKind).trim();
  const providerLeaf = providerRaw.includes("/") ? providerRaw.split("/")[0] : providerRaw;
  const engine = (providerLeaf && providerLeaf !== "paseo" ? providerLeaf : null)
    ?? (thread?.openChat?.app && thread.openChat.app !== "paseo" ? thread.openChat.app : null)
    ?? (isPaseo ? "paseo" : rawKind || null);
  const model = clampText(String(thread?.meta?.model ?? row?.model ?? "").trim(), 48) || null;
  const hostVia = isPaseo
    ? "Paseo"
    : (rawKind === "conductor"
        ? "Conductor"
        : (rawKind === "codex"
            ? "Codex"
            : (rawKind === "claude"
                ? "Claude Code"
                : (rawKind === "antigravity" ? "Antigravity" : null))));
  const head = [engine, model && !engine?.includes(model) ? model : null].filter(Boolean).join(" · ");
  if (!head) return hostVia ?? null;
  if (hostVia && hostVia.toLowerCase() !== engine?.toLowerCase()) {
    return `${head} via ${hostVia}`;
  }
  return head;
}

export function deriveSubchannel(row = null, thread = null, explicitProject = null, orgOverride = null) {
  const proj = cleanSubAreaSlug(explicitProject || deriveCardProject(row, thread, orgOverride)) || "general";
  if (typeof orgOverride?.theme === "string" && orgOverride.theme.trim()) {
    const cleaned = cleanSubAreaSlug(orgOverride.theme);
    if (cleaned && cleaned !== proj) {
      return cleaned.includes("/") ? cleaned : `${proj}/${cleaned}`;
    }
  }
  const explicitSub = typeof (row?.subchannel ?? thread?.meta?.subchannel) === "string"
    ? row?.subchannel ?? thread?.meta?.subchannel
    : null;
  if (explicitSub) {
    const cleaned = cleanSubAreaSlug(explicitSub);
    if (cleaned) {
      return cleaned.includes("/") ? cleaned : `${proj}/${cleaned}`;
    }
  }
  const theme = cleanSubAreaSlug(row?.theme ?? thread?.theme ?? thread?.meta?.theme);
  if (theme && theme !== proj) {
    return theme.includes("/") ? theme : `${proj}/${theme}`;
  }
  const rawLabels = Array.isArray(thread?.meta?.paseoLabels) ? thread.meta.paseoLabels : [];
  for (const label of rawLabels) {
    const trimmed = String(label ?? "").trim();
    const slash = trimmed.indexOf("/");
    if (slash > 0) {
      const leaf = cleanSubAreaSlug(trimmed.slice(slash + 1));
      if (leaf && leaf !== proj) return `${proj}/${leaf}`;
    }
  }
  const rawCwd = String(thread?.cwd ?? thread?.meta?.paseoCwd ?? row?.cwd ?? "").trim().replace(/\/+$/, "");
  if (rawCwd) {
    const wtMatch = /\/(?:\.paseo|paseo)\/worktrees\/([^/]+)\/([^/]+)/i.exec(rawCwd)
      ?? /\/conductor\/workspaces\/([^/]+)\/([^/]+)/i.exec(rawCwd);
    if (wtMatch?.[2]) {
      const wt = cleanSubAreaSlug(wtMatch[2]);
      if (wt && wt !== proj) return `${proj}/${wt}`;
    }
    const base = cleanSubAreaSlug(rawCwd.split("/").filter(Boolean).at(-1));
    if (base && base !== proj && rawCwd.toLowerCase().includes(`/${proj}/`)) {
      return `${proj}/${base}`;
    }
  }
  return null;
}

export function deriveBoardLabels({
  row = null,
  thread = null,
  question = null,
  prRef = null,
  prState = null,
  ciState = null,
  subchannel = null,
  blockingCount = 0
} = {}) {
  const out = [];
  const seen = new Set();
  const push = (key, value) => {
    const k = String(key ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
    const v = String(value ?? "").trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9_./#-]/g, "");
    if (!k || !v) return;
    const token = `${k}=${v}`.slice(0, 64);
    if (seen.has(token)) return;
    seen.add(token);
    out.push(token);
  };

  const watchGroup = row?.watch?.group ?? null;
  const rawState = String(row?.state ?? thread?.agentStatus ?? "").toLowerCase();
  if (blockingCount > 0 || question?.kind === "blocked" || ciState === "FAILURE" || ciState === "ERROR" || row?.health === "red" || watchGroup === "blocked") {
    push("state", "blocked");
  } else if (watchGroup === "you" || question?.status === "open" || rawState === "waiting" || rawState === "needs-human") {
    push("state", "waiting");
  } else if (question?.kind === "ready" || rawState === "ready-needs-human") {
    push("state", "ready");
  } else if (row?.agentStatus === "running" || rawState === "running" || watchGroup === "working") {
    push("state", "running");
  } else if (rawState && rawState !== "unknown") {
    push("state", rawState);
  }

  const providerRaw = String(thread?.meta?.provider ?? row?.provider ?? thread?.kind ?? row?.kind ?? "").trim();
  const agentLeaf = providerRaw.includes("/") ? providerRaw.split("/")[0] : providerRaw;
  if (agentLeaf) push("agent", agentLeaf);

  const parsedPr = parsePrRef(prRef ?? row?.pr?.ref ?? thread?.prRefs?.[0]);
  if (parsedPr?.number) push("pr", `#${parsedPr.number}`);

  const resolvedPrState = String(prState ?? row?.pr?.state ?? question?.contextSnapshot?.pr?.state ?? "").toUpperCase();
  const prIsSettled = SETTLED_PR.has(resolvedPrState);
  const ci = prIsSettled ? "" : String(ciState ?? row?.pr?.ci?.state ?? "").toUpperCase();
  if (ci === "SUCCESS") push("ci", "passing");
  else if (ci === "FAILURE" || ci === "ERROR") push("ci", "failing");
  else if (ci === "PENDING" || ci === "IN_PROGRESS") push("ci", "pending");

  if (subchannel && subchannel.includes("/")) {
    push("area", subchannel.split("/").slice(1).join("/"));
  }
  return out;
}

export function computeBlockingImpact({
  threadKey = null,
  prRef = null,
  branch = null,
  rowsByKey = new Map(),
  blockingResolver = null
} = {}) {
  const taskImpact = typeof blockingResolver === "function" && threadKey
    ? (blockingResolver(threadKey) ?? { count: 0, blockingTitles: [] })
    : { count: 0, blockingTitles: [] };
  const taskCount = Number.isFinite(taskImpact?.count) ? Math.max(0, taskImpact.count) : 0;
  const titles = Array.isArray(taskImpact?.blockingTitles) ? taskImpact.blockingTitles.filter(Boolean) : [];

  let peerWaitingCount = 0;
  for (const [k, r] of rowsByKey ?? []) {
    if (!k || !r || k === threadKey || r.muted) continue;
    const samePr = Boolean(prRef && r.pr?.ref && r.pr.ref === prRef);
    const sameBranch = Boolean(branch && r.branch && r.branch === branch);
    if (!samePr && !sameBranch) continue;
    const waitingLike = r.watch?.group === "waiting" || r.watch?.group === "blocked" || r.state === "waiting" || r.health === "red";
    if (waitingLike) peerWaitingCount += 1;
  }

  const blockingCount = taskCount + peerWaitingCount;
  if (blockingCount <= 0) return { blockingCount: 0, blockingSummary: null };
  if (taskCount > 0) {
    const sample = titles[0] ? ` (${clampText(titles[0], 42)})` : "";
    return {
      blockingCount,
      blockingSummary: `Blocking ${blockingCount} downstream item${blockingCount === 1 ? "" : "s"}${sample}`
    };
  }
  const target = prRef || branch || "downstream work";
  return {
    blockingCount,
    blockingSummary: `Blocking ${peerWaitingCount} waiting session${peerWaitingCount === 1 ? "" : "s"} on ${target}`
  };
}

export const SAME_DECISION_GROUP_RED_LINE_RE = /\b(?:merg(?:e|es|ed|ing)|admin\s+merge|deploy(?:s|ed|ing|ment)?|releas(?:e|es|ed|ing)|publish(?:es|ed|ing)?|ship\s+(?:it|this|to\s+prod)|prod(?:uction)?\s+(?:push|cut|release|deploy)|spend(?:ing)?|paid|billing|credits?|purchas(?:e|es|ed|ing)|charge|invoice|subscription|pricing|top[- ]?up|grant\s+(?:mcp\s+|repo\s+|admin\s+)?access|permission(?:s)?|secret|credential|api\s*key|token|delet(?:e|es|ed|ing|ion)|destroy|wipe|drop\s+table|force[- ]push|send\s+(?:an?\s+)?(?:email|imessage|sms|text|message\s+to)|reply\s+to\s+(?:the\s+)?customer|external\s+send|post\s+publicly|submit\s+to\s+(?:the\s+)?(?:app\s+store|marketplace|slack))\b|--admin\b/i;

const NON_GROUPABLE_QUESTION_KINDS = new Set(["ready", "prompt", "preference", "approval"]);
const NON_GROUPABLE_CARD_KINDS = new Set(["ready", "merge_ready", "pr_ready", "permission", "preference"]);
const GROUP_IGNORED_OPTIONS = new Set(["dismiss", "later", "open thread", "not now", "got it"]);

export function isSameDecisionGroupable(card, question) {
  if (!card || !question) return false;
  if (card.needsYou === false) return false;
  const cKind = String(card.kind ?? "").trim().toLowerCase();
  const qKind = String(question.kind ?? "").trim().toLowerCase();
  // Note: buildSupervisorCard maps generic `agent-ask` cards to card.kind="approval"
  // as a UI bucket, so semantic kind is checked on question.kind while card.kind
  // blocks merge/PR/permission/preference cards.
  if (NON_GROUPABLE_CARD_KINDS.has(cKind) || NON_GROUPABLE_QUESTION_KINDS.has(qKind)) return false;
  if (card.mergeAsk === true || question.mergeAsk === true) return false;
  if (card.risky === true || question.risky === true) return false;
  if (question.meta?.goalContractId) return false;
  if (card.prRef || question.prRef) return false;
  const text = [
    card.headline,
    card.decisionHeadline,
    question.title,
    question.body,
    ...(Array.isArray(card.options) ? card.options : []),
    ...(Array.isArray(question.options) ? question.options : [])
  ].filter(Boolean).join(" ");
  if (SAME_DECISION_GROUP_RED_LINE_RE.test(text)) return false;
  return true;
}

export function normalizedOptionSignature(card, question) {
  const raw = Array.isArray(card?.options) && card.options.length > 0
    ? card.options
    : (Array.isArray(question?.options) ? question.options : []);
  const norm = [...new Set(
    raw
      .map((opt) => String(opt ?? "").trim().toLowerCase())
      .filter((opt) => opt && !GROUP_IGNORED_OPTIONS.has(opt))
  )].sort();
  if (norm.length < 2) return null;
  return JSON.stringify(norm);
}

export function buildSupervisorDeck(
  state,
  { preferences = null, now = Date.now(), threadsByKey = new Map(), prsByKey = new Map(), prCatalog = null, knownRows = new Map(), knownRepos = null, knownPrRefs = null, blockingResolver = null, projectAliases = null, organizationProjects = null, threadAssignments = null, activeGoalResolver = null, onCardError = null } = {}
) {
  const prefs = normalizePreferences(preferences ?? state?.preferences);
  const snapshot = state?.snapshot ?? null;
  const rowsByKey = new Map();
  for (const [k, r] of knownRows ?? []) if (k && r) rowsByKey.set(k, r);
  for (const r of snapshot?.threads ?? []) if (r?.key) rowsByKey.set(r.key, r);
  const actions = Array.isArray(state?.actions) ? state.actions : [];
  const questions = Array.isArray(state?.questions) ? state.questions : [];
  const orgProjects = Array.isArray(organizationProjects)
    ? organizationProjects
    : (Array.isArray(state?.organization?.projects) ? state.organization.projects : []);
  const assignments = threadAssignments ?? state?.organization?.threadAssignments ?? null;
  const aliasOverride = projectAliases ? { projectAliases } : null;
  const orgOverrideForThread = (threadKey) => {
    const rawAssign = threadKey && assignments && typeof assignments === "object" ? assignments[threadKey] : null;
    const assigned = typeof rawAssign === "string"
      ? { project: rawAssign }
      : (rawAssign && typeof rawAssign === "object" ? rawAssign : null);
    if (!assigned && !projectAliases) return null;
    return { ...(assigned ?? {}), ...(projectAliases ? { projectAliases } : {}) };
  };

  const deckKnownRepos = new Set(knownRepos ?? []);
  const deckKnownPrRefs = new Set();
  for (const ref of knownPrRefs ?? []) addKnownPrRef(deckKnownPrRefs, ref);
  const prsByLowerRef = new Map();
  for (const [k, v] of prsByKey ?? []) {
    const ref = v?.ref ?? (parsePrRef(k) ? k : null);
    if (ref) prsByLowerRef.set(String(ref).trim().toLowerCase(), v);
  }
  addKnownFromSources(deckKnownRepos, deckKnownPrRefs, { prsByKey, rowsByKey, threadsByKey });
  for (const pr of [...(Array.isArray(snapshot?.openPrs) ? snapshot.openPrs : []), ...(Array.isArray(state?.openPrs) ? state.openPrs : [])]) {
    const ref = typeof pr === "string" ? pr : (pr?.ref ?? pr?.prRef ?? (pr?.repo && pr?.number ? `${pr.repo}#${pr.number}` : null));
    addKnownPrRef(deckKnownPrRefs, ref);
    const pRepo = parsePrRef(ref)?.repo;
    if (pRepo) deckKnownRepos.add(pRepo);
  }
  for (const q of questions) {
    addKnownPrRef(deckKnownPrRefs, q?.prRef);
    addKnownPrRef(deckKnownPrRefs, q?.contextSnapshot?.pr?.ref);
    const qRepo = parsePrRef(q?.prRef)?.repo
      ?? q?.contextSnapshot?.repo
      ?? parsePrRef(q?.contextSnapshot?.pr?.ref)?.repo
      ?? null;
    if (qRepo) deckKnownRepos.add(qRepo);
  }

  const questionById = new Map(questions.filter((q) => q?.id).map((q) => [q.id, q]));
  // A "Got it" completion often repeats the identical PR review the
  // owning chat just asked for. Keep both records, count only the choice.
  const reviewKeys = new Set(questions.filter((q) =>
    q?.status === "open" && q.threadKey && q.prRef && (q.kind === "ready" || q.mergeAsk)
    && needsOwnerDecision(q) && !q.suppressed
  ).map((q) => q.threadKey + "|" + q.prRef.toLowerCase()));
  const allQuestionCards = questions
    .filter((q) => {
      if (q.kind === "completed" && q.threadKey && q.prRef && q.options?.length === 1 && q.options[0] === "Got it"
        && reviewKeys.has(q.threadKey + "|" + q.prRef.toLowerCase())
        && /\b(?:approving review|review required|approval to merge)\b/i.test(q.body)
        && !q.meta?.ownerGate && !q.meta?.wall && !hasFollowupChoice(q)) return false;
      const row = q.threadKey ? rowsByKey.get(q.threadKey) : null;
      const thread = q.threadKey ? threadsByKey.get(q.threadKey) : null;
      if (!["completed", "owner-step"].includes(q.kind) && isClosedOrContradictoryDecision(q, thread ?? row)) return false;
      const fallbackRepo = row?.repo ?? thread?.repo ?? q.contextSnapshot?.repo ?? parsePrRef(q.prRef ?? row?.pr?.ref)?.repo ?? null;
      const explicitRef = extractExplicitQuestionPrRef(q, fallbackRepo, { knownRepos: deckKnownRepos, knownPrRefs: deckKnownPrRefs });
      const lookupRef = explicitRef ?? q.prRef ?? row?.pr?.ref ?? null;
      const livePr = (lookupRef ? prsByLowerRef.get(String(lookupRef).trim().toLowerCase()) : null) ?? row?.pr ?? null;
      return isQuestionLiveForDeck(q, row, prefs, { pr: livePr });
    })
    // One card that cannot be built is left out (onCardError hears why);
    // it never takes the whole deck, and the state route, down with it.
    .flatMap((q) => {
      try {
        const primaryKey = q.threadKey ?? q.threadKeys?.[0] ?? null;
        const card = buildSupervisorCard(q, {
          rowsByKey,
          threadsByKey,
          prsByKey,
          prCatalog,
          knownSets: { repos: deckKnownRepos, prRefs: deckKnownPrRefs },
          actions,
          prefs,
          blockingResolver,
          activeGoalResolver,
          organizationProjects: orgProjects,
          projectAliases,
          orgOverride: orgOverrideForThread(primaryKey),
          now
        });
        return card ? [card] : [];
      } catch (error) {
        if (!onCardError) throw error;
        onCardError(q, error);
        return [];
      }
    })
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      const qA = questionById.get(a?.questionId ?? a?.id);
      const qB = questionById.get(b?.questionId ?? b?.id);
      const aLow = qA?.kind === "stuck" || qA?.kind === "deliver" ? 1 : 0;
      const bLow = qB?.kind === "stuck" || qB?.kind === "deliver" ? 1 : 0;
      if (aLow !== bLow) return aLow - bLow;
      return String(b.noticedAt ?? "").localeCompare(String(a.noticedAt ?? ""));
    });

  // Deduplicate actionable non-permission cards that point to the exact same
  // canonical PR (e.g. duplicate ready/follow-up cards for buildbetter#10878
  // across threads or duplicate lifecycle cards for the same PR), suppress any
  // redundant lower-priority `stuck` / `deliver` card when an actionable
  // `agent-ask` / `approval` / `merge` card already covers the same PR, AND
  // collapse duplicate `stuck` / `deliver` cards sharing `(normalizedProject,
  // normalizedSnagKey)` or `(prRef)` into a single card listing the affected
  // thread count & titles.
  const normalizeSnagKeyForCard = (srcQ, card) => {
    const kind = String(srcQ?.kind ?? "").toLowerCase();
    if (kind !== "stuck" && kind !== "deliver") return null;
    if (srcQ?.meta?.blockerKind) return `${kind}:${String(srcQ.meta.blockerKind).trim().toLowerCase()}`;
    const raw = String(card?.headline || srcQ?.title || "").toLowerCase();
    const snagMatch = /\b(?:stuck\s+on|blocked\s+on|stopped\s+on|cannot\s+deliver|nudges?\s+can['’]?t\s+get\s+through)\b([^.?!(]{0,90})/i.exec(raw);
    if (snagMatch) {
      const phrase = snagMatch[0]
        .replace(/\b\d+\b/g, "#")
        .replace(/[^a-z0-9#]+/g, " ")
        .trim();
      if (phrase) return `${kind}:${phrase}`;
    }
    const stripped = raw
      .replace(/^[^:]{1,60}:\s*/, "")
      .replace(/\b\d+\b/g, "#")
      .replace(/[^a-z0-9#]+/g, " ")
      .trim();
    return stripped ? `${kind}:${stripped.slice(0, 80)}` : null;
  };

  const lifecycleRefs = new Set(allQuestionCards
    .filter(card => card.needsYou !== false && ["merge_ready", "pr_ready"].includes(card.kind))
    .map(card => card.prRef?.toLowerCase()).filter(Boolean));
  const seenLifecyclePrs = new Set();
  const seenPrDecisions = new Map();
  const actionableCardByPr = new Map(); // canonicalPr -> richer actionable card
  const seenSnagGroups = new Map(); // groupKey -> { card, threadKeys: Set, titles: Set, questionIds: Set }
  let bwrapGroup = null; // Single grouped infra card for all sandbox/bwrap namespace failures
  const seenSignInGroups = new Map(); // signIn.dedupeKey -> { card, threadKeys: Set, titles: Set, questionIds: Set }
  const dedupedAllQuestionCards = [];
  for (const card of allQuestionCards) {
    const srcQ = questionById.get(card?.questionId ?? card?.id) ?? null;
    if (srcQ?.kind === "native-command-handoff") {
      dedupedAllQuestionCards.push(card);
      continue;
    }
    const threadHostScope = (() => {
      const tk = String(card?.threadKey ?? "");
      const m = /^(paseo:[^.]+)\./i.exec(tk);
      if (m) return m[1].toLowerCase();
      return String(card?.signIn?.host ?? "").trim().toLowerCase();
    })();
    const signInKey = card?.needsYou !== false && card?.decisionView?.kind === "sign_in" && card?.signIn?.dedupeKey
      ? `${String(card.signIn.dedupeKey).trim().toLowerCase()}|${threadHostScope}`
      : null;
    if (signInKey) {
      const cardThreadKeys = Array.isArray(card.threadKeys) && card.threadKeys.length
        ? card.threadKeys
        : (card.threadKey ? [card.threadKey] : []);
      const cardRow = card.threadKey ? rowsByKey.get(card.threadKey) : null;
      const cardTitleLabel = card.sessionTitle || cleanSessionTitle(cardRow?.title) || cleanWorkspaceName(cardRow?.workspace) || null;
      const existingSignIn = seenSignInGroups.get(signInKey);
      if (existingSignIn) {
        for (const tk of cardThreadKeys) if (tk) existingSignIn.threadKeys.add(tk);
        if (cardTitleLabel) existingSignIn.titles.add(cardTitleLabel);
        if (card.questionId) existingSignIn.questionIds.add(card.questionId);
        continue;
      }
      seenSignInGroups.set(signInKey, {
        card,
        threadKeys: new Set(cardThreadKeys.filter(Boolean)),
        titles: new Set(cardTitleLabel ? [cardTitleLabel] : []),
        questionIds: new Set(card.questionId ? [card.questionId] : [])
      });
    }
    if (isSandboxBwrapFailure(srcQ, card)) {
      const cardThreadKeys = Array.isArray(card.threadKeys) && card.threadKeys.length
        ? card.threadKeys
        : (card.threadKey ? [card.threadKey] : []);
      const cardRow = card.threadKey ? rowsByKey.get(card.threadKey) : null;
      const cardThread = card.threadKey ? (threadsByKey.get(card.threadKey) ?? cardRow) : null;
      const cardTitleLabel = card.sessionTitle || cleanSessionTitle(cardRow?.title) || cleanWorkspaceName(cardRow?.workspace) || card.threadKey || null;
      const cardProject = resolveCanonicalCardProject(
        { ...srcQ, ...card },
        { organizationProjects: orgProjects, thread: cardThread, projectAliases, orgOverride: orgOverrideForThread(card.threadKey) }
      );
      if (bwrapGroup) {
        for (const tk of cardThreadKeys) if (tk) bwrapGroup.threadKeys.add(tk);
        if (cardTitleLabel) bwrapGroup.titles.add(cardTitleLabel);
        if (cardProject && cardProject !== "general") bwrapGroup.projects.add(cardProject);
        if (card.questionId) bwrapGroup.questionIds.add(card.questionId);
        if (card.needsYou !== false && card.askType !== "fyi") bwrapGroup.card.needsYou = true;
        continue;
      }
      card.dedupeKey = SANDBOX_BWRAP_GROUP_KEY;
      card.groupKey = SANDBOX_BWRAP_GROUP_KEY;
      bwrapGroup = {
        card,
        threadKeys: new Set(cardThreadKeys.filter(Boolean)),
        titles: new Set(cardTitleLabel ? [cardTitleLabel] : []),
        projects: new Set(cardProject && cardProject !== "general" ? [cardProject] : []),
        questionIds: new Set(card.questionId ? [card.questionId] : [])
      };
      dedupedAllQuestionCards.push(card);
      continue;
    }
    const isPermissionPrompt = srcQ?.kind === "prompt" || card?.kind === "permission";
    const isStructuredChoice = srcQ?.kind === "agent-card" && Boolean(srcQ?.meta?.cardId);
    const isStuckOrDeliver = srcQ?.kind === "stuck" || srcQ?.kind === "deliver";
    const isPrLifecycleCard = ["merge_ready", "pr_ready", "ci_failed"].includes(card?.kind)
      || srcQ?.kind === "ready"
      || srcQ?.mergeAsk === true;
    const isActionablePrAsk = !isPermissionPrompt
      && !isStructuredChoice
      && !isStuckOrDeliver
      && (isPrLifecycleCard || srcQ?.kind === "agent-ask" || card?.kind === "approval");
    const hasExplicitPrRef = Boolean(srcQ?.prRef && parsePrRef(srcQ.prRef));
    const cardHasValidPrRef = typeof card?.prRef === "string" && Boolean(parsePrRef(card.prRef));
    const canonicalPr = card?.needsYou !== false
      && !isPermissionPrompt
      && !isStructuredChoice
      && (isPrLifecycleCard || hasExplicitPrRef || isStuckOrDeliver || isActionablePrAsk)
      && cardHasValidPrRef
      ? card.prRef.trim().toLowerCase()
      : null;
    if (canonicalPr) {
      const cardThreadKey = card?.threadKey || srcQ?.threadKey || null;
      if (isStuckOrDeliver && actionableCardByPr.has(canonicalPr)) {
        const richer = actionableCardByPr.get(canonicalPr);
        const extraKeys = Array.isArray(card.threadKeys) && card.threadKeys.length
          ? card.threadKeys
          : (cardThreadKey ? [cardThreadKey] : []);
        if (extraKeys.length) {
          const mergedKeys = new Set([
            ...(Array.isArray(richer.threadKeys) ? richer.threadKeys : (richer.threadKey ? [richer.threadKey] : [])),
            ...extraKeys
          ].filter(Boolean));
          if (mergedKeys.size > 0) richer.threadKeys = [...mergedKeys];
        }
        if (card.questionId) {
          const mergedQids = new Set([
            ...(Array.isArray(richer.collapsedQuestionIds) ? richer.collapsedQuestionIds : (richer.questionId ? [richer.questionId] : [])),
            card.questionId
          ].filter(Boolean));
          richer.collapsedQuestionIds = [...mergedQids];
        }
        continue;
      }
      if (isPrLifecycleCard || isStuckOrDeliver) {
        if (seenLifecyclePrs.has(canonicalPr)) {
          if (isStuckOrDeliver) {
            const existingGroup = seenSnagGroups.get(`pr:${canonicalPr}`);
            if (existingGroup) {
              for (const tk of card.threadKeys ?? (cardThreadKey ? [cardThreadKey] : [])) if (tk) existingGroup.threadKeys.add(tk);
              const tLabel = card.sessionTitle || cleanSessionTitle(rowsByKey.get(cardThreadKey)?.title) || cleanWorkspaceName(rowsByKey.get(cardThreadKey)?.workspace);
              if (tLabel) existingGroup.titles.add(tLabel);
              if (card.questionId) existingGroup.questionIds.add(card.questionId);
            }
          }
          continue;
        }
        seenLifecyclePrs.add(canonicalPr);
        if (isActionablePrAsk && !actionableCardByPr.has(canonicalPr)) actionableCardByPr.set(canonicalPr, card);
      } else {
        const body = String(srcQ?.body ?? "").trim();
        const genericPrContinuation = /^(?:should (?:i|we) |(?:may|can) (?:i|we) )?proceed (?:on|with) (?:the )?(?:pr|pull request)\s+#\d+[?.!]?$/i.test(body)
          && (srcQ?.options ?? []).every(o => /^(?:proceed|continue|wait|hold|later|dismiss|open thread)$/i.test(o));
        if (genericPrContinuation && lifecycleRefs.has(canonicalPr)) continue;
        // Sharing a PR does not make a deploy, rollout or product choice
        // interchangeable with another thread's decision.
        const source = srcQ?.askedAs?.title ?? srcQ?.title ?? card.decisionContext?.decision ?? "";
        const options = (srcQ?.askedAs?.options ?? srcQ?.options ?? []).map(String).sort();
        const key = JSON.stringify([canonicalPr, source.trim().replace(/\s+/g, " ").toLowerCase(), options]);
        const primaryThreadKey = seenPrDecisions.get(key) ?? null;
        if (primaryThreadKey && cardThreadKey && primaryThreadKey !== cardThreadKey) continue;
        if (!primaryThreadKey && cardThreadKey) seenPrDecisions.set(key, cardThreadKey);
        if (isActionablePrAsk && !actionableCardByPr.has(canonicalPr)) actionableCardByPr.set(canonicalPr, card);
      }
    }
    if (isStuckOrDeliver && !isPermissionPrompt && !isStructuredChoice) {
      const cardThread = card.threadKey ? (threadsByKey.get(card.threadKey) ?? rowsByKey.get(card.threadKey)) : null;
      const normProj = resolveCanonicalCardProject(
        { ...srcQ, ...card },
        { organizationProjects: orgProjects, thread: cardThread, projectAliases, orgOverride: orgOverrideForThread(card.threadKey) }
      ).toLowerCase();
      const snagKey = normalizeSnagKeyForCard(srcQ, card);
      const visibilityBucket = card?.needsYou === false ? "bg" : "you";
      const groupKey = snagKey ? `${visibilityBucket}|${normProj}|${snagKey}` : (canonicalPr ? `pr:${canonicalPr}` : null);
      if (groupKey) {
        const existingGroup = seenSnagGroups.get(groupKey);
        const cardThreadKeys = Array.isArray(card.threadKeys) && card.threadKeys.length ? card.threadKeys : (card.threadKey ? [card.threadKey] : []);
        const cardRow = card.threadKey ? rowsByKey.get(card.threadKey) : null;
        const cardTitleLabel = card.sessionTitle || cleanSessionTitle(cardRow?.title) || cleanWorkspaceName(cardRow?.workspace) || null;
        if (existingGroup) {
          for (const tk of cardThreadKeys) if (tk) existingGroup.threadKeys.add(tk);
          if (cardTitleLabel) existingGroup.titles.add(cardTitleLabel);
          if (card.questionId) existingGroup.questionIds.add(card.questionId);
          continue;
        }
        const entry = {
          card,
          threadKeys: new Set(cardThreadKeys.filter(Boolean)),
          titles: new Set(cardTitleLabel ? [cardTitleLabel] : []),
          questionIds: new Set(card.questionId ? [card.questionId] : [])
        };
        seenSnagGroups.set(groupKey, entry);
        if (canonicalPr) seenSnagGroups.set(`pr:${canonicalPr}`, entry);
      }
    }
    dedupedAllQuestionCards.push(card);
  }
  // Annotate any coalesced sign-in cards sharing the same (site, account).
  for (const entry of seenSignInGroups.values()) {
    if (entry.questionIds.size <= 1) continue;
    const mergedKeys = [...entry.threadKeys];
    const count = Math.max(mergedKeys.length, entry.questionIds.size);
    const titles = [...entry.titles].slice(0, 4);
    entry.card.threadKeys = mergedKeys;
    entry.card.groupedCount = count;
    entry.card.groupedThreads = titles.map((title, idx) => ({ threadKey: mergedKeys[idx] ?? title, title }));
    entry.card.affectedThreadCount = count;
    entry.card.affectedThreads = titles;
    entry.card.collapsedQuestionIds = [...entry.questionIds];
    if (entry.card.decisionView) {
      entry.card.decisionView.blocker = { ...(entry.card.decisionView.blocker ?? {}), unblocksCount: count };
    }
  }
  // Annotate any collapsed stuck/deliver cards with the merged thread count & titles.
  const annotatedGroups = new Set();
  for (const entry of seenSnagGroups.values()) {
    if (annotatedGroups.has(entry) || entry.questionIds.size <= 1) continue;
    annotatedGroups.add(entry);
    const mergedKeys = [...entry.threadKeys];
    const count = Math.max(mergedKeys.length, entry.questionIds.size);
    const titles = [...entry.titles].slice(0, 4);
    entry.card.threadKeys = mergedKeys;
    entry.card.affectedThreadCount = count;
    entry.card.affectedThreads = titles;
    entry.card.collapsedQuestionIds = [...entry.questionIds];
    const baseHead = String(entry.card.headline ?? "").trim();
    if (!/\(\d+\s+threads?\)/i.test(baseHead)) {
      entry.card.headline = clampText(
        /[?!.]$/.test(baseHead)
          ? `${baseHead.slice(0, -1)} (${count} threads)${baseHead.slice(-1)}`
          : `${baseHead} (${count} threads)`,
        140
      );
    }
    const affectedLine = titles.length > 0
      ? `Affects ${count} threads: ${titles.join(", ")}${count > titles.length ? ` (+${count - titles.length} more)` : ""}.`
      : `Affects ${count} threads.`;
    entry.card.summary = clampText(`${affectedLine} ${entry.card.summary ?? ""}`.trim(), 520);
  }
  if (bwrapGroup && bwrapGroup.questionIds.size > 1) {
    const mergedKeys = [...bwrapGroup.threadKeys];
    const count = Math.max(mergedKeys.length, bwrapGroup.questionIds.size);
    const titles = [...bwrapGroup.titles].slice(0, 6);
    const projects = [...bwrapGroup.projects].slice(0, 6);
    bwrapGroup.card.kind = "infra";
    bwrapGroup.card.kindLabel = "System";
    bwrapGroup.card.dedupeKey = SANDBOX_BWRAP_GROUP_KEY;
    bwrapGroup.card.groupKey = SANDBOX_BWRAP_GROUP_KEY;
    bwrapGroup.card.threadKeys = mergedKeys;
    bwrapGroup.card.affectedThreadCount = count;
    bwrapGroup.card.affectedThreads = titles;
    bwrapGroup.card.affectedProjects = projects;
    bwrapGroup.card.collapsedQuestionIds = [...bwrapGroup.questionIds];
    bwrapGroup.card.headline = clampText(
      `Sandbox namespace (bwrap) failure across ${count} threads`,
      140
    );
    const projPart = projects.length > 0 ? `Projects: ${projects.join(", ")}. ` : "";
    const threadPart = titles.length > 0
      ? `Affected threads (${count}): ${titles.join(", ")}${count > titles.length ? ` (+${count - titles.length} more)` : ""}.`
      : `Affects ${count} threads.`;
    bwrapGroup.card.summary = clampText(
      `${projPart}${threadPart} Multiple sessions failed to create a Linux user namespace (bwrap).`.trim(),
      520
    );
  }
  // Group non-red-line questions flagged by review as `sameDecisionAs` when
  // they come from distinct threads and share identical concrete options.
  // Merge, deploy, release, spend, access, delete, and permission asks NEVER group.
  const byQid = new Map(dedupedAllQuestionCards.filter((c) => c?.questionId).map((c) => [c.questionId, c]));
  const foldedSameDecisionIds = new Set();
  for (const card of dedupedAllQuestionCards) {
    if (!card?.questionId || foldedSameDecisionIds.has(card.questionId)) continue;
    const srcQ = questionById.get(card.questionId);
    const targetId = typeof srcQ?.sameDecisionAs === "string" ? srcQ.sameDecisionAs.trim() : "";
    if (!targetId || targetId === card.questionId || !byQid.has(targetId) || foldedSameDecisionIds.has(targetId)) continue;
    const targetCard = byQid.get(targetId);
    const targetQ = questionById.get(targetId);
    if (!isSameDecisionGroupable(card, srcQ) || !isSameDecisionGroupable(targetCard, targetQ)) continue;
    if (!card.threadKey || !targetCard.threadKey || card.threadKey === targetCard.threadKey) continue;
    const srcSig = normalizedOptionSignature(card, srcQ);
    const targetSig = normalizedOptionSignature(targetCard, targetQ);
    if (!srcSig || srcSig !== targetSig) continue;

    const targetRow = targetCard.threadKey ? rowsByKey.get(targetCard.threadKey) : null;
    const cardRow = card.threadKey ? rowsByKey.get(card.threadKey) : null;
    const targetTitle = targetCard.sessionTitle || cleanSessionTitle(targetRow?.title) || cleanWorkspaceName(targetRow?.workspace) || targetCard.threadKey;
    const cardTitle = card.sessionTitle || cleanSessionTitle(cardRow?.title) || cleanWorkspaceName(cardRow?.workspace) || card.threadKey;

    if (!Array.isArray(targetCard.groupedQuestionIds)) {
      targetCard.groupedQuestionIds = [targetCard.questionId];
      targetCard.groupedThreadKeys = [targetCard.threadKey];
      targetCard.groupedThreads = [{ questionId: targetCard.questionId, threadKey: targetCard.threadKey, title: targetTitle }];
    }
    if (!targetCard.groupedQuestionIds.includes(card.questionId)) {
      targetCard.groupedQuestionIds.push(card.questionId);
      if (!targetCard.groupedThreadKeys.includes(card.threadKey)) targetCard.groupedThreadKeys.push(card.threadKey);
      targetCard.groupedThreads.push({ questionId: card.questionId, threadKey: card.threadKey, title: cardTitle });
      targetCard.groupedCount = targetCard.groupedQuestionIds.length;
    }
    const mergedKeys = new Set([
      ...(Array.isArray(targetCard.threadKeys) ? targetCard.threadKeys : (targetCard.threadKey ? [targetCard.threadKey] : [])),
      card.threadKey
    ].filter(Boolean));
    targetCard.threadKeys = [...mergedKeys];
    foldedSameDecisionIds.add(card.questionId);
  }
  const finalQuestionCards = foldedSameDecisionIds.size > 0
    ? dedupedAllQuestionCards.filter((c) => !foldedSameDecisionIds.has(c?.questionId))
    : dedupedAllQuestionCards;

  const questionCards = finalQuestionCards.filter(
    (card) => card.needsYou !== false && (card.askType !== "fyi" || card.ownerBlocker === true)
  );

  const prefCards = buildProgressivePreferenceCards(prefs, { now });
  const resolveFinalProject = (card) => {
    const srcQ = questionById.get(card?.questionId ?? card?.id) ?? null;
    const cardThread = card.threadKey ? (threadsByKey.get(card.threadKey) ?? rowsByKey.get(card.threadKey)) : null;
    return resolveCanonicalCardProject(
      { ...(srcQ ?? {}), ...card },
      { organizationProjects: orgProjects, thread: cardThread, projectAliases, orgOverride: orgOverrideForThread(card.threadKey) }
    );
  };
  const cards = [...questionCards, ...prefCards].map(({ rank: _rank, ...card }) => ({
    ...card,
    project: resolveFinalProject(card)
  }));
  const allCards = [...groupSweepResults(finalQuestionCards), ...prefCards].map(({ rank: _rank, ...card }) => ({
    ...card,
    project: resolveFinalProject(card)
  }));

  const activeSummary = buildActiveSummary(snapshot, cards);
  const autonomy = buildAutonomySummary(actions, prefs, questionCards.length, now);
  const catchUpSummary = buildCatchUpSummary(cards, activeSummary);

  return {
    // Keep non-actionable completion cards addressable for Context/Inspect and
    // the explicit archive flow; clients filter them from Needs You by needsYou.
    cards: allCards,
    preferences: {
      autoApprove: prefs.autoApprove !== false,
      autoApproveCategories: { ...prefs.autoApproveCategories },
      mergePolicy: prefs.mergePolicy,
      allowAdminMergeOnOwnerApproval: prefs.allowAdminMergeOnOwnerApproval === true,
      defaultPermittedNudges: prefs.defaultPermittedNudges ?? "propose_only",
      followupReminderHours: prefs.followupReminderHours ?? null,
      cadence: prefs.cadence,
      checkinCooldownMinutes: prefs.checkinCooldownMinutes,
      checkinFormat: prefs.checkinFormat,
      checkinComposer: prefs.checkinComposer ?? "agent",
      // What decided the composer in force. The caller knows (it is not a
      // stored preference, so normalising drops it).
      ...(typeof preferences?.checkinComposerReason === "string" ? { checkinComposerReason: preferences.checkinComposerReason } : {}),
      defaultAgentLocation: prefs.defaultAgentLocation ?? "openagi",
      defaultAgentHost: prefs.defaultAgentHost ?? null,
      defaultProvider: prefs.defaultProvider,
      defaultPermissionMode: prefs.defaultPermissionMode,
      defaultEffort: prefs.defaultEffort,
      defaultModels: { ...prefs.defaultModels },
      providerPriority: (prefs.providerPriority ?? []).map((e) => ({ ...e })),
      paseoFailoverOwner: prefs.paseoFailoverOwner,
      providerSwitchBackDwellMinutes: prefs.providerSwitchBackDwellMinutes,
      autoSlices: { ...prefs.autoSlices }
    },
    autonomy,
    activeSummary,
    catchUpSummary
  };
}
