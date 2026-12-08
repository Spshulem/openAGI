import Foundation
import SupervisorChannelsKit

/// Canonical coding-agent harness metadata shared across Onboarding, 1-Click Import,
/// and Coding Workspace views.
struct CodingHarnessSource: Identifiable, Equatable, Hashable, Sendable {
  let id: String
  let label: String
  let icon: String
  let subtitle: String
}

/// Discovery state for a single local harness (from `GET /coding/api/discover`
/// or graceful local filesystem fallback when talking to an older hub).
struct CodingDiscoveredHarness: Identifiable, Equatable, Sendable {
  let id: String
  let name: String
  let detected: Bool
  let sessionCount: Int?
  let workspaceCount: Int?
  let path: String?
  let note: String?
}

/// Remote OpenAGI/Paseo daemon surfaced during onboarding discovery.
struct CodingDiscoveredRemoteDaemon: Identifiable, Equatable, Sendable {
  let id: String
  let name: String
  let url: String?
  let status: String?
  let platform: String?

  var isOnline: Bool {
    let s = (status ?? "").lowercased()
    return s == "online" || s == "connected" || s == "ok" || s.isEmpty
  }
}

enum CodingHarnessCatalog {
  static let allSources: [CodingHarnessSource] = [
    CodingHarnessSource(id: "paseo", label: "Paseo", icon: "terminal", subtitle: "Local & remote agent daemon"),
    CodingHarnessSource(id: "codex", label: "Codex", icon: "cpu", subtitle: "OpenAI Codex CLI & desktop"),
    CodingHarnessSource(id: "claude", label: "Claude Code", icon: "sparkles", subtitle: "Anthropic Claude Code sessions"),
    CodingHarnessSource(id: "conductor", label: "Conductor", icon: "bolt.fill", subtitle: "Conductor workspaces & runs"),
    CodingHarnessSource(id: "antigravity", label: "Antigravity", icon: "atom", subtitle: "Antigravity agent transcripts"),
    CodingHarnessSource(id: "opencode", label: "OpenCode", icon: "chevron.left.forwardslash.chevron.right", subtitle: "OpenCode local sessions")
  ]

  static var allSourceIDs: [String] {
    allSources.map(\.id)
  }

  static func source(for id: String) -> CodingHarnessSource? {
    let normalized = canonicalId(id)
    return allSources.first { $0.id == normalized }
  }

  static func canonicalId(_ raw: String) -> String {
    switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "claude-code", "claude_code", "claudecode": return "claude"
    case "codex-cli", "codex_cli": return "codex"
    case "open-code", "open_code": return "opencode"
    case "anti-gravity", "agy": return "antigravity"
    default: return raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }
  }

  /// Graceful local fallback when the hub doesn't expose `GET /coding/api/discover` yet.
  static func detectLocal(
    fileManager: FileManager = .default,
    homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser
  ) -> [String: CodingDiscoveredHarness] {
    let pathsBySource: [String: [String]] = [
      "paseo": [
        homeDirectory.appendingPathComponent(".paseo").path,
        "/opt/homebrew/bin/paseo",
        "/usr/local/bin/paseo",
        homeDirectory.appendingPathComponent(".local/bin/paseo").path
      ],
      "codex": [
        homeDirectory.appendingPathComponent(".codex").path,
        homeDirectory.appendingPathComponent("Library/Application Support/Codex").path
      ],
      "claude": [
        homeDirectory.appendingPathComponent(".claude").path,
        homeDirectory.appendingPathComponent(".claude.json").path
      ],
      "conductor": [
        homeDirectory.appendingPathComponent("Library/Application Support/Conductor").path,
        homeDirectory.appendingPathComponent("conductor").path,
        homeDirectory.appendingPathComponent(".conductor").path
      ],
      "antigravity": [
        homeDirectory.appendingPathComponent(".gemini/antigravity").path,
        homeDirectory.appendingPathComponent(".gemini/antigravity-cli").path,
        homeDirectory.appendingPathComponent("Library/Application Support/Antigravity").path
      ],
      "opencode": [
        homeDirectory.appendingPathComponent(".local/share/opencode").path,
        homeDirectory.appendingPathComponent(".opencode").path,
        homeDirectory.appendingPathComponent(".config/opencode").path
      ]
    ]

    var out: [String: CodingDiscoveredHarness] = [:]
    for src in allSources {
      let candidates = pathsBySource[src.id] ?? []
      let hit = candidates.first { fileManager.fileExists(atPath: $0) }
      out[src.id] = CodingDiscoveredHarness(
        id: src.id,
        name: src.label,
        detected: hit != nil,
        sessionCount: nil,
        workspaceCount: nil,
        path: hit,
        note: hit != nil ? "Detected locally" : nil
      )
    }
    return out
  }

  /// Lenient parser for `GET /coding/api/discover` accepting array or dictionary shapes.
  static func parseDiscoverResponse(_ data: Data) -> (harnesses: [String: CodingDiscoveredHarness], remoteDaemons: [CodingDiscoveredRemoteDaemon]) {
    guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      return ([:], [])
    }

    var harnesses: [String: CodingDiscoveredHarness] = [:]
    func ingestHarnessDict(_ dict: [String: Any], fallbackId: String? = nil) {
      let rawId = (dict["id"] as? String)
        ?? (dict["source"] as? String)
        ?? (dict["kind"] as? String)
        ?? (dict["harness"] as? String)
        ?? fallbackId
        ?? ""
      let id = canonicalId(rawId)
      guard !id.isEmpty else { return }
      let detected = (dict["detected"] as? Bool)
        ?? (dict["installed"] as? Bool)
        ?? (dict["available"] as? Bool)
        ?? (dict["found"] as? Bool)
        ?? (dict["exists"] as? Bool)
        ?? (((dict["sessionCount"] as? Int) ?? (dict["sessions"] as? Int) ?? 0) > 0)
      let sessionCount = (dict["sessionCount"] as? Int)
        ?? (dict["sessions"] as? Int)
        ?? (dict["chatCount"] as? Int)
        ?? (dict["chats"] as? Int)
      let workspaceCount = (dict["workspaceCount"] as? Int)
        ?? (dict["workspaces"] as? Int)
        ?? (dict["projectCount"] as? Int)
      let name = (dict["name"] as? String)
        ?? (dict["label"] as? String)
        ?? source(for: id)?.label
        ?? id.capitalized
      let path = (dict["path"] as? String) ?? (dict["dataDir"] as? String)
      let note = (dict["note"] as? String) ?? (dict["detail"] as? String)
      harnesses[id] = CodingDiscoveredHarness(
        id: id,
        name: name,
        detected: detected,
        sessionCount: sessionCount,
        workspaceCount: workspaceCount,
        path: path,
        note: note
      )
    }

    for key in ["harnesses", "sources", "discovered", "providers"] {
      if let arr = root[key] as? [[String: Any]] {
        for item in arr { ingestHarnessDict(item) }
      } else if let map = root[key] as? [String: Any] {
        for (k, v) in map {
          if let dict = v as? [String: Any] {
            ingestHarnessDict(dict, fallbackId: k)
          } else if let flag = v as? Bool {
            let id = canonicalId(k)
            harnesses[id] = CodingDiscoveredHarness(
              id: id,
              name: source(for: id)?.label ?? id.capitalized,
              detected: flag,
              sessionCount: nil,
              workspaceCount: nil,
              path: nil,
              note: nil
            )
          }
        }
      }
    }

    var remotes: [CodingDiscoveredRemoteDaemon] = []
    for key in ["remoteDaemons", "daemons", "remotes", "nodes"] {
      if let arr = root[key] as? [[String: Any]] {
        for (idx, item) in arr.enumerated() {
          let isSelf = (item["self"] as? Bool) ?? false
          if isSelf { continue }
          let id = (item["id"] as? String) ?? (item["nodeId"] as? String) ?? (item["serverId"] as? String) ?? "remote-\(idx)"
          let name = (item["name"] as? String) ?? (item["label"] as? String) ?? (item["host"] as? String) ?? id
          let url = (item["url"] as? String) ?? (item["endpoint"] as? String)
          let status = (item["status"] as? String) ?? ((item["online"] as? Bool) == true ? "online" : nil)
          let platform = item["platform"] as? String
          remotes.append(CodingDiscoveredRemoteDaemon(id: id, name: name, url: url, status: status, platform: platform))
        }
      }
    }

    return (harnesses, remotes)
  }
}

@MainActor
final class CodingWorkspaceClient: ObservableObject {
  static let shared = CodingWorkspaceClient()

  @Published var projects: [CodingProject] = []
  @Published var chats: [CodingChat] = []
  @Published var fetchedChatsById: [String: CodingChat] = [:]
  @Published var eventsByChat: [String: [CodingEvent]] = [:]
  @Published var hasMoreEventsByChat: [String: Bool] = [:]
  @Published var searchHits: [CodingSearchHit] = []
  @Published var importPreview: CodingImportPreview? = nil
  @Published var lastImportJob: CodingImportJob? = nil
  @Published var discoveredHarnesses: [String: CodingDiscoveredHarness] = [:]
  @Published var discoveredRemoteDaemons: [CodingDiscoveredRemoteDaemon] = []
  @Published var isDiscovering = false
  @Published var requestedChatId: String? = nil
  @Published var isLoading = false
  @Published var isImporting = false
  @Published var sendingReplyChatIds: Set<String> = []
  @Published var errorMessage: String? = nil

  private let session: URLSession
  private let baseURLOverride: URL?
  private let tokenOverride: String?
  private var activeProjectFilterId: String? = nil
  private var activeIncludeArchived: Bool = false
  private var projectsRequestGeneration: Int = 0
  private var chatsRequestGeneration: Int = 0
  private var searchRequestGeneration: Int = 0
  private var eventsRequestGenerationByChat: [String: Int] = [:]

  private var baseURL: URL { baseURLOverride ?? AppState.shared.baseURL }

  private init() {
    self.session = .shared
    self.baseURLOverride = nil
    self.tokenOverride = nil
  }

  init(testSession: URLSession, baseURL: URL, token: String) {
    self.session = testSession
    self.baseURLOverride = baseURL
    self.tokenOverride = token
  }

  private func authed(_ req: inout URLRequest) {
    if let token = tokenOverride ?? AppState.shared.authToken(), !token.isEmpty {
      req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    req.setValue("openagi-mac", forHTTPHeaderField: "X-OpenAGI-Client")
  }

  private func request<T: Decodable>(
    _ type: T.Type,
    path: String,
    method: String = "GET",
    body: [String: Any]? = nil,
    timeout: TimeInterval = 30
  ) async throws -> T {
    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: path))
    req.httpMethod = method
    req.timeoutInterval = timeout
    if let body {
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      req.httpBody = try JSONSerialization.data(withJSONObject: body)
    }
    authed(&req)
    let (data, response) = try await session.data(for: req)
    try AppState.ensureOK(response, data)
    return try JSONDecoder().decode(T.self, from: data)
  }

  private func chatsQueryPath(projectId: String?, includeArchived: Bool) -> String {
    var comps = URLComponents()
    comps.queryItems = [
      URLQueryItem(name: "includeArchived", value: includeArchived ? "1" : "0"),
      URLQueryItem(name: "limit", value: "300")
    ]
    if let projectId, !projectId.isEmpty {
      comps.queryItems?.append(URLQueryItem(name: "projectId", value: projectId))
    }
    let query = (comps.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B")
    return "/coding/api/chats?\(query)"
  }

  private func applyChatsResponse(_ incoming: [CodingChat]) async {
    let previousLastSeq = Dictionary(uniqueKeysWithValues: chats.map { ($0.chatId, $0.lastSeq) })
    chats = incoming
    for chat in incoming {
      fetchedChatsById[chat.chatId] = chat
    }
    // Reload any cached transcript whose lastSeq advanced (e.g. after repeat import).
    let staleChatIds = incoming
      .filter { eventsByChat[$0.chatId] != nil && (previousLastSeq[$0.chatId] ?? -1) != $0.lastSeq }
      .map(\.chatId)
    for cid in staleChatIds {
      await loadEvents(chatId: cid)
    }
  }

  func refresh(projectId: String? = nil, includeArchived: Bool = false) async {
    activeProjectFilterId = projectId
    activeIncludeArchived = includeArchived
    projectsRequestGeneration += 1
    let projGeneration = projectsRequestGeneration
    chatsRequestGeneration += 1
    let generation = chatsRequestGeneration
    isLoading = true
    errorMessage = nil
    defer {
      if generation == chatsRequestGeneration { isLoading = false }
    }
    do {
      async let projRes = request(CodingProjectsResponse.self, path: "/coding/api/projects?includeArchived=1")
      async let chatsRes = request(CodingChatsResponse.self, path: chatsQueryPath(projectId: projectId, includeArchived: includeArchived))
      let (p, c) = try await (projRes, chatsRes)
      if projGeneration == projectsRequestGeneration {
        projects = p.projects
      }
      if generation == chatsRequestGeneration {
        await applyChatsResponse(c.chats)
      }
    } catch {
      if generation == chatsRequestGeneration {
        errorMessage = error.localizedDescription
      }
    }
  }

  func refreshCurrentScope(includeArchived: Bool? = nil) async {
    await refresh(projectId: activeProjectFilterId, includeArchived: includeArchived ?? activeIncludeArchived)
  }

  func loadChats(projectId: String?, includeArchived: Bool = false) async {
    activeProjectFilterId = projectId
    activeIncludeArchived = includeArchived
    chatsRequestGeneration += 1
    let generation = chatsRequestGeneration
    isLoading = true
    errorMessage = nil
    defer {
      if generation == chatsRequestGeneration { isLoading = false }
    }
    do {
      let c = try await request(CodingChatsResponse.self, path: chatsQueryPath(projectId: projectId, includeArchived: includeArchived))
      guard generation == chatsRequestGeneration else { return }
      await applyChatsResponse(c.chats)
    } catch {
      if generation == chatsRequestGeneration {
        errorMessage = error.localizedDescription
      }
    }
  }

  func chat(for chatId: String) -> CodingChat? {
    chats.first(where: { $0.chatId == chatId }) ?? fetchedChatsById[chatId]
  }

  func fetchChat(chatId: String) async -> CodingChat? {
    if let existing = chat(for: chatId) {
      return existing
    }
    do {
      let res = try await request(CodingChatDetailResponse.self, path: "/coding/api/chats/\(chatId)")
      fetchedChatsById[chatId] = res.chat
      return res.chat
    } catch {
      errorMessage = error.localizedDescription
      return nil
    }
  }

  private func nextEventsGeneration(for chatId: String) -> Int {
    let next = (eventsRequestGenerationByChat[chatId] ?? 0) + 1
    eventsRequestGenerationByChat[chatId] = next
    return next
  }

  func loadEvents(chatId: String, beforeSeq: Int? = nil) async {
    let generation = nextEventsGeneration(for: chatId)
    await loadEvents(chatId: chatId, beforeSeq: beforeSeq, generation: generation)
  }

  private func loadEvents(chatId: String, beforeSeq: Int?, generation: Int) async {
    do {
      let query = beforeSeq.map { "?beforeSeq=\($0)&limit=100" } ?? "?limit=100"
      let res = try await request(CodingEventsResponse.self, path: "/coding/api/chats/\(chatId)/events\(query)")
      guard generation == eventsRequestGenerationByChat[chatId] else { return }
      if beforeSeq != nil, let existing = eventsByChat[chatId] {
        let seen = Set(existing.map(\.eventId))
        let older = res.events.filter { !seen.contains($0.eventId) }
        eventsByChat[chatId] = older + existing
        hasMoreEventsByChat[chatId] = res.hasMore
      } else if let existing = eventsByChat[chatId], !existing.isEmpty {
        // Only merge with cached history when the incoming tail overlaps or is contiguous
        // with the cached range; when >1 page of new events creates a sequence gap, reset to
        // the latest contiguous page and its pagination flag so no inaccessible hole forms.
        let existingMaxSeq = existing.last?.seq ?? Int.min
        let incomingMinSeq = res.events.first?.seq ?? Int.max
        let isContiguous = !res.events.isEmpty && incomingMinSeq <= existingMaxSeq + 1
        if isContiguous {
          let incomingIds = Set(res.events.map(\.eventId))
          let retainedOlder = existing.filter { !incomingIds.contains($0.eventId) }
          eventsByChat[chatId] = (retainedOlder + res.events).sorted { $0.seq < $1.seq }
          if retainedOlder.isEmpty {
            hasMoreEventsByChat[chatId] = res.hasMore
          }
        } else {
          eventsByChat[chatId] = res.events
          hasMoreEventsByChat[chatId] = res.hasMore
        }
      } else {
        eventsByChat[chatId] = res.events
        hasMoreEventsByChat[chatId] = res.hasMore
      }
    } catch {
      if generation == eventsRequestGenerationByChat[chatId] {
        errorMessage = error.localizedDescription
      }
    }
  }

  @discardableResult
  func loadEventsContaining(chatId: String, targetEventId: String, maxPages: Int = 25) async -> Bool {
    let generation = nextEventsGeneration(for: chatId)
    if (eventsByChat[chatId] ?? []).contains(where: { $0.eventId == targetEventId }) {
      return true
    }
    await loadEvents(chatId: chatId, beforeSeq: nil, generation: generation)
    guard generation == eventsRequestGenerationByChat[chatId] else { return false }
    if (eventsByChat[chatId] ?? []).contains(where: { $0.eventId == targetEventId }) {
      return true
    }
    var pagesLoaded = 1
    while pagesLoaded < maxPages,
          hasMoreEventsByChat[chatId] == true,
          let firstSeq = eventsByChat[chatId]?.first?.seq
    {
      let beforeCount = eventsByChat[chatId]?.count ?? 0
      await loadEvents(chatId: chatId, beforeSeq: firstSeq, generation: generation)
      guard generation == eventsRequestGenerationByChat[chatId] else { return false }
      pagesLoaded += 1
      if (eventsByChat[chatId] ?? []).contains(where: { $0.eventId == targetEventId }) {
        return true
      }
      let afterCount = eventsByChat[chatId]?.count ?? 0
      if afterCount <= beforeCount { break }
    }
    guard generation == eventsRequestGenerationByChat[chatId] else { return false }
    return (eventsByChat[chatId] ?? []).contains(where: { $0.eventId == targetEventId })
  }

  func search(query: String, projectId: String? = nil, includeArchived: Bool = true) async {
    searchRequestGeneration += 1
    let generation = searchRequestGeneration
    searchHits = []
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      return
    }
    do {
      var comps = URLComponents()
      comps.queryItems = [
        URLQueryItem(name: "query", value: trimmed),
        URLQueryItem(name: "includeArchived", value: includeArchived ? "1" : "0"),
        URLQueryItem(name: "limit", value: "40")
      ]
      if let projectId {
        comps.queryItems?.append(URLQueryItem(name: "projectId", value: projectId))
      }
      let q = (comps.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B")
      let res = try await request(CodingSearchResponse.self, path: "/coding/api/search?\(q)")
      guard generation == searchRequestGeneration else { return }
      searchHits = res.hits
    } catch {
      if generation == searchRequestGeneration {
        searchHits = []
        errorMessage = error.localizedDescription
      }
    }
  }

  /// Non-mutating search over `/coding/api/search` for Command-K Deep Search
  /// so palette queries never clobber the Coding Workspace sidebar's search results.
  func searchRaw(query: String, projectId: String? = nil, includeArchived: Bool = true, limit: Int = 25) async -> [CodingSearchHit] {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return [] }
    do {
      var comps = URLComponents()
      comps.queryItems = [
        URLQueryItem(name: "query", value: trimmed),
        URLQueryItem(name: "includeArchived", value: includeArchived ? "1" : "0"),
        URLQueryItem(name: "limit", value: String(max(1, min(50, limit))))
      ]
      if let projectId {
        comps.queryItems?.append(URLQueryItem(name: "projectId", value: projectId))
      }
      let q = (comps.percentEncodedQuery ?? "").replacingOccurrences(of: "+", with: "%2B")
      let res = try await request(CodingSearchResponse.self, path: "/coding/api/search?\(q)", timeout: 20)
      return res.hits
    } catch {
      return []
    }
  }

  /// Queries `GET /coding/api/discover` and falls back gracefully to local
  /// filesystem detection when the hub is older or unavailable.
  func discoverHarnesses() async {
    isDiscovering = true
    defer { isDiscovering = false }
    let localFallback = CodingHarnessCatalog.detectLocal()
    var req = URLRequest(url: AppState.buildURL(base: baseURL, path: "/coding/api/discover"))
    req.httpMethod = "GET"
    req.timeoutInterval = 12
    authed(&req)
    do {
      let (data, response) = try await session.data(for: req)
      let code = (response as? HTTPURLResponse)?.statusCode ?? 0
      if (200..<300).contains(code) {
        let parsed = CodingHarnessCatalog.parseDiscoverResponse(data)
        var merged = localFallback
        for (id, item) in parsed.harnesses {
          if let local = merged[id] {
            merged[id] = CodingDiscoveredHarness(
              id: id,
              name: item.name,
              detected: item.detected || local.detected,
              sessionCount: item.sessionCount ?? local.sessionCount,
              workspaceCount: item.workspaceCount ?? local.workspaceCount,
              path: item.path ?? local.path,
              note: item.note ?? local.note
            )
          } else {
            merged[id] = item
          }
        }
        discoveredHarnesses = merged
        discoveredRemoteDaemons = parsed.remoteDaemons
        return
      }
    } catch {
      // Older hub or offline: gracefully keep local discovery.
    }
    discoveredHarnesses = localFallback
  }

  func verifyResumable(chatId: String) async {
    do {
      let res = try await request(
        CodingVerifyResumableResponse.self,
        path: "/coding/api/chats/\(chatId)/verify-resumable",
        method: "POST",
        body: [:]
      )
      if let idx = chats.firstIndex(where: { $0.chatId == chatId }) {
        chats[idx] = res.chat
      }
      fetchedChatsById[chatId] = res.chat
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  func sendReply(
    chatId: String,
    text: String,
    requestId: String = "req_\(UUID().uuidString.lowercased())"
  ) async -> (ok: Bool, message: String) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return (false, "Reply cannot be empty.") }
    guard !sendingReplyChatIds.contains(chatId) else { return (false, "Reply already sending.") }
    sendingReplyChatIds.insert(chatId)
    defer { sendingReplyChatIds.remove(chatId) }
    do {
      let res = try await request(
        CodingReplyResponse.self,
        path: "/coding/api/chats/\(chatId)/reply",
        method: "POST",
        body: [
          "text": trimmed,
          "requestId": requestId,
          "senderDevice": "mac"
        ],
        timeout: 45
      )
      await loadEvents(chatId: chatId)
      return (true, res.statusSummary)
    } catch {
      return (false, error.localizedDescription)
    }
  }

  func previewImport(sources: [String], includeArchived: Bool, hostNodeId: String? = nil) async {
    isImporting = true
    errorMessage = nil
    defer { isImporting = false }
    do {
      var body: [String: Any] = [
        "sources": sources,
        "selection": ["includeArchived": includeArchived]
      ]
      if let hostNodeId, !hostNodeId.isEmpty { body["hostNodeId"] = hostNodeId }
      let res = try await request(CodingImportPreviewResponse.self, path: "/coding/api/import/preview", method: "POST", body: body, timeout: 60)
      importPreview = res.preview
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  @discardableResult
  func runImport(sources: [String], includeArchived: Bool, hostNodeId: String? = nil) async -> Bool {
    isImporting = true
    errorMessage = nil
    defer { isImporting = false }
    do {
      var body: [String: Any] = [
        "sources": sources,
        "selection": ["includeArchived": includeArchived]
      ]
      if let hostNodeId, !hostNodeId.isEmpty { body["hostNodeId"] = hostNodeId }
      let res = try await request(CodingImportRunResponse.self, path: "/coding/api/import/run", method: "POST", body: body, timeout: 180)
      lastImportJob = res.job
      importPreview = nil
      await refreshCurrentScope()
      return true
    } catch {
      errorMessage = error.localizedDescription
      return false
    }
  }
}
