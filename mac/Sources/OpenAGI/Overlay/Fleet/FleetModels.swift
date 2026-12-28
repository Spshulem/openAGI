import Foundation
import SupervisorChannelsKit

// Wire shapes for the local daemon's /fleet/api/* routes (src/fleet/routes.js).
//
// Same version-skew rules as BriefModels: the app routinely talks to a daemon
// of another version, so a renamed or retyped field costs that FIELD, and one
// question this build can't parse costs that QUESTION, never the whole state.

/// Decodes `T`, or nothing at all. See BriefModels' twin for why array
/// elements are wrapped in this.
private struct Lossy<T: Decodable>: Decodable {
  let value: T?
  init(from decoder: Decoder) throws { value = try? T(from: decoder) }
}

/// One open "needs you" question from the coding-agent supervisor.
struct FleetSuggestionIssueDraft: Decodable, Equatable {
  let title: String?
  let body: String?
}

struct FleetSuggestionPlan: Decodable, Equatable {
  let remedy: String?
  let label: String?
  let nextAction: String?
  let acceptance: String?
  let issueDraft: FleetSuggestionIssueDraft?
}

struct FleetWorkspaceEntry: Decodable, Equatable, Identifiable {
  struct Target: Decodable, Equatable {
    let serverId: String?
    let hostLabel: String?
    let cwd: String?
  }

  let id: String
  let name: String
  let repo: String?
  let defaultTarget: Target?
}

struct FleetHierarchySession: Decodable, Equatable, Identifiable {
  let key: String
  let title: String?
  let host: String?
  let serverId: String?
  let cwd: String?
  let state: String?
  let lastActivityAt: String?
  let theme: String?
  let themeId: String?
  let provider: String?
  let model: String?
  let actorLabel: String?
  var id: String { key }
}

struct FleetHierarchyTheme: Decodable, Equatable, Identifiable {
  struct Counts: Decodable, Equatable {
    let running: Int?
    let idle: Int?
    let sleeping: Int?
    let total: Int?
  }

  let id: String
  let name: String
  let source: String?
  let counts: Counts?
  let needsYouCount: Int?
  let sessions: [FleetHierarchySession]

  enum CodingKeys: String, CodingKey { case id, name, source, counts, needsYouCount, sessions }

  init(id: String, name: String, source: String? = nil, counts: Counts? = nil, needsYouCount: Int? = nil, sessions: [FleetHierarchySession] = []) {
    self.id = id
    self.name = name
    self.source = source
    self.counts = counts
    self.needsYouCount = needsYouCount
    self.sessions = sessions
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
    name = (try? c.decode(String.self, forKey: .name)) ?? id
    source = try? c.decodeIfPresent(String.self, forKey: .source)
    counts = try? c.decodeIfPresent(Counts.self, forKey: .counts)
    needsYouCount = try? c.decodeIfPresent(Int.self, forKey: .needsYouCount)
    sessions = ((try? c.decodeIfPresent([Lossy<FleetHierarchySession>].self, forKey: .sessions)) ?? []).compactMap(\.value)
  }
}

struct FleetHierarchyProject: Decodable, Equatable, Identifiable {
  struct Counts: Decodable, Equatable {
    let running: Int?
    let idle: Int?
    let sleeping: Int?
    let total: Int?
  }

  let id: String
  let name: String
  let repo: String?
  let pinned: Bool
  let priority: String?
  let deadlineAt: String?
  let goal: String?
  let approvedDone: Bool?
  let counts: Counts?
  let needsYouCount: Int?
  let themes: [FleetHierarchyTheme]

  enum CodingKeys: String, CodingKey { case id, name, repo, pinned, priority, deadlineAt, goal, approvedDone, counts, needsYouCount, themes }

  init(
    id: String,
    name: String,
    repo: String? = nil,
    pinned: Bool = false,
    priority: String? = nil,
    deadlineAt: String? = nil,
    goal: String? = nil,
    approvedDone: Bool? = nil,
    counts: Counts? = nil,
    needsYouCount: Int? = nil,
    themes: [FleetHierarchyTheme] = []
  ) {
    self.id = id
    self.name = name
    self.repo = repo
    self.pinned = pinned
    self.priority = priority
    self.deadlineAt = deadlineAt
    self.goal = goal
    self.approvedDone = approvedDone
    self.counts = counts
    self.needsYouCount = needsYouCount
    self.themes = themes
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = (try? c.decode(String.self, forKey: .id)) ?? UUID().uuidString
    name = (try? c.decode(String.self, forKey: .name)) ?? id
    repo = try? c.decodeIfPresent(String.self, forKey: .repo)
    pinned = (try? c.decodeIfPresent(Bool.self, forKey: .pinned)) ?? false
    priority = try? c.decodeIfPresent(String.self, forKey: .priority)
    deadlineAt = try? c.decodeIfPresent(String.self, forKey: .deadlineAt)
    goal = try? c.decodeIfPresent(String.self, forKey: .goal)
    approvedDone = try? c.decodeIfPresent(Bool.self, forKey: .approvedDone)
    counts = try? c.decodeIfPresent(Counts.self, forKey: .counts)
    needsYouCount = try? c.decodeIfPresent(Int.self, forKey: .needsYouCount)
    themes = ((try? c.decodeIfPresent([Lossy<FleetHierarchyTheme>].self, forKey: .themes)) ?? []).compactMap(\.value)
  }
}

struct FleetHierarchyResponse: Decodable, Equatable {
  let projects: [FleetHierarchyProject]

  enum CodingKeys: String, CodingKey { case projects }

  init(projects: [FleetHierarchyProject] = []) {
    self.projects = projects
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    projects = ((try? c.decodeIfPresent([Lossy<FleetHierarchyProject>].self, forKey: .projects)) ?? []).compactMap(\.value)
  }
}

struct FleetDecisionSource: Decodable, Equatable {
  let questionId: String?
  let threadKey: String?
  let threadKeys: [String]
  let app: String?
  let cardId: String?
  let itemId: String?

  enum CodingKeys: String, CodingKey { case questionId, threadKey, threadKeys, app, cardId, itemId }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    questionId = try? c.decodeIfPresent(String.self, forKey: .questionId)
    threadKey = try? c.decodeIfPresent(String.self, forKey: .threadKey)
    threadKeys = ((try? c.decodeIfPresent([Lossy<String>].self, forKey: .threadKeys)) ?? []).compactMap { $0.value }
    app = try? c.decodeIfPresent(String.self, forKey: .app)
    cardId = try? c.decodeIfPresent(String.self, forKey: .cardId)
    itemId = try? c.decodeIfPresent(String.self, forKey: .itemId)
  }
}

struct FleetCardAction: Decodable, Equatable {
  let op: String?
  let label: String?
  let value: String?
  /// The option the card recommends. False from a hub before it.
  var recommended: Bool = false
  /// Merges over a required review with admin rights. False from a hub before it.
  var adminBypass: Bool = false
  var destructive: Bool = false
  /// Optional explicit hub hints for input-seeking actions (e.g. "Choose a domain").
  var requiresInput: Bool? = nil
  var inputPrompt: String? = nil
  var inputPlaceholder: String? = nil

  var needsCustomInput: Bool {
    NeedsYouInputDetector.requiresCustomInput(label: label ?? value ?? "", explicitFlag: requiresInput)
  }

  enum CodingKeys: String, CodingKey {
    case op, label, value, recommended, adminBypass, destructive
    case requiresInput, inputPrompt, inputPlaceholder
  }

  init(
    op: String?,
    label: String?,
    value: String?,
    recommended: Bool = false,
    adminBypass: Bool = false,
    destructive: Bool = false,
    requiresInput: Bool? = nil,
    inputPrompt: String? = nil,
    inputPlaceholder: String? = nil
  ) {
    self.op = op
    self.label = label
    self.value = value
    self.recommended = recommended
    self.adminBypass = adminBypass
    self.destructive = destructive
    self.requiresInput = requiresInput
    self.inputPrompt = inputPrompt
    self.inputPlaceholder = inputPlaceholder
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    op = try? c.decodeIfPresent(String.self, forKey: .op)
    label = try? c.decodeIfPresent(String.self, forKey: .label)
    value = try? c.decodeIfPresent(String.self, forKey: .value)
    recommended = (try? c.decodeIfPresent(Bool.self, forKey: .recommended)) ?? false
    adminBypass = (try? c.decodeIfPresent(Bool.self, forKey: .adminBypass)) ?? false
    destructive = (try? c.decodeIfPresent(Bool.self, forKey: .destructive)) ?? false
    requiresInput = try? c.decodeIfPresent(Bool.self, forKey: .requiresInput)
    inputPrompt = try? c.decodeIfPresent(String.self, forKey: .inputPrompt)
    inputPlaceholder = try? c.decodeIfPresent(String.self, forKey: .inputPlaceholder)
  }
}

struct FleetDecisionItem: Decodable, Equatable, Identifiable {
  let itemId: String?
  let source: FleetDecisionSource?
  let headline: String
  let options: [String]
  let multiSelect: Bool
  let freeText: Bool
  let active: Bool
  var id: String { itemId ?? headline }

  enum CodingKeys: String, CodingKey { case itemId, source, headline, options, multiSelect, freeText, active }
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    itemId = try? c.decodeIfPresent(String.self, forKey: .itemId)
    source = try? c.decodeIfPresent(FleetDecisionSource.self, forKey: .source)
    headline = (try? c.decodeIfPresent(String.self, forKey: .headline)) ?? "Owner decision"
    options = ((try? c.decodeIfPresent([Lossy<String>].self, forKey: .options)) ?? []).compactMap { $0.value }
    multiSelect = (try? c.decodeIfPresent(Bool.self, forKey: .multiSelect)) ?? false
    freeText = (try? c.decodeIfPresent(Bool.self, forKey: .freeText)) ?? false
    active = (try? c.decodeIfPresent(Bool.self, forKey: .active)) ?? false
  }
}

struct FleetQuestion: Decodable, Equatable, Identifiable {
  let id: String
  let kind: String?
  let title: String
  let body: String
  /// The fixed answers the supervisor offers. "dismiss" is dropped here: the
  /// row has its own Dismiss button, and a second one would be the same action.
  let options: [String]
  let threadKey: String?
  let threadKeys: [String]
  let prRef: String?
  let reviewReason: String?
  let reviewCategory: String?
  let pinned: Bool
  let createdAt: String?
  let needsYou: Bool
  let decisionHeadline: String?
  let decisionFact: String?
  let decisionSource: FleetDecisionSource?
  let decisionAction: FleetCardAction?
  let remainingItemIds: [String]
  let decisionItems: [FleetDecisionItem]
  /// When the agent asked, else when the supervisor first asked the owner.
  let askedAt: String?
  /// The chat it is about: "remote-dev · Remote dev setup (Conductor)".
  let chatLabel: String?
  /// "here" or "agent app". Nil from a daemon before it: the options decide.
  let answerIn: String?
  let openChat: FleetOpenChat?
  /// A grouped question names each of its chats.
  let chats: [FleetOpenChat]
  /// Merge, production, release, deploy, delete, force-push: the full text
  /// shows before any button.
  let risky: Bool
  /// The agent message the ask came from (untrusted, redacted).
  let askContext: String?
  /// The hub takes a typed reply for it (POST /fleet/api/questions/:id
  /// { reply }). False from a hub before it.
  var canReply: Bool = false
  let project: String?
  let plan: FleetSuggestionPlan?
  let clarificationAnswer: String?
  let blockingCount: Int
  let blockingSummary: String?
  let actorLabel: String?
  let subchannel: String?
  let labels: [String]
  var approvalId: String? = nil
  var approvalRevision: Int? = nil
  var compiledDecision: CompiledDecision? = nil

  enum CodingKeys: String, CodingKey {
    case id, kind, title, body, options, threadKey, threadKeys, prRef, reviewReason, reviewCategory, pinned, createdAt, needsYou, decisionHeadline, decisionFact, decisionSource, decisionAction, remainingItemIds, decisionItems
    case askedAt, chatLabel, answerIn, openChat, chats, risky, askContext, canReply, project, meta
    case blockingCount, blockingSummary, actorLabel, subchannel, labels, compiledDecision
  }

  private enum MetaKeys: String, CodingKey { case plan, clarification, approvalId, revision }
  private enum ClarificationKeys: String, CodingKey { case answer }

  /// Why the supervisor's review kept it, or the close the owner overrode
  /// with Reopen. Same wording as the /fleet page.
  var reviewNote: String? {
    guard let reason = reviewReason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty else {
      return nil
    }
    if pinned, let category = reviewCategory, category != "live" {
      return "You reopened it. The supervisor had said: \(reason)"
    }
    return "Supervisor: \(reason)"
  }
}

extension FleetQuestion {
  /// Options the owner can tap. "open thread" is left out: the supervisor
  /// can't carry it to the agent and always hands it back.
  var isClarificationQuestion: Bool {
    kind == "suggestion" && options.contains("Answer question")
  }

  var tappableOptions: [String] { options.filter { $0 != Self.openThread } }

  var displayAskContext: String? {
    guard let text = askContext?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
    return risky ? text : FleetThreadSummary.tail(text, FleetThreadSummary.excerptMax)
  }

  /// True when the answer has to be typed in the agent's own app.
  var answersInThread: Bool { answerIn.map { $0 == "agent app" } ?? options.contains(Self.openThread) }

  /// "asked 3h ago": the agent's ask time, else the question's own.
  var askedTime: String? { askedAt ?? createdAt }

  /// True when this question belongs to an `enriching` or `auto_handled` compiled
  /// lifecycle (or non-owner verdict) and must remain hidden from Inbox & Briefs.
  var isHiddenCompiledLifecycle: Bool {
    guard let compiled = compiledDecision else { return false }
    return !compiled.isVisibleInInbox
  }

  /// Visibility check combining compiled decision status/verdict and `needsYou`.
  func isVisibleInInbox(card: FleetCardBrief?) -> Bool {
    if let cardCompiled = card?.compiledDecision {
      return cardCompiled.isVisibleInInbox && SupervisorAttentionCounting.isVisibleCompiledCard(
        status: cardCompiled.status,
        needsYou: needsYou && (card?.needsYou ?? true)
      )
    }
    if let compiled = compiledDecision {
      return compiled.isVisibleInInbox && SupervisorAttentionCounting.isVisibleCompiledCard(
        status: compiled.status,
        needsYou: needsYou && (card?.needsYou ?? true)
      )
    }
    return SupervisorAttentionCounting.isVisibleCompiledCard(
      status: nil,
      needsYou: needsYou && (card?.needsYou ?? true)
    )
  }

  /// Every chat the question is about, the one it names first.
  var allChats: [FleetOpenChat] {
    if !chats.isEmpty { return chats }
    return openChat.map { [$0] } ?? []
  }

  static let openThread = "open thread"

  /// "on it" -> "On it" for the supervisor's own fixed answers. An agent's
  /// own choices stay exactly as the agent wrote them (branch names, paths).
  func label(for option: String) -> String {
    guard kind != "agent-ask", let first = option.first else { return option }
    return first.uppercased() + option.dropFirst()
  }
}

/// What the last answer or dismissal of one question did, shown in its row.
struct FleetNote: Equatable {
  let text: String
  let isError: Bool
}

// init(from:) in an extension keeps the synthesized memberwise init.
extension FleetQuestion {
  /// Only `id` is required: it is the one thing the client cannot invent.
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    kind = try? c.decodeIfPresent(String.self, forKey: .kind)
    title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? "(untitled)"
    body = (try? c.decodeIfPresent(String.self, forKey: .body)) ?? ""
    let rawOptions = (try? c.decodeIfPresent([Lossy<String>].self, forKey: .options)) ?? []
    options = rawOptions.compactMap { $0.value }.filter { !$0.isEmpty && $0 != "dismiss" }
    threadKey = try? c.decodeIfPresent(String.self, forKey: .threadKey)
    threadKeys = ((try? c.decodeIfPresent([Lossy<String>].self, forKey: .threadKeys)) ?? []).compactMap { $0.value }
    prRef = try? c.decodeIfPresent(String.self, forKey: .prRef)
    reviewReason = try? c.decodeIfPresent(String.self, forKey: .reviewReason)
    reviewCategory = try? c.decodeIfPresent(String.self, forKey: .reviewCategory)
    pinned = (try? c.decodeIfPresent(Bool.self, forKey: .pinned)) ?? false
    createdAt = try? c.decodeIfPresent(String.self, forKey: .createdAt)
    needsYou = (try? c.decodeIfPresent(Bool.self, forKey: .needsYou)) ?? true
    decisionHeadline = try? c.decodeIfPresent(String.self, forKey: .decisionHeadline)
    decisionFact = try? c.decodeIfPresent(String.self, forKey: .decisionFact)
    decisionSource = try? c.decodeIfPresent(FleetDecisionSource.self, forKey: .decisionSource)
    decisionAction = try? c.decodeIfPresent(FleetCardAction.self, forKey: .decisionAction)
    remainingItemIds = ((try? c.decodeIfPresent([Lossy<String>].self, forKey: .remainingItemIds)) ?? []).compactMap { $0.value }
    decisionItems = ((try? c.decodeIfPresent([Lossy<FleetDecisionItem>].self, forKey: .decisionItems)) ?? []).compactMap { $0.value }
    askedAt = try? c.decodeIfPresent(String.self, forKey: .askedAt)
    chatLabel = try? c.decodeIfPresent(String.self, forKey: .chatLabel)
    answerIn = try? c.decodeIfPresent(String.self, forKey: .answerIn)
    openChat = try? c.decodeIfPresent(FleetOpenChat.self, forKey: .openChat)
    chats = ((try? c.decodeIfPresent([Lossy<FleetOpenChat>].self, forKey: .chats)) ?? []).compactMap { $0.value }
    risky = (try? c.decodeIfPresent(Bool.self, forKey: .risky)) ?? false
    askContext = try? c.decodeIfPresent(String.self, forKey: .askContext)
    canReply = (try? c.decodeIfPresent(Bool.self, forKey: .canReply)) ?? false
    project = try? c.decodeIfPresent(String.self, forKey: .project)
    if let mc = try? c.nestedContainer(keyedBy: MetaKeys.self, forKey: .meta) {
      plan = try? mc.decodeIfPresent(FleetSuggestionPlan.self, forKey: .plan)
      if let cc = try? mc.nestedContainer(keyedBy: ClarificationKeys.self, forKey: .clarification) {
        clarificationAnswer = try? cc.decodeIfPresent(String.self, forKey: .answer)
      } else {
        clarificationAnswer = nil
      }
      approvalId = try? mc.decodeIfPresent(String.self, forKey: .approvalId)
      approvalRevision = try? mc.decodeIfPresent(Int.self, forKey: .revision)
    } else {
      plan = nil
      clarificationAnswer = nil
      approvalId = nil
      approvalRevision = nil
    }
    blockingCount = (try? c.decodeIfPresent(Int.self, forKey: .blockingCount)) ?? 0
    blockingSummary = try? c.decodeIfPresent(String.self, forKey: .blockingSummary)
    actorLabel = try? c.decodeIfPresent(String.self, forKey: .actorLabel)
    subchannel = try? c.decodeIfPresent(String.self, forKey: .subchannel)
    labels = ((try? c.decodeIfPresent([Lossy<String>].self, forKey: .labels)) ?? []).compactMap { $0.value }
    compiledDecision = try? c.decodeIfPresent(CompiledDecision.self, forKey: .compiledDecision)
  }
}

/// What opens one thread's own chat (src/fleet/contracts.js openChatFor).
/// url nil: no link opens it; label names the workspace or folder and the
/// app, and note says why.
struct FleetOpenChat: Decodable, Equatable {
  let app: String?
  let url: String?
  let label: String
  let note: String?
  /// Set on a grouped question's chats.
  let threadKey: String?

  enum CodingKeys: String, CodingKey { case app, url, label, note, threadKey }

  init(app: String?, url: String?, label: String, note: String? = nil, threadKey: String? = nil) {
    self.app = app
    self.url = url
    self.label = label
    self.note = note
    self.threadKey = threadKey
  }

  /// `label` is required: a chat this build cannot name is not offered.
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let raw = try c.decode(String.self, forKey: .label).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !raw.isEmpty else {
      throw DecodingError.dataCorruptedError(forKey: .label, in: c, debugDescription: "empty label")
    }
    label = raw
    app = try? c.decodeIfPresent(String.self, forKey: .app)
    url = try? c.decodeIfPresent(String.self, forKey: .url)
    note = try? c.decodeIfPresent(String.self, forKey: .note)
    threadKey = try? c.decodeIfPresent(String.self, forKey: .threadKey)
  }

  /// The link that lands in this exact chat. Only the two app schemes the
  /// daemon sends: a daemon string is never opened as anything else.
  var link: URL? {
    guard let url, let parsed = URL(string: url), let scheme = parsed.scheme?.lowercased(),
          Self.schemes.contains(scheme) else { return nil }
    return parsed
  }

  static let schemes: Set<String> = ["conductor", "codex"]

  /// The app that shows this chat.
  var appName: String? {
    switch app {
    case "conductor": return "Conductor"
    case "codex": return "Codex"
    case "claude": return "Claude Code"
    case "antigravity": return "Antigravity"
    default: return nil
    }
  }

  /// With no link, the app that shows the chat's workspace, brought to the
  /// front. A Claude Code terminal session has none.
  var bundleIdentifier: String? {
    switch app {
    case "conductor": return "com.conductor.app"
    case "codex": return "com.openai.codex"
    default: return nil
    }
  }
}

struct FleetActivityEvent: Decodable, Equatable, Identifiable {
  let id: String
  let kind: String
  let actor: String?
  let project: String?
  let subchannel: String?
  let title: String
  let detail: String?
  let threadKey: String?
  let taskId: String?
  let prRef: String?
  let labels: [String]
  let at: String?

  enum CodingKeys: String, CodingKey {
    case id, kind, actor, project, subchannel, title, detail, threadKey, taskId, prRef, labels, at
  }

  init(id: String, kind: String = "action", actor: String? = nil, project: String? = nil,
       subchannel: String? = nil, title: String, detail: String? = nil, threadKey: String? = nil,
       taskId: String? = nil, prRef: String? = nil, labels: [String] = [], at: String? = nil) {
    self.id = id
    self.kind = kind
    self.actor = actor
    self.project = project
    self.subchannel = subchannel
    self.title = title
    self.detail = detail
    self.threadKey = threadKey
    self.taskId = taskId
    self.prRef = prRef
    self.labels = labels
    self.at = at
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? "action"
    actor = try? c.decodeIfPresent(String.self, forKey: .actor)
    project = try? c.decodeIfPresent(String.self, forKey: .project)
    subchannel = try? c.decodeIfPresent(String.self, forKey: .subchannel)
    title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? "Activity"
    detail = try? c.decodeIfPresent(String.self, forKey: .detail)
    threadKey = try? c.decodeIfPresent(String.self, forKey: .threadKey)
    taskId = try? c.decodeIfPresent(String.self, forKey: .taskId)
    prRef = try? c.decodeIfPresent(String.self, forKey: .prRef)
    labels = ((try? c.decodeIfPresent([Lossy<String>].self, forKey: .labels)) ?? []).compactMap { $0.value }
    at = try? c.decodeIfPresent(String.self, forKey: .at)
  }
}

/// Owner-configurable Supervisor preferences reported on GET /fleet/api/state.
struct FleetPreferences: Decodable, Equatable {
  let autoApprove: Bool
  let autoApproveCategories: [String: String]
  let mergePolicy: String?
  let allowAdminMergeOnOwnerApproval: Bool
  let cadence: String?
  let defaultPermittedNudges: String?
  let autoSlices: [String: String]
  let defaultAgentLocation: String?
  let defaultAgentHost: String?

  enum CodingKeys: String, CodingKey {
    case autoApprove, autoApproveCategories, mergePolicy, allowAdminMergeOnOwnerApproval, cadence, defaultPermittedNudges, autoSlices, defaultAgentLocation, defaultAgentHost
  }

  init(
    autoApprove: Bool = true,
    autoApproveCategories: [String: String] = [:],
    mergePolicy: String? = nil,
    allowAdminMergeOnOwnerApproval: Bool = false,
    cadence: String? = nil,
    defaultPermittedNudges: String? = nil,
    autoSlices: [String: String] = [:],
    defaultAgentLocation: String? = nil,
    defaultAgentHost: String? = nil
  ) {
    self.autoApprove = autoApprove
    self.autoApproveCategories = autoApproveCategories
    self.mergePolicy = mergePolicy
    self.allowAdminMergeOnOwnerApproval = allowAdminMergeOnOwnerApproval
    self.cadence = cadence
    self.defaultPermittedNudges = defaultPermittedNudges
    self.autoSlices = autoSlices
    self.defaultAgentLocation = defaultAgentLocation
    self.defaultAgentHost = defaultAgentHost
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    autoApprove = (try? c.decodeIfPresent(Bool.self, forKey: .autoApprove)) ?? true
    autoApproveCategories = (try? c.decodeIfPresent([String: String].self, forKey: .autoApproveCategories)) ?? [:]
    mergePolicy = try? c.decodeIfPresent(String.self, forKey: .mergePolicy)
    let explicitAdmin = try? c.decodeIfPresent(Bool.self, forKey: .allowAdminMergeOnOwnerApproval)
    allowAdminMergeOnOwnerApproval = explicitAdmin ?? (mergePolicy == "admin_when_owner_approves")
    cadence = try? c.decodeIfPresent(String.self, forKey: .cadence)
    defaultPermittedNudges = try? c.decodeIfPresent(String.self, forKey: .defaultPermittedNudges)
    autoSlices = (try? c.decodeIfPresent([String: String].self, forKey: .autoSlices)) ?? [:]
    let rawLoc = (try? c.decodeIfPresent(String.self, forKey: .defaultAgentLocation))?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    defaultAgentLocation = (rawLoc?.isEmpty == false) ? rawLoc : nil
    let rawHost = (try? c.decodeIfPresent(String.self, forKey: .defaultAgentHost))?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    defaultAgentHost = (rawHost?.isEmpty == false) ? rawHost : nil
  }

  var effectiveDefaultAgentLocation: String {
    Self.normalizedAgentLocation(defaultAgentLocation)
  }

  static func normalizedAgentLocation(_ raw: String?) -> String {
    let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return trimmed == "paseo" ? "paseo" : "openagi"
  }
}

/// The supervisor's health, without its questions. Equatable so the overlay
/// can watch it for height changes (the "Last scan failed" row).
struct FleetStatus: Equatable {
  let mode: String
  let enabled: Bool
  let running: Bool
  let lastTickAt: String?
  let lastError: String?
  let nextTickAt: String?
  /// The hub's freshness banner (src/fleet/freshness.js): its headline, then
  /// one line per source that is not live. Empty while everything is live.
  let freshness: [String]
  var freshnessHealth: FleetFreshnessHealth? = nil
  let autoApprove: Bool?
  let autoApproveCategories: [String: String]
  let allowAdminMergeOnOwnerApproval: Bool
  let cadence: String?
  let defaultPermittedNudges: String?
  let autoSlices: [String: String]
  let defaultAgentLocation: String?
  let defaultAgentHost: String?
  let preferences: FleetPreferences?

  init(
    mode: String,
    enabled: Bool,
    running: Bool,
    lastTickAt: String?,
    lastError: String?,
    nextTickAt: String? = nil,
    freshness: [String] = [],
    freshnessHealth: FleetFreshnessHealth? = nil,
    autoApprove: Bool? = nil,
    autoApproveCategories: [String: String] = [:],
    allowAdminMergeOnOwnerApproval: Bool = false,
    cadence: String? = nil,
    defaultPermittedNudges: String? = nil,
    autoSlices: [String: String] = [:],
    defaultAgentLocation: String? = nil,
    defaultAgentHost: String? = nil,
    preferences: FleetPreferences? = nil
  ) {
    self.mode = mode
    self.enabled = enabled
    self.running = running
    self.lastTickAt = lastTickAt
    self.lastError = lastError
    self.nextTickAt = nextTickAt
    self.freshness = freshness
    self.freshnessHealth = freshnessHealth
    self.autoApprove = autoApprove
    self.autoApproveCategories = autoApproveCategories
    self.allowAdminMergeOnOwnerApproval = allowAdminMergeOnOwnerApproval
    self.cadence = cadence
    self.defaultPermittedNudges = defaultPermittedNudges
    self.autoSlices = autoSlices
    self.defaultAgentLocation = defaultAgentLocation ?? preferences?.defaultAgentLocation
    self.defaultAgentHost = defaultAgentHost ?? preferences?.defaultAgentHost
    self.preferences = preferences
  }
}

/// `freshness.health` from PR 2a+ hubs (debounced 2-scan health with human labels).
struct FleetFreshnessHealth: Decodable, Equatable {
  let state: String
  let stoppedScanning: Bool
  let stoppedHeadline: String?
  let degradedSources: [InboxHealthSource]

  enum CodingKeys: String, CodingKey {
    case state, stoppedScanning, stoppedHeadline, degradedSources
  }

  init(
    state: String = "ok",
    stoppedScanning: Bool = false,
    stoppedHeadline: String? = nil,
    degradedSources: [InboxHealthSource] = []
  ) {
    self.state = state
    self.stoppedScanning = stoppedScanning
    self.stoppedHeadline = stoppedHeadline
    self.degradedSources = degradedSources
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let rawState = ((try? c.decodeIfPresent(String.self, forKey: .state)) ?? "ok")
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
    state = rawState.isEmpty ? "ok" : rawState
    stoppedScanning = (try? c.decodeIfPresent(Bool.self, forKey: .stoppedScanning)) ?? (state == "stopped")
    stoppedHeadline = try? c.decodeIfPresent(String.self, forKey: .stoppedHeadline)
    degradedSources = ((try? c.decodeIfPresent([Lossy<InboxHealthSource>].self, forKey: .degradedSources)) ?? []).compactMap(\.value)
  }
}

/// `freshness.banner` from the hub; nil from a hub before it or when all is live.
struct FleetFreshnessBanner: Decodable, Equatable {
  let headline: String
  let lines: [String]

  enum CodingKeys: String, CodingKey { case headline, lines }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    headline = (try? c.decodeIfPresent(String.self, forKey: .headline)) ?? ""
    lines = (try? c.decodeIfPresent([String].self, forKey: .lines)) ?? []
  }

  /// Headline first, at most three source lines.
  var text: [String] { headline.isEmpty ? [] : [headline] + lines.prefix(3) }
}

/// GET /fleet/api/state, trimmed to what the overlay shows.
struct FleetState: Decodable, Equatable {
  let mode: String
  let enabled: Bool
  let running: Bool
  let lastTickAt: String?
  let nextTickAt: String?
  let lastError: String?
  let questions: [FleetQuestion]
  /// snapshot.threads: the Watching list. Empty before the first scan.
  let threads: [FleetThread]
  let activityEvents: [FleetActivityEvent]
  /// The hub's decision cards (`cards`), trimmed to the brief the Needs You
  /// detail shows. Empty from a hub before them.
  var cards: [FleetCardBrief] = []
  var preferences: FleetPreferences? = nil
  var freshnessBanner: FleetFreshnessBanner? = nil
  var freshnessHealth: FleetFreshnessHealth? = nil
  var migratedRecents: [String] = []

  enum CodingKeys: String, CodingKey {
    case mode, enabled, running, lastTickAt, nextTickAt, lastError, questions, snapshot, activityEvents, cards, preferences, freshness
  }
  private enum SnapshotKeys: String, CodingKey { case threads, migratedRecents }
  private enum FreshnessKeys: String, CodingKey { case banner, health }

  var status: FleetStatus {
    FleetStatus(
      mode: mode,
      enabled: enabled,
      running: running,
      lastTickAt: lastTickAt,
      lastError: lastError,
      nextTickAt: nextTickAt,
      freshness: freshnessBanner?.text ?? [],
      freshnessHealth: freshnessHealth,
      autoApprove: preferences?.autoApprove,
      autoApproveCategories: preferences?.autoApproveCategories ?? [:],
      allowAdminMergeOnOwnerApproval: preferences?.allowAdminMergeOnOwnerApproval ?? false,
      cadence: preferences?.cadence,
      defaultPermittedNudges: preferences?.defaultPermittedNudges,
      autoSlices: preferences?.autoSlices ?? [:],
      defaultAgentLocation: preferences?.defaultAgentLocation,
      defaultAgentHost: preferences?.defaultAgentHost,
      preferences: preferences
    )
  }
}

extension FleetState {
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    // Empty until the fleet computer has reported one: never a guess.
    mode = (try? c.decodeIfPresent(String.self, forKey: .mode)) ?? ""
    enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? false
    running = (try? c.decodeIfPresent(Bool.self, forKey: .running)) ?? false
    lastTickAt = try? c.decodeIfPresent(String.self, forKey: .lastTickAt)
    nextTickAt = try? c.decodeIfPresent(String.self, forKey: .nextTickAt)
    lastError = try? c.decodeIfPresent(String.self, forKey: .lastError)
    let raw = (try? c.decodeIfPresent([Lossy<FleetQuestion>].self, forKey: .questions)) ?? []
    questions = raw.compactMap { $0.value }
    // One unreadable row costs that row; a bad snapshot costs the list.
    let snapshot = try? c.nestedContainer(keyedBy: SnapshotKeys.self, forKey: .snapshot)
    let rawThreads = (try? snapshot?.decodeIfPresent([Lossy<FleetThread>].self, forKey: .threads)) ?? nil
    threads = (rawThreads ?? []).compactMap { $0.value }
    migratedRecents = (try? snapshot?.decodeIfPresent([String].self, forKey: .migratedRecents)) ?? []
    activityEvents = ((try? c.decodeIfPresent([Lossy<FleetActivityEvent>].self, forKey: .activityEvents)) ?? []).compactMap { $0.value }
    cards = ((try? c.decodeIfPresent([Lossy<FleetCardBrief>].self, forKey: .cards)) ?? []).compactMap { $0.value }
    preferences = try? c.decodeIfPresent(FleetPreferences.self, forKey: .preferences)
    let freshness = try? c.nestedContainer(keyedBy: FreshnessKeys.self, forKey: .freshness)
    freshnessBanner = (try? freshness?.decodeIfPresent(FleetFreshnessBanner.self, forKey: .banner)) ?? nil
    freshnessHealth = (try? freshness?.decodeIfPresent(FleetFreshnessHealth.self, forKey: .health)) ?? nil
  }
}

/// One hub decision card (src/fleet/cards.js buildSupervisorCard), only the
/// parts the Needs You detail adds to its question: the goal / where it
/// stands / decision brief, the recommendation, and the PR state.
struct FleetCardResource: Decodable, Equatable {
  let kind: String?
  let label: String?
  let url: String?
  let threadKey: String?
}

struct FleetCardSignIn: Decodable, Equatable {
  let url: String?
  let ssoCode: String?
  let email: String?
  let host: String?
  let label: String?
}

struct FleetGroupedThread: Decodable, Equatable {
  let questionId: String?
  let threadKey: String?
  let title: String?
  let project: String?

  enum CodingKeys: String, CodingKey { case questionId, threadKey, title, project }

  init(questionId: String? = nil, threadKey: String? = nil, title: String? = nil, project: String? = nil) {
    self.questionId = questionId
    self.threadKey = threadKey
    self.title = title
    self.project = project
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    questionId = try? c.decodeIfPresent(String.self, forKey: .questionId)
    threadKey = try? c.decodeIfPresent(String.self, forKey: .threadKey)
    title = try? c.decodeIfPresent(String.self, forKey: .title)
    project = try? c.decodeIfPresent(String.self, forKey: .project)
  }
}

struct FleetCardBrief: Decodable, Equatable {
  let id: String
  let questionId: String?
  let needsYou: Bool
  let kind: String?
  var headline: String? = nil
  var summary: String? = nil
  let context: String?
  let currentState: String?
  let whatChanged: String?
  let decision: String?
  var details: String? = nil
  var verified: String? = nil
  var blocked: String? = nil
  let recommendation: String?
  let prRef: String?
  let prUrl: String?
  let ciState: String?
  /// Snapshot flags only request inspection. Never display a waiver from them.
  var mergeCandidate = false
  var mergeState: String? = nil
  var adminMergeCandidate = false
  var headSha: String? = nil
  var adminMergeEligible: Bool = false
  /// Goal / Status / Decision / Recommendation (src/fleet/decision-view.js).
  /// Nil from a hub before it: the card keeps the older brief rendering.
  var originalMessage: String? = nil
  var originalMessageTruncated: Bool = false
  var decisionView: FleetDecisionView? = nil
  var primaryAction: FleetCardAction? = nil
  var secondaryAction: FleetCardAction? = nil
  var extraActions: [FleetCardAction] = []
  var suggestedReplies: [String] = []
  /// An ask with several independent questions (src/fleet/decision-items.js),
  /// each answered on its own. Empty from a hub before it, and for an ask
  /// with one question (that keeps the single decision contract).
  var questionItems: [FleetQuestionItem] = []
  var questionItemsSummary: FleetQuestionItemsSummary? = nil
  /// The Merge / Admin Merge of this card's PR, from any card naming it:
  /// running, merged, or halted with the exact reason. Nil when none is recent.
  var mergeAttempt: FleetMergeAttempt? = nil
  var resources: [FleetCardResource] = []
  var signIn: FleetCardSignIn? = nil
  var groupedQuestionIds: [String] = []
  var groupedThreadKeys: [String] = []
  var groupedThreads: [FleetGroupedThread] = []
  var groupedCount: Int = 0
  var compiledDecision: CompiledDecision? = nil

  /// The question this card is about.
  var questionKey: String { questionId ?? id }

  /// True when the card is currently held in `enriching`, completed as `auto_handled`,
  /// or carries a non-owner verdict (`auto_handle`, `duplicate_or_resolved`).
  var isHiddenCompiledLifecycle: Bool {
    guard let compiled = compiledDecision else { return false }
    return !compiled.isVisibleInInbox
  }

  /// Visibility gate for owner-facing Inbox and Briefs.
  var isVisibleInInbox: Bool {
    if let compiled = compiledDecision {
      return compiled.isVisibleInInbox && SupervisorAttentionCounting.isVisibleCompiledCard(
        status: compiled.status,
        needsYou: needsYou
      )
    }
    return SupervisorAttentionCounting.isVisibleCompiledCard(status: nil, needsYou: needsYou)
  }

  /// primary, secondary, then the extras, in the hub's order.
  var allActions: [FleetCardAction] { [primaryAction, secondaryAction].compactMap { $0 } + extraActions }

  /// Two or more questions: the card is answered question by question.
  var hasQuestionItems: Bool { questionItems.count >= 2 }

  /// Structured Q&A cards eligible for the docked stepper above the composer:
  /// any non-update `agent-card` with 1+ structured questions, or any 2+ multi-question card.
  var hasStructuredQuestionItems: Bool {
    !questionItems.isEmpty
      && !Self.updateKinds.contains((kind ?? "").lowercased())
      && (kind == "agent-card" || questionItems.count >= 2)
  }

  /// Kinds that only report: a completed or FYI card never shows the
  /// question walkthrough, even if it lists questions.
  static let updateKinds: Set<String> = ["completed", "fyi", "update", "info"]

  /// The owner is asked these questions now: an open Needs You card with
  /// two or more of them. Completed acknowledgments never qualify.
  var asksQuestionItems: Bool {
    needsYou && hasQuestionItems && !Self.updateKinds.contains((kind ?? "").lowercased())
  }

  enum CodingKeys: String, CodingKey {
    case id, questionId, needsYou, kind, headline, summary, brief, recommendation, prRef, prUrl, ciState, adminMergeEligible, mergeCandidate, adminMergeCandidate, mergeState, headSha
    case decisionView, primaryAction, secondaryAction, extraActions, suggestedReplies
    case questionItems, questionItemsSummary, mergeAttempt, originalMessage, originalMessageTruncated
    case resources, signIn
    case groupedQuestionIds, groupedThreadKeys, groupedThreads, groupedCount
    case compiledDecision
  }
  private enum BriefKeys: String, CodingKey { case context, currentState, whatChanged, decision, details, verified, blocked }

  init(id: String, questionId: String? = nil, needsYou: Bool = true, kind: String? = nil,
       headline: String? = nil, summary: String? = nil,
       context: String? = nil, currentState: String? = nil, whatChanged: String? = nil, decision: String? = nil,
       details: String? = nil, verified: String? = nil, blocked: String? = nil,
       recommendation: String? = nil, prRef: String? = nil, prUrl: String? = nil, ciState: String? = nil,
       adminMergeEligible: Bool = false,
       decisionView: FleetDecisionView? = nil, primaryAction: FleetCardAction? = nil, secondaryAction: FleetCardAction? = nil,
       extraActions: [FleetCardAction] = [], suggestedReplies: [String] = [],
       questionItems: [FleetQuestionItem] = [], questionItemsSummary: FleetQuestionItemsSummary? = nil,
       mergeAttempt: FleetMergeAttempt? = nil,
       resources: [FleetCardResource] = [], signIn: FleetCardSignIn? = nil,
       groupedQuestionIds: [String] = [], groupedThreadKeys: [String] = [],
       groupedThreads: [FleetGroupedThread] = [], groupedCount: Int = 0,
       compiledDecision: CompiledDecision? = nil) {
    self.id = id
    self.questionId = questionId
    self.needsYou = needsYou
    self.kind = kind
    self.headline = headline
    self.summary = summary
    self.context = context
    self.currentState = currentState
    self.whatChanged = whatChanged
    self.decision = decision
    self.details = details
    self.verified = verified
    self.blocked = blocked
    self.recommendation = recommendation
    self.prRef = prRef
    self.prUrl = prUrl
    self.ciState = ciState
    self.adminMergeEligible = adminMergeEligible
    self.decisionView = decisionView
    self.primaryAction = primaryAction
    self.secondaryAction = secondaryAction
    self.extraActions = extraActions
    self.suggestedReplies = suggestedReplies
    self.questionItems = questionItems
    self.questionItemsSummary = questionItemsSummary
    self.mergeAttempt = mergeAttempt
    self.resources = resources
    self.signIn = signIn
    self.groupedQuestionIds = groupedQuestionIds
    self.groupedThreadKeys = groupedThreadKeys
    self.groupedThreads = groupedThreads
    self.groupedCount = groupedCount
    self.compiledDecision = compiledDecision
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    questionId = try? c.decodeIfPresent(String.self, forKey: .questionId)
    needsYou = (try? c.decodeIfPresent(Bool.self, forKey: .needsYou)) ?? true
    kind = try? c.decodeIfPresent(String.self, forKey: .kind)
    headline = try? c.decodeIfPresent(String.self, forKey: .headline)
    summary = try? c.decodeIfPresent(String.self, forKey: .summary)
    if let b = try? c.nestedContainer(keyedBy: BriefKeys.self, forKey: .brief) {
      context = try? b.decodeIfPresent(String.self, forKey: .context)
      currentState = try? b.decodeIfPresent(String.self, forKey: .currentState)
      whatChanged = try? b.decodeIfPresent(String.self, forKey: .whatChanged)
      decision = try? b.decodeIfPresent(String.self, forKey: .decision)
      details = try? b.decodeIfPresent(String.self, forKey: .details)
      verified = try? b.decodeIfPresent(String.self, forKey: .verified)
      blocked = try? b.decodeIfPresent(String.self, forKey: .blocked)
    } else {
      context = nil
      currentState = nil
      whatChanged = nil
      decision = nil
      details = nil
      verified = nil
      blocked = nil
    }
    recommendation = try? c.decodeIfPresent(String.self, forKey: .recommendation)
    prRef = try? c.decodeIfPresent(String.self, forKey: .prRef)
    prUrl = try? c.decodeIfPresent(String.self, forKey: .prUrl)
    ciState = try? c.decodeIfPresent(String.self, forKey: .ciState)
    headSha = try? c.decodeIfPresent(String.self, forKey: .headSha)
    mergeState = try? c.decodeIfPresent(String.self, forKey: .mergeState)
    adminMergeCandidate = (try? c.decodeIfPresent(Bool.self, forKey: .adminMergeCandidate)) ?? false
    mergeCandidate = (try? c.decodeIfPresent(Bool.self, forKey: .mergeCandidate)) ?? false
    adminMergeEligible = (try? c.decodeIfPresent(Bool.self, forKey: .adminMergeEligible)) ?? false
    decisionView = try? c.decodeIfPresent(FleetDecisionView.self, forKey: .decisionView)
    primaryAction = try? c.decodeIfPresent(FleetCardAction.self, forKey: .primaryAction)
    secondaryAction = try? c.decodeIfPresent(FleetCardAction.self, forKey: .secondaryAction)
    extraActions = ((try? c.decodeIfPresent([Lossy<FleetCardAction>].self, forKey: .extraActions)) ?? []).compactMap(\.value)
    suggestedReplies = ((try? c.decodeIfPresent([Lossy<String>].self, forKey: .suggestedReplies)) ?? []).compactMap(\.value)
    // One item this build cannot read costs that item; the rest still show.
    var seenItems = Set<String>()
    questionItems = ((try? c.decodeIfPresent([Lossy<FleetQuestionItem>].self, forKey: .questionItems)) ?? [])
      .compactMap(\.value)
      .filter { seenItems.insert($0.itemId).inserted }
    questionItemsSummary = try? c.decodeIfPresent(FleetQuestionItemsSummary.self, forKey: .questionItemsSummary)
    groupedQuestionIds = ((try? c.decodeIfPresent([Lossy<String>].self, forKey: .groupedQuestionIds)) ?? []).compactMap(\.value)
    groupedThreadKeys = ((try? c.decodeIfPresent([Lossy<String>].self, forKey: .groupedThreadKeys)) ?? []).compactMap(\.value)
    groupedThreads = ((try? c.decodeIfPresent([Lossy<FleetGroupedThread>].self, forKey: .groupedThreads)) ?? []).compactMap(\.value)
    let rawGroupedCount = (try? c.decodeIfPresent(Int.self, forKey: .groupedCount)) ?? 0
    groupedCount = max(rawGroupedCount, groupedQuestionIds.count, groupedThreads.count)
    originalMessage = try? c.decodeIfPresent(String.self, forKey: .originalMessage)
    originalMessageTruncated = (try? c.decode(Bool.self, forKey: .originalMessageTruncated)) ?? false
    mergeAttempt = try? c.decodeIfPresent(FleetMergeAttempt.self, forKey: .mergeAttempt)
    resources = ((try? c.decodeIfPresent([Lossy<FleetCardResource>].self, forKey: .resources)) ?? []).compactMap(\.value)
    signIn = try? c.decodeIfPresent(FleetCardSignIn.self, forKey: .signIn)
    compiledDecision = try? c.decodeIfPresent(CompiledDecision.self, forKey: .compiledDecision)
  }
}

/// Single-use consent token returned by POST /fleet/api/cards/:id/admin-merge { preview: true }.
struct FleetAdminMergeConsent: Codable, Equatable {
  let token: String
  let action: String
  let repo: String
  let number: Int
  let headSha: String
  let baseRef: String
  let expiresAt: String?

  var payload: [String: Any] {
    [
      "token": token,
      "action": action,
      "repo": repo,
      "number": number,
      "headSha": headSha,
      "baseRef": baseRef
    ]
  }
}

struct FleetOrdinaryMergeTarget: Decodable, Equatable {
  let prRef: String
  let headSha: String
  let baseRef: String

  var expected: [String: Any] {
    ["ordinaryOnly": true, "prRef": prRef, "headSha": headSha, "baseRef": baseRef]
  }
}

struct FleetAdminMergeOutcome: Decodable, Equatable {
  var ordinary: FleetOrdinaryMergeTarget? = nil
  var adminMergeEligible: Bool? = nil
  var headSha: String? = nil
  let ok: Bool
  let status: String?
  let prRef: String?
  let detail: String?
  let consent: FleetAdminMergeConsent?
  var reason: String? = nil
  /// True when this click joined a merge of the same PR already running.
  var joined: Bool? = nil

  /// Ignore results for a different card, or from a server that returned
  /// an old consent-bearing preview instead of a read-only inspection.
  func matchesInspection(pr: String?, head: String?) -> Bool {
    guard let pr, prRef == pr, consent == nil else { return false }
    if let ordinary, ordinary.prRef != pr || status != "ordinary_ready" { return false }
    guard let head, !head.isEmpty, let observed = ordinary?.headSha ?? headSha else { return true }
    return observed.lowercased().hasPrefix(head.lowercased())
  }
}

/// One PR's Merge / Admin Merge as the hub tracks it across every card that
/// names it (src/fleet/merge-attempts.js). The hub owns it; the app shows it.
struct FleetMergeAttempt: Decodable, Equatable {
  let status: String
  var kind: String? = nil
  var prRef: String? = nil
  var detail: String? = nil
  var reason: String? = nil
  var retryAt: String? = nil
  var clicks: Int? = nil
  var startedAt: String? = nil
  var finishedAt: String? = nil

  /// Running on the fleet computer: the card's merge buttons wait for it.
  var isPending: Bool { status == "pending" }
}

struct FleetAdminMergeResponse: Decodable {
  let result: FleetAdminMergeOutcome?
  let state: FleetState?
  let error: String?
}

/// Where one question of a several-question ask stands, as the hub recorded
/// it. The hub owns this: the app shows it and never advances it itself.
struct FleetQuestionItemState: Decodable, Equatable {
  enum Status: String, Equatable {
    case unanswered, skipped, queued, delivered, failed
    /// A status this build does not know: shown, never answered over.
    case unknown
  }

  var status: Status = .unanswered
  var answer: String? = nil
  var at: String? = nil
  var detail: String? = nil

  enum CodingKeys: String, CodingKey { case status, answer, at, detail }

  init(status: Status = .unanswered, answer: String? = nil, at: String? = nil, detail: String? = nil) {
    self.status = status
    self.answer = answer
    self.at = at
    self.detail = detail
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let raw = ((try? c.decodeIfPresent(String.self, forKey: .status)) ?? nil)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    status = raw.map { Status(rawValue: $0) ?? .unknown } ?? .unanswered
    answer = FleetQuestionItem.text(c, .answer)
    at = FleetQuestionItem.text(c, .at)
    detail = FleetQuestionItem.text(c, .detail)
  }
}

/// One question of an ask that carries several: its own words, its choices
/// (or free text), the agent's recommendation and what answering unblocks.
/// The recommendation is text only: it is never a preselected answer.
struct FleetQuestionItemPr: Decodable, Equatable, Identifiable {
  let ref: String
  var number: Int? = nil
  var repo: String? = nil
  var url: String? = nil
  var title: String? = nil
  var userStory: String? = nil
  var storySource: String? = nil
  var isDraft: Bool = false
  var ciState: String? = nil
  var state: String? = nil
  var status: String = "resolved"
  var reason: String? = nil

  var id: String { ref }
  var isResolved: Bool { status.lowercased() == "resolved" }

  enum CodingKeys: String, CodingKey {
    case ref, number, repo, url, title, userStory, storySource, isDraft, ciState, state, status, reason
  }

  init(
    ref: String,
    number: Int? = nil,
    repo: String? = nil,
    url: String? = nil,
    title: String? = nil,
    userStory: String? = nil,
    storySource: String? = nil,
    isDraft: Bool = false,
    ciState: String? = nil,
    state: String? = nil,
    status: String = "resolved",
    reason: String? = nil
  ) {
    self.ref = ref
    self.number = number
    self.repo = repo
    self.url = url
    self.title = title
    self.userStory = userStory
    self.storySource = storySource
    self.isDraft = isDraft
    self.ciState = ciState
    self.state = state
    self.status = status
    self.reason = reason
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    number = (try? c.decodeIfPresent(Int.self, forKey: .number)) ?? nil
    repo = FleetQuestionItem.text(c, .repo)
    if let rawRef = FleetQuestionItem.text(c, .ref) {
      ref = rawRef
    } else if let repo, let number {
      ref = "\(repo)#\(number)"
    } else if let number {
      ref = "#\(number)"
    } else {
      ref = UUID().uuidString
    }
    url = FleetQuestionItem.text(c, .url)
    title = FleetQuestionItem.text(c, .title)
    userStory = FleetQuestionItem.text(c, .userStory)
    storySource = FleetQuestionItem.text(c, .storySource)
    isDraft = ((try? c.decodeIfPresent(Bool.self, forKey: .isDraft)) ?? nil) ?? false
    ciState = FleetQuestionItem.text(c, .ciState)
    state = FleetQuestionItem.text(c, .state)
    status = FleetQuestionItem.text(c, .status) ?? "unavailable"
    reason = FleetQuestionItem.text(c, .reason)
  }
}

struct FleetQuestionItem: Decodable, Equatable, Identifiable {
  let itemId: String
  /// 0 is the agent's own headline decision ("Main decision").
  var index: Int = 0
  var label: String? = nil
  let question: String
  var context: String? = nil
  var choices: [String] = []
  var freeText: Bool = true
  var multiSelect: Bool = false
  var recommendation: String? = nil
  var unblocks: String? = nil
  var prs: [FleetQuestionItemPr] = []
  var state = FleetQuestionItemState()

  var id: String { itemId }

  enum CodingKeys: String, CodingKey { case itemId, index, label, question, context, choices, freeText, multiSelect, recommendation, unblocks, prs, state }

  init(itemId: String, index: Int = 0, label: String? = nil, question: String, context: String? = nil,
       choices: [String] = [], freeText: Bool = true, multiSelect: Bool = false, recommendation: String? = nil, unblocks: String? = nil,
       prs: [FleetQuestionItemPr] = [],
       state: FleetQuestionItemState = FleetQuestionItemState()) {
    self.itemId = itemId
    self.index = index
    self.label = label
    self.question = question
    self.context = context
    self.choices = choices
    self.freeText = freeText
    self.multiSelect = multiSelect
    self.recommendation = recommendation
    self.unblocks = unblocks
    self.prs = prs
    self.state = state
  }

  /// `itemId` and `question` are required: an answer must name its item,
  /// and a question with no words cannot be answered.
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    guard let itemId = Self.text(c, .itemId) else {
      throw DecodingError.dataCorruptedError(forKey: .itemId, in: c, debugDescription: "item with no id")
    }
    guard let question = Self.text(c, .question) else {
      throw DecodingError.dataCorruptedError(forKey: .question, in: c, debugDescription: "item with no question")
    }
    self.itemId = itemId
    self.question = question
    index = ((try? c.decodeIfPresent(Int.self, forKey: .index)) ?? nil) ?? 0
    label = Self.text(c, .label)
    context = Self.text(c, .context)
    var seen = Set<String>()
    choices = ((try? c.decodeIfPresent([Lossy<String>].self, forKey: .choices)) ?? [])
      .compactMap { $0.value?.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty && seen.insert($0).inserted }
    // With no choices the only way to answer is typing.
    freeText = (((try? c.decodeIfPresent(Bool.self, forKey: .freeText)) ?? nil) ?? true) || choices.isEmpty
    multiSelect = ((try? c.decodeIfPresent(Bool.self, forKey: .multiSelect)) ?? nil) ?? false
    recommendation = Self.text(c, .recommendation)
    unblocks = Self.text(c, .unblocks)
    prs = ((try? c.decodeIfPresent([Lossy<FleetQuestionItemPr>].self, forKey: .prs)) ?? []).compactMap(\.value)
    state = ((try? c.decodeIfPresent(FleetQuestionItemState.self, forKey: .state)) ?? nil) ?? FleetQuestionItemState()
  }

  /// "Main decision" for the agent's headline decision, else "3. Canvas pages".
  var title: String {
    if index == 0 { return label.map { "Main decision · \($0)" } ?? "Main decision" }
    return label.map { "\(index). \($0)" } ?? "Question \(index)"
  }

  /// The choice the recommendation names exactly, if any. A recommendation
  /// sentence ("The owner recommends separate documents.") names none: it
  /// stays text, and no choice is tagged, preselected or sent for it.
  var recommendedChoice: String? {
    guard let rec = recommendation else { return nil }
    let key = FleetDecisionPresentation.identity(rec).lowercased()
    return choices.first { FleetDecisionPresentation.identity($0).lowercased() == key }
  }

  fileprivate static func text<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) -> String? {
    guard let raw = (try? c.decodeIfPresent(String.self, forKey: key)) ?? nil else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }
}

/// Counts over a card's questions, as the hub sent them.
struct AnsweredQuestionPair: Equatable {
  let question: String
  let answer: String
}

struct AnsweredQuestionSummary: Identifiable, Equatable {
  let id: String
  let questionId: String
  let sourceLabel: String
  let answeredAt: Date
  let pairs: [AnsweredQuestionPair]
}

struct FleetQuestionItemsSummary: Decodable, Equatable {
  var total = 0
  var unanswered = 0
  var skipped = 0
  var queued = 0
  var delivered = 0
  var failed = 0
  var open = 0

  enum CodingKeys: String, CodingKey { case total, unanswered, skipped, queued, delivered, failed, open }

  init(total: Int = 0, unanswered: Int = 0, skipped: Int = 0, queued: Int = 0, delivered: Int = 0, failed: Int = 0, open: Int = 0) {
    self.total = total
    self.unanswered = unanswered
    self.skipped = skipped
    self.queued = queued
    self.delivered = delivered
    self.failed = failed
    self.open = open
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    func int(_ key: CodingKeys) -> Int { max(0, ((try? c.decodeIfPresent(Int.self, forKey: key)) ?? nil) ?? 0) }
    total = int(.total)
    unanswered = int(.unanswered)
    skipped = int(.skipped)
    queued = int(.queued)
    delivered = int(.delivered)
    failed = int(.failed)
    open = int(.open)
  }
}

/// POST /fleet/api/cards/:id/act -> { result, state }. Only the parts the
/// question walkthrough reads: what happened to the answers, and each item.
struct FleetCardActTargetResult: Decodable, Equatable {
  let questionId: String?
  let threadKey: String?
  let title: String
  let ok: Bool
  let status: String?
  let detail: String?

  enum CodingKeys: String, CodingKey { case questionId, threadKey, title, ok, status, detail }

  init(questionId: String? = nil, threadKey: String? = nil, title: String = "",
       ok: Bool = false, status: String? = nil, detail: String? = nil) {
    self.questionId = questionId
    self.threadKey = threadKey
    self.title = title
    self.ok = ok
    self.status = status
    self.detail = detail
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    questionId = FleetQuestionItem.text(c, .questionId)
    threadKey = FleetQuestionItem.text(c, .threadKey)
    title = FleetQuestionItem.text(c, .title) ?? threadKey ?? questionId ?? "Thread"
    ok = ((try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? nil) ?? false
    status = FleetQuestionItem.text(c, .status)
    detail = FleetQuestionItem.text(c, .detail)
  }
}

struct FleetCardActResponse: Decodable {
  struct Result: Decodable, Equatable {
    var ok = false
    var kind: String? = nil
    var status: String? = nil
    var detail: String? = nil
    var items: [FleetQuestionItem] = []
    var partialFailure = false
    var failedTargets: [FleetCardActTargetResult] = []
    var groupedResults: [FleetCardActTargetResult] = []

    enum CodingKeys: String, CodingKey {
      case ok, kind, status, detail, items, partialFailure, failedTargets, groupedResults
    }

    init(ok: Bool = false, kind: String? = nil, status: String? = nil, detail: String? = nil,
         items: [FleetQuestionItem] = [], partialFailure: Bool = false,
         failedTargets: [FleetCardActTargetResult] = [], groupedResults: [FleetCardActTargetResult] = []) {
      self.ok = ok
      self.kind = kind
      self.status = status
      self.detail = detail
      self.items = items
      self.partialFailure = partialFailure
      self.failedTargets = failedTargets
      self.groupedResults = groupedResults
    }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      ok = ((try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? nil) ?? false
      kind = FleetQuestionItem.text(c, .kind)
      status = FleetQuestionItem.text(c, .status)
      detail = FleetQuestionItem.text(c, .detail)
      items = ((try? c.decodeIfPresent([Lossy<FleetQuestionItem>].self, forKey: .items)) ?? []).compactMap(\.value)
      partialFailure = ((try? c.decodeIfPresent(Bool.self, forKey: .partialFailure)) ?? nil) ?? false
      failedTargets = ((try? c.decodeIfPresent([Lossy<FleetCardActTargetResult>].self, forKey: .failedTargets)) ?? []).compactMap(\.value)
      groupedResults = ((try? c.decodeIfPresent([Lossy<FleetCardActTargetResult>].self, forKey: .groupedResults)) ?? []).compactMap(\.value)
    }

    var formattedNote: String? {
      if partialFailure {
        let delivered = groupedResults.filter(\.ok).count
        let failedTitles = failedTargets.map(\.title)
        if let copy = InboxPartialDeliveryCopy.format(deliveredCount: delivered, failedTitles: failedTitles) {
          return copy
        }
      }
      return detail
    }
  }

  let result: Result?
  let state: FleetState?

  enum CodingKeys: String, CodingKey { case result, state }

  init(result: Result?, state: FleetState?) {
    self.result = result
    self.state = state
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    result = try? c.decodeIfPresent(Result.self, forKey: .result)
    state = try? c.decodeIfPresent(FleetState.self, forKey: .state)
  }
}

/// A card's decision in four parts, in this order: the goal, where it
/// stands, the exact choice with each option's consequence, and which option
/// the agent recommends and why. Every part carries `unknown` when the
/// source never said it: the app labels it "Not stated", never invents it.
struct FleetDecisionView: Decodable, Equatable {
  struct Goal: Decodable, Equatable {
    var title: String? = nil
    var text: String? = nil
    var unknown: Bool = true

    enum CodingKeys: String, CodingKey { case title, text, unknown }
    init(title: String? = nil, text: String? = nil, unknown: Bool = true) {
      self.title = title
      self.text = text
      self.unknown = unknown
    }
    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      title = FleetDecisionView.text(c, .title)
      text = FleetDecisionView.text(c, .text)
      unknown = (try? c.decodeIfPresent(Bool.self, forKey: .unknown)) ?? (title == nil && text == nil)
    }
  }

  struct PullRequest: Decodable, Equatable, Identifiable {
    let ref: String
    var title: String? = nil
    var facts: [String] = []
    var id: String { ref }

    enum CodingKeys: String, CodingKey { case ref, title, facts }
    init(ref: String, title: String? = nil, facts: [String] = []) {
      self.ref = ref
      self.title = title
      self.facts = facts
    }
    /// `ref` is required: a PR this build cannot name is not listed.
    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      guard let ref = FleetDecisionView.text(c, .ref) else {
        throw DecodingError.dataCorruptedError(forKey: .ref, in: c, debugDescription: "missing ref")
      }
      self.ref = ref
      title = FleetDecisionView.text(c, .title)
      facts = FleetDecisionView.strings(c, .facts)
    }
  }

  struct Status: Decodable, Equatable {
    var done: [String] = []
    var blocked: [String] = []
    var unverified: [String] = []
    var prs: [PullRequest] = []
    var unknown: Bool = true

    var isEmpty: Bool { done.isEmpty && blocked.isEmpty && unverified.isEmpty && prs.isEmpty }

    enum CodingKeys: String, CodingKey { case done, blocked, unverified, prs, unknown }
    init(done: [String] = [], blocked: [String] = [], unverified: [String] = [], prs: [PullRequest] = [], unknown: Bool = true) {
      self.done = done
      self.blocked = blocked
      self.unverified = unverified
      self.prs = prs
      self.unknown = unknown
    }
    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      done = FleetDecisionView.strings(c, .done)
      blocked = FleetDecisionView.strings(c, .blocked)
      unverified = FleetDecisionView.strings(c, .unverified)
      prs = ((try? c.decodeIfPresent([Lossy<PullRequest>].self, forKey: .prs)) ?? []).compactMap(\.value)
      let empty = done.isEmpty && blocked.isEmpty && unverified.isEmpty && prs.isEmpty
      unknown = (try? c.decodeIfPresent(Bool.self, forKey: .unknown)) ?? empty
    }
  }

  struct Option: Decodable, Equatable {
    let value: String
    let label: String
    var consequence: String? = nil
    var after: String? = nil
    var tradeoff: String? = nil
    var undo: String? = nil
    var undoHow: String? = nil
    var notChecked: String? = nil
    var recommendedBecause: String? = nil
    var effects: [String] = []
    var adminBypass: Bool = false
    var recommended: Bool = false
    var requiresInput: Bool? = nil
    var inputPrompt: String? = nil
    var inputPlaceholder: String? = nil

    enum CodingKeys: String, CodingKey {
      case value, label, consequence, after, tradeoff, undo, undoHow, notChecked, recommendedBecause, effects
      case adminBypass, recommended, requiresInput, inputPrompt, inputPlaceholder
    }
    init(
      value: String,
      label: String,
      consequence: String? = nil,
      after: String? = nil,
      tradeoff: String? = nil,
      undo: String? = nil,
      undoHow: String? = nil,
      notChecked: String? = nil,
      recommendedBecause: String? = nil,
      effects: [String] = [],
      adminBypass: Bool = false,
      recommended: Bool = false,
      requiresInput: Bool? = nil,
      inputPrompt: String? = nil,
      inputPlaceholder: String? = nil
    ) {
      self.value = value
      self.label = label
      self.consequence = consequence
      self.after = after
      self.tradeoff = tradeoff
      self.undo = undo
      self.undoHow = undoHow
      self.notChecked = notChecked
      self.recommendedBecause = recommendedBecause
      self.effects = effects
      self.adminBypass = adminBypass
      self.recommended = recommended
      self.requiresInput = requiresInput
      self.inputPrompt = inputPrompt
      self.inputPlaceholder = inputPlaceholder
    }
    /// Needs a value or a label; each stands in for the other.
    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      let value = FleetDecisionView.text(c, .value)
      let label = FleetDecisionView.text(c, .label)
      guard let v = value ?? label, let l = label ?? value else {
        throw DecodingError.dataCorruptedError(forKey: .value, in: c, debugDescription: "option with no value or label")
      }
      self.value = v
      self.label = l
      consequence = FleetDecisionView.text(c, .consequence)
      after = FleetDecisionView.text(c, .after)
      tradeoff = FleetDecisionView.text(c, .tradeoff)
      undo = FleetDecisionView.text(c, .undo)
      undoHow = FleetDecisionView.text(c, .undoHow)
      notChecked = FleetDecisionView.text(c, .notChecked)
      recommendedBecause = FleetDecisionView.text(c, .recommendedBecause)
      effects = FleetDecisionView.strings(c, .effects)
      adminBypass = (try? c.decodeIfPresent(Bool.self, forKey: .adminBypass)) ?? false
      recommended = (try? c.decodeIfPresent(Bool.self, forKey: .recommended)) ?? false
      requiresInput = try? c.decodeIfPresent(Bool.self, forKey: .requiresInput)
      inputPrompt = FleetDecisionView.text(c, .inputPrompt)
      inputPlaceholder = FleetDecisionView.text(c, .inputPlaceholder)
    }
  }

  struct Blocker: Decodable, Equatable {
    var need: String? = nil
    var usedFor: String? = nil
    var whyYou: String? = nil
    var tried: [String] = []
    var site: String? = nil
    var account: String? = nil
    var window: String? = nil
    var completableFrom: [String] = []
    var resume: String? = nil
    var unblocksCount: Int? = nil

    enum CodingKeys: String, CodingKey {
      case need, usedFor, whyYou, tried, site, account, window, completableFrom, resume, unblocksCount
    }

    init(
      need: String? = nil, usedFor: String? = nil, whyYou: String? = nil, tried: [String] = [],
      site: String? = nil, account: String? = nil, window: String? = nil,
      completableFrom: [String] = [], resume: String? = nil, unblocksCount: Int? = nil
    ) {
      self.need = need
      self.usedFor = usedFor
      self.whyYou = whyYou
      self.tried = tried
      self.site = site
      self.account = account
      self.window = window
      self.completableFrom = completableFrom
      self.resume = resume
      self.unblocksCount = unblocksCount
    }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      need = FleetDecisionView.text(c, .need)
      usedFor = FleetDecisionView.text(c, .usedFor)
      whyYou = FleetDecisionView.text(c, .whyYou)
      tried = FleetDecisionView.strings(c, .tried)
      site = FleetDecisionView.text(c, .site)
      account = FleetDecisionView.text(c, .account)
      window = FleetDecisionView.text(c, .window)
      completableFrom = FleetDecisionView.strings(c, .completableFrom)
      resume = FleetDecisionView.text(c, .resume)
      unblocksCount = try? c.decodeIfPresent(Int.self, forKey: .unblocksCount)
    }
  }

  struct Decision: Decodable, Equatable {
    var question: String? = nil
    var options: [Option] = []
    var unknown: Bool = true

    enum CodingKeys: String, CodingKey { case question, options, unknown }
    init(question: String? = nil, options: [Option] = [], unknown: Bool = true) {
      self.question = question
      self.options = options
      self.unknown = unknown
    }
    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      question = FleetDecisionView.text(c, .question)
      options = ((try? c.decodeIfPresent([Lossy<Option>].self, forKey: .options)) ?? []).compactMap(\.value)
      unknown = (try? c.decodeIfPresent(Bool.self, forKey: .unknown)) ?? (question == nil && options.isEmpty)
    }
  }

  struct Recommendation: Decodable, Equatable {
    var option: String? = nil
    var label: String? = nil
    var why: String? = nil
    var unknown: Bool = true

    enum CodingKeys: String, CodingKey { case option, label, why, unknown }
    init(option: String? = nil, label: String? = nil, why: String? = nil, unknown: Bool = true) {
      self.option = option
      self.label = label
      self.why = why
      self.unknown = unknown
    }
    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      option = FleetDecisionView.text(c, .option)
      label = FleetDecisionView.text(c, .label)
      why = FleetDecisionView.text(c, .why)
      unknown = (try? c.decodeIfPresent(Bool.self, forKey: .unknown)) ?? (option == nil && label == nil && why == nil)
    }
  }

  struct Evidence: Decodable, Equatable {
    let label: String
    let url: String

    enum CodingKeys: String, CodingKey { case label, url }
    init(label: String, url: String) {
      self.label = label
      self.url = url
    }
    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      guard let url = FleetDecisionView.text(c, .url) else {
        throw DecodingError.dataCorruptedError(forKey: .url, in: c, debugDescription: "evidence with no url")
      }
      self.url = url
      label = FleetDecisionView.text(c, .label) ?? url
    }

    /// Allow https anywhere and http strictly for Tailscale hosts (*.ts.net or 100.64.0.0/10).
    var link: URL? {
      guard let parsed = URL(string: url), TailscaleURLPolicy.isAllowedPreviewURL(parsed) else {
        return nil
      }
      return parsed
    }

    /// Resolves relative `/api/media/...` URLs against `auth.baseURL` before enforcing `TailscaleURLPolicy`.
    func link(auth: HubMediaAuthContext) -> URL? {
      guard let resolved = auth.resolveURL(url), TailscaleURLPolicy.isAllowedPreviewURL(resolved) else {
        return nil
      }
      return resolved
    }
  }

  struct Media: Decodable, Equatable, Identifiable {
    struct VideoPlaybackTarget: Equatable {
      let url: URL
      let bearerToken: String?
      let externalPreviewURL: URL?
    }

    let id: String
    let kind: String
    let label: String?
    let url: String
    let pairGroupId: String?
    let mediaType: String?
    let mimeType: String?
    let tailscaleUrl: String?
    let previewUrl: String?

    enum CodingKeys: String, CodingKey {
      case id, kind, label, url, pairGroupId, mediaType, mimeType, tailscaleUrl, previewUrl
    }

    init(
      id: String = "",
      kind: String = "screenshot",
      label: String? = nil,
      url: String,
      pairGroupId: String? = nil,
      mediaType: String? = nil,
      mimeType: String? = nil,
      tailscaleUrl: String? = nil,
      previewUrl: String? = nil
    ) {
      self.id = id.isEmpty ? url : id
      self.kind = kind
      self.label = label
      self.url = url
      self.pairGroupId = pairGroupId
      self.mediaType = mediaType
      self.mimeType = mimeType
      self.tailscaleUrl = tailscaleUrl
      self.previewUrl = previewUrl
    }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      let decodedURL = FleetDecisionView.text(c, .url)
      let decodedTailscaleURL = FleetDecisionView.text(c, .tailscaleUrl)
      let decodedPreviewURL = FleetDecisionView.text(c, .previewUrl)
      guard let primaryURL = decodedURL ?? decodedPreviewURL ?? decodedTailscaleURL else {
        throw DecodingError.dataCorruptedError(forKey: .url, in: c, debugDescription: "media with no url")
      }
      self.url = primaryURL
      self.id = FleetDecisionView.text(c, .id) ?? primaryURL
      self.kind = FleetDecisionView.text(c, .kind) ?? "screenshot"
      self.label = FleetDecisionView.text(c, .label)
      self.pairGroupId = FleetDecisionView.text(c, .pairGroupId)
      self.mediaType = FleetDecisionView.text(c, .mediaType)
      self.mimeType = FleetDecisionView.text(c, .mimeType)
      self.tailscaleUrl = decodedTailscaleURL
      self.previewUrl = decodedPreviewURL
    }

    var resolvedMediaType: String {
      if let explicit = mediaType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
         explicit == "image" || explicit == "video" || explicit == "html" {
        return explicit
      }
      if let mime = mimeType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        if mime.hasPrefix("video/") { return "video" }
        if mime.hasPrefix("text/html") { return "html" }
        if mime.hasPrefix("image/") { return "image" }
      }
      let lowerKind = kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      if lowerKind == "video" { return "video" }
      if lowerKind == "html" { return "html" }

      for raw in [previewUrl, tailscaleUrl, url].compactMap({ $0 }) {
        let pathOnly = raw.split(separator: "?", maxSplits: 1).first.map(String.init) ?? raw
        let ext = URL(fileURLWithPath: pathOnly).pathExtension.lowercased()
        if ["mp4", "mov", "webm", "m4v"].contains(ext) { return "video" }
        if ["html", "htm"].contains(ext) { return "html" }
      }
      return "image"
    }

    /// Resolves relative `/api/media/...` paths via `auth.resolveURL(...)` BEFORE checking
    /// `TailscaleURLPolicy.isAllowedPreviewURL(...)`, preferring `previewUrl` -> `tailscaleUrl` -> `url`.
    func resolvedPreviewURL(auth: HubMediaAuthContext) -> URL? {
      for raw in [previewUrl, tailscaleUrl, url].compactMap({ $0?.trimmingCharacters(in: .whitespacesAndNewlines) }) where !raw.isEmpty {
        if let resolved = auth.resolveURL(raw), TailscaleURLPolicy.isAllowedPreviewURL(resolved) {
          return resolved
        }
      }
      return nil
    }

    /// Resolves video playback preferring `previewUrl` (`?mt=<hmac>`) directly without Bearer
    /// header injection, falling back to `tailscaleUrl ?? url` + Bearer header only when `previewUrl` is nil.
    func resolvedVideoPlayback(auth: HubMediaAuthContext) -> VideoPlaybackTarget? {
      let externalURL = resolvedPreviewURL(auth: auth)
      if let rawPreview = previewUrl?.trimmingCharacters(in: .whitespacesAndNewlines),
         !rawPreview.isEmpty,
         let resolved = auth.resolveURL(rawPreview) {
        if TailscaleURLPolicy.isAllowedPreviewURL(resolved) || auth.shouldAttachAuth(to: resolved) {
          return VideoPlaybackTarget(
            url: resolved,
            bearerToken: nil,
            externalPreviewURL: externalURL
          )
        }
      }
      for raw in [tailscaleUrl, url].compactMap({ $0?.trimmingCharacters(in: .whitespacesAndNewlines) }) where !raw.isEmpty {
        guard let resolved = auth.resolveURL(raw) else { continue }
        let hasScopedToken = URLComponents(url: resolved, resolvingAgainstBaseURL: false)?
          .queryItems?
          .contains(where: { $0.name == "mt" && !($0.value?.isEmpty ?? true) }) ?? false
        let needsBearer = !hasScopedToken && auth.shouldAttachAuth(to: resolved)
        if TailscaleURLPolicy.isAllowedPreviewURL(resolved) || needsBearer {
          return VideoPlaybackTarget(
            url: resolved,
            bearerToken: needsBearer ? auth.bearerToken : nil,
            externalPreviewURL: externalURL
          )
        }
      }
      return nil
    }

    var link: URL? {
      guard let parsed = URL(string: url), let scheme = parsed.scheme?.lowercased(), scheme == "https" || scheme == "http" else {
        return nil
      }
      return parsed
    }
  }

  var version: Int = 1
  var kind: String? = nil
  var ask: String? = nil
  var today: String? = nil
  var heldUp: String? = nil
  var blocker: Blocker? = nil
  var goal = Goal()
  var status = Status()
  var decision = Decision()
  var recommendation = Recommendation()
  var unknowns: [String] = []
  var evidence: [Evidence] = []
  var media: [Media] = []

  enum CodingKeys: String, CodingKey { case version, kind, ask, today, heldUp, blocker, goal, status, decision, recommendation, unknowns, evidence, media }

  init(version: Int = 1, kind: String? = nil, ask: String? = nil, today: String? = nil, heldUp: String? = nil, blocker: Blocker? = nil,
       goal: Goal = Goal(), status: Status = Status(), decision: Decision = Decision(),
       recommendation: Recommendation = Recommendation(), unknowns: [String] = [], evidence: [Evidence] = [], media: [Media] = []) {
    self.version = version
    self.kind = kind
    self.ask = ask
    self.today = today
    self.heldUp = heldUp
    self.blocker = blocker
    self.goal = goal
    self.status = status
    self.decision = decision
    self.recommendation = recommendation
    self.unknowns = unknowns
    self.evidence = evidence
    self.media = media
  }

  /// A part this build cannot read is an unknown part, never a lost card.
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    version = (try? c.decodeIfPresent(Int.self, forKey: .version)) ?? 1
    kind = FleetDecisionView.text(c, .kind)
    ask = FleetDecisionView.text(c, .ask)
    today = FleetDecisionView.text(c, .today)
    heldUp = FleetDecisionView.text(c, .heldUp)
    blocker = (try? c.decodeIfPresent(Blocker.self, forKey: .blocker)) ?? nil
    goal = ((try? c.decodeIfPresent(Goal.self, forKey: .goal)) ?? nil) ?? Goal()
    status = ((try? c.decodeIfPresent(Status.self, forKey: .status)) ?? nil) ?? Status()
    decision = ((try? c.decodeIfPresent(Decision.self, forKey: .decision)) ?? nil) ?? Decision()
    recommendation = ((try? c.decodeIfPresent(Recommendation.self, forKey: .recommendation)) ?? nil) ?? Recommendation()
    unknowns = Self.strings(c, .unknowns)
    evidence = ((try? c.decodeIfPresent([Lossy<Evidence>].self, forKey: .evidence)) ?? []).compactMap(\.value)
    media = ((try? c.decodeIfPresent([Lossy<Media>].self, forKey: .media)) ?? []).compactMap(\.value)
  }

  /// A trimmed, non-empty string, else nil.
  fileprivate static func text<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) -> String? {
    guard let raw = (try? c.decodeIfPresent(String.self, forKey: key)) ?? nil else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  /// The readable, non-empty strings of an array; anything else is skipped.
  fileprivate static func strings<K: CodingKey>(_ c: KeyedDecodingContainer<K>, _ key: K) -> [String] {
    ((try? c.decodeIfPresent([Lossy<String>].self, forKey: key)) ?? [])
      .compactMap { $0.value?.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
  }
}

struct FleetDelivery: Decodable, Equatable {
  let status: String?
  let detail: String?
  /// What became of an answer or reply, from the hub: delivered, queued,
  /// ambiguous (may have landed, not confirmed, never re-sent) or refused.
  let outcome: String?

  enum CodingKeys: String, CodingKey { case status, detail, outcome }

  init(status: String?, detail: String?, outcome: String? = nil) {
    self.status = status
    self.detail = detail
    self.outcome = outcome
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    status = try? c.decodeIfPresent(String.self, forKey: .status)
    detail = try? c.decodeIfPresent(String.self, forKey: .detail)
    outcome = try? c.decodeIfPresent(String.self, forKey: .outcome)
  }

  /// The line for a hub-stated outcome, or nil (an older hub: status decides).
  var outcomeNote: FleetNote? {
    let trimmed = detail?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let shown = trimmed.isEmpty ? nil : String(trimmed.prefix(300))
    switch outcome {
    case "delivered": return FleetNote(text: "Sent to the agent.", isError: false)
    // The hub says why it waits (a running turn, the Mac unable to type).
    case "queued": return FleetNote(text: shown ?? "Queued. It goes to the agent as soon as it can take it.", isError: false)
    case "ambiguous":
      return FleetNote(text: "May have reached the agent; not confirmed yet. Not sent again: check the chat before answering again.", isError: true)
    case "refused": return FleetNote(text: "Not sent: \(shown ?? "refused")", isError: true)
    default: return nil
    }
  }
}

/// POST /fleet/api/questions/:id -> { question, delivery, state }.
struct FleetQuestionResponse: Decodable {
  struct Question: Decodable, Equatable {
    let id: String?
    let status: String?

    enum CodingKeys: String, CodingKey { case id, status }

    init(id: String?, status: String?) {
      self.id = id
      self.status = status
    }

    init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      id = try? c.decodeIfPresent(String.self, forKey: .id)
      status = try? c.decodeIfPresent(String.self, forKey: .status)
    }
  }

  let question: Question?
  let delivery: FleetDelivery?
  let state: FleetState?

  enum CodingKeys: String, CodingKey { case question, delivery, state }

  init(question: Question?, delivery: FleetDelivery?, state: FleetState?) {
    self.question = question
    self.delivery = delivery
    self.state = state
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    question = try? c.decodeIfPresent(Question.self, forKey: .question)
    delivery = try? c.decodeIfPresent(FleetDelivery.self, forKey: .delivery)
    state = try? c.decodeIfPresent(FleetState.self, forKey: .state)
  }
}

/// Every non-200 fleet route answers { error }, and a failed scan adds { state }.
struct FleetErrorBody: Decodable {
  let error: String?
  let state: FleetState?

  enum CodingKeys: String, CodingKey { case error, state }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    error = try? c.decodeIfPresent(String.self, forKey: .error)
    state = try? c.decodeIfPresent(FleetState.self, forKey: .state)
  }
}

extension BriefChatContext {
  /// Chat about one supervisor question. The daemon resolves the id against
  /// the live supervisor; title/why here are never sent to the model.
  init(question: FleetQuestion) {
    kind = "fleet"
    title = question.title
    why = question.body
    entityRef = BriefEntityRef(kind: "fleet", id: question.id)
  }

  private init(fleetTitle: String) {
    kind = "fleet"
    title = fleetTitle
    why = ""
    entityRef = nil
  }

  /// Chat about the supervisor as a whole: the daemon sends an overview.
  static let fleetOverview = BriefChatContext(fleetTitle: "Supervisor")
}

// MARK: - Paseo / Fleet Per-Session Settings (GET/POST /fleet/api/threads/:key/settings)

/// One selectable option exposed by a Paseo/agent session for model, reasoning
/// effort, permissions, or speed tier. Decodes both `{ id, label, selectable }`
/// objects and plain string IDs.
struct FleetSessionSettingOption: Decodable, Equatable, Identifiable {
  let id: String
  let label: String
  let selectable: Bool

  enum CodingKeys: String, CodingKey { case id, label, name, title, selectable }

  init(id: String, label: String? = nil, selectable: Bool = true) {
    self.id = id
    let trimmed = label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    self.label = trimmed.isEmpty ? id : trimmed
    self.selectable = selectable
  }

  init(from decoder: Decoder) throws {
    if let single = try? decoder.singleValueContainer(),
       let raw = try? single.decode(String.self) {
      let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !clean.isEmpty else {
        throw DecodingError.dataCorruptedError(in: single, debugDescription: "empty option")
      }
      self.id = clean
      self.label = clean
      self.selectable = true
      return
    }
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let rawId = (try? c.decodeIfPresent(String.self, forKey: .id))
      ?? (try? c.decodeIfPresent(String.self, forKey: .name))
      ?? (try? c.decodeIfPresent(String.self, forKey: .label))
    guard let id = rawId?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty else {
      throw DecodingError.dataCorruptedError(forKey: .id, in: c, debugDescription: "option missing id")
    }
    let rawLabel = (try? c.decodeIfPresent(String.self, forKey: .label))
      ?? (try? c.decodeIfPresent(String.self, forKey: .title))
      ?? (try? c.decodeIfPresent(String.self, forKey: .name))
    let cleanLabel = rawLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    self.id = id
    self.label = cleanLabel.isEmpty ? id : cleanLabel
    self.selectable = (try? c.decodeIfPresent(Bool.self, forKey: .selectable)) ?? true
  }
}

/// Context window utilization reported for an agent session (tokens and/or ratio).
struct FleetContextUsage: Decodable, Equatable {
  let usedTokens: Int?
  let maxTokens: Int?
  let ratio: Double?

  enum CodingKeys: String, CodingKey {
    case usedTokens, maxTokens, ratio, percent, used, limit, totalTokens, contextTokens, maxContextTokens
  }

  init(usedTokens: Int? = nil, maxTokens: Int? = nil, ratio: Double? = nil) {
    self.usedTokens = usedTokens
    self.maxTokens = maxTokens
    self.ratio = ratio
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    usedTokens = (try? c.decodeIfPresent(Int.self, forKey: .usedTokens))
      ?? (try? c.decodeIfPresent(Int.self, forKey: .used))
      ?? (try? c.decodeIfPresent(Int.self, forKey: .contextTokens))
      ?? (try? c.decodeIfPresent(Int.self, forKey: .totalTokens))
    maxTokens = (try? c.decodeIfPresent(Int.self, forKey: .maxTokens))
      ?? (try? c.decodeIfPresent(Int.self, forKey: .limit))
      ?? (try? c.decodeIfPresent(Int.self, forKey: .maxContextTokens))
    if let r = try? c.decodeIfPresent(Double.self, forKey: .ratio) {
      ratio = r > 1.0 ? min(1.0, max(0.0, r / 100.0)) : min(1.0, max(0.0, r))
    } else if let p = try? c.decodeIfPresent(Double.self, forKey: .percent) {
      ratio = min(1.0, max(0.0, p > 1.0 ? p / 100.0 : p))
    } else {
      ratio = nil
    }
  }

  /// Effective 0.0...1.0 utilization ratio derived from `ratio` or `usedTokens / maxTokens`.
  var effectiveRatio: Double? {
    if let ratio {
      return min(1.0, max(0.0, ratio))
    }
    if let used = usedTokens, let limit = maxTokens, limit > 0 {
      return min(1.0, max(0.0, Double(used) / Double(limit)))
    }
    return nil
  }

  var percentInt: Int? {
    effectiveRatio.map { Int(($0 * 100.0).rounded()) }
  }

  var tooltipText: String {
    var parts: [String] = []
    if let pct = percentInt {
      parts.append("\(pct)% context used")
    }
    if let used = usedTokens, let max = maxTokens, max > 0 {
      parts.append("\(Self.compactTokens(used)) / \(Self.compactTokens(max)) tokens")
    } else if let used = usedTokens {
      parts.append("\(Self.compactTokens(used)) tokens")
    }
    return parts.isEmpty ? "Context window usage" : parts.joined(separator: " · ")
  }

  private static func compactTokens(_ n: Int) -> String {
    if n >= 1_000_000 { return String(format: "%.1fM", Double(n) / 1_000_000.0) }
    if n >= 1_000 { return String(format: "%.0fk", Double(n) / 1_000.0) }
    return "\(n)"
  }
}

/// Live settings & capabilities for one coding-agent thread from
/// `GET/POST /fleet/api/threads/:key/settings`. Resilient to both nested
/// (`current` / `supported`) Paseo payloads and flat payloads.
struct FleetSessionSettings: Decodable, Equatable {
  let status: String?
  let provider: String?
  let serverId: String?
  let agentId: String?
  let targetFingerprint: String?
  let model: String?
  let reasoningEffort: String?
  let permissions: String?
  let serviceTier: String?
  let availableModels: [FleetSessionSettingOption]
  let availableEfforts: [FleetSessionSettingOption]
  let availablePermissions: [FleetSessionSettingOption]
  let availableServiceTiers: [FleetSessionSettingOption]
  let takesEffect: String?
  let contextUsage: FleetContextUsage?

  enum CodingKeys: String, CodingKey {
    case status, provider, serverId, agentId, targetFingerprint
    case current, supported
    case model, reasoningEffort, permissions, serviceTier
    case availableModels, availableEfforts, availablePermissions
    case takesEffect
    case contextUsage, contextWindow, tokenUsage, contextRatio, contextPercent, usedTokens, maxTokens
  }

  private enum CurrentKeys: String, CodingKey {
    case model, reasoningEffort, permissions, serviceTier
  }

  private enum SupportedKeys: String, CodingKey {
    case model, reasoningEffort, permissions, serviceTier
  }

  init(
    status: String? = nil,
    provider: String? = nil,
    serverId: String? = nil,
    agentId: String? = nil,
    targetFingerprint: String? = nil,
    model: String? = nil,
    reasoningEffort: String? = nil,
    permissions: String? = nil,
    serviceTier: String? = nil,
    availableModels: [FleetSessionSettingOption] = [],
    availableEfforts: [FleetSessionSettingOption] = [],
    availablePermissions: [FleetSessionSettingOption] = [],
    availableServiceTiers: [FleetSessionSettingOption] = [],
    takesEffect: String? = nil,
    contextUsage: FleetContextUsage? = nil
  ) {
    self.status = status
    self.provider = provider
    self.serverId = serverId
    self.agentId = agentId
    self.targetFingerprint = targetFingerprint
    self.model = model
    self.reasoningEffort = reasoningEffort
    self.permissions = permissions
    self.serviceTier = serviceTier
    self.availableModels = availableModels
    self.availableEfforts = availableEfforts
    self.availablePermissions = availablePermissions
    self.availableServiceTiers = availableServiceTiers
    self.takesEffect = takesEffect
    self.contextUsage = contextUsage
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    status = try? c.decodeIfPresent(String.self, forKey: .status)
    provider = try? c.decodeIfPresent(String.self, forKey: .provider)
    serverId = try? c.decodeIfPresent(String.self, forKey: .serverId)
    agentId = try? c.decodeIfPresent(String.self, forKey: .agentId)
    targetFingerprint = try? c.decodeIfPresent(String.self, forKey: .targetFingerprint)
    takesEffect = try? c.decodeIfPresent(String.self, forKey: .takesEffect)

    let current = try? c.nestedContainer(keyedBy: CurrentKeys.self, forKey: .current)
    model = Self.clean((try? current?.decodeIfPresent(String.self, forKey: .model)) ?? nil)
      ?? Self.clean(try? c.decodeIfPresent(String.self, forKey: .model))
    reasoningEffort = Self.clean((try? current?.decodeIfPresent(String.self, forKey: .reasoningEffort)) ?? nil)
      ?? Self.clean(try? c.decodeIfPresent(String.self, forKey: .reasoningEffort))
    permissions = Self.clean((try? current?.decodeIfPresent(String.self, forKey: .permissions)) ?? nil)
      ?? Self.clean(try? c.decodeIfPresent(String.self, forKey: .permissions))
    serviceTier = Self.clean((try? current?.decodeIfPresent(String.self, forKey: .serviceTier)) ?? nil)
      ?? Self.clean(try? c.decodeIfPresent(String.self, forKey: .serviceTier))

    let supported = try? c.nestedContainer(keyedBy: SupportedKeys.self, forKey: .supported)
    let nestedModels = ((try? supported?.decodeIfPresent([Lossy<FleetSessionSettingOption>].self, forKey: .model)) ?? nil)?.compactMap(\.value) ?? []
    let flatModels = ((try? c.decodeIfPresent([Lossy<FleetSessionSettingOption>].self, forKey: .availableModels)) ?? []).compactMap(\.value)
    availableModels = nestedModels.isEmpty ? flatModels : nestedModels

    let nestedEfforts = ((try? supported?.decodeIfPresent([Lossy<FleetSessionSettingOption>].self, forKey: .reasoningEffort)) ?? nil)?.compactMap(\.value) ?? []
    let flatEfforts = ((try? c.decodeIfPresent([Lossy<FleetSessionSettingOption>].self, forKey: .availableEfforts)) ?? []).compactMap(\.value)
    availableEfforts = nestedEfforts.isEmpty ? flatEfforts : nestedEfforts

    let nestedPerms = ((try? supported?.decodeIfPresent([Lossy<FleetSessionSettingOption>].self, forKey: .permissions)) ?? nil)?.compactMap(\.value) ?? []
    let flatPerms = ((try? c.decodeIfPresent([Lossy<FleetSessionSettingOption>].self, forKey: .availablePermissions)) ?? []).compactMap(\.value)
    availablePermissions = nestedPerms.isEmpty ? flatPerms : nestedPerms

    availableServiceTiers = ((try? supported?.decodeIfPresent([Lossy<FleetSessionSettingOption>].self, forKey: .serviceTier)) ?? nil)?.compactMap(\.value) ?? []

    if let nested = (try? c.decodeIfPresent(FleetContextUsage.self, forKey: .contextUsage))
      ?? (try? c.decodeIfPresent(FleetContextUsage.self, forKey: .contextWindow))
      ?? (try? c.decodeIfPresent(FleetContextUsage.self, forKey: .tokenUsage)),
       nested.effectiveRatio != nil || nested.usedTokens != nil {
      contextUsage = nested
    } else {
      let used = try? c.decodeIfPresent(Int.self, forKey: .usedTokens)
      let maxTok = try? c.decodeIfPresent(Int.self, forKey: .maxTokens)
      let rawRatio = try? c.decodeIfPresent(Double.self, forKey: .contextRatio)
      let rawPct = try? c.decodeIfPresent(Double.self, forKey: .contextPercent)
      let ratio = rawRatio ?? rawPct.map { $0 > 1.0 ? $0 / 100.0 : $0 }
      if used != nil || maxTok != nil || ratio != nil {
        contextUsage = FleetContextUsage(usedTokens: used, maxTokens: maxTok, ratio: ratio)
      } else {
        contextUsage = nil
      }
    }
  }

  private static func clean(_ raw: String?) -> String? {
    guard let raw else { return nil }
    let t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    return t.isEmpty ? nil : t
  }

  static func decodeResponse(_ data: Data) -> FleetSessionSettingsResponse? {
    if let wrapped = try? JSONDecoder().decode(FleetSessionSettingsResponse.self, from: data),
       wrapped.settings != nil || wrapped.error != nil || wrapped.detail != nil {
      return wrapped
    }
    if let direct = try? JSONDecoder().decode(FleetSessionSettings.self, from: data) {
      return FleetSessionSettingsResponse(settings: direct, detail: nil, error: nil)
    }
    return nil
  }
}

struct FleetSessionSettingsResponse: Decodable, Equatable {
  let settings: FleetSessionSettings?
  let detail: String?
  let error: String?
}

// MARK: - Canonical Portfolio (GET /fleet/api/portfolio)

/// Per-project live counts returned by `GET /fleet/api/portfolio`.
struct FleetPortfolioCounts: Codable, Equatable, Sendable {
  let running: Int
  let waitingCi: Int
  let needsYou: Int
  let orphanedNeedsHuman: Int
  let stalled: Int
  let done: Int
  let total: Int
  let activeWork: Int
  let openPrs: Int?
  let blocked: Int?
  let agentWork: Int?
  let prNotReady: Int?

  enum CodingKeys: String, CodingKey {
    case running, waitingCi, needsYou, orphanedNeedsHuman, stalled, done, total, activeWork, openPrs, blocked
    case agentWork, prNotReady
  }

  private enum AltKeys: String, CodingKey {
    case openPRs
  }

  init(
    running: Int = 0,
    waitingCi: Int = 0,
    needsYou: Int = 0,
    orphanedNeedsHuman: Int = 0,
    stalled: Int = 0,
    done: Int = 0,
    total: Int = 0,
    activeWork: Int = 0,
    openPrs: Int? = nil,
    blocked: Int? = nil,
    agentWork: Int? = nil,
    prNotReady: Int? = nil
  ) {
    self.running = running
    self.waitingCi = waitingCi
    self.needsYou = needsYou
    self.orphanedNeedsHuman = orphanedNeedsHuman
    self.stalled = stalled
    self.done = done
    self.total = total
    self.activeWork = activeWork
    self.openPrs = openPrs
    self.blocked = blocked
    self.agentWork = agentWork
    self.prNotReady = prNotReady
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let alt = try? decoder.container(keyedBy: AltKeys.self)
    running = (try? c.decodeIfPresent(Int.self, forKey: .running)) ?? 0
    waitingCi = (try? c.decodeIfPresent(Int.self, forKey: .waitingCi)) ?? 0
    needsYou = (try? c.decodeIfPresent(Int.self, forKey: .needsYou)) ?? 0
    orphanedNeedsHuman = (try? c.decodeIfPresent(Int.self, forKey: .orphanedNeedsHuman)) ?? 0
    stalled = (try? c.decodeIfPresent(Int.self, forKey: .stalled)) ?? 0
    done = (try? c.decodeIfPresent(Int.self, forKey: .done)) ?? 0
    total = (try? c.decodeIfPresent(Int.self, forKey: .total)) ?? 0
    activeWork = (try? c.decodeIfPresent(Int.self, forKey: .activeWork)) ?? 0
    openPrs = (try? c.decodeIfPresent(Int.self, forKey: .openPrs))
      ?? alt.flatMap { try? $0.decodeIfPresent(Int.self, forKey: .openPRs) }
    blocked = try? c.decodeIfPresent(Int.self, forKey: .blocked)
    agentWork = try? c.decodeIfPresent(Int.self, forKey: .agentWork)
    prNotReady = try? c.decodeIfPresent(Int.self, forKey: .prNotReady)
  }
}

/// Top-level totals returned by `GET /fleet/api/portfolio`.
struct FleetPortfolioTotals: Codable, Equatable, Sendable {
  let projects: Int
  let threads: Int
  let running: Int
  let waitingCi: Int
  let needsYou: Int
  let orphanedNeedsHuman: Int
  let stalled: Int
  let activeWorkItems: Int
  let activeWorkUnowned: Int
  let pinned: Int?
  let blocked: Int?
  let openPrs: Int?
  let waitingOnYou: Int?
  let movingForward: Int?
  let done: Int?
  let shippedLast24hCount: Int?
  let autoUnblockingCount: Int?

  enum CodingKeys: String, CodingKey {
    case projects, threads, running, waitingCi, needsYou, orphanedNeedsHuman, stalled
    case activeWorkItems, activeWorkUnowned, pinned, blocked, openPrs
    case waitingOnYou, movingForward, done, shippedLast24hCount, autoUnblockingCount
  }

  private enum AltKeys: String, CodingKey {
    case openPRs
  }

  init(
    projects: Int = 0,
    threads: Int = 0,
    running: Int = 0,
    waitingCi: Int = 0,
    needsYou: Int = 0,
    orphanedNeedsHuman: Int = 0,
    stalled: Int = 0,
    activeWorkItems: Int = 0,
    activeWorkUnowned: Int = 0,
    pinned: Int? = nil,
    blocked: Int? = nil,
    openPrs: Int? = nil,
    waitingOnYou: Int? = nil,
    movingForward: Int? = nil,
    done: Int? = nil,
    shippedLast24hCount: Int? = nil,
    autoUnblockingCount: Int? = nil
  ) {
    self.projects = projects
    self.threads = threads
    self.running = running
    self.waitingCi = waitingCi
    self.needsYou = needsYou
    self.orphanedNeedsHuman = orphanedNeedsHuman
    self.stalled = stalled
    self.activeWorkItems = activeWorkItems
    self.activeWorkUnowned = activeWorkUnowned
    self.pinned = pinned
    self.blocked = blocked
    self.openPrs = openPrs
    self.waitingOnYou = waitingOnYou
    self.movingForward = movingForward
    self.done = done
    self.shippedLast24hCount = shippedLast24hCount
    self.autoUnblockingCount = autoUnblockingCount
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let alt = try? decoder.container(keyedBy: AltKeys.self)
    projects = (try? c.decodeIfPresent(Int.self, forKey: .projects)) ?? 0
    threads = (try? c.decodeIfPresent(Int.self, forKey: .threads)) ?? 0
    running = (try? c.decodeIfPresent(Int.self, forKey: .running)) ?? 0
    waitingCi = (try? c.decodeIfPresent(Int.self, forKey: .waitingCi)) ?? 0
    needsYou = (try? c.decodeIfPresent(Int.self, forKey: .needsYou)) ?? 0
    orphanedNeedsHuman = (try? c.decodeIfPresent(Int.self, forKey: .orphanedNeedsHuman)) ?? 0
    stalled = (try? c.decodeIfPresent(Int.self, forKey: .stalled)) ?? 0
    activeWorkItems = (try? c.decodeIfPresent(Int.self, forKey: .activeWorkItems)) ?? 0
    activeWorkUnowned = (try? c.decodeIfPresent(Int.self, forKey: .activeWorkUnowned)) ?? 0
    pinned = try? c.decodeIfPresent(Int.self, forKey: .pinned)
    blocked = try? c.decodeIfPresent(Int.self, forKey: .blocked)
    let directOpenPrs: Int? = try? c.decodeIfPresent(Int.self, forKey: .openPrs)
    let altOpenPrs: Int? = alt.flatMap { try? $0.decodeIfPresent(Int.self, forKey: .openPRs) }
    openPrs = directOpenPrs ?? altOpenPrs
    waitingOnYou = try? c.decodeIfPresent(Int.self, forKey: .waitingOnYou)
    movingForward = try? c.decodeIfPresent(Int.self, forKey: .movingForward)
    done = try? c.decodeIfPresent(Int.self, forKey: .done)
    shippedLast24hCount = try? c.decodeIfPresent(Int.self, forKey: .shippedLast24hCount)
    autoUnblockingCount = try? c.decodeIfPresent(Int.self, forKey: .autoUnblockingCount)
  }
}

/// An open Needs You question attached to a project in `/fleet/api/portfolio`.
struct FleetPortfolioQuestion: Codable, Equatable, Identifiable, Sendable {
  let id: String
  let kind: String?
  let title: String
  let threadKey: String?
  let prRef: String?
  let createdAt: String?
  let body: String?
  let goal: String?
  let recommendation: String?
  let options: [String]?

  enum CodingKeys: String, CodingKey {
    case id, kind, title, threadKey, prRef, createdAt, body, goal, recommendation, options
  }

  private enum AltKeys: String, CodingKey {
    case context
  }

  init(
    id: String,
    kind: String? = nil,
    title: String,
    threadKey: String? = nil,
    prRef: String? = nil,
    createdAt: String? = nil,
    body: String? = nil,
    goal: String? = nil,
    recommendation: String? = nil,
    options: [String]? = nil
  ) {
    self.id = id
    self.kind = kind
    self.title = title
    self.threadKey = threadKey
    self.prRef = prRef
    self.createdAt = createdAt
    self.body = body
    self.goal = goal
    self.recommendation = recommendation
    self.options = options
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let alt = try? decoder.container(keyedBy: AltKeys.self)
    let rawId = (try? c.decodeIfPresent(String.self, forKey: .id))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !rawId.isEmpty else {
      throw DecodingError.dataCorruptedError(forKey: .id, in: c, debugDescription: "portfolio question missing id")
    }
    func clean(_ raw: String?) -> String? {
      guard let s = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
      return s
    }
    id = rawId
    kind = clean(try? c.decodeIfPresent(String.self, forKey: .kind))
    let rawTitle = (try? c.decodeIfPresent(String.self, forKey: .title))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    title = rawTitle.isEmpty ? "(untitled decision)" : rawTitle
    threadKey = clean(try? c.decodeIfPresent(String.self, forKey: .threadKey))
    prRef = clean(try? c.decodeIfPresent(String.self, forKey: .prRef))
    createdAt = clean(try? c.decodeIfPresent(String.self, forKey: .createdAt))
    body = clean(try? c.decodeIfPresent(String.self, forKey: .body))
    let directGoal: String? = try? c.decodeIfPresent(String.self, forKey: .goal)
    let altContext: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .context) }
    goal = clean(directGoal) ?? clean(altContext)
    recommendation = clean(try? c.decodeIfPresent(String.self, forKey: .recommendation))
    if c.contains(.options), (try? c.decodeNil(forKey: .options)) != true {
      let decoded = ((try? c.decodeIfPresent([Lossy<String>].self, forKey: .options)) ?? [])
        .compactMap(\.value)
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
      options = decoded
    } else {
      options = nil
    }
  }
}

/// A live thread summary attached to a project in `/fleet/api/portfolio`.
struct FleetPortfolioThread: Codable, Equatable, Identifiable, Sendable {
  let key: String
  let title: String
  let state: String
  let reason: String?
  let prRef: String?
  let prUrl: String?
  let hasOpenQuestion: Bool
  let muted: Bool
  let lastActivityAt: String?

  var id: String { key }

  enum CodingKeys: String, CodingKey {
    case key, title, state, reason, prRef, prUrl, hasOpenQuestion, muted, lastActivityAt
  }

  private enum AltKeys: String, CodingKey {
    case prURL
  }

  init(
    key: String,
    title: String,
    state: String = "unknown",
    reason: String? = nil,
    prRef: String? = nil,
    prUrl: String? = nil,
    hasOpenQuestion: Bool = false,
    muted: Bool = false,
    lastActivityAt: String? = nil
  ) {
    self.key = key
    self.title = title
    self.state = state
    self.reason = reason
    self.prRef = prRef
    self.prUrl = prUrl
    self.hasOpenQuestion = hasOpenQuestion
    self.muted = muted
    self.lastActivityAt = lastActivityAt
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let alt = try? decoder.container(keyedBy: AltKeys.self)
    let rawKey = (try? c.decodeIfPresent(String.self, forKey: .key))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !rawKey.isEmpty else {
      throw DecodingError.dataCorruptedError(forKey: .key, in: c, debugDescription: "portfolio thread missing key")
    }
    key = rawKey
    let rawTitle = (try? c.decodeIfPresent(String.self, forKey: .title))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    title = rawTitle.isEmpty ? rawKey : rawTitle
    let rawState = (try? c.decodeIfPresent(String.self, forKey: .state))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    state = rawState.isEmpty ? "unknown" : rawState
    reason = try? c.decodeIfPresent(String.self, forKey: .reason)
    prRef = try? c.decodeIfPresent(String.self, forKey: .prRef)
    prUrl = (try? c.decodeIfPresent(String.self, forKey: .prUrl))
      ?? alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .prURL) }
    hasOpenQuestion = (try? c.decodeIfPresent(Bool.self, forKey: .hasOpenQuestion)) ?? false
    muted = (try? c.decodeIfPresent(Bool.self, forKey: .muted)) ?? false
    lastActivityAt = try? c.decodeIfPresent(String.self, forKey: .lastActivityAt)
  }
}

/// An Active Work goal item attached to a project in `/fleet/api/portfolio`.
struct FleetPortfolioActiveWork: Codable, Equatable, Identifiable, Sendable {
  let id: String
  let goal: String
  let nextAction: String?
  let permittedNudges: String?
  let ownerThreadKey: String?
  let prRef: String?
  let status: String?
  let updatedAt: String?

  enum CodingKeys: String, CodingKey {
    case id, goal, nextAction, permittedNudges, ownerThreadKey, prRef, status, updatedAt
  }

  init(
    id: String,
    goal: String,
    nextAction: String? = nil,
    permittedNudges: String? = nil,
    ownerThreadKey: String? = nil,
    prRef: String? = nil,
    status: String? = nil,
    updatedAt: String? = nil
  ) {
    self.id = id
    self.goal = goal
    self.nextAction = nextAction
    self.permittedNudges = permittedNudges
    self.ownerThreadKey = ownerThreadKey
    self.prRef = prRef
    self.status = status
    self.updatedAt = updatedAt
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let rawId = (try? c.decodeIfPresent(String.self, forKey: .id))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let rawGoal = (try? c.decodeIfPresent(String.self, forKey: .goal))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !rawId.isEmpty || !rawGoal.isEmpty else {
      throw DecodingError.dataCorruptedError(forKey: .id, in: c, debugDescription: "portfolio active work missing id and goal")
    }
    id = rawId.isEmpty ? rawGoal : rawId
    goal = rawGoal.isEmpty ? rawId : rawGoal
    nextAction = try? c.decodeIfPresent(String.self, forKey: .nextAction)
    permittedNudges = try? c.decodeIfPresent(String.self, forKey: .permittedNudges)
    ownerThreadKey = try? c.decodeIfPresent(String.self, forKey: .ownerThreadKey)
    prRef = try? c.decodeIfPresent(String.self, forKey: .prRef)
    status = try? c.decodeIfPresent(String.self, forKey: .status)
    updatedAt = try? c.decodeIfPresent(String.self, forKey: .updatedAt)
  }
}

/// An open pull request associated with a project in `/fleet/api/portfolio`.
struct FleetPortfolioPR: Codable, Equatable, Identifiable, Sendable {
  let ref: String
  let url: String?
  let title: String?
  let state: String?
  let ciState: String?
  let mergeState: String?
  let threadKey: String?

  var id: String { ref.lowercased() }

  enum CodingKeys: String, CodingKey {
    case ref, url, title, state, ciState, mergeState, threadKey
  }

  private enum AltKeys: String, CodingKey {
    case prRef, prUrl, prURL, htmlUrl, ci, repo, number
  }

  private enum CIObjectKeys: String, CodingKey {
    case state
  }

  init(
    ref: String,
    url: String? = nil,
    title: String? = nil,
    state: String? = nil,
    ciState: String? = nil,
    mergeState: String? = nil,
    threadKey: String? = nil
  ) {
    self.ref = ref
    self.url = url
    self.title = title
    self.state = state
    self.ciState = ciState
    self.mergeState = mergeState
    self.threadKey = threadKey
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let alt = try? decoder.container(keyedBy: AltKeys.self)
    let directRef = (try? c.decodeIfPresent(String.self, forKey: .ref))
      ?? alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .prRef) }
    let combinedRef: String? = {
      if let clean = directRef?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty {
        return clean
      }
      if let number = alt.flatMap({ try? $0.decodeIfPresent(Int.self, forKey: .number) }) {
        if let repo = alt.flatMap({ try? $0.decodeIfPresent(String.self, forKey: .repo) })?.trimmingCharacters(in: .whitespacesAndNewlines), !repo.isEmpty {
          return "\(repo)#\(number)"
        }
        return "#\(number)"
      }
      return nil
    }()
    guard let resolvedRef = combinedRef else {
      throw DecodingError.dataCorruptedError(forKey: .ref, in: c, debugDescription: "portfolio PR missing ref")
    }
    ref = resolvedRef
    let directUrl: String? = try? c.decodeIfPresent(String.self, forKey: .url)
    let altPrUrl: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .prUrl) }
    let altPrURL: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .prURL) }
    let altHtmlUrl: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .htmlUrl) }
    url = directUrl ?? altPrUrl ?? altPrURL ?? altHtmlUrl
    title = try? c.decodeIfPresent(String.self, forKey: .title)
    state = try? c.decodeIfPresent(String.self, forKey: .state)
    if let ciStr = try? c.decodeIfPresent(String.self, forKey: .ciState) {
      ciState = ciStr
    } else if let ciStr = alt.flatMap({ try? $0.decodeIfPresent(String.self, forKey: .ci) }) {
      ciState = ciStr
    } else if let ciObj = alt.flatMap({ try? $0.nestedContainer(keyedBy: CIObjectKeys.self, forKey: .ci) }) {
      ciState = try? ciObj.decodeIfPresent(String.self, forKey: .state)
    } else {
      ciState = nil
    }
    mergeState = try? c.decodeIfPresent(String.self, forKey: .mergeState)
    threadKey = try? c.decodeIfPresent(String.self, forKey: .threadKey)
  }

  /// Compact display reference (`owner/repo#123` -> `repo#123`).
  var shortRef: String {
    let trimmed = ref.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let hash = trimmed.lastIndex(of: "#"),
          let slash = trimmed[..<hash].lastIndex(of: "/") else {
      return trimmed
    }
    return String(trimmed[trimmed.index(after: slash)...])
  }

  /// Safe GitHub pull request URL, derived from `ref` and `url` via `GitHubPRLink`.
  var githubURL: URL? {
    GitHubPRLink.url(fromRef: ref, explicitURL: url)
  }
}

/// Concrete blocker item attached to a project in `GET /fleet/api/portfolio`.
struct FleetPortfolioBlockedItem: Codable, Equatable, Identifiable, Sendable {
  let id: String
  let threadKey: String?
  let title: String
  let reason: String?
  let recommendedAction: String?
  let prRef: String?
  let prUrl: String?
  let state: String?
  let updatedAt: String?
  let remediationStatus: String?
  let failureKind: String?
  let goal: String?
  let blockerDetail: String?
  let supervisorTried: String?
  let nextRetryAt: String?
  let attempts: Int?

  enum CodingKeys: String, CodingKey {
    case id, threadKey, title, reason, recommendedAction, prRef, prUrl, state, updatedAt
    case remediationStatus, failureKind
    case goal, blockerDetail, supervisorTried, nextRetryAt, attempts
  }

  private enum AltKeys: String, CodingKey {
    case key, name, threadTitle, blocker, summary, detail, nextAction, action, pr, prURL, status, lastActivityAt, at
    case remediation_status, remediationState, failure_kind
    case blocker_detail, supervisor_tried, next_retry_at, retryAttempts, retry_attempts
  }

  init(
    id: String,
    threadKey: String? = nil,
    title: String,
    reason: String? = nil,
    recommendedAction: String? = nil,
    prRef: String? = nil,
    prUrl: String? = nil,
    state: String? = nil,
    updatedAt: String? = nil,
    remediationStatus: String? = nil,
    failureKind: String? = nil,
    goal: String? = nil,
    blockerDetail: String? = nil,
    supervisorTried: String? = nil,
    nextRetryAt: String? = nil,
    attempts: Int? = nil
  ) {
    self.id = id
    self.threadKey = threadKey
    self.title = title
    self.reason = reason
    self.recommendedAction = recommendedAction
    self.prRef = prRef
    self.prUrl = prUrl
    self.state = state
    self.updatedAt = updatedAt
    self.remediationStatus = remediationStatus
    self.failureKind = failureKind
    self.goal = goal
    self.blockerDetail = blockerDetail
    self.supervisorTried = supervisorTried
    self.nextRetryAt = nextRetryAt
    self.attempts = attempts
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let alt = try? decoder.container(keyedBy: AltKeys.self)

    let rawThreadKey: String? = try? c.decodeIfPresent(String.self, forKey: .threadKey)
    let altKey: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .key) }
    let resolvedThreadKey = Self.clean(rawThreadKey) ?? Self.clean(altKey)

    let rawTitle: String? = try? c.decodeIfPresent(String.self, forKey: .title)
    let altName: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .name) }
    let altThreadTitle: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .threadTitle) }
    let titlePrimary = Self.clean(rawTitle) ?? Self.clean(altName)
    let titleFallback = Self.clean(altThreadTitle) ?? resolvedThreadKey
    let resolvedTitle = titlePrimary ?? titleFallback ?? "(blocked item)"

    let rawId: String? = try? c.decodeIfPresent(String.self, forKey: .id)
    let resolvedId = Self.clean(rawId) ?? resolvedThreadKey ?? resolvedTitle
    guard !resolvedId.isEmpty else {
      throw DecodingError.dataCorruptedError(forKey: .id, in: c, debugDescription: "blocked item missing identity")
    }

    let rawReason: String? = try? c.decodeIfPresent(String.self, forKey: .reason)
    let altBlocker: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .blocker) }
    let altSummary: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .summary) }
    let altDetail: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .detail) }

    let rawRec: String? = try? c.decodeIfPresent(String.self, forKey: .recommendedAction)
    let altNext: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .nextAction) }
    let altAction: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .action) }

    let rawPrRef: String? = try? c.decodeIfPresent(String.self, forKey: .prRef)
    let altPr: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .pr) }

    let rawPrUrl: String? = try? c.decodeIfPresent(String.self, forKey: .prUrl)
    let altPrURL: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .prURL) }

    let rawState: String? = try? c.decodeIfPresent(String.self, forKey: .state)
    let altStatus: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .status) }

    let rawUpdated: String? = try? c.decodeIfPresent(String.self, forKey: .updatedAt)
    let altLastAct: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .lastActivityAt) }
    let altAt: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .at) }

    let rawRemediation: String? = try? c.decodeIfPresent(String.self, forKey: .remediationStatus)
    let altRemediationSnake: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .remediation_status) }
    let altRemediationState: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .remediationState) }

    let rawFailureKind: String? = try? c.decodeIfPresent(String.self, forKey: .failureKind)
    let altFailureKindSnake: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .failure_kind) }

    let rawGoal: String? = try? c.decodeIfPresent(String.self, forKey: .goal)

    let rawBlockerDetail: String? = try? c.decodeIfPresent(String.self, forKey: .blockerDetail)
    let altBlockerDetailSnake: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .blocker_detail) }

    let rawSupervisorTried: String? = try? c.decodeIfPresent(String.self, forKey: .supervisorTried)
    let altSupervisorTriedSnake: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .supervisor_tried) }

    let rawNextRetryAt: String? = try? c.decodeIfPresent(String.self, forKey: .nextRetryAt)
    let altNextRetryAtSnake: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .next_retry_at) }
    let numericNextRetryAt: Double? = (try? c.decodeIfPresent(Double.self, forKey: .nextRetryAt))
      ?? alt.flatMap { try? $0.decodeIfPresent(Double.self, forKey: .next_retry_at) }
    let formattedNumericRetry: String? = numericNextRetryAt.flatMap { ms -> String? in
      guard ms > 0 else { return nil }
      let seconds = ms > 10_000_000_000 ? ms / 1000.0 : ms
      return CachedISO8601Parser.format(Date(timeIntervalSince1970: seconds))
    }

    let rawAttempts: Int? = try? c.decodeIfPresent(Int.self, forKey: .attempts)
    let altRetryAttempts: Int? = alt.flatMap { try? $0.decodeIfPresent(Int.self, forKey: .retryAttempts) }
    let altRetryAttemptsSnake: Int? = alt.flatMap { try? $0.decodeIfPresent(Int.self, forKey: .retry_attempts) }

    id = resolvedId
    threadKey = resolvedThreadKey
    title = resolvedTitle
    let reasonPrimary = Self.clean(rawReason) ?? Self.clean(altBlocker)
    let reasonSecondary = Self.clean(altSummary) ?? Self.clean(altDetail)
    reason = reasonPrimary ?? reasonSecondary
    recommendedAction = Self.clean(rawRec) ?? Self.clean(altNext) ?? Self.clean(altAction)
    prRef = Self.clean(rawPrRef) ?? Self.clean(altPr)
    prUrl = Self.clean(rawPrUrl) ?? Self.clean(altPrURL)
    state = Self.clean(rawState) ?? Self.clean(altStatus)
    updatedAt = Self.clean(rawUpdated) ?? Self.clean(altLastAct) ?? Self.clean(altAt)
    remediationStatus = Self.clean(rawRemediation) ?? Self.clean(altRemediationSnake) ?? Self.clean(altRemediationState)
    failureKind = Self.clean(rawFailureKind) ?? Self.clean(altFailureKindSnake)
    goal = Self.clean(rawGoal)
    blockerDetail = Self.clean(rawBlockerDetail) ?? Self.clean(altBlockerDetailSnake)
    supervisorTried = Self.clean(rawSupervisorTried) ?? Self.clean(altSupervisorTriedSnake)
    nextRetryAt = Self.clean(rawNextRetryAt) ?? Self.clean(altNextRetryAtSnake) ?? formattedNumericRetry
    attempts = rawAttempts ?? altRetryAttempts ?? altRetryAttemptsSnake
  }

  private static func clean(_ raw: String?) -> String? {
    guard let s = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
    return s
  }

  var normalizedRemediationStatus: String? {
    Self.clean(remediationStatus)?.lowercased()
  }

  /// When talking to an older Hub that omitted `remediationStatus`, infer
  /// auto-recovery for transient 503/overload/ci-failed blockers so cards don't
  /// falsely demand manual owner unblocking.
  var isTransientAutoRecoverableFallback: Bool {
    guard normalizedRemediationStatus == nil else { return false }
    let st = (state ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if st == "ci-failed" || st == "ci_failed" { return true }
    let haystack = [blockerDetail, reason, state, failureKind]
      .compactMap { $0?.lowercased() }
      .joined(separator: " ")
    return haystack.contains("503")
      || haystack.contains("overloaded")
      || haystack.contains("at capacity")
      || haystack.contains("rate limit")
      || haystack.contains("service unavailable")
  }

  var isAutoRecovering: Bool {
    if let st = normalizedRemediationStatus {
      return st == "auto_retrying" || st == "switching_model" || st == "auto_recovering" || st == "retrying"
    }
    return isTransientAutoRecoverableFallback
  }

  var autoRecoveryBadgeLabel: String? {
    if let st = normalizedRemediationStatus {
      switch st {
      case "switching_model":
        return "Switching model"
      case "auto_retrying", "auto_recovering", "retrying":
        return "Auto-recovering"
      default:
        return nil
      }
    }
    return isTransientAutoRecoverableFallback ? "Auto-recovering" : nil
  }

  var needsOwnerUnblock: Bool {
    normalizedRemediationStatus == "needs_owner"
  }

  var isModelOrCapacityError: Bool {
    if let fk = Self.clean(failureKind)?.lowercased() {
      if fk == "model_capacity_or_503"
        || fk == "provider_auth"
        || fk == "auth_unavailable"
        || fk == "unknown_provider"
        || fk.contains("503")
        || fk.contains("capacity")
        || fk.contains("overloaded")
        || fk.contains("provider_auth")
        || fk.contains("auth_unavailable")
        || fk.contains("unknown_provider")
      {
        return true
      }
    }
    let haystack = [blockerDetail, reason, state, recommendedAction]
      .compactMap { $0?.lowercased() }
      .joined(separator: " ")
    return haystack.contains("503")
      || haystack.contains("overloaded")
      || haystack.contains("at capacity")
      || haystack.contains("auth_unavailable")
      || haystack.contains("unknown provider")
      || haystack.contains("provider auth")
      || haystack.contains("model unavailable")
      || haystack.contains("service unavailable")
      || haystack.contains("rate limit")
  }

  var shortPrRef: String? {
    guard let ref = prRef else { return nil }
    return FleetPortfolioPR(ref: ref, url: prUrl).shortRef
  }

  var githubURL: URL? {
    if let ref = prRef {
      return FleetPortfolioPR(ref: ref, url: prUrl).githubURL
    }
    if let raw = prUrl,
       raw.range(of: #"^https://github\.com/[\w.-]+/[\w.-]+/pull/\d+$"#, options: .regularExpression) != nil {
      return URL(string: raw)
    }
    return nil
  }
}

/// Concrete Waiting-on-CI item attached to a project in `GET /fleet/api/portfolio`.
struct FleetPortfolioWaitingCIItem: Codable, Equatable, Identifiable, Sendable {
  let id: String
  let threadKey: String?
  let title: String
  let prRef: String?
  let prUrl: String?
  let ciState: String?
  let updatedAt: String?

  enum CodingKeys: String, CodingKey {
    case id, threadKey, title, prRef, prUrl, ciState, updatedAt
  }

  private enum AltKeys: String, CodingKey {
    case key, name, ref, prURL, url, ci, status, lastActivityAt, at
  }

  init(
    id: String,
    threadKey: String? = nil,
    title: String,
    prRef: String? = nil,
    prUrl: String? = nil,
    ciState: String? = nil,
    updatedAt: String? = nil
  ) {
    self.id = id
    self.threadKey = threadKey
    self.title = title
    self.prRef = prRef
    self.prUrl = prUrl
    self.ciState = ciState
    self.updatedAt = updatedAt
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let alt = try? decoder.container(keyedBy: AltKeys.self)

    let rawThreadKey: String? = try? c.decodeIfPresent(String.self, forKey: .threadKey)
    let altKey: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .key) }
    let resolvedThreadKey = Self.clean(rawThreadKey) ?? Self.clean(altKey)

    let rawPrRef: String? = try? c.decodeIfPresent(String.self, forKey: .prRef)
    let altRef: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .ref) }
    let resolvedPrRef = Self.clean(rawPrRef) ?? Self.clean(altRef)

    let rawTitle: String? = try? c.decodeIfPresent(String.self, forKey: .title)
    let altName: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .name) }
    let titlePrimary = Self.clean(rawTitle) ?? Self.clean(altName)
    let titleFallback = resolvedPrRef ?? resolvedThreadKey
    let resolvedTitle = titlePrimary ?? titleFallback ?? "Waiting on CI"

    let rawId: String? = try? c.decodeIfPresent(String.self, forKey: .id)
    let resolvedId = Self.clean(rawId) ?? resolvedThreadKey ?? resolvedPrRef ?? resolvedTitle
    guard !resolvedId.isEmpty else {
      throw DecodingError.dataCorruptedError(forKey: .id, in: c, debugDescription: "waiting CI item missing identity")
    }

    let rawPrUrl: String? = try? c.decodeIfPresent(String.self, forKey: .prUrl)
    let altPrURL: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .prURL) }
    let altUrl: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .url) }

    let rawCiState: String? = try? c.decodeIfPresent(String.self, forKey: .ciState)
    let altCi: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .ci) }
    let altStatus: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .status) }

    let rawUpdated: String? = try? c.decodeIfPresent(String.self, forKey: .updatedAt)
    let altLastAct: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .lastActivityAt) }
    let altAt: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .at) }

    id = resolvedId
    threadKey = resolvedThreadKey
    title = resolvedTitle
    prRef = resolvedPrRef
    prUrl = Self.clean(rawPrUrl) ?? Self.clean(altPrURL) ?? Self.clean(altUrl)
    ciState = Self.clean(rawCiState) ?? Self.clean(altCi) ?? Self.clean(altStatus)
    updatedAt = Self.clean(rawUpdated) ?? Self.clean(altLastAct) ?? Self.clean(altAt)
  }

  private static func clean(_ raw: String?) -> String? {
    guard let s = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
    return s
  }

  var shortPrRef: String? {
    guard let ref = prRef else { return nil }
    return FleetPortfolioPR(ref: ref, url: prUrl).shortRef
  }

  var githubURL: URL? {
    if let ref = prRef {
      return FleetPortfolioPR(ref: ref, url: prUrl).githubURL
    }
    if let raw = prUrl,
       raw.range(of: #"^https://github\.com/[\w.-]+/[\w.-]+/pull/\d+$"#, options: .regularExpression) != nil {
      return URL(string: raw)
    }
    return nil
  }
}

/// Strategic charter metadata attached to a project in `GET /fleet/api/portfolio`.
struct FleetProjectCharter: Codable, Equatable, Sendable {
  let mode: String?
  let objective: String?
  let strategy: String?
  let successCriteria: [String]
  let metrics: [String]
  let safeAutonomy: [String]
  let approvalGates: [String]
  let cadence: String?
  let lastScorecardAt: String?
  let updatedAt: String?

  enum CodingKeys: String, CodingKey {
    case mode, objective, strategy, successCriteria, metrics
    case safeAutonomy, approvalGates, cadence, lastScorecardAt, updatedAt
  }

  init(
    mode: String? = nil,
    objective: String? = nil,
    strategy: String? = nil,
    successCriteria: [String] = [],
    metrics: [String] = [],
    safeAutonomy: [String] = [],
    approvalGates: [String] = [],
    cadence: String? = nil,
    lastScorecardAt: String? = nil,
    updatedAt: String? = nil
  ) {
    self.mode = mode
    self.objective = objective
    self.strategy = strategy
    self.successCriteria = successCriteria
    self.metrics = metrics
    self.safeAutonomy = safeAutonomy
    self.approvalGates = approvalGates
    self.cadence = cadence
    self.lastScorecardAt = lastScorecardAt
    self.updatedAt = updatedAt
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    func cleanOptional(_ key: CodingKeys) -> String? {
      guard let raw = (try? c.decodeIfPresent(String.self, forKey: key))?
        .trimmingCharacters(in: .whitespacesAndNewlines),
        !raw.isEmpty else {
        return nil
      }
      return raw
    }
    func cleanList(_ key: CodingKeys) -> [String] {
      ((try? c.decodeIfPresent([Lossy<String>].self, forKey: key)) ?? [])
        .compactMap(\.value)
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
    }
    mode = cleanOptional(.mode)
    objective = cleanOptional(.objective)
    strategy = cleanOptional(.strategy)
    successCriteria = cleanList(.successCriteria)
    metrics = cleanList(.metrics)
    safeAutonomy = cleanList(.safeAutonomy)
    approvalGates = cleanList(.approvalGates)
    cadence = cleanOptional(.cadence)
    lastScorecardAt = cleanOptional(.lastScorecardAt)
    updatedAt = cleanOptional(.updatedAt)
  }

  var normalizedMode: String {
    switch (mode ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "continuous_iteration", "continuous-iteration":
      return "continuous_iteration"
    case "milestone_ship", "milestone-ship":
      return "milestone_ship"
    case "ongoing_ops", "ongoing-ops":
      return "ongoing_ops"
    default:
      return "ongoing_ops"
    }
  }

  var modeLabel: String {
    switch normalizedMode {
    case "continuous_iteration":
      return "Continuous Iteration"
    case "milestone_ship":
      return "Milestone Ship"
    default:
      return "Ongoing Ops"
    }
  }

  var cadenceLabel: String? {
    switch (cadence ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "daily": return "Daily"
    case "weekly": return "Weekly"
    default: return nil
    }
  }

  var hasContent: Bool {
    let hasObjective = !(objective?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    let hasStrategy = !(strategy?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    return hasObjective
      || hasStrategy
      || !successCriteria.isEmpty
      || !metrics.isEmpty
      || !safeAutonomy.isEmpty
      || !approvalGates.isEmpty
  }
}

/// One project bucket returned by `GET /fleet/api/portfolio`.
/// All newly enriched metadata fields are optional so this decodes cleanly
/// against both older and enriched Hub responses.
struct FleetPortfolioProject: Codable, Equatable, Identifiable, Sendable {
  let id: String
  let name: String
  let counts: FleetPortfolioCounts
  let latestActivityAt: String?
  let openQuestions: [FleetPortfolioQuestion]
  let activeWork: [FleetPortfolioActiveWork]
  let threads: [FleetPortfolioThread]
  let pinned: Bool?
  let priority: String?
  let repo: String?
  let status: String?
  let stage: String?
  let stageReason: String?
  let approvedDone: Bool?
  let headline: String?
  let monitoringHeadline: String?
  let goal: String?
  let hasExplicitGoal: Bool?
  let matchers: [String]?
  let deadlineAt: String?
  let openPrs: [FleetPortfolioPR]?
  let blockedItems: [FleetPortfolioBlockedItem]?
  let waitingCiItems: [FleetPortfolioWaitingCIItem]?
  let charter: FleetProjectCharter?

  enum CodingKeys: String, CodingKey {
    case id, name, counts, latestActivityAt, openQuestions, activeWork, threads
    case pinned, priority, repo, status, stage, stageReason, approvedDone
    case headline, monitoringHeadline, goal, hasExplicitGoal, matchers, deadlineAt, openPrs
    case blockedItems, waitingCiItems, charter
  }

  private enum AltKeys: String, CodingKey {
    case openPRs, summary, waitingCIItems
  }

  init(
    id: String,
    name: String,
    counts: FleetPortfolioCounts = FleetPortfolioCounts(),
    latestActivityAt: String? = nil,
    openQuestions: [FleetPortfolioQuestion] = [],
    activeWork: [FleetPortfolioActiveWork] = [],
    threads: [FleetPortfolioThread] = [],
    pinned: Bool? = nil,
    priority: String? = nil,
    repo: String? = nil,
    status: String? = nil,
    stage: String? = nil,
    stageReason: String? = nil,
    approvedDone: Bool? = nil,
    headline: String? = nil,
    monitoringHeadline: String? = nil,
    goal: String? = nil,
    hasExplicitGoal: Bool? = nil,
    matchers: [String]? = nil,
    deadlineAt: String? = nil,
    openPrs: [FleetPortfolioPR]? = nil,
    blockedItems: [FleetPortfolioBlockedItem]? = nil,
    waitingCiItems: [FleetPortfolioWaitingCIItem]? = nil,
    charter: FleetProjectCharter? = nil
  ) {
    self.id = id
    self.name = name
    self.counts = counts
    self.latestActivityAt = latestActivityAt
    self.openQuestions = openQuestions
    self.activeWork = activeWork
    self.threads = threads
    self.pinned = pinned
    self.priority = priority
    self.repo = repo
    self.status = status
    self.stage = stage
    self.stageReason = stageReason
    self.approvedDone = approvedDone
    self.headline = headline
    self.monitoringHeadline = monitoringHeadline
    self.goal = goal
    self.hasExplicitGoal = hasExplicitGoal
    self.matchers = matchers
    self.deadlineAt = deadlineAt
    self.openPrs = openPrs
    self.blockedItems = blockedItems
    self.waitingCiItems = waitingCiItems
    self.charter = charter
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let alt = try? decoder.container(keyedBy: AltKeys.self)
    let rawId = (try? c.decodeIfPresent(String.self, forKey: .id))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let rawName = (try? c.decodeIfPresent(String.self, forKey: .name))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !rawId.isEmpty || !rawName.isEmpty else {
      throw DecodingError.dataCorruptedError(forKey: .id, in: c, debugDescription: "portfolio project missing id and name")
    }
    id = rawId.isEmpty ? rawName.lowercased() : rawId
    name = rawName.isEmpty ? rawId : rawName
    counts = (try? c.decodeIfPresent(FleetPortfolioCounts.self, forKey: .counts)) ?? FleetPortfolioCounts()
    latestActivityAt = try? c.decodeIfPresent(String.self, forKey: .latestActivityAt)
    openQuestions = ((try? c.decodeIfPresent([Lossy<FleetPortfolioQuestion>].self, forKey: .openQuestions)) ?? []).compactMap(\.value)
    activeWork = ((try? c.decodeIfPresent([Lossy<FleetPortfolioActiveWork>].self, forKey: .activeWork)) ?? []).compactMap(\.value)
    threads = ((try? c.decodeIfPresent([Lossy<FleetPortfolioThread>].self, forKey: .threads)) ?? []).compactMap(\.value)
    pinned = try? c.decodeIfPresent(Bool.self, forKey: .pinned)
    priority = try? c.decodeIfPresent(String.self, forKey: .priority)
    repo = try? c.decodeIfPresent(String.self, forKey: .repo)
    status = try? c.decodeIfPresent(String.self, forKey: .status)
    stage = try? c.decodeIfPresent(String.self, forKey: .stage)
    stageReason = try? c.decodeIfPresent(String.self, forKey: .stageReason)
    approvedDone = try? c.decodeIfPresent(Bool.self, forKey: .approvedDone)
    let directHeadline: String? = try? c.decodeIfPresent(String.self, forKey: .headline)
    let altSummary: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .summary) }
    headline = directHeadline ?? altSummary
    monitoringHeadline = try? c.decodeIfPresent(String.self, forKey: .monitoringHeadline)
    goal = try? c.decodeIfPresent(String.self, forKey: .goal)
    hasExplicitGoal = try? c.decodeIfPresent(Bool.self, forKey: .hasExplicitGoal)
    if c.contains(.matchers), (try? c.decodeNil(forKey: .matchers)) != true {
      let decodedMatchers = ((try? c.decodeIfPresent([Lossy<String>].self, forKey: .matchers)) ?? [])
        .compactMap { $0.value?.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty }
      matchers = decodedMatchers
    } else {
      matchers = nil
    }
    deadlineAt = try? c.decodeIfPresent(String.self, forKey: .deadlineAt)
    if c.contains(.openPrs) {
      openPrs = ((try? c.decodeIfPresent([Lossy<FleetPortfolioPR>].self, forKey: .openPrs)) ?? []).compactMap(\.value)
    } else if let alt, alt.contains(.openPRs) {
      openPrs = ((try? alt.decodeIfPresent([Lossy<FleetPortfolioPR>].self, forKey: .openPRs)) ?? []).compactMap(\.value)
    } else {
      openPrs = nil
    }
    if c.contains(.blockedItems) {
      blockedItems = ((try? c.decodeIfPresent([Lossy<FleetPortfolioBlockedItem>].self, forKey: .blockedItems)) ?? []).compactMap(\.value)
    } else {
      blockedItems = nil
    }
    if c.contains(.waitingCiItems) {
      waitingCiItems = ((try? c.decodeIfPresent([Lossy<FleetPortfolioWaitingCIItem>].self, forKey: .waitingCiItems)) ?? []).compactMap(\.value)
    } else if let alt, alt.contains(.waitingCIItems) {
      waitingCiItems = ((try? alt.decodeIfPresent([Lossy<FleetPortfolioWaitingCIItem>].self, forKey: .waitingCIItems)) ?? []).compactMap(\.value)
    } else {
      waitingCiItems = nil
    }
    charter = try? c.decodeIfPresent(FleetProjectCharter.self, forKey: .charter)
  }
}

/// Optional Chief-of-Staff summary block returned alongside `totals` on `GET /fleet/api/portfolio`.
struct FleetPortfolioSummary: Codable, Equatable, Sendable {
  let shippedLast24hCount: Int?
  let autoUnblockingCount: Int?
  let missingGoalCount: Int?

  enum CodingKeys: String, CodingKey {
    case shippedLast24hCount, autoUnblockingCount, missingGoalCount
  }

  init(
    shippedLast24hCount: Int? = nil,
    autoUnblockingCount: Int? = nil,
    missingGoalCount: Int? = nil
  ) {
    self.shippedLast24hCount = shippedLast24hCount
    self.autoUnblockingCount = autoUnblockingCount
    self.missingGoalCount = missingGoalCount
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    shippedLast24hCount = try? c.decodeIfPresent(Int.self, forKey: .shippedLast24hCount)
    autoUnblockingCount = try? c.decodeIfPresent(Int.self, forKey: .autoUnblockingCount)
    missingGoalCount = try? c.decodeIfPresent(Int.self, forKey: .missingGoalCount)
  }
}

/// Canonical response envelope from `GET /fleet/api/portfolio`.
struct FleetPortfolioSnapshot: Codable, Equatable, Sendable {
  let at: String?
  let snapshotAt: String?
  let totals: FleetPortfolioTotals
  let projects: [FleetPortfolioProject]
  let briefPrompt: String?
  let summary: FleetPortfolioSummary?

  enum CodingKeys: String, CodingKey {
    case at, snapshotAt, totals, projects, briefPrompt, summary
  }

  init(
    at: String? = nil,
    snapshotAt: String? = nil,
    totals: FleetPortfolioTotals = FleetPortfolioTotals(),
    projects: [FleetPortfolioProject] = [],
    briefPrompt: String? = nil,
    summary: FleetPortfolioSummary? = nil
  ) {
    self.at = at
    self.snapshotAt = snapshotAt
    self.totals = totals
    self.projects = projects
    self.briefPrompt = briefPrompt
    self.summary = summary
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    at = try? c.decodeIfPresent(String.self, forKey: .at)
    snapshotAt = try? c.decodeIfPresent(String.self, forKey: .snapshotAt)
    totals = (try? c.decodeIfPresent(FleetPortfolioTotals.self, forKey: .totals)) ?? FleetPortfolioTotals()
    projects = ((try? c.decodeIfPresent([Lossy<FleetPortfolioProject>].self, forKey: .projects)) ?? []).compactMap(\.value)
    let rawBrief = (try? c.decodeIfPresent(String.self, forKey: .briefPrompt))?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    briefPrompt = (rawBrief?.isEmpty == false) ? rawBrief : nil
    summary = try? c.decodeIfPresent(FleetPortfolioSummary.self, forKey: .summary)
  }
}

// MARK: - Owner Requests Ledger (GET /fleet/api/requests)

/// Concrete suggested follow-up action returned on an owner request (`GET /fleet/api/requests`).
struct FleetOwnerRequestAction: Codable, Equatable, Identifiable, Sendable {
  let id: String
  let label: String
  let kind: String
  let prompt: String?

  enum CodingKeys: String, CodingKey {
    case id, label, kind, prompt
  }

  init(id: String, label: String, kind: String, prompt: String? = nil) {
    self.id = id
    self.label = label
    self.kind = kind
    self.prompt = prompt
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let rawLabel = (try? c.decodeIfPresent(String.self, forKey: .label))?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !rawLabel.isEmpty else {
      throw DecodingError.dataCorruptedError(forKey: .label, in: c, debugDescription: "owner request action missing label")
    }
    label = rawLabel
    let rawKind = (try? c.decodeIfPresent(String.self, forKey: .kind))?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    kind = rawKind.isEmpty ? "nudge" : rawKind
    let rawId = (try? c.decodeIfPresent(String.self, forKey: .id))?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    id = rawId.isEmpty ? "\(kind):\(rawLabel.lowercased())" : rawId
    let rawPrompt = (try? c.decodeIfPresent(String.self, forKey: .prompt))?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    prompt = (rawPrompt?.isEmpty == false) ? rawPrompt : nil
  }
}

/// One consolidated turn inside a living owner request thread (`GET /fleet/api/requests`).
struct FleetOwnerRequestTurn: Codable, Equatable, Identifiable, Sendable {
  let id: String
  let messageId: String?
  let summary: String
  let createdAt: String?
  let replySummary: String?

  enum CodingKeys: String, CodingKey {
    case id, messageId, summary, createdAt, replySummary
  }

  private enum AltKeys: String, CodingKey {
    case message_id, created_at, reply_summary, lastReply, reply, text, title
  }

  init(
    id: String,
    messageId: String? = nil,
    summary: String,
    createdAt: String? = nil,
    replySummary: String? = nil
  ) {
    self.id = id
    self.messageId = messageId
    self.summary = summary
    self.createdAt = createdAt
    self.replySummary = replySummary
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let alt = try? decoder.container(keyedBy: AltKeys.self)
    func clean(_ raw: String?) -> String? {
      guard let s = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
      return s
    }
    let rawMsgId: String? = try? c.decodeIfPresent(String.self, forKey: .messageId)
    let altMsgId: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .message_id) }
    let resolvedMsgId = clean(rawMsgId) ?? clean(altMsgId)

    let rawSummary: String? = try? c.decodeIfPresent(String.self, forKey: .summary)
    let altText: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .text) }
    let altTitle: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .title) }
    let resolvedSummary = clean(rawSummary) ?? clean(altText) ?? clean(altTitle) ?? ""

    let rawCreated: String? = try? c.decodeIfPresent(String.self, forKey: .createdAt)
    let altCreated: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .created_at) }
    let resolvedCreated = clean(rawCreated) ?? clean(altCreated)

    let rawReply: String? = try? c.decodeIfPresent(String.self, forKey: .replySummary)
    let altReplySnake: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .reply_summary) }
    let altLastReply: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .lastReply) }
    let altReply: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .reply) }
    let resolvedReply = clean(rawReply) ?? clean(altReplySnake) ?? clean(altLastReply) ?? clean(altReply)

    let rawId = clean(try? c.decodeIfPresent(String.self, forKey: .id))
    let resolvedId = rawId ?? resolvedMsgId ?? resolvedCreated ?? (resolvedSummary.isEmpty ? UUID().uuidString : resolvedSummary)

    guard !resolvedSummary.isEmpty || resolvedReply != nil else {
      throw DecodingError.dataCorruptedError(forKey: .summary, in: c, debugDescription: "owner request turn missing summary")
    }

    id = resolvedId
    messageId = resolvedMsgId
    summary = resolvedSummary.isEmpty ? "(follow-up)" : resolvedSummary
    createdAt = resolvedCreated
    replySummary = resolvedReply
  }
}

struct FleetOwnerRequestReceipt: Codable, Equatable, Sendable {
  struct Blocker: Codable, Equatable, Sendable {
    var who: String
    var what: String?
  }

  var heardAt: String?
  var handedTo: String?
  var lastProof: String?
  var blocker: Blocker?
  var nextCheckAt: String?
}

/// One owner request tracked in the Hub Requests Ledger.
struct FleetOwnerRequest: Codable, Equatable, Identifiable, Sendable {
  let id: String
  let messageId: String?
  let requestId: String?
  let summary: String
  let project: String?
  let stage: String
  let status: String?
  let statusReason: String?
  let threadKey: String?
  let prRef: String?
  let prUrl: String?
  let createdAt: String?
  let updatedAt: String?
  let questionId: String?
  let handoffConfirmed: Bool
  let lastReply: String?
  let suggestedActions: [FleetOwnerRequestAction]
  let readyToVerify: Bool?
  let theme: String?
  let turnCount: Int?
  let latestSummary: String?
  let rootMessageId: String?
  let threadRootId: String?
  let mergedIds: [String]?
  let closedBy: String?
  let turns: [FleetOwnerRequestTurn]?
  var receipt: FleetOwnerRequestReceipt? = nil

  enum CodingKeys: String, CodingKey {
    case id, messageId, requestId, summary, project, stage, status, statusReason
    case threadKey, prRef, prUrl, createdAt, updatedAt
    case questionId, handoffConfirmed, lastReply, suggestedActions, readyToVerify
    case theme, turnCount, latestSummary, rootMessageId, threadRootId, mergedIds, closedBy, turns, receipt
  }

  private enum AltKeys: String, CodingKey {
    case title, text, prompt, reason, stageReason, prURL
    case turn_count, latest_summary, root_message_id, thread_root_id, merged_ids, closed_by
  }

  init(
    id: String,
    messageId: String? = nil,
    requestId: String? = nil,
    summary: String,
    project: String? = nil,
    stage: String = "waiting_on_you",
    status: String? = "open",
    statusReason: String? = nil,
    threadKey: String? = nil,
    prRef: String? = nil,
    prUrl: String? = nil,
    createdAt: String? = nil,
    updatedAt: String? = nil,
    questionId: String? = nil,
    handoffConfirmed: Bool = true,
    lastReply: String? = nil,
    suggestedActions: [FleetOwnerRequestAction] = [],
    readyToVerify: Bool? = false,
    theme: String? = nil,
    turnCount: Int? = nil,
    latestSummary: String? = nil,
    rootMessageId: String? = nil,
    threadRootId: String? = nil,
    mergedIds: [String]? = nil,
    closedBy: String? = nil,
    turns: [FleetOwnerRequestTurn]? = nil,
    receipt: FleetOwnerRequestReceipt? = nil
  ) {
    self.id = id
    self.messageId = messageId
    self.requestId = requestId
    self.summary = summary
    self.project = project
    self.stage = stage
    self.status = status
    self.statusReason = statusReason
    self.threadKey = threadKey
    self.prRef = prRef
    self.prUrl = prUrl
    self.createdAt = createdAt
    self.updatedAt = updatedAt
    self.questionId = questionId
    self.handoffConfirmed = handoffConfirmed
    self.lastReply = lastReply
    self.suggestedActions = suggestedActions
    self.readyToVerify = readyToVerify
    self.theme = theme
    self.turnCount = turnCount
    self.latestSummary = latestSummary
    self.rootMessageId = rootMessageId
    self.threadRootId = threadRootId
    self.mergedIds = mergedIds
    self.closedBy = closedBy
    self.turns = turns
    self.receipt = receipt
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let alt = try? decoder.container(keyedBy: AltKeys.self)
    let rawId = (try? c.decodeIfPresent(String.self, forKey: .id))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !rawId.isEmpty else {
      throw DecodingError.dataCorruptedError(forKey: .id, in: c, debugDescription: "owner request missing id")
    }
    id = rawId
    messageId = Self.clean(try? c.decodeIfPresent(String.self, forKey: .messageId))
    requestId = Self.clean(try? c.decodeIfPresent(String.self, forKey: .requestId))

    let rawSummary: String? = try? c.decodeIfPresent(String.self, forKey: .summary)
    let altTitle: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .title) }
    let altText: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .text) }
    let altPrompt: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .prompt) }
    let sumPrimary = Self.clean(rawSummary) ?? Self.clean(altTitle)
    let sumSecondary = Self.clean(altText) ?? Self.clean(altPrompt)
    summary = sumPrimary ?? sumSecondary ?? "(untitled request)"

    project = Self.clean(try? c.decodeIfPresent(String.self, forKey: .project))
    let rawStatus = Self.clean(try? c.decodeIfPresent(String.self, forKey: .status))
    status = rawStatus
    let rawStage = Self.clean(try? c.decodeIfPresent(String.self, forKey: .stage))
    if let rawStage {
      stage = rawStage
    } else if let rawStatus, rawStatus.lowercased() == "done" || rawStatus.lowercased() == "completed" {
      stage = "done"
    } else {
      stage = "waiting_on_you"
    }

    let rawReason: String? = try? c.decodeIfPresent(String.self, forKey: .statusReason)
    let altReason: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .reason) }
    let altStageReason: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .stageReason) }
    statusReason = Self.clean(rawReason) ?? Self.clean(altReason) ?? Self.clean(altStageReason)

    threadKey = Self.clean(try? c.decodeIfPresent(String.self, forKey: .threadKey))
    prRef = Self.clean(try? c.decodeIfPresent(String.self, forKey: .prRef))
    let rawPrUrl: String? = try? c.decodeIfPresent(String.self, forKey: .prUrl)
    let altPrURL: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .prURL) }
    prUrl = Self.clean(rawPrUrl) ?? Self.clean(altPrURL)
    createdAt = Self.clean(try? c.decodeIfPresent(String.self, forKey: .createdAt))
    updatedAt = Self.clean(try? c.decodeIfPresent(String.self, forKey: .updatedAt))
    questionId = Self.clean(try? c.decodeIfPresent(String.self, forKey: .questionId))
    handoffConfirmed = (try? c.decodeIfPresent(Bool.self, forKey: .handoffConfirmed)) ?? true
    lastReply = Self.clean(try? c.decodeIfPresent(String.self, forKey: .lastReply))
    suggestedActions = ((try? c.decodeIfPresent([Lossy<FleetOwnerRequestAction>].self, forKey: .suggestedActions)) ?? []).compactMap(\.value)
    readyToVerify = (try? c.decodeIfPresent(Bool.self, forKey: .readyToVerify)) ?? false

    theme = Self.clean(try? c.decodeIfPresent(String.self, forKey: .theme))
    let rawTurnCount: Int? = try? c.decodeIfPresent(Int.self, forKey: .turnCount)
    let altTurnCount: Int? = alt.flatMap { try? $0.decodeIfPresent(Int.self, forKey: .turn_count) }
    turnCount = rawTurnCount ?? altTurnCount

    let rawLatestSummary: String? = try? c.decodeIfPresent(String.self, forKey: .latestSummary)
    let altLatestSummary: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .latest_summary) }
    latestSummary = Self.clean(rawLatestSummary) ?? Self.clean(altLatestSummary)

    let rawRootMsg: String? = try? c.decodeIfPresent(String.self, forKey: .rootMessageId)
    let altRootMsg: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .root_message_id) }
    rootMessageId = Self.clean(rawRootMsg) ?? Self.clean(altRootMsg)

    let rawThreadRoot: String? = try? c.decodeIfPresent(String.self, forKey: .threadRootId)
    let altThreadRoot: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .thread_root_id) }
    threadRootId = Self.clean(rawThreadRoot) ?? Self.clean(altThreadRoot) ?? rootMessageId ?? messageId

    if c.contains(.mergedIds), (try? c.decodeNil(forKey: .mergedIds)) != true {
      mergedIds = ((try? c.decodeIfPresent([Lossy<String>].self, forKey: .mergedIds)) ?? [])
        .compactMap(\.value)
        .compactMap(Self.clean)
    } else if let alt, alt.contains(.merged_ids), (try? alt.decodeNil(forKey: .merged_ids)) != true {
      mergedIds = ((try? alt.decodeIfPresent([Lossy<String>].self, forKey: .merged_ids)) ?? [])
        .compactMap(\.value)
        .compactMap(Self.clean)
    } else {
      mergedIds = nil
    }

    let rawClosedBy: String? = try? c.decodeIfPresent(String.self, forKey: .closedBy)
    let altClosedBy: String? = alt.flatMap { try? $0.decodeIfPresent(String.self, forKey: .closed_by) }
    closedBy = Self.clean(rawClosedBy) ?? Self.clean(altClosedBy)

    if c.contains(.turns), (try? c.decodeNil(forKey: .turns)) != true {
      turns = ((try? c.decodeIfPresent([Lossy<FleetOwnerRequestTurn>].self, forKey: .turns)) ?? []).compactMap(\.value)
    } else {
      turns = nil
    }
    receipt = (try? c.decodeIfPresent(FleetOwnerRequestReceipt.self, forKey: .receipt)) ?? nil
  }

  private static func clean(_ raw: String?) -> String? {
    guard let s = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
    return s
  }

  var effectiveThreadRootId: String? {
    for candidate in [threadRootId, rootMessageId, messageId] {
      if let clean = Self.clean(candidate) { return clean }
    }
    return nil
  }

  var resolvedTurnCount: Int {
    max(1, turnCount ?? turns?.count ?? 1)
  }

  var isAutoClosed: Bool {
    isDone && (closedBy?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix("auto_") == true)
  }

  var normalizedStage: String {
    let s = stage.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    switch s {
    case "done", "100_done", "approved_done", "completed", "dismissed":
      return "done"
    case "closed_without_proof":
      return "closed_without_proof"
    case "not_a_request":
      return "not_a_request"
    case "stalled", "stalled_idle":
      return "stalled"
    case "moving_forward", "moving-forward", "running", "working", "in_progress", "in-progress", "waiting_ci", "waiting-ci":
      return "moving_forward"
    case "waiting_on_you", "waiting-on-you", "needs_you", "blocked":
      return "waiting_on_you"
    default:
      return "open"
    }
  }

  var isDone: Bool {
    if normalizedStage == "done" { return true }
    let st = status?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return st == "done" || st == "completed" || st == "dismissed"
  }

  var isClosedWithoutProof: Bool {
    normalizedStage == "closed_without_proof"
  }

  var isHiddenNoise: Bool {
    normalizedStage == "not_a_request"
  }

  var shortPrRef: String? {
    guard let ref = prRef else { return nil }
    return FleetPortfolioPR(ref: ref, url: prUrl).shortRef
  }

  var githubURL: URL? {
    GitHubPRLink.url(fromRef: prRef, explicitURL: prUrl)
  }
}

/// Summary counts for `GET /fleet/api/requests`.
struct FleetOwnerRequestsCounts: Codable, Equatable, Sendable {
  let total: Int
  let open: Int
  let waitingOnYou: Int
  let movingForward: Int
  let done: Int
  let autoClosed: Int?
  let turnsConsolidated: Int?

  enum CodingKeys: String, CodingKey {
    case total, open, waitingOnYou, movingForward, done, autoClosed, turnsConsolidated
  }

  private enum AltKeys: String, CodingKey {
    case auto_closed, turns_consolidated
  }

  init(
    total: Int = 0,
    open: Int = 0,
    waitingOnYou: Int = 0,
    movingForward: Int = 0,
    done: Int = 0,
    autoClosed: Int? = nil,
    turnsConsolidated: Int? = nil
  ) {
    self.total = total
    self.open = open
    self.waitingOnYou = waitingOnYou
    self.movingForward = movingForward
    self.done = done
    self.autoClosed = autoClosed
    self.turnsConsolidated = turnsConsolidated
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let alt = try? decoder.container(keyedBy: AltKeys.self)
    total = (try? c.decodeIfPresent(Int.self, forKey: .total)) ?? 0
    open = (try? c.decodeIfPresent(Int.self, forKey: .open)) ?? 0
    waitingOnYou = (try? c.decodeIfPresent(Int.self, forKey: .waitingOnYou)) ?? 0
    movingForward = (try? c.decodeIfPresent(Int.self, forKey: .movingForward)) ?? 0
    done = (try? c.decodeIfPresent(Int.self, forKey: .done)) ?? 0
    let directAutoClosed: Int? = try? c.decodeIfPresent(Int.self, forKey: .autoClosed)
    let altAutoClosed: Int? = alt.flatMap { try? $0.decodeIfPresent(Int.self, forKey: .auto_closed) }
    autoClosed = directAutoClosed ?? altAutoClosed
    let directConsolidated: Int? = try? c.decodeIfPresent(Int.self, forKey: .turnsConsolidated)
    let altConsolidated: Int? = alt.flatMap { try? $0.decodeIfPresent(Int.self, forKey: .turns_consolidated) }
    turnsConsolidated = directConsolidated ?? altConsolidated
  }
}

/// Canonical response envelope from `GET /fleet/api/requests`.
struct FleetOwnerRequestsSnapshot: Codable, Equatable, Sendable {
  let at: String?
  let counts: FleetOwnerRequestsCounts?
  let requests: [FleetOwnerRequest]

  enum CodingKeys: String, CodingKey {
    case at, counts, requests
  }

  private enum AltKeys: String, CodingKey {
    case items
  }

  init(at: String? = nil, counts: FleetOwnerRequestsCounts? = nil, requests: [FleetOwnerRequest] = []) {
    self.at = at
    self.counts = counts
    self.requests = requests
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let alt = try? decoder.container(keyedBy: AltKeys.self)
    at = try? c.decodeIfPresent(String.self, forKey: .at)
    counts = try? c.decodeIfPresent(FleetOwnerRequestsCounts.self, forKey: .counts)
    if c.contains(.requests) {
      requests = ((try? c.decodeIfPresent([Lossy<FleetOwnerRequest>].self, forKey: .requests)) ?? []).compactMap(\.value)
    } else if let alt, alt.contains(.items) {
      requests = ((try? alt.decodeIfPresent([Lossy<FleetOwnerRequest>].self, forKey: .items)) ?? []).compactMap(\.value)
    } else {
      requests = []
    }
  }
}

// MARK: - Unified Live Active Agent Count

/// Single canonical calculation for active/running agent & CI counts across
/// the top bar pill, sidebar Supervisor badge, and Projects Status Board.
enum FleetLiveCount {
  struct Snapshot: Equatable, Sendable {
    let running: Int
    let waitingCI: Int
    var activeTotal: Int { running + waitingCI }
  }

  static func isRunningState(_ raw: String?) -> Bool {
    let lower = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return lower == "running" || lower == "initializing"
  }

  static func isWaitingCIState(_ raw: String?) -> Bool {
    let lower = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return lower == "waiting-ci" || lower == "waiting_ci"
  }

  static func isBlockedState(_ raw: String?) -> Bool {
    let lower = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return lower == "infra-blocked" || lower == "error" || lower == "failed" || lower == "blocked"
  }

  static func compute(threads: [FleetThread], portfolio: FleetPortfolioSnapshot?) -> Snapshot {
    if !threads.isEmpty {
      var seenRunning = Set<String>()
      var seenCI = Set<String>()
      for t in threads {
        if isRunningState(t.state) {
          seenRunning.insert(t.key)
        } else if isWaitingCIState(t.state) {
          seenCI.insert(t.key)
        }
      }
      seenCI.subtract(seenRunning)
      return Snapshot(running: seenRunning.count, waitingCI: seenCI.count)
    }
    let fallbackRunning = portfolio?.totals.running ?? 0
    let fallbackCI = portfolio?.totals.waitingCi ?? 0
    return Snapshot(running: fallbackRunning, waitingCI: fallbackCI)
  }
}
