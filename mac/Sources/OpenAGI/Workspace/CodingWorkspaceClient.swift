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

  static let extraKnownSources: [String: CodingHarnessSource] = [
    "cursor": CodingHarnessSource(id: "cursor", label: "Cursor", icon: "cursorarrow.rays", subtitle: "Cursor IDE agent sessions")
  ]

  static var allSourceIDs: [String] {
    allSources.map(\.id)
  }

  static func source(for id: String) -> CodingHarnessSource? {
    let normalized = canonicalId(id)
    return allSources.first { $0.id == normalized } ?? extraKnownSources[normalized]
  }

  /// Sources to display in the Migration & Cutover Wizard: always includes the
  /// 6 canonical harnesses plus any additional discovered harnesses (e.g. Cursor).
  static func displaySources(discovered: [String: CodingDiscoveredHarness]) -> [CodingHarnessSource] {
    var list = allSources
    let baseIds = Set(allSources.map(\.id))
    let extraIds = discovered.keys
      .map(canonicalId)
      .filter { !baseIds.contains($0) && !$0.isEmpty }
      .sorted()
    var added = Set<String>()
    for id in extraIds where added.insert(id).inserted {
      if let known = extraKnownSources[id] {
        list.append(known)
      } else {
        let label = discovered[id]?.name ?? id.capitalized
        list.append(CodingHarnessSource(id: id, label: label, icon: "terminal", subtitle: "Local agent sessions"))
      }
    }
    return list
  }

  static func canonicalId(_ raw: String) -> String {
    switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "claude-code", "claude_code", "claudecode": return "claude"
    case "codex-cli", "codex_cli": return "codex"
    case "open-code", "open_code": return "opencode"
    case "anti-gravity", "agy": return "antigravity"
    case "cursor-ide", "cursor_ide": return "cursor"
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

// MARK: - Paseo Cutover & Migration Audit Models (Lenient Decodable)

struct PaseoScheduleTransferSummary: Decodable, Equatable, Sendable {
  let found: Int
  let imported: Int
  let skipped: Int

  enum CodingKeys: String, CodingKey { case found, imported, skipped }

  init(found: Int = 0, imported: Int = 0, skipped: Int = 0) {
    self.found = found
    self.imported = imported
    self.skipped = skipped
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    found = (try? c.decodeIfPresent(Int.self, forKey: .found)) ?? 0
    imported = (try? c.decodeIfPresent(Int.self, forKey: .imported)) ?? 0
    skipped = (try? c.decodeIfPresent(Int.self, forKey: .skipped)) ?? 0
  }
}

struct PaseoTakeoverResponse: Decodable, Equatable, Sendable {
  let ok: Bool
  let hostNodeId: String?
  let directRunnerEnabled: Bool?
  let promoted: Int
  let alreadyDirect: Int
  let skipped: Int
  let skippedReasons: [String: Int]?
  let queuesMigrated: Int?
  let schedules: PaseoScheduleTransferSummary?
  let suppressedPaseoRefs: Int?
  let promotedChatIds: [String]?

  enum CodingKeys: String, CodingKey {
    case ok, hostNodeId, directRunnerEnabled, promoted, alreadyDirect, skipped
    case skippedReasons, queuesMigrated, schedules, suppressedPaseoRefs, promotedChatIds
  }

  init(
    ok: Bool = false,
    hostNodeId: String? = nil,
    directRunnerEnabled: Bool? = nil,
    promoted: Int = 0,
    alreadyDirect: Int = 0,
    skipped: Int = 0,
    skippedReasons: [String: Int]? = nil,
    queuesMigrated: Int? = nil,
    schedules: PaseoScheduleTransferSummary? = nil,
    suppressedPaseoRefs: Int? = nil,
    promotedChatIds: [String]? = nil
  ) {
    self.ok = ok
    self.hostNodeId = hostNodeId
    self.directRunnerEnabled = directRunnerEnabled
    self.promoted = promoted
    self.alreadyDirect = alreadyDirect
    self.skipped = skipped
    self.skippedReasons = skippedReasons
    self.queuesMigrated = queuesMigrated
    self.schedules = schedules
    self.suppressedPaseoRefs = suppressedPaseoRefs
    self.promotedChatIds = promotedChatIds
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? false
    hostNodeId = try? c.decodeIfPresent(String.self, forKey: .hostNodeId)
    directRunnerEnabled = try? c.decodeIfPresent(Bool.self, forKey: .directRunnerEnabled)
    promoted = (try? c.decodeIfPresent(Int.self, forKey: .promoted)) ?? 0
    alreadyDirect = (try? c.decodeIfPresent(Int.self, forKey: .alreadyDirect)) ?? 0
    skipped = (try? c.decodeIfPresent(Int.self, forKey: .skipped)) ?? 0
    skippedReasons = try? c.decodeIfPresent([String: Int].self, forKey: .skippedReasons)
    queuesMigrated = try? c.decodeIfPresent(Int.self, forKey: .queuesMigrated)
    schedules = try? c.decodeIfPresent(PaseoScheduleTransferSummary.self, forKey: .schedules)
    suppressedPaseoRefs = try? c.decodeIfPresent(Int.self, forKey: .suppressedPaseoRefs)
    promotedChatIds = try? c.decodeIfPresent([String].self, forKey: .promotedChatIds)
  }
}

struct CodingChatTakeoverResponse: Decodable, Equatable, Sendable {
  let ok: Bool
  let chat: CodingChat?
  let nativeSessionId: String?
  let resumeCommand: String?

  enum CodingKeys: String, CodingKey { case ok, chat, nativeSessionId, resumeCommand }

  init(ok: Bool = false, chat: CodingChat? = nil, nativeSessionId: String? = nil, resumeCommand: String? = nil) {
    self.ok = ok
    self.chat = chat
    self.nativeSessionId = nativeSessionId
    self.resumeCommand = resumeCommand
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? false
    chat = try? c.decodeIfPresent(CodingChat.self, forKey: .chat)
    nativeSessionId = try? c.decodeIfPresent(String.self, forKey: .nativeSessionId)
    resumeCommand = try? c.decodeIfPresent(String.self, forKey: .resumeCommand)
  }
}

struct PaseoAuditSourceSummary: Decodable, Equatable, Sendable {
  let available: Bool
  let totalAgents: Int
  let activeAgents: Int
  let runningAgents: Int
  let archivedAgents: Int
  let byProvider: [String: Int]?
  let schedulesCount: Int?

  enum CodingKeys: String, CodingKey {
    case available, totalAgents, activeAgents, runningAgents, archivedAgents, byProvider, schedulesCount
  }

  init(
    available: Bool = false,
    totalAgents: Int = 0,
    activeAgents: Int = 0,
    runningAgents: Int = 0,
    archivedAgents: Int = 0,
    byProvider: [String: Int]? = nil,
    schedulesCount: Int? = nil
  ) {
    self.available = available
    self.totalAgents = totalAgents
    self.activeAgents = activeAgents
    self.runningAgents = runningAgents
    self.archivedAgents = archivedAgents
    self.byProvider = byProvider
    self.schedulesCount = schedulesCount
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    available = (try? c.decodeIfPresent(Bool.self, forKey: .available)) ?? false
    totalAgents = (try? c.decodeIfPresent(Int.self, forKey: .totalAgents)) ?? 0
    activeAgents = (try? c.decodeIfPresent(Int.self, forKey: .activeAgents)) ?? 0
    runningAgents = (try? c.decodeIfPresent(Int.self, forKey: .runningAgents)) ?? 0
    archivedAgents = (try? c.decodeIfPresent(Int.self, forKey: .archivedAgents)) ?? 0
    byProvider = try? c.decodeIfPresent([String: Int].self, forKey: .byProvider)
    schedulesCount = try? c.decodeIfPresent(Int.self, forKey: .schedulesCount)
  }
}

struct PaseoAuditOpenAGISummary: Decodable, Equatable, Sendable {
  let totalChats: Int
  let importedFromPaseo: Int
  let chatsWithMessages: Int
  let totalEvents: Int
  let directOwned: Int
  let linkedLive: Int
  let historyOnly: Int
  let byProvider: [String: Int]?
  let schedulesImported: Int?
  let directRunnerAllowedNodes: [String]?

  enum CodingKeys: String, CodingKey {
    case totalChats, importedFromPaseo, chatsWithMessages, totalEvents
    case directOwned, linkedLive, historyOnly, byProvider, schedulesImported, directRunnerAllowedNodes
  }

  init(
    totalChats: Int = 0,
    importedFromPaseo: Int = 0,
    chatsWithMessages: Int = 0,
    totalEvents: Int = 0,
    directOwned: Int = 0,
    linkedLive: Int = 0,
    historyOnly: Int = 0,
    byProvider: [String: Int]? = nil,
    schedulesImported: Int? = nil,
    directRunnerAllowedNodes: [String]? = nil
  ) {
    self.totalChats = totalChats
    self.importedFromPaseo = importedFromPaseo
    self.chatsWithMessages = chatsWithMessages
    self.totalEvents = totalEvents
    self.directOwned = directOwned
    self.linkedLive = linkedLive
    self.historyOnly = historyOnly
    self.byProvider = byProvider
    self.schedulesImported = schedulesImported
    self.directRunnerAllowedNodes = directRunnerAllowedNodes
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    totalChats = (try? c.decodeIfPresent(Int.self, forKey: .totalChats)) ?? 0
    importedFromPaseo = (try? c.decodeIfPresent(Int.self, forKey: .importedFromPaseo)) ?? 0
    chatsWithMessages = (try? c.decodeIfPresent(Int.self, forKey: .chatsWithMessages)) ?? 0
    totalEvents = (try? c.decodeIfPresent(Int.self, forKey: .totalEvents)) ?? 0
    directOwned = (try? c.decodeIfPresent(Int.self, forKey: .directOwned)) ?? 0
    linkedLive = (try? c.decodeIfPresent(Int.self, forKey: .linkedLive)) ?? 0
    historyOnly = (try? c.decodeIfPresent(Int.self, forKey: .historyOnly)) ?? 0
    byProvider = try? c.decodeIfPresent([String: Int].self, forKey: .byProvider)
    schedulesImported = try? c.decodeIfPresent(Int.self, forKey: .schedulesImported)
    directRunnerAllowedNodes = try? c.decodeIfPresent([String].self, forKey: .directRunnerAllowedNodes)
  }
}

struct PaseoAuditDedupeSummary: Decodable, Equatable, Sendable {
  let suppressedPaseoRefs: Int
  let activeNativeFleetThreads: Int

  enum CodingKeys: String, CodingKey { case suppressedPaseoRefs, activeNativeFleetThreads }

  init(suppressedPaseoRefs: Int = 0, activeNativeFleetThreads: Int = 0) {
    self.suppressedPaseoRefs = suppressedPaseoRefs
    self.activeNativeFleetThreads = activeNativeFleetThreads
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    suppressedPaseoRefs = (try? c.decodeIfPresent(Int.self, forKey: .suppressedPaseoRefs)) ?? 0
    activeNativeFleetThreads = (try? c.decodeIfPresent(Int.self, forKey: .activeNativeFleetThreads)) ?? 0
  }
}

struct PaseoAuditUntransferredItem: Decodable, Equatable, Identifiable, Sendable {
  let externalId: String?
  let title: String?
  let provider: String?
  let reason: String?

  var id: String {
    let ext = externalId ?? ""
    let ttl = title ?? ""
    let rsn = reason ?? ""
    return "\(ext)|\(ttl)|\(rsn)"
  }

  enum CodingKeys: String, CodingKey { case externalId, title, provider, reason }

  init(externalId: String? = nil, title: String? = nil, provider: String? = nil, reason: String? = nil) {
    self.externalId = externalId
    self.title = title
    self.provider = provider
    self.reason = reason
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    externalId = try? c.decodeIfPresent(String.self, forKey: .externalId)
    title = try? c.decodeIfPresent(String.self, forKey: .title)
    provider = try? c.decodeIfPresent(String.self, forKey: .provider)
    reason = try? c.decodeIfPresent(String.self, forKey: .reason)
  }
}

struct PaseoMigrationAudit: Decodable, Equatable, Sendable {
  let ok: Bool
  let generatedAt: String?
  let paseo: PaseoAuditSourceSummary?
  let openagi: PaseoAuditOpenAGISummary?
  let deduplication: PaseoAuditDedupeSummary?
  let untransferredSample: [PaseoAuditUntransferredItem]?

  enum CodingKeys: String, CodingKey {
    case ok, generatedAt, paseo, openagi, deduplication, untransferredSample
  }

  init(
    ok: Bool = false,
    generatedAt: String? = nil,
    paseo: PaseoAuditSourceSummary? = nil,
    openagi: PaseoAuditOpenAGISummary? = nil,
    deduplication: PaseoAuditDedupeSummary? = nil,
    untransferredSample: [PaseoAuditUntransferredItem]? = nil
  ) {
    self.ok = ok
    self.generatedAt = generatedAt
    self.paseo = paseo
    self.openagi = openagi
    self.deduplication = deduplication
    self.untransferredSample = untransferredSample
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? false
    generatedAt = try? c.decodeIfPresent(String.self, forKey: .generatedAt)
    paseo = try? c.decodeIfPresent(PaseoAuditSourceSummary.self, forKey: .paseo)
    openagi = try? c.decodeIfPresent(PaseoAuditOpenAGISummary.self, forKey: .openagi)
    deduplication = try? c.decodeIfPresent(PaseoAuditDedupeSummary.self, forKey: .deduplication)
    untransferredSample = try? c.decodeIfPresent([PaseoAuditUntransferredItem].self, forKey: .untransferredSample)
  }
}

private struct CodingEventsPageResponse: Decodable {
  let chatId: String
  let events: [CodingEvent]
  let hasMore: Bool
  let oldestSeq: Int?
  let newestSeq: Int?

  enum CodingKeys: String, CodingKey { case chatId, events, hasMore, oldestSeq, newestSeq }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    chatId = (try? c.decodeIfPresent(String.self, forKey: .chatId)) ?? ""
    events = (try? c.decodeIfPresent([CodingEvent].self, forKey: .events)) ?? []
    hasMore = (try? c.decodeIfPresent(Bool.self, forKey: .hasMore)) ?? false
    oldestSeq = try? c.decodeIfPresent(Int.self, forKey: .oldestSeq)
    newestSeq = try? c.decodeIfPresent(Int.self, forKey: .newestSeq)
  }
}

@MainActor
final class CodingWorkspaceClient: ObservableObject {
  static let shared = CodingWorkspaceClient()
  static let initialEventsPageLimit = 40
  static let olderEventsPageLimit = 50

  @Published var projects: [CodingProject] = []
  @Published var chats: [CodingChat] = []
  @Published var fetchedChatsById: [String: CodingChat] = [:]
  @Published var eventsByChat: [String: [CodingEvent]] = [:]
  @Published var hasMoreEventsByChat: [String: Bool] = [:]
  @Published var loadingOlderEvents: Set<String> = []
  @Published var searchHits: [CodingSearchHit] = []
  @Published var importPreview: CodingImportPreview? = nil
  @Published var lastImportJob: CodingImportJob? = nil
  @Published var isTakingOver: Bool = false
  @Published var lastTakeoverResult: PaseoTakeoverResponse? = nil
  @Published var migrationAudit: PaseoMigrationAudit? = nil
  @Published var isAuditingMigration: Bool = false
  @Published var takingOverChatIds: Set<String> = []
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
  private var tailEventsRequestGenerationByChat: [String: Int] = [:]
  private var oldestSeqByChat: [String: Int] = [:]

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

  /// Refresh one live chat without replacing the whole coding sidebar. Paseo
  /// remains the writer; this read keeps its status and transcript visible in
  /// OpenAGI while a source-owned turn is running.
  @discardableResult
  func refreshChat(chatId: String) async -> CodingChat? {
    do {
      let res = try await request(CodingChatDetailResponse.self, path: "/coding/api/chats/\(chatId)")
      fetchedChatsById[chatId] = res.chat
      if let idx = chats.firstIndex(where: { $0.chatId == chatId }) {
        chats[idx] = res.chat
      }
      await loadEvents(chatId: chatId)
      return res.chat
    } catch {
      // Keep the last readable transcript if the source is being archived or
      // promoted during this refresh. The next sidebar refresh reconciles it.
      return chat(for: chatId)
    }
  }

  private func nextEventsGeneration(for chatId: String) -> Int {
    let next = (eventsRequestGenerationByChat[chatId] ?? 0) + 1
    eventsRequestGenerationByChat[chatId] = next
    return next
  }

  private func nextTailEventsGeneration(for chatId: String) -> Int {
    let next = (tailEventsRequestGenerationByChat[chatId] ?? 0) + 1
    tailEventsRequestGenerationByChat[chatId] = next
    return next
  }

  /// Pure, deterministic prepend-merge for older coding chat event pages.
  /// Deduplicates by `eventId` (preserving existing entries) and orders by `seq`.
  nonisolated static func mergePrependedEvents(_ older: [CodingEvent], into existing: [CodingEvent]) -> [CodingEvent] {
    guard !older.isEmpty else { return existing }
    var seen = Set(existing.map(\.eventId))
    var uniqueOlder: [CodingEvent] = []
    uniqueOlder.reserveCapacity(older.count)
    for event in older {
      if seen.insert(event.eventId).inserted {
        uniqueOlder.append(event)
      }
    }
    guard !uniqueOlder.isEmpty else { return existing }
    return (uniqueOlder + existing).sorted { lhs, rhs in
      if lhs.seq != rhs.seq { return lhs.seq < rhs.seq }
      return lhs.eventId < rhs.eventId
    }
  }

  func loadEvents(chatId: String, beforeSeq: Int? = nil, limit: Int? = nil) async {
    // Tail polling and older-history pagination have separate generations. A
    // live refresh must never invalidate an older page that is being merged.
    let isTailRequest = beforeSeq == nil
    let generation = isTailRequest
      ? nextTailEventsGeneration(for: chatId)
      : nextEventsGeneration(for: chatId)
    let resolvedLimit = limit ?? (beforeSeq == nil ? Self.initialEventsPageLimit : Self.olderEventsPageLimit)
    await loadEvents(chatId: chatId, beforeSeq: beforeSeq, limit: resolvedLimit, generation: generation, isTailRequest: isTailRequest)
  }

  /// Lazily fetches the next older page (`limit=50&beforeSeq=<firstSeq>`) and
  /// prepends deduplicated events while updating `hasMoreEventsByChat[chatId]`.
  func loadOlderEvents(chatId: String) async {
    guard !loadingOlderEvents.contains(chatId) else { return }
    let firstSeq = oldestSeqByChat[chatId] ?? eventsByChat[chatId]?.first?.seq
    guard let firstSeq else {
      hasMoreEventsByChat[chatId] = false
      return
    }
    loadingOlderEvents.insert(chatId)
    defer { loadingOlderEvents.remove(chatId) }
    let generation = nextEventsGeneration(for: chatId)
    await loadEvents(chatId: chatId, beforeSeq: firstSeq, limit: Self.olderEventsPageLimit, generation: generation, isTailRequest: false)
  }

  private func loadEvents(chatId: String, beforeSeq: Int?, limit: Int, generation: Int, isTailRequest: Bool) async {
    do {
      let query = beforeSeq.map { "?limit=\(limit)&beforeSeq=\($0)" } ?? "?limit=\(limit)"
      let res = try await request(CodingEventsPageResponse.self, path: "/coding/api/chats/\(chatId)/events\(query)")
      let currentGeneration = isTailRequest
        ? tailEventsRequestGenerationByChat[chatId]
        : eventsRequestGenerationByChat[chatId]
      guard generation == currentGeneration else { return }
      if beforeSeq != nil, let existing = eventsByChat[chatId] {
        let merged = Self.mergePrependedEvents(res.events, into: existing)
        eventsByChat[chatId] = merged
        oldestSeqByChat[chatId] = res.oldestSeq ?? merged.first?.seq
        hasMoreEventsByChat[chatId] = res.events.isEmpty ? false : res.hasMore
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
          let merged = (retainedOlder + res.events).sorted { $0.seq < $1.seq }
          eventsByChat[chatId] = merged
          if retainedOlder.isEmpty {
            oldestSeqByChat[chatId] = res.oldestSeq ?? merged.first?.seq
            hasMoreEventsByChat[chatId] = res.hasMore
          } else {
            oldestSeqByChat[chatId] = merged.first?.seq
          }
        } else {
          eventsByChat[chatId] = res.events
          oldestSeqByChat[chatId] = res.oldestSeq ?? res.events.first?.seq
          hasMoreEventsByChat[chatId] = res.hasMore
        }
      } else {
        eventsByChat[chatId] = res.events
        oldestSeqByChat[chatId] = res.oldestSeq ?? res.events.first?.seq
        hasMoreEventsByChat[chatId] = res.hasMore
      }
    } catch {
      let currentGeneration = isTailRequest
        ? tailEventsRequestGenerationByChat[chatId]
        : eventsRequestGenerationByChat[chatId]
      if generation == currentGeneration {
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
    await loadEvents(chatId: chatId, beforeSeq: nil, limit: Self.initialEventsPageLimit, generation: generation, isTailRequest: false)
    guard generation == eventsRequestGenerationByChat[chatId] else { return false }
    if (eventsByChat[chatId] ?? []).contains(where: { $0.eventId == targetEventId }) {
      return true
    }
    var pagesLoaded = 1
    while pagesLoaded < maxPages,
          hasMoreEventsByChat[chatId] == true,
          let firstSeq = oldestSeqByChat[chatId] ?? eventsByChat[chatId]?.first?.seq
    {
      let beforeCount = eventsByChat[chatId]?.count ?? 0
      await loadEvents(chatId: chatId, beforeSeq: firstSeq, limit: Self.olderEventsPageLimit, generation: generation, isTailRequest: false)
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

  @discardableResult
  func previewImport(sources: [String], includeArchived: Bool, hostNodeId: String? = nil) async -> Bool {
    guard !isImporting else { return false }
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
      return true
    } catch {
      importPreview = nil
      errorMessage = error.localizedDescription
      return false
    }
  }

  @discardableResult
  func runImport(sources: [String], includeArchived: Bool, hostNodeId: String? = nil, previewJobId: String? = nil) async -> Bool {
    guard !isImporting else { return false }
    isImporting = true
    errorMessage = nil
    defer { isImporting = false }
    do {
      var body: [String: Any] = [
        "sources": sources,
        "selection": ["includeArchived": includeArchived]
      ]
      if let hostNodeId, !hostNodeId.isEmpty { body["hostNodeId"] = hostNodeId }
      if let previewJobId { body["jobId"] = previewJobId }
      let res = try await request(CodingImportRunResponse.self, path: "/coding/api/import/run", method: "POST", body: body, timeout: 180)
      lastImportJob = res.job
      importPreview = nil
      guard res.job.status == "completed" else {
        errorMessage = "Import did not complete. Preview the sources again to retry."
        return false
      }
      await refreshCurrentScope()
      return true
    } catch {
      errorMessage = error.localizedDescription
      return false
    }
  }

  /// Promotes Paseo agents to native OpenAGI direct-owned sessions and optionally
  /// imports Paseo schedules (read-only on `~/.paseo`).
  @discardableResult
  func takeoverFromPaseo(
    hostNodeId: String? = nil,
    includeSchedules: Bool = true,
    includeArchived: Bool = false,
    enableDirectRunner: Bool = true
  ) async -> PaseoTakeoverResponse? {
    guard !isTakingOver else { return nil }
    isTakingOver = true
    errorMessage = nil
    defer { isTakingOver = false }
    do {
      var body: [String: Any] = [
        "includeSchedules": includeSchedules,
        "includeArchived": includeArchived,
        "enableDirectRunner": enableDirectRunner
      ]
      if let hostNodeId, !hostNodeId.isEmpty {
        body["hostNodeId"] = hostNodeId
      }
      let res = try await request(
        PaseoTakeoverResponse.self,
        path: "/coding/api/paseo/takeover",
        method: "POST",
        body: body,
        timeout: 180
      )
      lastTakeoverResult = res
      await refreshCurrentScope()
      return res
    } catch {
      errorMessage = error.localizedDescription
      return nil
    }
  }

  /// Promotes a single `linked_live` Paseo chat to native OpenAGI direct ownership.
  @discardableResult
  func takeoverChat(_ chatId: String, enableDirectRunner: Bool = true) async -> Bool {
    guard !takingOverChatIds.contains(chatId) else { return false }
    takingOverChatIds.insert(chatId)
    errorMessage = nil
    defer { takingOverChatIds.remove(chatId) }
    do {
      let encodedId = chatId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? chatId
      let res = try await request(
        CodingChatTakeoverResponse.self,
        path: "/coding/api/chats/\(encodedId)/takeover",
        method: "POST",
        body: ["enableDirectRunner": enableDirectRunner],
        timeout: 60
      )
      if let updated = res.chat {
        if let idx = chats.firstIndex(where: { $0.chatId == chatId }) {
          chats[idx] = updated
        }
        fetchedChatsById[chatId] = updated
      }
      return res.ok
    } catch {
      errorMessage = error.localizedDescription
      return false
    }
  }

  /// Loads the live Paseo → OpenAGI transfer audit snapshot (`GET /coding/api/migration-audit`).
  @discardableResult
  func loadMigrationAudit() async -> PaseoMigrationAudit? {
    isAuditingMigration = true
    defer { isAuditingMigration = false }
    do {
      let res = try await request(
        PaseoMigrationAudit.self,
        path: "/coding/api/migration-audit",
        method: "GET",
        timeout: 30
      )
      migrationAudit = res
      return res
    } catch {
      errorMessage = error.localizedDescription
      return nil
    }
  }
}
