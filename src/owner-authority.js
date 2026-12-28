// Proof that a turn is the authenticated owner's, and what that owner asked
// for. A principal is minted only by transport code right after its auth
// passed (hosted-interface /message, a paired phone, a G2 tap) and travels in
// handleMessage options, never in a body. The voice relay mints one only
// after token auth and the owner's own gesture (hotkey, mic button, G2 tap),
// never on a wake word. The brand lives in a module-private
// WeakSet, so no JSON value, model argument, tool result or journal replay can
// ever pass isOwnerPrincipal.

const PRINCIPALS = new WeakSet();
const VIAS = new Set(["owner", "overlay", "phone", "g2", "voice"]);

// OPENAGI_OWNER_AUTHORITY=off restores queue-everything approvals.
export function ownerAuthorityEnabled(env = process.env) {
  return String(env.OPENAGI_OWNER_AUTHORITY ?? "").trim().toLowerCase() !== "off";
}

export function ownerPrincipal(via, nodeId = null) {
  if (!VIAS.has(via)) throw new Error(`unknown owner transport: ${String(via).slice(0, 40)}`);
  const principal = Object.freeze({
    kind: "owner",
    via,
    nodeId: typeof nodeId === "string" && nodeId ? nodeId.slice(0, 200) : null
  });
  PRINCIPALS.add(principal);
  return principal;
}

export function isOwnerPrincipal(value, env = process.env) {
  return value !== null && typeof value === "object" && PRINCIPALS.has(value) && ownerAuthorityEnabled(env);
}

// Audit copy for the user message. Written by the server every turn and never
// read back as authority.
export function authorityRecord(principal) {
  if (!isOwnerPrincipal(principal)) return null;
  return { kind: principal.kind, via: principal.via, nodeId: principal.nodeId };
}

// ---------------------------------------------------------------------------
// Intent families. A tainted turn (an untrusted tool result was read) still
// runs a gated tool without a code when the owner's own words name its family.

// Each family is a set of command verbs said as a command: at the start of a
// sentence or clause, or after a lead-in ("please", "and", "can you", "I need
// you to"). Nouns ("codex", "agent") and question verbs ("say", "what did")
// never count, so "what is the Claude agent doing?" or "what did codex say?"
// names no action. A family with nouns also needs one of them somewhere in
// the text ("open Safari", not just "open").
// Clause-anchored "we/I need to" requires a clause boundary (and no trailing
// "?") while "can/could we" rejects preceding negation or interrogative words,
// so "I don't think we need to send..." or "Do we need to start..." or
// "Why can we..." never authorize execution.
const CLAUSE_START = String.raw`(?:^|[.;!?\n]\s*|,\s*|\b(?:and|then|so|ok|okay|yes|yeah|yep|hey)\s+)`;
const CAN_WE_LEAD = String.raw`(?<!\b(?:not|don['’]?t|do\s+not|never|no|if|whether|why|what|when|where|how|who|which|or|than|ask(?:ing)?|wonder(?:ing)?)\s+)\b(?:can|could)\s+we\b`;
const CAN_YOU_LEAD = String.raw`(?<!\b(?:why|what(?:\s+else)?|when|where|how(?:\s+(?:many|much))?|who|which(?:\s+(?:[\w-]+\s+){0,2}?(?:ones?|items?|sessions?|chats?|threads?|prs?|pull\s+requests?|cards?|tasks?|jobs?|bugs?|issues?|files?|repos?))?|if|whether|not|don['’]?t|do\s+not|never)\s+)\b(?:can|could|would|will)\s+you\b`;
const LEAD = String.raw`(?:^|[.,;:!?\n]|\b(?:and|then|please|pls|now|also|just|ok|okay|sure|yes|yeah|yep|so|let['’]?s|lets|go ahead and|help me|(?:want|need|like|love) you to)\b|${CAN_YOU_LEAD}|${CAN_WE_LEAD}|${CLAUSE_START}(?:we|i) need (?:to|us to)\b(?![^.!?\n]*\?))\s*(?:(?:please|pls|just|now|also|go|like|kind\s+of|kinda|basically|actually|really)\s+)*`;

const ARTICLES = String.raw`(?:(?:a|an|the|my|another|new|up)\s+)*`;
const CODING_AGENT = String.raw`(?:codex|claude code|cursor|coding (?:agents?|sessions?|runs?|tasks?))`;

// Message recipients. "tell" never takes a question word or a thing to tell
// ("tell if", "tell the difference", "tell a joke"); a bare name after "to"
// must end the clause, so "write a thread to summarize this" names no one.
const NOT_TOLD = String.raw`(?!(?:me|us|you|yourself|if|whether|what|how|why|when|where|which|who|whose|a|an|(?:them|these|those|it)\s+apart|(?:(?:the|some|any|this|that|these|those|your|my|our)\s+)?(?:difference|truth|time|story|stories|jokes?|lies?|fortunes?|tales?))\b)`;
const NOT_NAME = String.raw`(?:me|us|my|your|our|his|her|their|them|him|it|the|a|an|this|that|these|those|some|any|everyone|everybody|someone|somebody)\b`;
const TARGET_NOUN = String.raw`(?:${CODING_AGENT}|paseo|claude|conductor|agents?|agens?|agnets?|threads?|chats?|sessions?|workspaces?|worktrees?)\b(?!['’]s)`;
const NAMED_RECIPIENT = String.raw`${ARTICLES}(?:(?!(?:about|of|for|on|in|from|with|regarding|to|and|that)\b)[\w-]+\s+){0,2}?${TARGET_NOUN}`;
const CLAUSE_END = String.raw`(?=\s*(?:$|[.,;:!?\n]|(?:and|then|now|please|so|saying|with|that|too|in|on|via)\b))`;
const TO_RECIPIENT = String.raw`(?:${NAMED_RECIPIENT}|(?!${NOT_NAME})[\w-]+(?:['’]s\s+(?:[\w-]+\s+)?${TARGET_NOUN}|${CLAUSE_END}))`;

export const INTENT_FAMILIES = Object.freeze({
  approve: {
    pattern: [
      String.raw`(?:click|press|tap|hit|approve|allow|accept|confirm|choose|pick|select|resume|retry|deny|reject|decline|answer|defer|dismiss|skip|veto|continue|proceed)\b`,
      String.raw`(?:merge|ship)\s+(?:it|this|that|all|every|green|ready|the\s+(?:pr|pull request|prs|pull requests|[\w-]+\s+one)|prs?\b|#\d+|and\s+deploy\b)`,
      String.raw`(?:admin\s+(?:merge|approval|override|bypass)|merge\s+with\s+admin)\b`,
      String.raw`(?:batch|triage|clear|sweep)\b[^.!?\n]{0,80}?\b(?:cards?|prs?|pull requests?|questions?|approvals?|queue)\b`,
      String.raw`(?:go for it|go ahead|do (?:it|that)|looks (?:good|fine)|sounds (?:good|fine)|fine (?:with|by) me|works for me|lgtm|hold off|not yet|ping me less|make (?:this|that|it) (?:my )?(?:default|automatic)|keep current|(?:use\s+(?:the\s+)?)?recommended(?:\s+(?:one|option))?)\b`,
      String.raw`don['’]?t do that\b`
    ].join("|"),
    tools: ["fleet_click", "fleet_answer_question", "fleet_act_card", "fleet_admin_merge", "fleet_batch_cards", "fleet_preferences"]
  },
  // Master-coordinator intent: coordinating across workspaces/chats, checking
  // in with sessions, driving a repo toward a release, or spinning up a fresh
  // Paseo session in the right workspace. Passive questions ("what did codex
  // say?", "what's the latest?") still match nothing here.
  coordinate: {
    pattern: [
      String.raw`(?:co+rdinate|cordinate|sync(?:\s+up)?|orchestrate|align|huddle)\s+(?:together|with|across|in|on)\b(?!\s+(?:me|us|my\s+calendar)\b)`,
      String.raw`(?:co+rdinate|cordinate)\b[^.!?\n]{0,120}?\b(?:workspaces?|chats?|threads?|sessions?|agents?|paseo|codex|claude|conductor|repos?|prs?|releases?|supervisors?)\b`,
      String.raw`(?:check(?:\s+in)?|follow\s+up|work|reach\s+out)\s+with\s+${TO_RECIPIENT}`,
      String.raw`(?:have|get|make|let)\s+${NAMED_RECIPIENT}\s+(?:to\s+)?(?:check(?!\s+the\s+(?:news|weather|stock|email|calendar)\b)|verify|test|finish|complete|ship|merge|rebase|update|report|sync|co+rdinate|cordinate|wrap\s+up|cut|prepare|deploy|continue|run|push)\b`,
      String.raw`(?:start|create|open|spin\s+up|launch|kick\s+off|fire\s+up)\s+${ARTICLES}(?:(?:paseo|new|fresh|coordinator|release|qa)\s+)*(?:chats?|sessions?|threads?|coordinators?|workers?)\b`,
      String.raw`(?:kick|spin|fire)\s+${ARTICLES}(?:(?:paseo|new|fresh|coordinator|release|qa)\s+)*(?:chats?|sessions?|threads?|coordinators?|workers?)\s+(?:off|up)\b`,
      String.raw`(?:(?:yes|yeah|yep|yup|sure|ok|okay)\b[,!.\s]+)?(?:gpt|claude|sonnet|opus|haiku|codex|gemini|o[134]\b|sol\b|model\b|(?:low|medium|high|max)\s+effort\b)(?:[^.!?\n]|\.(?=\d)){0,80}?\bin\s+paseo\b`,
      String.raw`(?:start|create|open|run|use)\b(?:[^.!?\n]|\.(?=\d)){0,80}?\bin\s+paseo\b`,
      String.raw`(?:in|inside|for)\s+(?:(?:the|my)\s+)?[\w-]+\s+(?:workspace|project|repo|supervisor)\b\s*[,;:]?\s*(?:(?:please|go|let['’]?s|lets)\s+)*(?:work\s+on|implement|build|fix|add|ship|update)\b`,
      String.raw`work\s+on\b[^.!?\n]{0,100}?\b(?:(?:in|inside|for)\s+(?:(?:the|my)\s+)?[\w-]+\s+(?:workspace|project|repo|supervisor)|prs?|pull requests?|branch(?:es)?|repos?|repository|codebase|workspaces?|paseo|codex|claude|conductor)\b`
    ].join("|"),
    tools: ["fleet_send_message", "fleet_start_session", "fleet_dispatch_goal", "reply_to_coding_agent"]
  },
  themes: {
    pattern: String.raw`(?:sync|apply|assign|update)\b[^.!?\n]{0,60}?\b(?:paseo\s+(?:workspace\s+|theme\s+)?labels?|workspace\s+(?:theme\s+)?labels?|theme\s+labels?)\b`,
    tools: ["fleet_sync_themes"]
  },
  organize: {
    pattern: [
      String.raw`(?:create|add|delete|remove)\s+(?:(?:a|an|the|new)\s+)?(?:openagi\s+)?(?:project|subchannel)\b`,
      String.raw`(?:move|assign|put)\s+${NAMED_RECIPIENT}\s+(?:to|into|under)\s+(?:(?:the|a)\s+)?(?:project|theme|subchannel|#)\b`
    ].join("|"),
    tools: ["fleet_organize_project"]
  },
  cleanup: {
    pattern: [
      String.raw`(?:clean\s*up|cleanup|tidy(?:\s+up)?|sweep|prune)\b[^.!?\n]{0,80}?\b(?:chats?|sessions?|threads?|agents?)\b`,
      String.raw`(?:archive|unarchive|restore)\b[^.!?\n]{0,80}?\b(?:chats?|sessions?|threads?|agents?|paseo)\b`,
      String.raw`(?:(?:run|do|send|start|perform)\s+(?:a\s+|the\s+)?)?(?:close[- ]?out|closeout)\s+(?:check|checks|verify|verification|confirm|confirmation|chats?|sessions?|threads?|agents?)\b`,
      String.raw`(?:check|verify|ask)\b[^.!?\n]{0,80}?\b(?:ready\s+to\s+archive|good\s+to\s+archive|can\s+be\s+archived)\b`
    ].join("|"),
    tools: ["fleet_request_closeout", "fleet_archive_session"]
  },
  // Authenticated owner explicitly instructing Supervisor to hand off an API key,
  // token, secret, or env var to one of their coding sessions (out-of-band).
  // Evaluated on unquoted owner text only so quoted transcript text never matches.
  secret_handoff: {
    pattern: [
      String.raw`(?:send|give|pass(?:\s+along)?|forward|deliver|inject|provide|hand(?:\s+off|\s+over)?|share|put|set|export|use)\b[^.!?\n]{0,120}?\b(?:api\s*key\w*|keys?|secrets?|tokens?|credentials?|env(?:\s+vars?|\s+variables?|\s+files?)?|environment\s+variables?)\b`,
      String.raw`(?:use|send|pass|give|forward|deliver|inject)\s+(?:this|that|the|my)\s+(?:api\s*key\w*|key\w*|secret\w*|token\w*|credential\w*)\b`
    ].join("|"),
    tools: ["fleet_deliver_secret"]
  },
  // Messaging needs a recipient, so "write a summary of these results", "tell
  // if this site is legit" or "write a twitter thread" never lets read text
  // message a coding agent: "tell amman to continue", "ask amman to", "reply
  // to the recorder chat", "reply yes to amman", "write in the codex chat",
  // "send amman go ahead", or an agent named after ask or answer.
  message: {
    pattern: [
      String.raw`(?:tell|ping|nudge)\s+${NOT_TOLD}\w`,
      String.raw`message\s+${NOT_TOLD}(?!(?:received|sent|delivered|read|history|log|box|board)\b)\w`,
      String.raw`(?:reply|respond|write back|answer back)\s+to\s+(?!(?:me|us)\b)\w`,
      String.raw`(?:send|write|reply|respond|answer)\b[^.;!?\n]{0,120}?\bto\s+${TO_RECIPIENT}`,
      String.raw`(?:forward|pass along|route)\b[^.;!?\n]{0,120}?\bto\s+${TO_RECIPIENT}`,
      String.raw`attach\s+(?:the\s+|this\s+|that\s+|my\s+)?(?:it|that|this|these|images?|photos?|pics?|pictures?|screenshots?|screen\s*shots?|screen\s*grabs?)(?!\s+to\s+me\b)\b`,
      String.raw`(?:in|on)\s+${NAMED_RECIPIENT}\s*[,;:]?\s*(?:(?:can|could|would|will) you\s+)?(?:please\s+)?(?:send|forward)\s+(?:it|this|that|these)\b`,
      String.raw`(?:ask|answer)\s+${NAMED_RECIPIENT}`,
      String.raw`(?:have|get)\s+${NAMED_RECIPIENT}\s+(?:to\s+)?(?:fix|solve|patch|debug|investigate|repair|handle)\b`,
      String.raw`(?:send|write|reply|respond|answer)\s+(?:back\s+)?(?:to|in|on|into)\s+${NAMED_RECIPIENT}`,
      String.raw`ask\s+(?!(?:me|us|you|yourself|a|an|the|some|any|questions?|them|everyone|people|this|that)\b)[\w-]+\s+to\b`,
      String.raw`send\s+(?!${NOT_NAME}|(?:over|out|back|off|email|emails|messages?|texts?)\b)[\w-]+(?:\s*[:,]|\s+(?:yes|no|yep|nope|ok|okay|sure|go ahead|continue|proceed|approved?|stop|keep going|do it|ship it|lgtm|thanks|thank you|(?:a|the)\s+(?:message|note|reply))\b)`
    ].join("|"),
    tools: ["fleet_send_message", "reply_to_coding_agent"]
  },
  app: {
    verbs: "open|close|quit|restart|relaunch|reopen|launch|reboot|start",
    tools: ["fleet_app"]
  },
  computer: {
    verbs: "use|open|click|type|check|look|go|navigate|drive|control|take|show|read|scroll|switch|browse|press|fill|find|search|log",
    nouns: /\b(computer|screen|mac|desktop|window|browser|safari|chrome|firefox|finder|website|site|web ?page|tab|app)\b/i,
    tools: ["start_computer_use_session"]
  },
  // Coding needs coding phrasing, not just a verb, so "get the latest news",
  // "have the agent check the news" or "get codex's status" never launch an
  // agent: a coding verb said on its own ("implement dark mode"), a dispatch
  // verb right before a coding agent or session ("use codex to", "spin up a
  // coding agent"), a bare agent or Claude only with a coding verb after it
  // ("have claude fix ..."), or a repair verb in text naming code (below).
  coding: {
    pattern: [
      String.raw`(?:implement|debug|refactor)\b`,
      String.raw`(?:start|launch|kick off|spin up|fire up|use|run|send)\s+${ARTICLES}${CODING_AGENT}\b(?!['’]s)`,
      String.raw`(?:have|get|make|ask|let)\s+${ARTICLES}${CODING_AGENT}\s+to\b`,
      String.raw`(?:start|launch|kick off|spin up|fire up|send|have|get|make|ask|let)\s+${ARTICLES}(?:${CODING_AGENT}|claude|agents?)\s+(?:in\s+)?(?:to\s+)?(?:(?:go|please|now|then)\s+)?(?:fix|repair|build|implement|debug|refactor|patch|rebase)\b`
    ].join("|"),
    tools: ["start_coding_agent", "watch_coding_agent", "fleet_dispatch_goal"]
  },
  // "fix the G2 upload page", "check CI on PR 142 and fix it": a repair verb
  // counts only when the text names code somewhere.
  repair: {
    verbs: "fix|repair|build|patch",
    nouns: /\b(bugs?|tests?|(?:the|a|my|this|that|failing|broken|ci) builds?|ci|prs?|pull requests?|branch(?:es)?|repo|repository|code|codebase|crash(?:es)?|errors?|regressions?|features?|issues?|pages?|screens?|modules?|flows?|functions?|endpoints?)\b/i,
    tools: ["start_coding_agent", "watch_coding_agent", "fleet_dispatch_goal"]
  },
  // Watching an agent: "watch codex", "monitor the claude session".
  watch: {
    pattern: String.raw`(?:watch|monitor|keep an eye on|keep watching|stop watching)\s+(?:(?:a|an|the|my|that|this)\s+)*(?:codex|claude|cursor|coding agents?|agents?|coding sessions?)\b(?!'s)`,
    tools: ["watch_coding_agent"]
  },
  // Daily spend budget: "add $25 to my budget", "+$10 today", "set daily budget to $50".
  budget: {
    pattern: [
      String.raw`(?:add|raise|increase|bump|set|change|update|adjust|top\s*up|extend|give\s+me|put)\b[^.!?\n]{0,80}?\b(?:daily\s+)?(?:budget|spend(?:\s+(?:limit|cap))?)\b`,
      String.raw`(?:add|top\s*up|bump)\s+\+?\s*\$\s*\d+(?:\.\d{1,2})?(?:\s+(?:more|extra|for\s+today|today|to\s+(?:the\s+|my\s+)?(?:daily\s+)?(?:budget|limit)))?\b`,
      String.raw`\+\s*\$\s*\d+(?:\.\d{1,2})?(?:\s+(?:more|extra|for\s+today|today|to\s+(?:the\s+|my\s+)?(?:daily\s+)?(?:budget|limit)))?(?=\s*(?:$|[.,;!?\n]))`,
      String.raw`reset\s+(?:today['’]?s\s+)?(?:extra|bonus)\s+budget\b`
    ].join("|"),
    tools: ["update_budget"]
  },
  // Editable skills & Supervisor procedure/policy updates: "create a skill for AI SEO",
  // "update the customer report skill", "save this workflow as a skill", or
  // natural owner merge/review policy corrections typed in the owner's own turn.
  skills: {
    pattern: [
      String.raw`(?:create|make|build|write|save|author|update|edit|modify|revise|improve|install|change)\b[^.!?\n]{0,90}?\b(?:skills?|procedures?|playbooks?|workflows?)\b`,
      String.raw`(?:turn|save)\s+(?:this|that|it)\s+into\s+a\s+(?:skill|procedure|playbook)\b`,
      String.raw`(?:we|i)\s+(?:don['’]?t|do\s+not)\s+need\b[^.!?\n]{0,40}?\b(?:a\s+)?(?:third[- ]?(?:person|party)|extra|independent|separate)\b[^.!?\n]{0,40}?\b(?:review(?:er)?|approval|gate)\b`,
      String.raw`(?:don['’]?t|do\s+not|stop|never)\s+(?:ask|wait|require|demand|add)\b[^.!?\n]{0,40}?\b(?:a\s+|an\s+|for\s+(?:a\s+|an\s+)?)?(?:third[- ]?(?:person|party)|extra|independent|separate)\b[^.!?\n]{0,40}?\b(?:review(?:er)?|approval|gate)\b`,
      String.raw`(?:remember(?:\s+that)?|from\s+now\s+on|going\s+forward)\b[^.!?\n]{0,90}?\b(?:review(?:er)?|third[- ]?(?:person|party)|admin[- ]?merge|merge\s+policy|skills?|procedures?|playbooks?)\b`
    ].join("|"),
    tools: ["create_skill", "update_skill", "read_skill"]
  },
  // Standing confirmation/autonomy preferences: "don't ask me again for routing
  // sessions", "always ask me before starting new sessions", "turn auto-approve
  // back on". Evaluated on unquoted owner text only (stripQuotedText) so quoted
  // PR/transcript text can never authorize preference mutations on tainted turns.
  preferences: {
    pattern: [
      String.raw`(?:don['’]?t|do\s+not|never|stop)\s+(?:ask(?:ing)?|confirm(?:ing)?|prompt(?:ing)?)\s+(?:me\s+)?(?:again\s+)?(?:for|to|about|before|on|when)\b`,
      String.raw`(?:always|auto[- ]?approve|automatically\s+approve)\b[^.!?\n]{0,80}?\b(?:routing|messaging|sending|dispatch(?:ing)?|sessions?|chats?|active\s+work|cards?|prs?|approvals?)\b`,
      String.raw`(?:always\s+ask|require\s+confirmation)\b[^.!?\n]{0,80}?\b(?:for|before|on|to|when)\b`,
      String.raw`(?:turn|switch|set|enable|disable|restore|allow|update|change|revert|veto)\b[^.!?\n]{0,60}?\b(?:auto[- ]?approve|auto[- ]?slices?|admin[- ]?merge|merge\s+policy|permission\s+mode|default\s+(?:model|provider|nudges?|permission)|reminder\s+hours?|preferences?)\b`,
      String.raw`(?:remember|save)\b[^.!?\n]{0,120}?\b(?:admin[- ]?merge|merge\s+policy|auto[- ]?approve|permission\s+mode|preferences?)\b`,
      String.raw`(?:make\s+(?:this|that|it)\s+(?:my\s+)?(?:default|automatic)|keep\s+current|ping\s+me\s+less)\b`
    ].join("|"),
    tools: ["fleet_preferences"]
  },
  // Persistent goals, preferences & provider failover: "track this goal",
  // "switch that chat to Claude/Antigravity", "stop spamming status updates".
  goals: {
    pattern: [
      String.raw`(?:track|set|add|create|update|manage|verify|continue|take\s+off|remove|drop|mark|close|snooze|pause|unpause|mute|unmute|stop)\b[^.!?\n]{0,90}?\b(?:goals?|outcomes?|active\s+work|definition\s+of\s+done|cadence|project\s+list|status\s+updates?|check[- ]?ins?|notifications?|preferences?|format)\b`,
      String.raw`(?:switch|move|fail\s*over|rotate|change|set|update)\b[^.!?\n]{0,90}?\b(?:provider|claude|antigravity|codex|openai|gpt|opus|sonnet|model)\b`
    ].join("|"),
    tools: ["upsert_goal", "verify_goal_progress", "fleet_track_work", "fleet_act_active_work", "fleet_switch_provider", "fleet_preferences", "set_provider"]
  },
  // Per-session Paseo settings adjustments & unblocking (evaluated on unquoted
  // owner text only): "switch that tab from ultrafast to fast", "move it back
  // to astra instead of sol", "unblock that tab".
  session_settings: {
    pattern: [
      String.raw`(?:switch|move|change|set|update|downgrade)\b[^.!?\n]{0,80}?\b(?:service[- ]?tier|speed(?:\s+tier)?|ultrafast)\b`,
      String.raw`(?:switch|move|change|set|update|downgrade)\b[^.!?\n]{0,60}?\b(?:to|back\s+to|off)\s+(?:fast|normal|priority|default|ultrafast|astra|sol|gpt[-\s]?\d[\w.-]*|claude[-\s]?[\w.-]+)\b`,
      String.raw`(?:switch|move|change|set|update)\b[^.!?\n]{0,60}?\b(?:the|that|this)\s+(?:tab|session|chat)(?:['’]s)?\s+(?:model|speed(?:\s+tier)?|service[- ]?tier|reasoning(?:\s+effort)?|thinking(?:\s+effort)?|effort)\b`,
      String.raw`(?:unblock|fix)\b[^.!?\n]{0,60}?\b(?:the|that|this)\s+(?:tab|session|chat)\b`
    ].join("|"),
    tools: ["fleet_update_session_settings"]
  },
  // This chat's own thinking depth or model: "set your reasoning effort to extra high",
  // "think harder", "reset your effort", "switch your model to gpt-6.2-sol".
  effort: {
    pattern: [
      String.raw`(?:set|change|switch|raise|increase|bump|turn\s+up|lower|decrease|reduce|turn\s+down|drop|put|reset|clear|use)\b[^.!?\n]{0,60}?\b(?:reasoning|thinking)(?:\s+(?:effort|level|depth|mode))?\b`,
      String.raw`(?:set|change|switch|raise|increase|bump|lower|decrease|reduce|reset|clear)\b[^.!?\n]{0,40}?\beffort\b`,
      String.raw`(?:set|change|switch|update)\b[^.!?\n]{0,60}?\b(?:your|my|the)?\s*(?:model|provider)\b`,
      String.raw`think\s+(?:harder|more|deeper|less|lighter)\b`
    ].join("|"),
    tools: ["chat_reasoning_effort", "set_provider"]
  }
});

const FAMILY_PATTERNS = new Map(Object.entries(INTENT_FAMILIES).map(([name, family]) =>
  [name, new RegExp(`${LEAD}${family.pattern ? `(?:${family.pattern})` : `(?:${family.verbs})\\b`}`, "i")]));

function stripQuotedText(text) {
  return String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/^\s*>.*$/gm, " ")
    .replace(/^(?: {4}|\t).*$/gm, " ")
    .replace(/`+[^`]*`+/g, " ")
    .replace(/[“"][^”"]*[”"]/g, " ")
    .replace(/(?<![A-Za-z0-9])['‘](?!yes\s+\d+['’])(?:[^'’\n]|(?<=[A-Za-z])['’](?=[A-Za-z])){1,300}['’](?![A-Za-z0-9])/gi, " ")
    .trim();
}

export function intentFamilies(text) {
  const value = String(text ?? "");
  const unquoted = stripQuotedText(value);
  return Object.entries(INTENT_FAMILIES)
    .filter(([name, family]) => {
      const target = (name === "skills" || name === "preferences" || name === "secret_handoff" || name === "session_settings") ? unquoted : value;
      return FAMILY_PATTERNS.get(name).test(target) && (!family.nouns || family.nouns.test(target));
    })
    .map(([name]) => name);
}

// True only when one of the families the owner's text names covers the tool.
// Tools outside every family never pass: a tainted turn asks for the code.
export function intentCovers(intent, toolName) {
  return intentFamilies(intent).some((name) => INTENT_FAMILIES[name].tools.includes(toolName));
}

const SUPERVISOR_DIRECTIVE_RE = new RegExp(
  `${LEAD}(?:` + [
    String.raw`(?:ask|tell|have|get|make|let)\s+(?!(?:me|us|you|yourself|if|whether|what|how|why|when|where|which|who)\b)\S`,
    String.raw`(?:send|attach|forward|pass(?:\s+along)?|route|dispatch|ping|nudge|message|reply|respond|answer)\b(?!\s+(?:me|us)\b)`,
    String.raw`(?:run|execute|diagnose|investigate|figure\s+out|co+rdinate|cordinate|sync|orchestrate|work\s+(?:on|through)|fix|repair|patch|build|implement|debug|refactor|rebase|ship|merge|admin[- ]?merge|deploy|start|create|spin\s+up|launch|kick\s+off|approve|keep\s+approving|allow|confirm|defer|dismiss|clear|clean\s*up|deduplicate|dedupe|consolidate|prune|delete|sort|redirect|reorganize|attribute|triage|archive|resolve|recheck|check\s+on|check\s+(?:in\s+with|with)|look\s+(?:into|at(?=\s*:))|give\s+me\s+(?:before\s+(?:and|\/)\s+after\s+)?screenshots?|take\s+(?:a\s+)?screenshots?|capture\s+(?:a\s+)?screenshots?|audit|skip|veto|retry|try\s+again|stop|mute|unmute|pause|unpause|snooze|remove|drop|close\s+(?:out|stale|finished|completed|those|these|them|it)|take\s+[\w\s-]{1,40}?\s+off|mark\s+[\w\s-]{1,40}?\s+(?:done|complete|finished)|change|update|set|switch|make\s+sure|follow\s+up|push\s+[\w\s-]{1,40}?\s+(?:through|forward)|finish|submit|resubmit|re-submit|save|remember|resume|verify|publish|release|unblock|handle|take\s+care\s+of)\b`,
    String.raw`(?:do|run|pull|make|build|put\s+together|generate|create|write)\s+(?:(?:like|kind\s+of|kinda)\s+)*(?:a|an|the)\s+(?:[\w-]+\s+){0,2}?(?:performance|seo|attribution|analytics|comparison|status|audit|review|check|report)\b`,
    String.raw`(?:do\s+(?:what|whatever|everything|all|as\s+much\s+as)\s+you\s+can)\b`,
    String.raw`(?:across\s+the\s+finish\s+line)\b`,
    String.raw`(?:i\s+thought\s+i\s+(?:told|asked)\s+you|i\s+already\s+(?:told|asked)\s+you|didn['’]?t\s+i\s+(?:tell|ask)\s+you|i['’]?m\s+still\s+waiting\s+(?:for|on)|still\s+waiting\s+(?:for|on)|we\s+can\s+(?:take|remove|drop|close|mark|skip|stop))\b`,
    String.raw`(?:kick|spin|fire)\s+[^.!?\n]{1,40}?\b(?:off|up)\b`,
    String.raw`(?:(?:yes|yeah|yep|yup|sure|ok|okay)\b[,!.\s]+)?(?:gpt|claude|sonnet|opus|haiku|codex|gemini|o[134]\b|sol\b|model\b|(?:low|medium|high|max)\s+effort\b)(?:[^.!?\n]|\.(?=\d)){0,80}?\bin\s+paseo\b`,
    String.raw`(?:go\s+ahead|go\s+for\s+it|do\s+(?:it|that)|sounds\s+(?:good|fine)|looks\s+(?:good|fine)|fine\s+(?:with|by)\s+me|works\s+for\s+me|lgtm)\b`
  ].join("|") + `)`,
  "i"
);

// Natural delegated action directives (e.g., "Any of them that you can take care of
// and move forward", "anything you can handle", "move the routine ones forward")
// evaluated on unquoted owner text with strict sentence-level guards so passive
// questions ("Are there any of them that you can take care of?", "Tell me which
// ones you can move forward") and prohibitions ("Don't move forward yet") stay false.
const DELEGATED_ACTION_VERBS = [
  String.raw`handle`,
  String.raw`take\s+care\s+of`,
  String.raw`move\s+(?:(?:them|those|these|it|this|that|everything|all|any)\s+)?(?:forward|along)`,
  String.raw`push\s+(?:(?:them|those|these|it|this|that|everything|all|any)\s+)?(?:forward|through)`,
  String.raw`keep\s+(?:them|those|these|it|this|that|everything)\s+moving(?:\s+forward)?`,
  String.raw`unblock`,
  String.raw`resolve`,
  String.raw`fix`,
  String.raw`finish`,
  String.raw`complete`,
  String.raw`clear`,
  String.raw`clean\s+up`,
  String.raw`triage`,
  String.raw`advance`,
  String.raw`deal\s+with`,
  String.raw`work\s+on`,
  String.raw`do(?!\s+to\s+(?:explain|show|tell|list|report|summarize|summarise|check\s+(?:if|whether|what|which))\b)`
].join("|");

const RELATIVE_DELEGATION_RE = new RegExp(
  String.raw`(?:^|[,;:]\s*|\b(?:and|then|so|please|pls|just|ok|okay|let['’]?s|lets)\s+)` +
  String.raw`(?:` +
    String.raw`(?:any|all)\s+of\s+(?:them|those|these)` +
    String.raw`|anything|everything|whatever` +
    String.raw`|whichever(?:\s+(?:ones?|items?|sessions?|chats?|threads?|prs?|cards?))?` +
    String.raw`|(?:(?:all|any)\s+(?:of\s+)?(?:the\s+)?|the\s+|those\s+|these\s+)(?:ones?|items?|sessions?|chats?|threads?|prs?|cards?)` +
    String.raw`|any` +
  String.raw`)\s+(?:that\s+)?you\s+can\s+(?:${DELEGATED_ACTION_VERBS})\b`,
  "i"
);

const DELEGATED_LEAD_DIRECTIVE_RE = new RegExp(
  `${LEAD}(?:` + [
    String.raw`move\s+(?!(?:nothing|none)\b)(?:(?:them|those|these|it|this|that|everything|all(?:\s+of\s+(?:them|those|these))?|any(?:\s+of\s+(?:them|those|these))?|(?:the\s+)?[\w-]{1,25}(?:\s+[\w-]{1,25}){0,2})\s+)?(?:forward|along)`,
    String.raw`keep\s+(?!(?:nothing|none)\b)(?:them|those|these|it|this|that|everything)\s+moving(?:\s+forward)?`,
    String.raw`deal\s+with(?!\s+(?:nothing|none)\b)`,
    String.raw`do\s+anything\s+you\s+can(?!\s+to\s+(?:explain|show|tell|list|report|summarize|summarise|check\s+(?:if|whether|what|which))\b)`
  ].join("|") + `)\\b`,
  "i"
);

const DELEGATION_INFO_PREFIX_RE =
  /\b(?:are\s+there|is\s+there|was\s+there|were\s+there|if\s+(?:there|i|we|you|someone|anyone|they)\b|whether\b|tell\s+me|show\s+me|list\b|report\b|summarize\b|summarise\b|explain\b|describe\b|identify\b|flag\b|count\b|how\s+many|what\s+(?:are|is|can|could|would|should|ones?|sessions?|prs?)|which\b|why\b|when\b|where\b|who\b|let\s+me\s+know|do\s+you\s+(?:see|know|think|have)|check\s+(?:if|whether|which|what)|see\s+(?:if|whether|which|what)|find\s+out\s+(?:if|whether|which|what)|wonder(?:ing)?\s+(?:if|whether)|ask(?:ing)?\s+(?:if|whether|about))\b/i;

const RED_LINE_ACTION_WORD = String.raw`(?:merging|merge|deploying|deploy|releasing|release|publishing|publish|deleting|delete|spending|spend|archiving|archive|waiving|waive)`;
const RED_LINE_OBJECT_WORDS = String.raw`(?:\s+(?:any(?:thing)?|the|that|those|these|them|it|prs?|pull\s+requests?|production|prod|data|money|gates?))*`;
const DELEGATION_RED_LINE_CARVEOUT_RE = new RegExp(
  String.raw`\b(?:don['’]?t|do\s+not|never|without)\s+${RED_LINE_ACTION_WORD}${RED_LINE_OBJECT_WORDS}(?:\s*(?:,|or|and)\s+${RED_LINE_ACTION_WORD}${RED_LINE_OBJECT_WORDS})*\b`,
  "gi"
);

const DELEGATION_NEGATION_PREFIX_RE =
  /\b(?:don['’]?t|do\s+not|never|not\b|no\b|nope\b|cannot\b|can['’]?t\b|shouldn['’]?t\b|wouldn['’]?t\b|without\b|hold\s+off|wait\s+(?:before|until|on)|stop\b|cancel\b|read[- ]?only|just\s+(?:list|show|report|check|tell|look)|only\s+(?:list|show|report|check|tell|look))\b/i;

const RED_LINE_CARVEOUT_CLAUSE =
  String.raw`without\s+${RED_LINE_ACTION_WORD}${RED_LINE_OBJECT_WORDS}(?:\s*(?:,|or|and)\s+${RED_LINE_ACTION_WORD}${RED_LINE_OBJECT_WORDS})*`;
const RELATIVE_DELEGATION_MODIFIER =
  String.raw`(?:please|pls|now|right\s+now|today|first|directly|automatically|for\s+(?:me|us)|on\s+(?:your\s+own|those|these|them)|in\s+paseo|${RED_LINE_CARVEOUT_CLAUSE})`;
const RELATIVE_DELEGATION_COORD_ACTION =
  String.raw`(?:,?\s*and\s+(?:${DELEGATED_ACTION_VERBS}|nudge|message|resume|follow\s+up|dispatch)(?:\s+(?:them|those|these|it|this|that|everything|all|any|forward|along|through))?)`;
const RELATIVE_DELEGATION_OR_QUESTION =
  String.raw`(?:,?\s*or\s+(?:which|what|who|tell\s+me|let\s+me\s+know|show\s+me)\b[\s\S]*)`;
const RELATIVE_DELEGATION_ALLOWED_TAIL_RE = new RegExp(
  String.raw`^\s*(?:${RELATIVE_DELEGATION_COORD_ACTION}\s*)*(?:,?\s*${RELATIVE_DELEGATION_MODIFIER}\s*)*(?:${RELATIVE_DELEGATION_OR_QUESTION})?[.!?]*\s*$`,
  "i"
);

const DELEGATION_GLOBAL_VETO_RE = new RegExp([
  String.raw`\b(?:don['’]?t|do\s+not|never)\s+(?:act|send|run|do\s+(?:it|that|anything)|touch|execute|proceed|nudge|message|handle|take\s+care\s+of|move(?:\s+(?:anything|them|those|these|it))?\s+(?:forward|along))\b`,
  String.raw`\b(?:read[- ]?only|without\s+(?:acting|sending|running|executing|touching|changing)|just\s+(?:list|report|show|tell\s+me|checking|asking|wondering|curious)|only\s+(?:list|report|show|tell\s+me|checking|asking))\b`,
  String.raw`\b(?:(?:only|just)\s+(?:need|want|looking\s+for|asking\s+for|checking)\s+(?:a\s+|the\s+)?(?:status(?:\s+update)?|summary|overview|update|list|report)|status\s+update\s+only)\b`,
  String.raw`\b(?:not\s+(?:yet|now|today|right\s+now|at\s+all)|but\s+(?:not\b|don['’]?t\b|do\s+not\b|wait\b|hold\s+off\b|stop\b|cancel\b|no\b)|maybe\s+later|do\s+it\s+later)\b`,
  String.raw`\b(?:wait\s*[,;:\u2014–-]\s*(?:don['’]?t|do\s+not)|no\s*,\s*wait\b|actually\s*[,]?\s*(?:no|nope|never\s*mind|cancel|stop|hold\s+off|don['’]?t|do\s+not)|never\s*mind)\b`,
  String.raw`\b(?:hold\s+off(?:\s+on\s+(?:acting|sending|moving|doing|this|that|these|those|it|them))?|wait\s+(?:first|a\s+(?:sec|second|minute|bit|moment)|for\s+(?:me|my|our|confirmation|approval)|until\b|before\b))\b`,
  String.raw`\b(?:(?:ask|check|confirm)(?:\s+with)?\s+(?:me|us)\s+(?:first|before\b)|(?:ask|check|confirm)\s+before\s+(?:you\s+)?(?:acting|act|sending|send|running|run|doing|do|moving|move|executing|execute|messaging|message|nudging|nudge))\b`,
  String.raw`\b(?:only\s+)?(?:if|unless|after|once|when|until)\s+(?:(?:i|we|the\s+owner|spencer)\s+(?:approve|confirm|consent|agree|say(?:\s+(?:so|yes|ok|okay|go))?|tell\s+you|review|check|sign\s+off|give\s+(?:the\s+)?(?:go|ok|okay|green\s+light)|ask)|(?:you\s+)?get\s+(?:my|our|owner)\s+(?:approval|confirmation|ok|okay|go[- ]?ahead|permission)|(?:it['’]?s\s+|they['’]?re\s+)?(?:approved|confirmed|reviewed))\b`,
  String.raw`\b(?:only\s+)?(?:with|after|upon|pending|subject\s+to)\s+(?:my|our|owner|explicit)\s+(?:approval|confirmation|consent|permission|ok|okay|go[- ]?ahead|sign[- ]?off|review)\b`,
  String.raw`\bor\s+(?:should\s+(?:i|we)|wait\b|hold\s+off\b|not\b)`,
  String.raw`(?:,|;|\u2014|–|-|\.)\s*(?:but\s+)?(?:don['’]?t|do\s+not|no|nope|wait|stop|cancel)\s*[.!?]?\s*$`
].join("|"), "i");

const DELEGATION_DECLARATIVE_SUFFIX_RE =
  /^\s*(?:are|is|am|was|were|have|has|had|will|would|shall|should|could|may|might|must|seem|seems|seemed|look|looks|appear|appears|belong|belongs|need|needs|remain|remains|stay|stays|get|gets|got|aren['’]?t|isn['’]?t|wasn['’]?t|weren['’]?t|haven['’]?t|hasn['’]?t|hadn['’]?t|don['’]?t|doesn['’]?t|didn['’]?t|won['’]?t|wouldn['’]?t|shouldn['’]?t|can['’]?t|cannot|couldn['’]?t|already|still)\b/i;

function hasDelegatedActionDirective(rawText) {
  const unquoted = stripQuotedText(rawText);
  if (!unquoted) return false;
  const cleanedUnquoted = unquoted.replace(DELEGATION_RED_LINE_CARVEOUT_RE, " ");
  if (DELEGATION_GLOBAL_VETO_RE.test(cleanedUnquoted)) return false;
  const sentences = unquoted.match(/[^.!?\n]+[.!?]*/g) ?? [];
  for (const rawSentence of sentences) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    for (const pattern of [RELATIVE_DELEGATION_RE, DELEGATED_LEAD_DIRECTIVE_RE]) {
      const match = pattern.exec(sentence);
      if (!match) continue;
      const prefix = sentence.slice(0, match.index);
      if (DELEGATION_INFO_PREFIX_RE.test(prefix)) continue;
      const cleanedPrefix = prefix.replace(DELEGATION_RED_LINE_CARVEOUT_RE, " ");
      if (DELEGATION_NEGATION_PREFIX_RE.test(cleanedPrefix)) continue;
      const suffix = sentence.slice(match.index + match[0].length);
      if (pattern === RELATIVE_DELEGATION_RE) {
        if (!RELATIVE_DELEGATION_ALLOWED_TAIL_RE.test(suffix)) continue;
      } else if (DELEGATION_DECLARATIVE_SUFFIX_RE.test(suffix)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

const PROPOSED_ACTION_RE =
  /\?|\b(?:recommendation|options|reply)\s*:|how\s+to\s+answer\s*:|needs\s+your\s+(?:pick|call|input|decision)|reply\s+["'“]?(?:1|yes)\b|\b(?:my recommendation|recommended|want me to|would you like|should i|shall i|continue,\s*inspect|or skip|reply with|choose one|option\s*[1-4a-d]|pending confirmation|delivery is pending|dropped before|no new chat was created|brief (?:has not been|was not) sent|drafted\s+but\s+(?:hasn['’]t|has\s+not|not)\b|(?:hasn['’]t|has\s+not|wasn['’]t|was\s+not)\s+been\s+(?:sent|run|dispatched|merged|started|submitted)\b|say\s+['"“]?yes\s+\d{2,3}\b|timed out|could not|couldn['’]t|tell me (?:which|what|who|if|whether)|needed from you|still waiting on you|let me know (?:which|what|if|whether)|confirm (?:which|what|whether))\b/i;

const CONVERSATIONAL_ASSENT_RE =
  /^\s*(?:yes|yeah|yep|yup|sure|ok|okay|alright|continue|proceed|go ahead|go for it|authorize|authorized|approve|approved|confirm|confirmed|ship it|do it|do that|do it again|run it again|try again|retry|sounds good|looks good|lgtm|skip(?:\s+it)?|defer(?:\s+it)?|next(?:\s+one)?|(?:the\s+)?(?:first|second|third)(?:\s+one)?|option\s*[1-4a-d]|[1-4])(?:\s*[.!])?(?:\s+(?:please|now|and\s+(?:continue|move\s+on|next)))?\s*$/i;

const CONVERSATIONAL_REFUSAL_RE =
  /\b(?:no|nope|don['’]?t|do not|wait|hold off|stop|cancel)\b/i;

export function assistantProposedActionOrQuestion(previousAssistantText) {
  const prev = stripQuotedText(String(previousAssistantText ?? "")).trim();
  if (!prev) return false;
  return PROPOSED_ACTION_RE.test(prev);
}

// When the assistant just asked a clear question or recommended a concrete action
// (e.g. "Continue, inspect the thread further, or skip?"), short owner replies
// like "yes", "continue", "skip", or "option 1" count as clear authorization
// without requiring a confirmation code.
// A spoken request that is nothing but "tell <chat> <message>": "tell amman
// ship it" sends "ship it" to amman with no code read back. The whole
// sentence must be that shape, so "don't", "should I", a second chat or a
// trailing condition all still ask, and the message may hold only plain
// words and punctuation: anything comparison would drop (another script,
// symbols, emoji) could ride along unheard. names: the target's labels.
const spokenWords = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const PLAIN_MESSAGE = /^[A-Za-z0-9\s.,!?'’";:()-]+$/;
const SPOKEN_LEAD = "(?:(?:hey|ok|okay|so|please) )*";
const SPOKEN_VERB = "(?:tell|ask|message|ping|nudge|text|send|reply to|write to)";
const SPOKEN_TAIL = "(?: please| thanks| thank you)?";

export function spokenRequestNamesTarget(intent, { names = [], message = "" } = {}) {
  if (!PLAIN_MESSAGE.test(String(message ?? ""))) return false;
  const said = spokenWords(intent);
  const text = spokenWords(message);
  if (!said || !text) return false;
  return names.map(spokenWords).some((name) => name.length >= 3
    && new RegExp(`^${SPOKEN_LEAD}${SPOKEN_VERB} ${name} (?:to |that )?(?:please )?${text}${SPOKEN_TAIL}$`).test(said));
}

export function isConversationalAssentOrChoice(intent, previousAssistantText) {
  const value = String(intent ?? "").trim();
  if (!value || value.length > 120) return false;
  if (!assistantProposedActionOrQuestion(previousAssistantText)) return false;
  if (CONVERSATIONAL_REFUSAL_RE.test(value)) return false;
  if (matchConfirmation(value)?.decision === "approve") return true;
  return CONVERSATIONAL_ASSENT_RE.test(value);
}

// Nothing but assent or a pick from a list: "yes", "go ahead", "sounds good",
// "lgtm", "option 1". It says that something should happen, never what, so
// what it authorizes depends wholly on the text it answers.
export function isBareAssent(intent) {
  const value = String(intent ?? "").trim();
  if (!value || value.length > 120 || CONVERSATIONAL_REFUSAL_RE.test(value)) return false;
  const spoken = matchConfirmation(value);
  return (spoken?.decision === "approve" && spoken.code === null) || CONVERSATIONAL_ASSENT_RE.test(value);
}

// The owner's own words ask for a change to a schedule, to the check-ins or
// to the stalled-session review: "change the check-in prompt to ...",
// "pause the check-ins", "run the check-in every hour", "stop that
// schedule", "pause the stalled-session review". A command verb said as a
// command, as for the families above, with the schedule, check-in or review
// as what it acts on: within a few words of the verb, in the same clause,
// and not with a person as its object ("update me at the next check-in"
// asks for nothing). On unquoted text only, and not on what somebody else is
// reported to say ("the agent says: pause the check-ins"). Deliberately
// narrow: a wish in other words ("no more check-ins please") is read back
// once on a turn that read other text, because a remark that merely
// mentions a schedule must never count.
const SAME_CLAUSE = String.raw`(?:(?!\b(?:and|then|but|or|so)\b)[^.,;:!?\n]){0,40}?`;
const CHANGE_VERB = String.raw`(?:change|update|edit|rewrite|reword|replace|set(?!\s+up\b)|make|adjust|fix|pause|unpause|resume|stop|halt|disable|enable|restart|mute|unmute|silence|slow(?:\s+down)?|speed\s+up|space\s+out|reschedule|turn(?:\s+(?:on|off))?|switch(?:\s+(?:on|off))?|run)\b(?!\s+(?:me|us|him|her|them|it)\b)`;
// What the owner calls each built-in Supervisor job, and the words that
// name a schedule without saying which.
const CHECKIN_WORDS = String.raw`check[- ]?ins?|supervisor[- ]checkin`;
const STALL_REVIEW_WORDS = String.raw`stall(?:ed)?[- ](?:sessions?[- ])?reviews?|supervisor[- ]stall[- ]review`;
const ANY_SCHEDULE_WORDS = String.raw`schedules?|scheduled\s+(?:jobs?|runs?|prompts?|checks?)|cron(?:\s+jobs?)?`;
const CHECK_IN_WITH_ME = String.raw`(?:check\s+in|ping)\s+(?:with\s+)?me\b[^.!?\n]{0,60}?\b(?:every|less|more|hourly|daily|once|twice)\b`;
const changeOf = (words, ...otherWays) => new RegExp(`${LEAD}(?:${[`${CHANGE_VERB}${SAME_CLAUSE}\\b(?:${words})\\b`, ...otherWays].join("|")})`, "i");
const named = (words) => new RegExp(`\\b(?:${words})\\b`, "i");
// The built-in Supervisor jobs by id: a change of the job asked for by its
// name, and its name alone.
const BUILT_IN_JOB_WORDS = new Map([
  ["supervisor-checkin", { change: changeOf(CHECKIN_WORDS, CHECK_IN_WITH_ME), named: named(CHECKIN_WORDS) }],
  ["supervisor-stall-review", { change: changeOf(STALL_REVIEW_WORDS), named: named(STALL_REVIEW_WORDS) }]
]);
const ANY_SCHEDULE_CHANGE_RE = changeOf(ANY_SCHEDULE_WORDS);
// From a reporting verb to the end of its sentence: somebody else's words.
const REPORTED_SPEECH_RE = /\b(?:says?|said|saying|wrote|writes|asks?|asked|suggest(?:s|ed)?|recommend(?:s|ed)?|told|tells?|reads?|claims?|claimed|wants?|wanted|according\s+to)\b[^.!?\n]*/gi;

// Whether the owner's words ask for a change to the built-in job `jobId`.
// They do when they name that job, or when they name a schedule without
// saying which and name no other built-in job: "pause the check-ins" asks
// nothing of the stalled-session review, and the other way round.
export function intentAsksScheduleChange(intent, jobId) {
  const said = stripQuotedText(String(intent ?? "")).replace(REPORTED_SPEECH_RE, " ");
  if (BUILT_IN_JOB_WORDS.get(jobId)?.change.test(said)) return true;
  const namesAnotherJob = [...BUILT_IN_JOB_WORDS].some(([id, words]) => id !== jobId && words.named.test(said));
  return ANY_SCHEDULE_CHANGE_RE.test(said) && !namesAnotherJob;
}

// The owner's own unquoted words say something about the check-ins, the
// notifications or how they read. Not a command test: it only tells a
// message about them from one that names nothing ("thanks", a thumbs-up).
const CHECKIN_SETTINGS_TOPIC_RE = /\b(?:check[- ]?ins?|notif\w*|updates?|pings?|pinging|alerts?|digests?|reports?|summar\w*|messages?|cadence|cooldown|format\w*|bullets?|headings?|shorter|longer|brief\w*|detail\w*|quiet\w*|mute\w*|unmute\w*|silen\w*|pause\w*|snooz\w*|stop\w*|enough|less|fewer|more|often|frequen\w*|too\s+(?:many|much)|spam\w*|bother\w*|bugging|interrupt\w*|disturb\w*|busy|leave\s+me)\b/i;
export function intentMentionsCheckinSettings(intent) {
  return CHECKIN_SETTINGS_TOPIC_RE.test(stripQuotedText(String(intent ?? "")));
}

// Principle-based Supervisor Auto-Approve check: allows natural owner directives
// (including pronouns like "have them run that", conversational "yes" to a
// question, or typos) in the Supervisor chat while still blocking passive
// status queries ("what's going on?", "what did X say?") from executing
// side-effecting tools on untrusted transcript reads.
const FOLLOW_THROUGH_DIRECTIVE_RE =
  /\b(?:figure\s+(?:it|that|this)\s+out|sort\s+(?:it|that|this)\s+out|get\s+(?:it|that|this)\s+done|get\s+(?:them|it|that|this)\s+moving|push\s+(?:it|that|this|them)\s+forward|keep\s+pushing|work\s+around|go\s+ahead\s+and|tell\s+them\s+to|have\s+them)\b/i;

const SEND_VERIFICATION_QUERY_RE =
  /\b(?:you\s+sent\s+(?:this|that|it)|did\s+you\s+send\s+(?:this|that|it)|did\s+(?:this|that|it)\s+(?:go\s+out|send|land)|why\s+didn['’]?t\s+you\s+send)\b/i;

const PRIOR_HANDOFF_CLAIM_RE =
  /\b(?:sent|delivered|handed\s+off|queued|message\s+landed|turn\s+started)\b/i;

const DIRECT_ANSWER_LEADING_REFUSAL_RE =
  /^\s*(?:no|nope|nah|don['’]?t|do\s+not|wait|hold\s+off|stop|cancel|never\s*mind)\b/i;
const DIRECT_ANSWER_PASSIVE_QUERY_RE =
  /^\s*(?:what|which|who|where|when|why|how|is\s+there|are\s+there|did\s+you|have\s+you|has\s+|can\s+you\s+check|could\s+you\s+check|status\b|update\s+me\b|show\s+me\b|list\b|tell\s+me\b|summarize\b|give\s+me\s+a\s+(?:brief|summary|status))\b/i;
const DIRECT_ANSWER_SMALLTALK_RE =
  /^\s*(?:thanks?|thank\s+you|ty|cool|nice|awesome|great|good|got\s+it|noted|interesting|hmm+|huh|weird|wild|crazy|lol|lmao|haha+|k+|kk|word|bet|fair|makes\s+sense|understood|copy|roger|np|no\s+problem)(?:[.!,\s]+(?:thanks?|thank\s+you|ty|cool|nice|got\s+it|noted))*\s*[.!]?\s*$/i;
const DIRECT_ANSWER_ASSIGNMENT_RE =
  /(?:@|https?:\/\/|#\d+\b|\b(?:is|are|uses?|using|belongs?\s+to|owns?|owned\s+by|for|should\s+be)\b)/i;

// Recognizes a substantive direct owner answer (e.g. "openagi and defence
// chronciesl is spshulem@gmail, bb recorder and bob is buildbetter") immediately
// following an open question/prompt from the assistant. Refusals, passive
// queries, and pure smalltalk/acknowledgements always return false. Hard Red
// Lines remain strictly gated in ToolRegistry regardless of this check.
export function isDirectOwnerAnswerToQuestion(intent, previousAssistantText) {
  const unquoted = stripQuotedText(String(intent ?? "")).trim();
  if (!unquoted || unquoted.length > 400) return false;
  if (!assistantProposedActionOrQuestion(previousAssistantText)) return false;
  const cleaned = unquoted.replace(DELEGATION_RED_LINE_CARVEOUT_RE, " ");
  if (DELEGATION_GLOBAL_VETO_RE.test(cleaned)) return false;
  if (DIRECT_ANSWER_LEADING_REFUSAL_RE.test(unquoted)) return false;
  if (/\?\s*$/.test(unquoted)) return false;
  if (DIRECT_ANSWER_PASSIVE_QUERY_RE.test(unquoted)) return false;
  if (DIRECT_ANSWER_SMALLTALK_RE.test(unquoted)) return false;
  if (DIRECT_ANSWER_ASSIGNMENT_RE.test(unquoted)) return true;
  const meaningfulTokens = unquoted.match(/[a-z0-9@#._/-]{2,}/gi) ?? [];
  return meaningfulTokens.length >= 2;
}

const OWNER_BUG_REPORT_LEADING_QUERY_RE =
  /^\s*(?:what(?:'s|’s|\s+(?:is|are|was|were|did|does|happened))?|why(?:'s|’s|\s+(?:is|are|did|does|was))?|how(?:'s|’s|\s+(?:is|are|did|does|come))?|where(?:'s|’s|\s+(?:is|are))?|when(?:'s|’s|\s+(?:is|was|did))?|who(?:'s|’s|\s+(?:is|was))?|is\s+(?:it|this|that|there)|are\s+(?:there|they|those|these)|was\s+(?:it|this|that)|did\s+(?:it|this|that|they)|has\s+(?:it|this|that)|have\s+(?:they|we))\b/i;

const OWNER_BUG_REPORT_RE = new RegExp(
  "(?:" + [
    String.raw`\bstopped\s+(?:like\s+)?(?:working|counting|loading|responding|updating|sending|running|syncing)\b`,
    String.raw`\b(?:froze|frozen|crashed|crashing|stuck\s+(?:at|on|in|loading|spinning|working)|keeps?\s+(?:crashing|failing|spinning|freezing|hanging|looping|reloading|truncating|cutting\s+off|overlapping))\b`,
    String.raw`\b(?:isn['’]?t|is\s+not|aren['’]?t|are\s+not|doesn['’]?t|does\s+not|didn['’]?t|did\s+not|won['’]?t|will\s+not|never)\s+(?:work(?:ing)?|send(?:ing)?|sent|load(?:ing)?|save(?:d|ing)?|update(?:d|ing)?|confirm(?:ed)?|count(?:ing)?|finish(?:ed)?|appear(?:ed)?|open(?:ing)?|sync(?:ing)?|respond(?:ing)?|render(?:ing)?|show(?:ing)?|clear(?:ed|ing)?)\b`,
    String.raw`\b(?:should(?:'ve|’ve|\s+have)|was\s+supposed\s+to|supposed\s+to)\s+(?:have\s+)?(?:sent|send|confirmed?|worked?|saved?|updated?|cleared?|closed?|opened?|loaded?|shown|rendered|disappeared?|finished?|routed?)\b`,
    String.raw`\b(?:is|are|looks?|feels?)\s+(?:completely\s+|totally\s+|really\s+|super\s+|still\s+)?(?:broken|buggy|glitchy|haphazard|a\s+mess|garbled|unreadable|clipped|cut\s+off|overlapp(?:ing|ed)|squeezed|unresponsive)\b`,
    String.raw`\b(?:(?:gave|gives?)\s+me\s+(?:an?\s+|this\s+|that\s+)?error|(?:threw|throws?|throwing)\s+(?:an?\s+|this\s+|that\s+)?error|shows?\s+(?:an?\s+|this\s+|that\s+|raw\s+)?error|blank\s+screen|white\s+screen)\b`
  ].join("|") + ")",
  "i"
);

// Recognizes declarative owner bug/defect reports (e.g., "the countdown
// stopped counting, it should've sent and confirmed") even without an
// imperative verb like "fix". Passive questions, refusals, and prohibitions
// always return false. Hard Red Lines remain strictly gated in ToolRegistry.
export function isOwnerBugOrDefectReport(intent) {
  const unquoted = stripQuotedText(String(intent ?? "")).trim();
  if (!unquoted) return false;
  const cleaned = unquoted.replace(DELEGATION_RED_LINE_CARVEOUT_RE, " ");
  if (DELEGATION_GLOBAL_VETO_RE.test(cleaned)) return false;
  if (DIRECT_ANSWER_LEADING_REFUSAL_RE.test(unquoted)) return false;
  if (/\?\s*$/.test(unquoted)) return false;
  if (DIRECT_ANSWER_PASSIVE_QUERY_RE.test(unquoted)) return false;
  if (OWNER_BUG_REPORT_LEADING_QUERY_RE.test(unquoted)) return false;
  return OWNER_BUG_REPORT_RE.test(unquoted);
}

const OWNER_STATUS_QUERY_RE = /\b(?:what(?:'?s|\s+is)\s+(?:the\s+)?(?:status|update|state|latest)\b|where\s+(?:are\s+we|does\s+.*?\s+stand|is\s+.*?\s+at)\b|how(?:'?s|\s+is)\s+.*?\s+(?:going|looking|doing)\b|any\s+update\s+on\b|is\s+.*?\s+(?:in\s+prod|live|merged|shipped|deployed|done|blocked|fixed|running)\b)/i;
const OWNER_PROHIBITION_RE = /\b(?:don['’]?t|do\s+not|never|hold\s+off|stop|wait\s+before)\s+(?:send|check|message|ping|nudge|ask|touch|run)\b/i;
const READ_ONLY_DIAGNOSTIC_VERBS_RE = /\b(?:read[- ]?only|status|check|inspect|verify|diagnose|report|confirm\s+whether|what(?:'?s|\s+is)\s+(?:done|blocked|left|happening|pending)|has\s+.*?\s+(?:drained|finished|landed|deployed))\b/i;
const MUTATING_OR_REDLINE_SEND_RE = /\b(?:merge|admin[- ]?merge|deploy|publish|release|push\s+(?:to|origin|main|force)|commit|cutover|cut\s+over|migrate|migration|spend|budget|delete|drop|apply|submit|resubmit|edit|modify|rewrite|create\s+(?:a\s+)?pr|open\s+(?:a\s+)?pr|send\s+(?:an?\s+)?email|post\s+to|charge|refund|restart|reboot|execute\s+the\s+(?:cutover|batch|migration)|run\s+(?:the\s+)?(?:cutover|batch|migration|deploy|apply))\b/i;

// True when the owner asked a genuine status/progress question without telling
// Supervisor not to check.
export function isOwnerStatusOrProgressQuery(text) {
  const s = stripQuotedText(String(text ?? "")).trim();
  if (!s || OWNER_PROHIBITION_RE.test(s)) return false;
  return OWNER_STATUS_QUERY_RE.test(s);
}

// True ONLY when a drafted worker message is strictly a read-only diagnostic /
// status check with zero mutating, external, or Hard Red Line instructions.
export function isReadOnlyDiagnosticSend(message) {
  const s = String(message ?? "").trim();
  if (!s) return false;
  if (!READ_ONLY_DIAGNOSTIC_VERBS_RE.test(s)) return false;
  // Strip explicit negations like "do not merge/deploy/modify/cutover" before checking write verbs
  const affirmative = s
    .split(/\r?\n|;\s*|(?<=[.!?])\s+/)
    .filter((clause) => !/\b(?:do\s+not|don['’]?t|never|no|without|read[- ]?only)\b/i.test(clause))
    .join(" ");
  if (MUTATING_OR_REDLINE_SEND_RE.test(affirmative)) return false;
  return true;
}

const DECLARATIVE_OWNER_POLICY_DIRECTIVE_RE =
  /\b(?:should\s+not|shouldn['’]?t|must\s+not|mustn['’]?t)\s+be\s+(?:on|in)\s+(?:our|the|my)\b|\b(?:i\s+)?only\s+want\b[^.!?\n]{0,80}\b(?:on|in|there|shown|kept|included|listed)\b|\b(?:we\s+)?(?:shouldn['’]?t|should\s+not)\s+have\s+any\s+(?:duplicate|duplicates)\b/i;

function isDeclarativeOwnerPolicyDirective(intent) {
  const unquoted = stripQuotedText(String(intent ?? "")).trim();
  if (!unquoted) return false;
  const cleaned = unquoted.replace(DELEGATION_RED_LINE_CARVEOUT_RE, " ");
  if (DELEGATION_GLOBAL_VETO_RE.test(cleaned)) return false;
  if (DIRECT_ANSWER_LEADING_REFUSAL_RE.test(unquoted)) return false;
  if (DIRECT_ANSWER_PASSIVE_QUERY_RE.test(unquoted)) return false;
  return DECLARATIVE_OWNER_POLICY_DIRECTIVE_RE.test(unquoted);
}

export function isSupervisorActionableDirective(intent, options = {}) {
  const value = String(intent ?? "").trim();
  if (!value) return false;
  if (intentFamilies(value).length > 0) return true;
  if (isConversationalAssentOrChoice(value, options.previousAssistantText)) return true;
  if (isDirectOwnerAnswerToQuestion(value, options.previousAssistantText)) return true;
  if (isOwnerBugOrDefectReport(value)) return true;
  if (isDeclarativeOwnerPolicyDirective(value)) return true;
  if (FOLLOW_THROUGH_DIRECTIVE_RE.test(stripQuotedText(value))) return true;
  const prev = stripQuotedText(String(options.previousAssistantText ?? "")).trim();
  if (prev && SEND_VERIFICATION_QUERY_RE.test(value) && PRIOR_HANDOFF_CLAIM_RE.test(prev)) {
    return true;
  }
  return SUPERVISOR_DIRECTIVE_RE.test(value) || hasDelegatedActionDirective(value);
}

// The intent a tainted turn is judged on: the owner's own words only. The
// previous assistant message is never added, since it can quote text a tool
// read; a bare "yes" confirms a card through its code (confirmSpoken).
export function ownerIntentText(text) {
  return String(text ?? "").trim();
}

// ---------------------------------------------------------------------------
// The spoken confirm. The whole text must be assent (or refusal) plus filler
// and at most one 2-3 digit code: "Yes. Please approve that", "yes 42",
// "do it", "no 17". Anything else, a bystander sentence included, is not one.

const YES_PHRASES = [
  "click approve", "click allow", "click yes", "click it", "press approve", "tap approve",
  "fine with me", "fine by me", "works for me",
  "go for it", "ship it", "ship that", "merge it", "merge that", "route it", "route that",
  "looks good", "looks fine", "sounds good", "sounds fine",
  "go ahead", "do it", "do that", "send it", "send that", "run it", "run that", "yes please",
  "yes", "yeah", "yep", "yup", "ok", "okay", "sure", "approve", "approved", "confirm", "confirmed", "proceed", "allow", "lgtm"
].map((phrase) => phrase.split(" "));
const NO_PHRASES = [
  "do not allow", "don't allow", "dont allow", "do not", "don't", "dont", "no", "nope", "cancel", "deny", "denied", "reject", "stop"
].map((phrase) => phrase.split(" "));
// A short contextual reply can contain the action word it is agreeing to:
// "yes ask" answers a card that proposes asking another session.  It is still
// only accepted by confirmSpoken when exactly one pending card belongs to this
// chat, so the word never authorizes an unrelated action by itself.
const FILLER = new Set(["please", "it", "that", "this", "for", "me", "now", "then", "and", "just", "the", "one", "code", "number", "ask"]);

function consume(words, index, phrases) {
  for (const phrase of phrases) {
    if (phrase.every((word, offset) => words[index + offset] === word)) return phrase.length;
  }
  return 0;
}

export function matchConfirmation(text) {
  const raw = String(text ?? "").trim().toLowerCase();
  if (!raw || raw.length > 120) return null;
  const words = raw.replace(/[’]/g, "'").replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);
  let code = null;
  let yes = 0;
  let no = 0;
  for (let index = 0; index < words.length;) {
    const word = words[index];
    if (/^\d{2,3}$/.test(word)) {
      if (code !== null) return null;
      code = word;
      index += 1;
      continue;
    }
    // Longest phrase first, refusals before assent ("do not" before "do it").
    const refusal = consume(words, index, NO_PHRASES);
    if (refusal) { no += 1; index += refusal; continue; }
    const assent = consume(words, index, YES_PHRASES);
    if (assent) { yes += 1; index += assent; continue; }
    if (FILLER.has(word)) { index += 1; continue; }
    return null;
  }
  if (yes && !no) return { decision: "approve", code };
  if (no && !yes) return { decision: "deny", code };
  return null;
}

const BATCH_WORDS = new Set(["all", "everything"]);
const MULTI_FILLER = new Set([...FILLER, "codes", "numbers", "of", "them", "these", "those", "to"]);

// Typed owner confirmations can approve or deny multiple pending codes in one
// message ("yes 60, yes 19, yes 78", "approve 60 19 78", "yes all", "yes both").
// Single-code and codeless confirms delegate to matchConfirmation so voice/single rules hold.
export function matchConfirmations(text) {
  const single = matchConfirmation(text);
  if (single) {
    return { decision: single.decision, codes: single.code ? [single.code] : [], all: false };
  }
  const raw = String(text ?? "").trim().toLowerCase();
  if (!raw || raw.length > 200) return null;
  const words = raw.replace(/[’]/g, "'").replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);
  const codes = [];
  let all = false;
  let both = false;
  let yes = 0;
  let no = 0;
  for (let index = 0; index < words.length;) {
    const word = words[index];
    if (/^\d{2,3}$/.test(word)) {
      if (!codes.includes(word)) codes.push(word);
      index += 1;
      continue;
    }
    if (BATCH_WORDS.has(word)) {
      all = true;
      index += 1;
      continue;
    }
    if (word === "both") {
      both = true;
      index += 1;
      continue;
    }
    const refusal = consume(words, index, NO_PHRASES);
    if (refusal) { no += 1; index += refusal; continue; }
    const assent = consume(words, index, YES_PHRASES);
    if (assent) { yes += 1; index += assent; continue; }
    if (MULTI_FILLER.has(word)) { index += 1; continue; }
    return null;
  }
  if (both && all) return null;
  if (both && codes.length > 0 && codes.length !== 2) return null;
  if (!all && !both && codes.length < 2) return null;
  const decision = yes && !no ? "approve" : no && !yes ? "deny" : null;
  if (!decision) return null;
  if (both && codes.length === 0) {
    return { decision, codes: [], all: true, count: 2 };
  }
  return { decision, codes, all };
}

const REFINED_CONFIRM_RE = /^\s*(?:(?:yes|yeah|yep|yup|ok|okay|sure|approve|approved|confirm|confirmed|go\s+ahead|do\s+it)\s+(?:code\s+|number\s+)?(\d{2,3}))\s*(?:[,;:.!-]+\s*|\s+)([\s\S]+?)\s*$/i;
const REFINED_CONFIRM_REFUSAL_RE = /^(?:(?:but|and)\s+)?(?:actually\s+)?(?:no|nope|cancel|deny|reject|stop|never\s*mind|hold\s+off|wait\b|don['’]?t\s+(?:do\s+(?:it|that)|approve|send|run|proceed)|do\s+not\s+(?:do\s+(?:it|that)|approve|send|run|proceed))\b/i;
const REFINED_CONFIRM_SECOND_CODE_RE = /\b(?:yes|no|approve|deny|cancel)\s+(?:code\s+|number\s+)?\d{2,3}\b/i;

// Typed non-voice owner confirmation that approves a pending 2-3 digit code
// while attaching modifying instructions (e.g. "yes 11 but make sure its a
// workflow loop not hard coded"). Pure confirmations still match
// matchConfirmations() first; refusals and mixed multi-code messages return null.
export function matchConfirmationWithRefinement(text) {
  if (matchConfirmations(text)) return null;
  const raw = String(text ?? "").trim();
  if (!raw || raw.length > 800) return null;
  const match = REFINED_CONFIRM_RE.exec(raw);
  if (!match) return null;
  const code = match[1];
  const refinement = match[2].trim();
  if (!refinement || refinement.length < 3) return null;
  if (REFINED_CONFIRM_REFUSAL_RE.test(refinement)) return null;
  if (REFINED_CONFIRM_SECOND_CODE_RE.test(refinement)) return null;
  return { decision: "approve", code, refinement };
}

const TARGET_KEY_FIELDS = Object.freeze([
  "id", "threadKey", "key", "targetKey", "fromThreadKey",
  "sessionId", "agentId", "questionId", "cardId", "actionId", "workId", "itemId"
]);
const TARGET_SCOPE_FIELDS = Object.freeze([
  "serverId", "host", "nodeId", "codingNodeId",
  "name", "target", "chat", "thread", "prRef", "repo", "project", "cwd", "workspace", "workspaceId"
]);
const EXACT_SCOPE_FIELDS = Object.freeze(["serverId", "host", "nodeId", "codingNodeId", "cwd", "workspaceId"]);
const TARGET_BOUND_TOOLS = new Set([
  "fleet_send_message",
  "reply_to_coding_agent",
  "start_coding_agent",
  "fleet_thread",
  "fleet_control_session",
  "fleet_answer_question",
  "fleet_act_card",
  "fleet_admin_merge",
  "fleet_batch_cards",
  "fleet_dispatch_goal",
  "fleet_start_session",
  "fleet_act_active_work",
  "fleet_track_work",
  "fleet_organize_project",
  "fleet_request_closeout",
  "fleet_archive_session",
  "fleet_update_session_settings",
  "fleet_deliver_secret"
]);

const CASE_SENSITIVE_TARGET_FIELDS = new Set([
  ...TARGET_KEY_FIELDS,
  "serverId",
  "host",
  "nodeId",
  "codingNodeId",
  "cwd",
  "workspaceId"
]);

function normalizeTargetValue(value, { preserveCase = false } = {}) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    const clean = preserveCase ? trimmed : trimmed.toLowerCase();
    return clean || null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function extractTargetFields(args, fieldNames) {
  const out = {};
  if (!args || typeof args !== "object") return out;
  for (const field of fieldNames) {
    const val = normalizeTargetValue(args[field], { preserveCase: CASE_SENSITIVE_TARGET_FIELDS.has(field) });
    if (val) out[field] = val;
  }
  return out;
}

function extractBatchTargetIds(args) {
  if (!args || typeof args !== "object") return [];
  const ids = new Set();
  if (Array.isArray(args.cardIds)) {
    for (const id of args.cardIds) {
      const norm = normalizeTargetValue(id, { preserveCase: true });
      if (norm) ids.add(norm);
    }
  }
  if (Array.isArray(args.keys)) {
    for (const key of args.keys) {
      const norm = normalizeTargetValue(key, { preserveCase: true });
      if (norm) ids.add(norm);
    }
  }
  if (Array.isArray(args.pinnedTargets)) {
    for (const target of args.pinnedTargets) {
      const raw = typeof target === "object" && target !== null
        ? (target.cardId ?? target.id ?? target.questionId ?? target.threadKey ?? null)
        : target;
      const norm = normalizeTargetValue(raw, { preserveCase: true });
      if (norm) ids.add(norm);
    }
  }
  return [...ids].sort();
}

// Captures the target identity of a pending action superseded by a refined
// confirmation ("yes 42 but ..."), so the one-shot approval grant can only
// execute against the exact same session/card/PR/project/batch target and op.
export function extractActionTargetBinding(toolName, args) {
  const tool = String(toolName ?? "").trim();
  const isCodingStart = tool === "start_coding_agent";
  const keyFields = isCodingStart
    ? TARGET_KEY_FIELDS.filter((f) => f !== "sessionId")
    : TARGET_KEY_FIELDS;
  const keys = extractTargetFields(args, keyFields);
  const scopes = extractTargetFields(args, TARGET_SCOPE_FIELDS);
  if (isCodingStart || tool === "reply_to_coding_agent") {
    const prov = normalizeTargetValue(args?.provider);
    if (prov) scopes.provider = prov;
    if (isCodingStart) {
      // BuiltinCodingSupervisor.prepare() stores workspace.path in `project`.
      const exactProject = normalizeTargetValue(args?.project, { preserveCase: true });
      if (exactProject) scopes.project = exactProject;
    }
  }
  const batchIds = extractBatchTargetIds(args);
  const rawOp = normalizeTargetValue(args?.op ?? args?.action ?? args?.operation ?? null);
  const op = tool === "fleet_archive_session"
    ? `${rawOp || "archive"}:${args?.force === true ? "force" : "safe"}:${args?.requireCloseout === false ? "skip_closeout" : "closeout"}`
    : tool === "fleet_update_session_settings"
    ? `permissions:${args?.permissions ? "change" : "unchanged"}`
    : tool === "fleet_deliver_secret"
    ? `${args?.allowPlaintextFallback === true ? "plaintext" : "out_of_band"}:${(Array.isArray(args?.envNames) ? args.envNames : (args?.envName ? [args.envName] : [])).map((v) => String(v ?? "").trim()).filter(Boolean).sort().join(",")}`
    : rawOp;
  const requiresTarget = TARGET_BOUND_TOOLS.has(tool)
    && !(tool === "fleet_act_active_work" && op === "scan_inventory");
  const hasTarget = Object.keys(keys).length > 0 || Object.keys(scopes).length > 0 || batchIds.length > 0;
  return { toolName: tool, keys, scopes, batchIds, op, requiresTarget, hasTarget };
}

export function matchesActionTargetBinding(binding, toolName, args) {
  if (!binding || typeof binding !== "object") return false;
  if (binding.toolName !== String(toolName ?? "").trim()) return false;
  const current = extractActionTargetBinding(toolName, args);
  if (binding.op && current.op !== binding.op) return false;
  if (binding.requiresTarget && !binding.hasTarget) return false;
  if (!binding.hasTarget) return !current.hasTarget;

  const bindingBatchIds = Array.isArray(binding.batchIds) ? binding.batchIds : [];
  if (bindingBatchIds.length > 0) {
    if (current.batchIds.length === 0) return false;
    const allowed = new Set(bindingBatchIds);
    if (!current.batchIds.every((id) => allowed.has(id))) return false;
  }

  const bindingKeyEntries = Object.entries(binding.keys ?? {});
  const currentKeyEntries = Object.entries(current.keys ?? {});
  if (bindingKeyEntries.length > 0) {
    if (currentKeyEntries.length !== bindingKeyEntries.length) return false;
    for (const [field, expected] of bindingKeyEntries) {
      if (current.keys[field] !== expected) return false;
    }
  } else if (currentKeyEntries.length > 0 && bindingBatchIds.length === 0) {
    // Pending action bound only to scope selectors (e.g. workspace/serverId)
    // without an explicit opaque key; reject newly introduced session/card keys
    // such as `fromThreadKey` or `threadKey` that can redirect target resolution.
    return false;
  }

  const bindingScopeEntries = Object.entries(binding.scopes ?? {});
  for (const exactField of EXACT_SCOPE_FIELDS) {
    if ((binding.scopes?.[exactField] ?? null) !== (current.scopes?.[exactField] ?? null)) {
      return false;
    }
  }
  if (bindingScopeEntries.length > 0) {
    for (const [field, expected] of bindingScopeEntries) {
      if (Object.hasOwn(current.scopes, field) && current.scopes[field] !== expected) return false;
    }
    if (bindingKeyEntries.length === 0 && bindingBatchIds.length === 0) {
      const allScopesMatched = bindingScopeEntries.every(([field, expected]) => current.scopes[field] === expected);
      if (!allScopesMatched) return false;
    }
  }
  return true;
}

// Strict parser for standalone owner budget commands so the owner can top up
// or adjust the daily budget in chat even when the current daily budget is
// already exhausted (0 LLM tokens required).
export function parseDirectBudgetCommand(text) {
  const raw = String(text ?? "").trim();
  if (!raw || raw.length > 160 || /\?\s*$/.test(raw)) return null;
  const cleaned = raw.replace(/^[.,;:!?\s]+|[.,;:!?\s]+$/g, "");

  if (/^(?:please\s+)?reset\s+(?:my\s+|the\s+)?(?:today['’]?s\s+)?(?:extra|bonus)\s+budget$/i.test(cleaned)) {
    return { resetTodayBonus: true };
  }

  const plusOnly = /^(?:please\s+)?(?:\+\s*\$?\s*(\d+(?:\.\d{1,2})?)|(?:add|top\s*up|bump)\s+\+?\s*\$\s*(\d+(?:\.\d{1,2})?))(?:\s+(?:more|extra|for\s+today|today|to\s+(?:my\s+|the\s+)?(?:daily\s+)?(?:budget|spend(?:\s+limit)?|limit)))?$/i.exec(cleaned)
    ?? /^(?:please\s+)?(?:add|top\s*up|put|give\s+me)\s+\+?\s*\$?\s*(\d+(?:\.\d{1,2})?)\s+(?:more\s+|extra\s+)?(?:to|onto|into|for)\s+(?:my\s+|the\s+|today['’]?s\s+)?(?:daily\s+)?(?:budget|spend(?:\s+limit)?)$/i.exec(cleaned);
  if (plusOnly) {
    const amount = Number(plusOnly[1] ?? plusOnly[2]);
    if (Number.isFinite(amount) && amount >= 0.01 && amount <= 10000) {
      return { addUsdToday: amount };
    }
  }

  const setLimit = /^(?:please\s+)?(?:set|change|update|raise|increase|bump)\s+(?:my\s+|the\s+)?(?:daily\s+)?(?:budget|spend\s+(?:limit|cap))(?:\s+limit)?\s+to\s+\$?\s*(\d+(?:\.\d{1,2})?)(?:\s*(?:\/\s*day|per\s+day|a\s+day|daily))?$/i.exec(cleaned);
  if (setLimit) {
    const limit = Number(setLimit[1]);
    if (Number.isFinite(limit) && limit >= 0.5 && limit <= 10000) {
      return { dailyUsdLimit: limit };
    }
  }

  return null;
}
