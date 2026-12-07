import Foundation
import SupervisorChannelsKit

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
