import Foundation
import SupervisorChannelsKit

// The Command-K palette's pure parts: the hub's search hits, query
// normalisation, ranking, the result model and the keyboard state machine.
// No AppKit or SwiftUI here, so all of it is unit-tested (FleetSearchTests).
//
// Sources, all existing: projects are the sidebar's project channels; local
// threads are the workspace's session list (the scan's threads plus the
// hierarchy's sleeping sessions); content and archived chats come from the
// hub's GET /fleet/api/search (src/fleet/search.js). Nothing is indexed here.

/// Decodes `T`, or nothing: one hit this build can't read costs that hit.
private struct FleetSearchLossy<T: Decodable>: Decodable {
  let value: T?
  init(from decoder: Decoder) throws { value = try? T(from: decoder) }
}

/// One result of GET /fleet/api/search. Only `key` is required; `kind`,
/// `workspace`, `project` and `host` come from hubs with the palette's
/// search fields (older ones send the rest).
struct FleetSearchHit: Decodable, Equatable {
  let key: String
  var kind: String? = nil
  var title: String? = nil
  var workspace: String? = nil
  var project: String? = nil
  var host: String? = nil
  var repo: String? = nil
  var prRef: String? = nil
  var live: Bool = false
  var state: String? = nil
  var lastActivityAt: String? = nil
  var snippet: String? = nil

  enum CodingKeys: String, CodingKey {
    case key, kind, title, workspace, project, host, repo, prRef, live, state, lastActivityAt, snippet
  }

  init(key: String, kind: String? = nil, title: String? = nil, workspace: String? = nil, project: String? = nil,
       host: String? = nil, repo: String? = nil, prRef: String? = nil, live: Bool = false, state: String? = nil,
       lastActivityAt: String? = nil, snippet: String? = nil) {
    self.key = key
    self.kind = kind
    self.title = title
    self.workspace = workspace
    self.project = project
    self.host = host
    self.repo = repo
    self.prRef = prRef
    self.live = live
    self.state = state
    self.lastActivityAt = lastActivityAt
    self.snippet = snippet
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    key = try c.decode(String.self, forKey: .key)
    kind = try? c.decodeIfPresent(String.self, forKey: .kind)
    title = try? c.decodeIfPresent(String.self, forKey: .title)
    workspace = try? c.decodeIfPresent(String.self, forKey: .workspace)
    project = try? c.decodeIfPresent(String.self, forKey: .project)
    host = try? c.decodeIfPresent(String.self, forKey: .host)
    repo = try? c.decodeIfPresent(String.self, forKey: .repo)
    prRef = try? c.decodeIfPresent(String.self, forKey: .prRef)
    live = (try? c.decodeIfPresent(Bool.self, forKey: .live)) ?? false
    state = try? c.decodeIfPresent(String.self, forKey: .state)
    lastActivityAt = try? c.decodeIfPresent(String.self, forKey: .lastActivityAt)
    snippet = try? c.decodeIfPresent(String.self, forKey: .snippet)
  }
}

/// GET /fleet/api/search -> { results, partial? }.
struct FleetSearchResponse: Decodable, Equatable {
  let results: [FleetSearchHit]
  let partial: Bool

  enum CodingKeys: String, CodingKey { case results, partial }

  init(results: [FleetSearchHit], partial: Bool = false) {
    self.results = results
    self.partial = partial
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    results = ((try? c.decodeIfPresent([FleetSearchLossy<FleetSearchHit>].self, forKey: .results)) ?? []).compactMap(\.value)
    partial = (try? c.decodeIfPresent(Bool.self, forKey: .partial)) ?? false
  }
}

/// What a content search returned: hits, or why there are none.
enum FleetSearchOutcome: Equatable {
  case hits([FleetSearchHit], partial: Bool)
  /// Shown under the results; title and project matches still list.
  case unavailable(String)
}

/// A sidebar project channel the palette can match.
struct FleetSearchProjectCandidate: Equatable {
  /// The channel's name, as `WorkspaceChannel.project(name)` takes it.
  let name: String
  var waiting: Int = 0
  var running: Int = 0
  var total: Int = 0
}

/// A thread the workspace already lists (the scan's or the hierarchy's).
struct FleetSearchThreadCandidate: Equatable {
  let key: String
  let title: String
  /// The normalised project, as the sidebar groups it.
  var project: String? = nil
  var host: String? = nil
  var cwd: String? = nil
  var state: String? = nil
  var lastActivityAt: String? = nil
  /// True when the last scan lists it (the Watching / Sessions view).
  var inScan: Bool = true
}

/// Search scope for Command-K: instant local filter vs full hub transcript search.
enum FleetSearchMode: String, Equatable, CaseIterable {
  case simple
  case deep

  var label: String {
    self == .simple ? "Simple" : "Deep Search"
  }
}

/// Built-in Command-K quick actions for 1-click navigation, onboarding, and migration.
enum FleetSearchQuickAction: String, Equatable, Hashable, CaseIterable {
  case runOnboarding
  case importHistory
  case openHosts
  case openSchedules

  var title: String {
    switch self {
    case .runOnboarding: return "Run Onboarding & Import…"
    case .importHistory: return "Import from Paseo / Codex / Claude / Conductor / Antigravity / OpenCode"
    case .openHosts: return "Open Hosts & Load Balancer"
    case .openSchedules: return "Open Schedules"
    }
  }

  var context: String {
    switch self {
    case .runOnboarding: return "4-step setup: theme, harnesses, model, 1-click import & permissions"
    case .importHistory: return "1-click read-only migration, native Paseo takeover & transfer audit"
    case .openHosts: return "Host topology, active agent load & latency"
    case .openSchedules: return "Cron jobs, fleet cadence, pause/resume & run now"
    }
  }

  var symbolName: String {
    switch self {
    case .runOnboarding: return "wand.and.stars"
    case .importHistory: return "square.and.arrow.down"
    case .openHosts: return "server.rack"
    case .openSchedules: return "calendar.badge.clock"
    }
  }

  var keywords: [String] {
    switch self {
    case .runOnboarding: return ["onboarding", "setup", "welcome", "wizard", "model", "provider", "theme", "import"]
    case .importHistory: return ["import", "migrate", "migration", "takeover", "cutover", "audit", "paseo", "codex", "claude", "conductor", "antigravity", "opencode", "cursor", "history"]
    case .openHosts: return ["hosts", "nodes", "load", "balancer", "machines", "servers", "cluster"]
    case .openSchedules: return ["schedules", "cron", "jobs", "timers", "automations", "cadence"]
    }
  }
}

/// Where a result opens.
enum FleetSearchDestination: Equatable, Hashable {
  /// The sidebar's project channel.
  case project(String)
  /// That exact thread, by its canonical fleet key, in the Thread Inspector.
  case thread(key: String)
  /// A workspace quick action command.
  case action(FleetSearchQuickAction)
}

/// A thread's state, as the palette labels it.
enum FleetSearchActivity: String, Equatable {
  case running, needsYou, idle, sleeping, archived

  var label: String {
    switch self {
    case .running: return "Running"
    case .needsYou: return "Needs you"
    case .idle: return "Idle"
    case .sleeping: return "Sleeping"
    case .archived: return "Archived"
    }
  }

  /// A thread's explicit attention/terminal state always takes precedence over
  /// `live`, because `live` only means a connected peer (not an active turn).
  /// A thread the scan doesn't list is asleep unless it says otherwise or is live.
  static func classify(state: String?, live: Bool, inScan: Bool) -> FleetSearchActivity {
    let s = (state ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if s == "running" { return .running }
    if s == "needs-human" || s == "ready-needs-human" || s == "waiting" { return .needsYou }
    if ["archived", "closed", "done", "excluded"].contains(s) { return .archived }
    if s == "sleeping" { return .sleeping }
    if s == "idle" { return (inScan || live) ? .idle : .sleeping }
    return (inScan || live) ? .idle : .sleeping
  }
}

/// One palette row.
struct FleetSearchResult: Identifiable, Equatable {
  enum Section: String, Equatable { case projects = "Projects", threads = "Threads", actions = "Quick Actions" }

  let destination: FleetSearchDestination
  let title: String
  /// "#project · host · Source".
  let context: String
  /// The matching line of the chat, from the hub's content search.
  let snippet: String?
  let activity: FleetSearchActivity?
  /// ISO-8601 timestamp of last activity for recency sorting & relative time display.
  let lastActivityAt: String?
  /// Relevance tier used before recency tie-breaking; higher first within a section.
  let relevanceTier: Int
  /// Ranking only; higher first within a section/tier.
  let score: Double

  init(destination: FleetSearchDestination, title: String, context: String, snippet: String?,
       activity: FleetSearchActivity?, lastActivityAt: String? = nil, relevanceTier: Int = 0, score: Double) {
    self.destination = destination
    self.title = title
    self.context = context
    self.snippet = snippet
    self.activity = activity
    self.lastActivityAt = lastActivityAt
    self.relevanceTier = relevanceTier
    self.score = score
  }

  var section: Section {
    switch destination {
    case .project: return .projects
    case .thread: return .threads
    case .action: return .actions
    }
  }

  var id: String {
    switch destination {
    case let .project(name): return "project:" + name.lowercased()
    case let .thread(key): return "thread:" + key
    case let .action(action): return "action:" + action.rawValue
    }
  }

  var threadKey: String? {
    if case let .thread(key) = destination { return key }
    return nil
  }
}

enum FleetSearchQuery {
  /// The hub takes 1-300 characters; a single letter matches too much of
  /// every chat to be worth a request.
  static let minimumServerLength = 2
  static let maximumServerLength = 300

  /// Case, accents and runs of whitespace folded away.
  static func normalize(_ raw: String) -> String {
    raw.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
      .split(whereSeparator: { $0.isWhitespace })
      .joined(separator: " ")
  }

  /// The distinct words of a normalised query, in order.
  static func terms(_ normalized: String) -> [String] {
    var seen = Set<String>()
    return normalized.split(separator: " ").map(String.init).filter { seen.insert($0).inserted }
  }

  /// The words to send to the hub's content search, or nil (too short).
  static func serverQuery(_ raw: String) -> String? {
    let trimmed = raw.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    guard trimmed.count >= minimumServerLength else { return nil }
    return String(trimmed.prefix(maximumServerLength))
  }

  /// "/fleet/api/search?q=…&limit=…", the query fully encoded ("+" and "&"
  /// included, which the hub's URLSearchParams would otherwise misread).
  static func searchPath(query: String, limit: Int) -> String {
    var allowed = CharacterSet.urlQueryAllowed
    allowed.remove(charactersIn: "&+=#?/")
    let encoded = query.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
    return "/fleet/api/search?q=\(encoded)&limit=\(max(1, min(50, limit)))"
  }

  /// How well `terms` match: nil unless every term is somewhere in the
  /// fields. The title counts most, a word start more than a substring.
  static func score(title: String, other: [String], terms: [String]) -> Double? {
    guard !terms.isEmpty else { return 0 }
    let t = normalize(title)
    let rest = other.map(normalize).filter { !$0.isEmpty }
    var total = 0.0
    for term in terms {
      if t.hasPrefix(term) {
        total += 6
      } else if startsWord(t, term) {
        total += 4
      } else if t.contains(term) {
        total += 2.5
      } else if rest.contains(where: { $0.hasPrefix(term) || startsWord($0, term) }) {
        total += 1.5
      } else if rest.contains(where: { $0.contains(term) }) {
        total += 1
      } else {
        return nil
      }
    }
    let phrase = terms.joined(separator: " ")
    if t == phrase { total += 5 } else if terms.count > 1, t.contains(phrase) { total += 3 }
    return total
  }

  private static func startsWord(_ text: String, _ term: String) -> Bool {
    var searchStart = text.startIndex
    while let range = text.range(of: term, range: searchStart..<text.endIndex) {
      if range.lowerBound == text.startIndex { return true }
      let before = text[text.index(before: range.lowerBound)]
      if !before.isLetter && !before.isNumber { return true }
      searchStart = text.index(after: range.lowerBound)
    }
    return false
  }
}

enum FleetSearchRanking {
  static let maxProjects = 6
  static let maxThreads = 30
  /// With no query: the projects and threads worth jumping to.
  static let idleProjects = 5
  static let idleThreads = 8

  /// "codex" -> "Codex"; the agent app the key names.
  static func sourceLabel(kind: String?, key: String) -> String? {
    let raw = (kind?.isEmpty == false ? kind! : String(key.split(separator: ":").first ?? "")).lowercased()
    switch raw {
    case "": return nil
    case "paseo": return "Paseo"
    case "codex": return "Codex"
    case "claude": return "Claude Code"
    case "conductor": return "Conductor"
    case "antigravity": return "Antigravity"
    case "opencode": return "OpenCode"
    case "cursor": return "Cursor"
    case "coding", "direct": return "OpenAGI Native"
    default: return raw.prefix(1).uppercased() + raw.dropFirst()
    }
  }

  /// "#project · host · Source", skipping what is unknown.
  static func context(project: String?, host: String?, source: String?) -> String {
    var parts: [String] = []
    if let p = project?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty, p.lowercased() != "general" {
      parts.append("#" + p)
    }
    if let h = host?.trimmingCharacters(in: .whitespacesAndNewlines), !h.isEmpty { parts.append(h) }
    if let s = source, !s.isEmpty { parts.append(s) }
    return parts.joined(separator: " · ")
  }

  /// Merges canonical imported `/coding/api/search` hits into live `/fleet/api/search`
  /// hits, deduplicating by chat/thread key and stripping `<mark>` highlight tags.
  static func mergeCodingHits(
    _ codingHits: [CodingSearchHit],
    into fleetHits: [FleetSearchHit],
    chatsById: [String: CodingChat] = [:],
    projectsById: [String: CodingProject] = [:]
  ) -> [FleetSearchHit] {
    guard !codingHits.isEmpty else { return fleetHits }
    var out = fleetHits
    var seenKeys = Set(fleetHits.map { $0.key.lowercased() })
    var seenChatIds = Set<String>()

    for hit in codingHits {
      guard seenChatIds.insert(hit.chatId).inserted else { continue }
      let syntheticKey = "coding:\(hit.chatId)"
      if seenKeys.contains(syntheticKey.lowercased()) || seenKeys.contains(hit.chatId.lowercased()) {
        continue
      }
      // Skip if a live fleet hit already references this exact chatId suffix.
      if seenKeys.contains(where: { $0.hasSuffix(":" + hit.chatId.lowercased()) }) {
        continue
      }
      seenKeys.insert(syntheticKey.lowercased())
      let chat = chatsById[hit.chatId]
      let projectName = projectsById[hit.projectId]?.name
      let cleanedSnippet = hit.snippet
        .replacingOccurrences(of: "<mark>", with: "")
        .replacingOccurrences(of: "</mark>", with: "")
      let sourceDisplay = sourceLabel(kind: hit.sourceKind, key: hit.sourceKind) ?? hit.sourceKind.capitalized
      out.append(FleetSearchHit(
        key: syntheticKey,
        kind: hit.sourceKind,
        title: chat?.title ?? "Imported \(sourceDisplay) chat",
        workspace: projectName,
        project: projectName,
        host: hit.hostNodeId,
        live: false,
        state: hit.archived ? "archived" : "idle",
        lastActivityAt: hit.ts,
        snippet: cleanedSnippet
      ))
    }
    return out
  }

  /// Projects, then threads, best first. Local threads and the hub's hits
  /// are merged by thread key: the hub adds content matches and chats the
  /// workspace doesn't list (sleeping, archived); the local list adds the
  /// sidebar's project and host. `hits` are in the hub's order.
  static func results(query raw: String,
                      projects: [FleetSearchProjectCandidate],
                      threads: [FleetSearchThreadCandidate],
                      hits: [FleetSearchHit],
                      actions: [FleetSearchQuickAction] = [],
                      now: Date = Date(),
                      projectOf: (FleetSearchHit) -> String? = { $0.project ?? $0.workspace }) -> [FleetSearchResult] {
    let terms = FleetSearchQuery.terms(FleetSearchQuery.normalize(raw))
    if terms.isEmpty { return idleResults(projects: projects, threads: threads, actions: actions) }

    var projectRows: [FleetSearchResult] = []
    var seenProjects = Set<String>()
    for p in projects where seenProjects.insert(p.name.lowercased()).inserted {
      guard let score = FleetSearchQuery.score(title: p.name, other: [], terms: terms) else { continue }
      projectRows.append(FleetSearchResult(
        destination: .project(p.name),
        title: p.name,
        context: projectContext(p),
        snippet: nil,
        activity: nil,
        lastActivityAt: nil,
        relevanceTier: relevanceTier(titleScore: score, termCount: terms.count),
        score: score + (p.waiting > 0 ? 0.5 : 0) + (p.running > 0 ? 0.25 : 0)
      ))
    }

    var threadRows: [String: FleetSearchResult] = [:]
    var order: [String] = []
    let local = Dictionary(threads.map { ($0.key, $0) }, uniquingKeysWith: { first, _ in first })
    for t in threads where threadRows[t.key] == nil {
      let source = sourceLabel(kind: nil, key: t.key)
      let other = [t.project, t.host, t.cwd.map(lastPathComponent), source, t.key].compactMap { $0 }
      guard let score = FleetSearchQuery.score(title: t.title, other: other, terms: terms) else { continue }
      let titleOnlyScore = FleetSearchQuery.score(title: t.title, other: [], terms: terms) ?? 0
      threadRows[t.key] = FleetSearchResult(
        destination: .thread(key: t.key),
        title: t.title,
        context: context(project: t.project, host: t.host, source: source),
        snippet: nil,
        activity: FleetSearchActivity.classify(state: t.state, live: false, inScan: t.inScan),
        lastActivityAt: t.lastActivityAt,
        relevanceTier: relevanceTier(titleScore: titleOnlyScore, termCount: terms.count),
        score: score + (t.inScan ? 0.3 : 0)
      )
      order.append(t.key)
    }
    for (rank, hit) in hits.enumerated() {
      // The hub ranks content matches; its order is kept as a bonus (1-3)
      // that fades down the list. A title match (2.5+ a word) still beats a
      // match on content alone.
      let hubScore = 1.0 + 2.0 * Double(max(0, hits.count - rank)) / Double(max(1, hits.count))
      let known = local[hit.key]
      let source = sourceLabel(kind: hit.kind, key: hit.key)
      let title = (hit.title?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
        ?? known?.title ?? hit.key
      let snippet = cleanSnippet(hit.snippet, title: title)
      let hitState = hit.state?.trimmingCharacters(in: .whitespacesAndNewlines)
      let resolvedState = (hitState?.isEmpty == false ? hitState : nil) ?? known?.state
      let resolvedLastActivity = newerTimestamp(hit.lastActivityAt, known?.lastActivityAt)
      if let existing = threadRows[hit.key] {
        threadRows[hit.key] = FleetSearchResult(
          destination: existing.destination,
          title: existing.title,
          context: existing.context.isEmpty ? context(project: projectOf(hit), host: hit.host, source: source) : existing.context,
          snippet: snippet,
          activity: FleetSearchActivity.classify(state: resolvedState, live: hit.live, inScan: known?.inScan ?? false),
          lastActivityAt: newerTimestamp(existing.lastActivityAt, resolvedLastActivity),
          relevanceTier: existing.relevanceTier,
          score: existing.score + hubScore
        )
      } else {
        let titleScore = FleetSearchQuery.score(title: title, other: [], terms: terms) ?? 0
        threadRows[hit.key] = FleetSearchResult(
          destination: .thread(key: hit.key),
          title: title,
          context: context(project: known?.project ?? projectOf(hit), host: known?.host ?? hit.host, source: source),
          snippet: snippet,
          activity: FleetSearchActivity.classify(state: resolvedState, live: hit.live, inScan: known?.inScan ?? false),
          lastActivityAt: resolvedLastActivity,
          relevanceTier: relevanceTier(titleScore: titleScore, termCount: terms.count),
          score: titleScore + hubScore
        )
        order.append(hit.key)
      }
    }

    var actionRows: [FleetSearchResult] = []
    for action in actions {
      guard let score = FleetSearchQuery.score(title: action.title, other: action.keywords + [action.context], terms: terms) else { continue }
      let titleScore = FleetSearchQuery.score(title: action.title, other: [], terms: terms) ?? 0
      actionRows.append(FleetSearchResult(
        destination: .action(action),
        title: action.title,
        context: action.context,
        snippet: nil,
        activity: nil,
        lastActivityAt: nil,
        relevanceTier: relevanceTier(titleScore: titleScore, termCount: terms.count),
        score: score
      ))
    }

    let scoredThreads: [FleetSearchResult] = order.compactMap { key in
      guard let row = threadRows[key] else { return nil }
      let boost = activityAndRecencyBoost(activity: row.activity, lastActivityAt: row.lastActivityAt, now: now)
      return FleetSearchResult(
        destination: row.destination,
        title: row.title,
        context: row.context,
        snippet: row.snippet,
        activity: row.activity,
        lastActivityAt: row.lastActivityAt,
        relevanceTier: row.relevanceTier,
        score: row.score + boost
      )
    }

    let rankedProjects = stableSorted(projectRows).prefix(maxProjects)
    let rankedThreads = deduplicateNonActiveThreads(stableSorted(scoredThreads), limit: maxThreads)
    let rankedActions = stableSorted(actionRows)
    return Array(rankedProjects) + rankedThreads + rankedActions
  }

  /// No query yet: projects waiting on the owner or running, then the
  /// most recently active threads (active/waiting first, then recency), then quick actions.
  static func idleResults(projects: [FleetSearchProjectCandidate],
                          threads: [FleetSearchThreadCandidate],
                          actions: [FleetSearchQuickAction] = []) -> [FleetSearchResult] {
    var seen = Set<String>()
    let busy = projects
      .filter { seen.insert($0.name.lowercased()).inserted }
      .enumerated()
      .sorted { a, b in
        let wa = a.element.waiting, wb = b.element.waiting
        if wa != wb { return wa > wb }
        if a.element.running != b.element.running { return a.element.running > b.element.running }
        return a.offset < b.offset
      }
      .map(\.element)
      .prefix(idleProjects)
      .map { p in
        FleetSearchResult(destination: .project(p.name), title: p.name, context: projectContext(p), snippet: nil, activity: nil, lastActivityAt: nil, score: 0)
      }
    var seenKeys = Set<String>()
    let scannedThreads = threads
      .filter { $0.inScan && seenKeys.insert($0.key).inserted }
      .enumerated()
      .map { idx, t -> (offset: Int, thread: FleetSearchThreadCandidate, activity: FleetSearchActivity, date: Date?) in
        let act = FleetSearchActivity.classify(state: t.state, live: false, inScan: t.inScan)
        return (idx, t, act, t.lastActivityAt.flatMap(parseDate))
      }
    let sortedRecent = scannedThreads
      .sorted { a, b in
        let activeA = (a.activity == .needsYou || a.activity == .running) ? 1 : 0
        let activeB = (b.activity == .needsYou || b.activity == .running) ? 1 : 0
        if activeA != activeB { return activeA > activeB }
        if a.date != b.date {
          switch (a.date, b.date) {
          case let (da?, db?): return da > db
          case (.some, nil): return true
          case (nil, .some): return false
          case (nil, nil): break
          }
        }
        let la = a.thread.lastActivityAt ?? "", lb = b.thread.lastActivityAt ?? ""
        if la != lb { return la > lb }
        if a.activity != b.activity {
          if a.activity == .needsYou { return true }
          if b.activity == .needsYou { return false }
        }
        return a.offset < b.offset
      }
      .map { entry in
        let t = entry.thread
        return FleetSearchResult(
          destination: .thread(key: t.key),
          title: t.title,
          context: context(project: t.project, host: t.host, source: sourceLabel(kind: nil, key: t.key)),
          snippet: nil,
          activity: entry.activity,
          lastActivityAt: t.lastActivityAt,
          score: 0
        )
      }
    let recent = deduplicateNonActiveThreads(sortedRecent, limit: idleThreads)
    let actionRows = actions.map { action in
      FleetSearchResult(
        destination: .action(action),
        title: action.title,
        context: action.context,
        snippet: nil,
        activity: nil,
        lastActivityAt: nil,
        score: 0
      )
    }
    return Array(busy) + Array(recent) + actionRows
  }

  /// Compact relative time for a search row: "now", "2m", "1h", "3d".
  static func compactRelativeTime(_ iso: String?, now: Date = Date()) -> String? {
    guard let date = iso.flatMap(parseDate) else { return nil }
    let seconds = max(0, Int(now.timeIntervalSince(date)))
    if seconds < 60 { return "now" }
    if seconds < 3_600 { return "\(seconds / 60)m" }
    if seconds < 86_400 { return "\(seconds / 3_600)h" }
    return "\(seconds / 86_400)d"
  }

  static func parseDate(_ value: String) -> Date? {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = fractional.date(from: trimmed) { return date }
    return ISO8601DateFormatter().date(from: trimmed)
  }

  private static func newerTimestamp(_ a: String?, _ b: String?) -> String? {
    let cleanA = a?.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanB = b?.trimmingCharacters(in: .whitespacesAndNewlines)
    let nonEmptyA = (cleanA?.isEmpty == false) ? cleanA : nil
    let nonEmptyB = (cleanB?.isEmpty == false) ? cleanB : nil
    guard let sa = nonEmptyA else { return nonEmptyB }
    guard let sb = nonEmptyB else { return sa }
    switch (parseDate(sa), parseDate(sb)) {
    case let (da?, db?): return da >= db ? sa : sb
    case (.some, nil): return sa
    case (nil, .some): return sb
    case (nil, nil): return sa >= sb ? sa : sb
    }
  }

  private static func relevanceTier(titleScore: Double, termCount: Int) -> Int {
    let n = Double(max(1, termCount))
    if titleScore >= 6.0 * n + 5.0 { return 5 } // Exact title match
    if titleScore >= 6.0 * n { return 4 }       // Title prefix match
    if titleScore >= 4.0 * n { return 3 }       // Title word-start match
    if titleScore >= 2.5 * n { return 2 }       // Title substring match
    return 1                                    // Metadata or content-only match
  }

  private static func projectContext(_ p: FleetSearchProjectCandidate) -> String {
    var parts: [String] = []
    if p.waiting > 0 { parts.append("\(p.waiting) waiting on you") }
    if p.running > 0 { parts.append("\(p.running) running") }
    if p.total > 0 { parts.append("\(p.total) session\(p.total == 1 ? "" : "s")") }
    return parts.isEmpty ? "Project" : parts.joined(separator: " · ")
  }

  /// One line, without repeating the title.
  static func cleanSnippet(_ raw: String?, title: String) -> String? {
    guard let raw else { return nil }
    let line = raw.split(whereSeparator: { $0.isNewline }).map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty } ?? ""
    let collapsed = line.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    guard !collapsed.isEmpty, collapsed.caseInsensitiveCompare(title) != .orderedSame else { return nil }
    return collapsed.count > 160 ? String(collapsed.prefix(159)) + "\u{2026}" : collapsed
  }

  private static func lastPathComponent(_ path: String) -> String {
    path.split(separator: "/").last.map(String.init) ?? path
  }

  /// Active-first & recency scoring adjustment for thread results so live/recent
  /// chats surface above stale sleeping and archived threads.
  private static func activityAndRecencyBoost(
    activity: FleetSearchActivity?,
    lastActivityAt: String?,
    now: Date
  ) -> Double {
    var adjustment = 0.0
    let parsedDate = lastActivityAt.flatMap(parseDate)
    let ageSeconds: TimeInterval? = parsedDate.map { max(0, now.timeIntervalSince($0)) }

    if let activity {
      switch activity {
      case .running, .needsYou:
        adjustment += 5.0
      case .idle:
        break
      case .sleeping:
        if let ageSeconds, ageSeconds > 14 * 86_400 {
          adjustment -= 1.5
        }
      case .archived:
        adjustment -= 5.0
      }
    }

    if let ageSeconds {
      if ageSeconds < 86_400 {
        adjustment += 4.0
      } else if ageSeconds < 3 * 86_400 {
        adjustment += 2.0
      } else if ageSeconds < 7 * 86_400 {
        adjustment += 0.8
      }
    }

    return adjustment
  }

  /// Collapses identical `(normalizedTitle, context)` rows among non-active
  /// (`idle`/`sleeping`/`archived`) threads, preserving the highest-scoring / newest one.
  private static func deduplicateNonActiveThreads(
    _ rows: [FleetSearchResult],
    limit: Int
  ) -> [FleetSearchResult] {
    var seenNonActive = Set<String>()
    var out: [FleetSearchResult] = []
    out.reserveCapacity(min(rows.count, limit))
    for row in rows {
      let isActive = row.activity == .running || row.activity == .needsYou
      if !isActive {
        let sig = "\(FleetSearchQuery.normalize(row.title))|\(FleetSearchQuery.normalize(row.context))"
        guard seenNonActive.insert(sig).inserted else { continue }
      }
      out.append(row)
      if out.count >= limit { break }
    }
    return out
  }

  /// Score descending (incorporating active-first & recency boosts), then recency
  /// (`lastActivityAt` descending), then relevance tier, then incoming order.
  private static func stableSorted(_ rows: [FleetSearchResult]) -> [FleetSearchResult] {
    let keyed = rows.enumerated().map { idx, row in
      (offset: idx, row: row, date: row.lastActivityAt.flatMap(parseDate))
    }
    return keyed.sorted { a, b in
      if a.row.score != b.row.score {
        return a.row.score > b.row.score
      }
      if a.date != b.date {
        switch (a.date, b.date) {
        case let (da?, db?): return da > db
        case (.some, nil): return true
        case (nil, .some): return false
        case (nil, nil): break
        }
      }
      if a.row.relevanceTier != b.row.relevanceTier {
        return a.row.relevanceTier > b.row.relevanceTier
      }
      return a.offset < b.offset
    }.map(\.row)
  }
}

/// The palette's keyboard: Command-K, the arrows, Return and Escape. The
/// view feeds keys in and performs the returned action.
struct FleetSearchPaletteState: Equatable {
  enum Key: Equatable {
    /// Command-K; `fieldFocused` is whether the search field has focus.
    case commandK(fieldFocused: Bool)
    case up, down, enter, escape
  }

  enum Action: Equatable {
    /// Nothing for the view to do (a move, or a key while closed).
    case nothing
    case open
    case focusField
    case close
    /// Open this result (its `FleetSearchResult.id`) and close the palette.
    case activate(String)
  }

  private(set) var isOpen = false
  private(set) var ids: [String] = []
  private(set) var selectedID: String? = nil
  /// The owner moved the selection since the query last changed.
  private(set) var moved = false

  var selectedIndex: Int? { selectedID.flatMap { ids.firstIndex(of: $0) } }

  /// New results. Until the owner moves the selection it follows the top
  /// row (the best match, as late content hits re-rank); after that it
  /// stays on its row while that row is listed. `resetSelection` (the query
  /// changed) starts again at the top.
  mutating func setResults(_ ids: [String], resetSelection: Bool = false) {
    self.ids = ids
    if resetSelection { moved = false }
    if !moved || selectedID.map({ !ids.contains($0) }) ?? true {
      selectedID = ids.first
      moved = false
    }
  }

  /// The pointer moved onto a row.
  mutating func select(_ id: String) {
    guard ids.contains(id), id != selectedID else { return }
    selectedID = id
    moved = true
  }

  mutating func handle(_ key: Key) -> Action {
    switch key {
    case let .commandK(fieldFocused):
      if !isOpen {
        isOpen = true
        selectedID = ids.first
        moved = false
        return .open
      }
      if fieldFocused {
        isOpen = false
        return .close
      }
      return .focusField
    case .up, .down:
      guard isOpen, !ids.isEmpty else { return .nothing }
      let delta = key == .up ? -1 : 1
      let current = selectedIndex ?? (delta > 0 ? -1 : ids.count)
      selectedID = ids[min(max(0, current + delta), ids.count - 1)]
      moved = true
      return .nothing
    case .enter:
      guard isOpen, let id = selectedID ?? ids.first, ids.contains(id) else { return .nothing }
      isOpen = false
      return .activate(id)
    case .escape:
      guard isOpen else { return .nothing }
      isOpen = false
      return .close
    }
  }

  /// Closed by a click outside or a chosen row.
  mutating func dismiss() {
    isOpen = false
  }
}
