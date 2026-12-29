import path from "node:path";
import { readJsonFile, writeJsonAtomic, ensureDir } from "../file-utils.js";
import { isQuestionLiveForDeck, SAME_DECISION_GROUP_RED_LINE_RE } from "./cards.js";

const G2_EXTRA_RED_LINE_RE = /\b(?:oauth|captcha|browser\s+takeover|computer\s+use|grant|revoke|remove|drop|email|tweet|post|pay|billing|spend)\b/i;
const SAFE_OP_RE = /^(?:defer|hold\s+off|dismiss|later|skip|not\s+now|snooze)(?:\s|$|\/)/i;

/**
 * Deterministic safety classification for G2 glasses actions.
 * Returns "hard_red_line" for merge, deploy, release, publish, spend, access,
 * permissions, external send, delete, computer-use, or CAPTCHA actions — those
 * ALWAYS require explicit confirmation and can never be bulk-approved.
 */
export function classifyG2ActionSafety(item, choiceOrOp = null) {
  const opStr = typeof choiceOrOp === "string" ? choiceOrOp.trim() : "";
  if (opStr && (["defer", "dismiss", "snooze", "later", "skip"].includes(opStr.toLowerCase()) || SAFE_OP_RE.test(opStr))) {
    return "safe";
  }
  if (!item || typeof item !== "object") return "hard_red_line";
  if (opStr.toLowerCase() === "ship") return "hard_red_line";
  const cKind = String(item.cardKind ?? item.kind ?? "").trim().toLowerCase();
  if (item.hardRedLine === true || item.mergeAsk === true || item.risky === true) return "hard_red_line";
  if (["merge_ready", "pr_ready", "permission", "ready"].includes(cKind)) return "hard_red_line";
  const isFixCi = opStr.toLowerCase() === "fix_ci" || /\bfix\s+ci|rebase\b/i.test(opStr);
  if (item.prRef && !isFixCi && (!opStr || opStr.toLowerCase() === "primary")) return "hard_red_line";
  const fields = opStr && !["primary", "secondary"].includes(opStr.toLowerCase())
    ? [opStr, item.title, item.decisionHeadline, item.headline]
    : [item.title, item.decisionHeadline, item.headline, item.primaryLabel, item.primaryAction?.label, item.summary, item.decision, item.brief?.decision, ...(Array.isArray(item.options) ? item.options : [])];
  const text = fields.filter(v => typeof v === "string" && v.trim()).join(" ");
  if (SAME_DECISION_GROUP_RED_LINE_RE.test(text) || G2_EXTRA_RED_LINE_RE.test(text)) return "hard_red_line";
  return "safe";
}

export function extractPrStories(card) {
  const raw = Array.isArray(card?.prStories) ? card.prStories
    : Array.isArray(card?.stories) ? card.stories
      : Array.isArray(card?.userStories) ? card.userStories
        : Array.isArray(card?.brief?.prStories) ? card.brief.prStories
          : [];
  return raw.map(entry => {
    if (typeof entry === "string") return clean(entry, 100);
    if (!entry || typeof entry !== "object") return "";
    const ref = entry.prRef || entry.pr || entry.ref || "";
    const label = entry.story || entry.title || entry.summary || entry.outcome || "";
    return clean([ref, label].filter(Boolean).join(": "), 100);
  }).filter(Boolean).slice(0, 3);
}

export function buildSameDecisionGroup(card, safety) {
  if (safety !== "safe") return null;
  const ids = Array.isArray(card?.groupedQuestionIds)
    ? [...new Set(card.groupedQuestionIds.filter(id => typeof id === "string" && id.trim()).map(id => clean(id, ID_MAX)))]
    : [];
  if (ids.length <= 1) return null;
  const threads = Array.isArray(card?.groupedThreads)
    ? card.groupedThreads.slice(0, 12).map(t => ({
      questionId: clean(t?.questionId ?? "", ID_MAX),
      threadKey: clean(t?.threadKey ?? "", ID_MAX),
      title: clean(t?.title ?? "", 80)
    }))
    : [];
  return { count: ids.length, questionIds: ids, threads };
}

const VERSION = 1;
const MAX_ITEMS = 200;
const ID_MAX = 160;
const OPS = new Set(["view", "start", "next", "back", "skip", "pause", "resume"]);
const clean = (value, max = 240) => String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
const supportedOptions = options => (Array.isArray(options) ? options : [])
  .filter(value => typeof value === "string" && value && !["dismiss", "answer question", "review plan"].includes(value.toLowerCase()))
  .map(value => clean(value, 60)).slice(0, 4);

export class WalkthroughError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = "WalkthroughError";
    this.code = code;
    this.status = status;
  }
}

function fail(code, status, message) { throw new WalkthroughError(code, status, message); }

function normalizeState(raw) {
  const state = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const ids = Array.isArray(state.itemIds)
    ? [...new Set(state.itemIds.filter(id => typeof id === "string" && id.length > 0 && id.length <= ID_MAX))].slice(0, MAX_ITEMS)
    : [];
  return {
    version: VERSION,
    active: state.active === true,
    paused: state.paused === true,
    itemIds: ids,
    currentId: typeof state.currentId === "string" && state.currentId.length <= ID_MAX ? state.currentId : null,
    updatedAt: typeof state.updatedAt === "string" ? state.updatedAt : null
  };
}

export function extractG2CompiledFields(card, question = null) {
  const cd = (card?.compiledDecision && typeof card.compiledDecision === "object")
    ? card.compiledDecision
    : (question?.compiledDecision && typeof question.compiledDecision === "object" ? question.compiledDecision : null);
  if (!cd) return null;
  const cdStatusObj = cd.status && typeof cd.status === "object" ? cd.status : null;
  const hasUsableContent = cd.status === "ready" || cd.status === "auto_handled"
    || Boolean(cd.goal || cd.ask || cd.decision || cd.recommendation?.label || cd.recommendation?.summary || (Array.isArray(cd.options) && cd.options.length > 0));
  if (!hasUsableContent) return null;
  const goal = text(cd.goal, 300);
  const evidence = [
    text(cdStatusObj?.summary ?? cd.situation, 240),
    text(cdStatusObj?.done ?? cd.blocker, 220)
  ].filter(Boolean).join(" ") || null;
  const decision = text(cd.decision ?? cd.ask, 300);
  const recLabel = text(cd.recommendation?.summary || cd.recommendation?.label || "", 120);
  const recWhy = text(cd.recommendation?.why || cd.recommendation?.rationale || "", 160);
  const recommendation = recLabel && recWhy && !recLabel.toLowerCase().includes(recWhy.toLowerCase())
    ? clean(`${recLabel} — ${recWhy}`, 240)
    : (recLabel || recWhy || null);
  const options = Array.isArray(cd.options)
    ? cd.options.map(o => typeof o === "string" ? clean(o, 60) : clean(o?.label ?? o?.value ?? "", 60)).filter(Boolean).slice(0, 4)
    : [];
  const prRef = typeof cd.pr?.ref === "string" && cd.pr.ref.trim() ? clean(cd.pr.ref, 100) : null;
  const prStory = cd.pr?.ref && cd.pr?.userStory ? clean(`${cd.pr.ref}: ${cd.pr.userStory}`, 100) : null;
  const ciState = typeof cd.pr?.ciState === "string" && cd.pr.ciState.trim() ? clean(cd.pr.ciState, 24) : null;
  return { goal, evidence, decision, recommendation, options, prRef, prStory, ciState };
}

function cardItem(card) {
  if (!card || typeof card !== "object" || typeof card.id !== "string" || !card.id) return null;
  const cdFields = extractG2CompiledFields(card);
  const title = clean(card.decisionHeadline ?? card.headline ?? card.title ?? cdFields?.decision ?? "Needs your decision", 180);
  const safety = classifyG2ActionSafety(card);
  const prStories = cdFields?.prStory
    ? [cdFields.prStory, ...extractPrStories(card).filter(s => s !== cdFields.prStory)].slice(0, 3)
    : extractPrStories(card);
  const sameDecisionGroup = buildSameDecisionGroup(card, safety);
  const reviewedAt = text(card.reviewedAt ?? card.updatedAt ?? card.createdAt, 64);
  const rawOptions = cdFields?.options?.length ? cdFields.options : card.options;
  const resolvedPrRef = cdFields?.prRef ?? (typeof card.prRef === "string" ? clean(card.prRef, 100) : null);
  const resolvedCiState = cdFields?.ciState ?? (typeof card.ciState === "string" ? clean(card.ciState, 24) : null);
  const resolvedChoices = cdFields?.options?.length
    ? cdFields.options.slice(0, 5)
    : decisionChoices(card);
  return {
    id: clean(card.id, ID_MAX), kind: "card", title,
    summary: clean(cdFields?.evidence ?? card.decisionFact ?? card.summary ?? card.body ?? "Review this Supervisor card.", 500),
    questionId: typeof card.questionId === "string" ? clean(card.questionId, ID_MAX) : null,
    threadKey: typeof card.threadKey === "string" ? clean(card.threadKey, ID_MAX) : null,
    cardId: clean(card.id, ID_MAX),
    cardKind: typeof card.kind === "string" ? clean(card.kind, 60) : null,
    prRef: resolvedPrRef,
    primaryLabel: typeof card.primaryAction?.label === "string" ? clean(card.primaryAction.label, 80) : (typeof card.primaryLabel === "string" ? clean(card.primaryLabel, 80) : null),
    ciState: resolvedCiState,
    pmBrief: typeof card.pmBrief === "string" ? clean(card.pmBrief, 500) : null,
    options: supportedOptions(rawOptions),
    // Decision-ready context for voice and glasses: prefer compiledDecision
    // when available, falling back to legacy brief fields.
    goal: cdFields?.goal ?? text(card.brief?.context, 300),
    evidence: cdFields?.evidence ?? ([text(card.brief?.currentState, 220), text(card.brief?.whatChanged, 360)].filter(Boolean).join(" ") || null),
    decision: cdFields?.decision ?? text(card.brief?.decision, 300),
    recommendation: cdFields?.recommendation ?? text(card.recommendation, 240),
    choices: resolvedChoices,
    ...(prStories.length ? { prStories } : {}),
    ...(sameDecisionGroup ? { sameDecisionGroup } : {}),
    reviewedAt,
    freshness: text(card.freshness, 40),
    safety,
    autoAdvance: safety === "safe"
  };
}

function text(value, max) {
  return typeof value === "string" && value.trim() ? clean(value, max) : null;
}

// The owner's real choices on a card, in the order the card offers them.
function decisionChoices(card) {
  const labels = [card.primaryAction?.label, card.secondaryAction?.label,
    ...(Array.isArray(card.extraActions) ? card.extraActions.map(action => action?.label) : []),
    ...supportedOptions(card.options)];
  const seen = new Set();
  return labels.filter(label => typeof label === "string" && label.trim())
    .map(label => clean(label, 60))
    .filter(label => !seen.has(label.toLowerCase()) && seen.add(label.toLowerCase()))
    .slice(0, 5);
}

function questionItem(question, cards) {
  if (!question || typeof question !== "object" || typeof question.id !== "string" || !question.id) return null;
  if (cards.some(card => card.questionId === question.id)) return null;
  const cdFields = extractG2CompiledFields(null, question);
  const options = supportedOptions(cdFields?.options?.length ? cdFields.options : question.options);
  return {
    id: clean(question.id, ID_MAX), kind: "question", title: clean(question.title ?? "Needs your decision", 180),
    summary: clean(cdFields?.evidence ?? question.body ?? question.card ?? "The Supervisor is waiting for your choice.", 500),
    questionId: clean(question.id, ID_MAX),
    threadKey: typeof question.threadKey === "string" ? clean(question.threadKey, ID_MAX) : null,
    cardId: null, cardKind: null, prRef: cdFields?.prRef ?? (typeof question.prRef === "string" ? clean(question.prRef, 100) : null),
    ...(cdFields?.goal ? { goal: cdFields.goal } : {}),
    ...(cdFields?.evidence ? { evidence: cdFields.evidence } : {}),
    ...(cdFields?.decision ? { decision: cdFields.decision } : {}),
    ...(cdFields?.recommendation ? { recommendation: cdFields.recommendation } : {}),
    ...(cdFields?.prStory ? { prStories: [cdFields.prStory] } : {}),
    options,
    choices: options
  };
}

/** Build one bounded, stable Needs You list from the Supervisor's current cards. */
export function walkthroughItems(supervisorState) {
  const rawCards = Array.isArray(supervisorState?.cards) ? supervisorState.cards : [];
  const blockedQuestionIds = new Set(rawCards
    .filter(card => card && typeof card === "object" && card.needsYou === false)
    .map(card => card.questionId)
    .filter(id => typeof id === "string" && id));
  const cards = rawCards.filter(card => card?.needsYou !== false).map(cardItem).filter(Boolean);
  const rows = new Map((supervisorState?.snapshot?.threads ?? []).filter(row => row?.key).map(row => [row.key, row]));
  const preferences = supervisorState?.preferences ?? supervisorState?.snapshot?.preferences ?? null;
  const questions = (Array.isArray(supervisorState?.questions) ? supervisorState.questions : [])
    .filter(question => !blockedQuestionIds.has(question?.id))
    .filter(question => {
      if (!question || typeof question !== "object") return false;
      // Older Supervisor snapshots omitted status; treat those as open while
      // applying the same settled, superseded, and quiet-cadence predicates.
      const liveQuestion = question.status == null ? { ...question, status: "open" } : question;
      return isQuestionLiveForDeck(liveQuestion, question.threadKey ? rows.get(question.threadKey) : null, preferences);
    })
    .map(q => questionItem(q, cards)).filter(Boolean);
  const allItems = [...cards, ...questions];
  return allItems.slice(0, MAX_ITEMS);
}

function countAllWalkthroughItems(supervisorState) {
  const rawCards = Array.isArray(supervisorState?.cards) ? supervisorState.cards : [];
  const blockedQuestionIds = new Set(rawCards
    .filter(card => card && typeof card === "object" && card.needsYou === false)
    .map(card => card.questionId)
    .filter(id => typeof id === "string" && id));
  const cards = rawCards.filter(card => card?.needsYou !== false).map(cardItem).filter(Boolean);
  const rows = new Map((supervisorState?.snapshot?.threads ?? []).filter(row => row?.key).map(row => [row.key, row]));
  const preferences = supervisorState?.preferences ?? supervisorState?.snapshot?.preferences ?? null;
  const questions = (Array.isArray(supervisorState?.questions) ? supervisorState.questions : [])
    .filter(question => !blockedQuestionIds.has(question?.id))
    .filter(question => {
      if (!question || typeof question !== "object") return false;
      const liveQuestion = question.status == null ? { ...question, status: "open" } : question;
      return isQuestionLiveForDeck(liveQuestion, question.threadKey ? rows.get(question.threadKey) : null, preferences);
    })
    .map(q => questionItem(q, cards)).filter(Boolean);
  return cards.length + questions.length;
}

export class SupervisorWalkthrough {
  constructor({ dataDir, file, now = () => Date.now() } = {}) {
    this.file = file ?? path.join(dataDir ?? process.cwd(), "fleet", "walkthrough.json");
    this.now = now;
    this.state = normalizeState(readJsonFile(this.file, {}));
  }

  save() {
    ensureDir(path.dirname(this.file));
    writeJsonAtomic(this.file, this.state);
  }

  reload() {
    this.state = normalizeState(readJsonFile(this.file, {}));
  }

  read(supervisorState) {
    // Fleet routes and G2 proactive dispatch each own a handler instance, but
    // the cursor is one durable main-owned state. Reload before every read so
    // a mutation from another surface is visible immediately.
    this.reload();
    const items = walkthroughItems(supervisorState);
    const live = new Set(items.map(item => item.id));
    this.state.itemIds = this.state.itemIds.filter(id => live.has(id));
    if (!this.state.active || !this.state.itemIds.length) {
      this.state.currentId = null;
    } else if (!this.state.currentId || !live.has(this.state.currentId)) {
      this.state.currentId = this.state.itemIds[0];
    }
    const current = items.find(item => item.id === this.state.currentId) ?? null;
    const totalAvailable = countAllWalkthroughItems(supervisorState);
    return {
      ...this.state,
      total: this.state.itemIds.length,
      totalAvailable,
      truncated: totalAvailable > items.length,
      current,
      items: this.state.itemIds.map(id => items.find(item => item.id === id)).filter(Boolean)
    };
  }

  mutate(operation, expectedId, supervisorState) {
    const op = typeof operation === "string" ? operation : "view";
    if (!OPS.has(op)) fail("invalid_walkthrough_operation", 400, "Choose view, start, next, back, skip, pause or resume.");
    const before = this.read(supervisorState);
    if (expectedId !== undefined && (typeof expectedId !== "string" || expectedId.length > ID_MAX)) fail("invalid_walkthrough_item", 400, "The walkthrough item identity is invalid.");
    if (expectedId && before.currentId && expectedId !== before.currentId) fail("walkthrough_changed", 409, "The Supervisor card changed. Refresh Needs You before continuing.");
    if (op === "start") {
      this.state.active = true; this.state.paused = false;
      this.state.itemIds = walkthroughItems(supervisorState).map(item => item.id).slice(0, MAX_ITEMS);
      this.state.currentId = this.state.itemIds[0] ?? null;
    } else if (op === "pause") {
      if (!this.state.active) fail("walkthrough_not_active", 409, "Start the Needs You walkthrough first.");
      this.state.paused = true;
    } else if (op === "resume") {
      if (!this.state.active) fail("walkthrough_not_active", 409, "Start the Needs You walkthrough first.");
      this.state.paused = false;
    } else if (["next", "skip", "back"].includes(op)) {
      if (!this.state.active) fail("walkthrough_not_active", 409, "Start the Needs You walkthrough first.");
      if (this.state.paused) fail("walkthrough_paused", 409, "Resume the Needs You walkthrough first.");
      const index = Math.max(0, this.state.itemIds.indexOf(this.state.currentId));
      const delta = op === "back" ? -1 : 1;
      this.state.currentId = this.state.itemIds[Math.min(this.state.itemIds.length - 1, Math.max(0, index + delta))] ?? null;
    }
    this.state.updatedAt = new Date(this.now()).toISOString();
    this.save();
    return this.read(supervisorState);
  }
}
