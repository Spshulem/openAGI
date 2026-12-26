import CryptoKit
import Foundation

// Read-through cache for one pairing. A new server, node or credential cannot
// read another workspace's lists. Today has its separate widget snapshot.
struct WorkspaceSnapshot: Codable, Sendable, Equatable {
    var tasks: [String: [TaskRecord]] = [:]
    var tasksFetchedAt: [String: Date] = [:]
    var pendingActions: [PendingAction]?
    var clarifications: [Clarification]?
    var inboxFetchedAt: Date?
    var fleetState: FleetState?
    var fleetHierarchy: FleetHierarchyResponse?
    var fleetPortfolio: FleetPortfolio?
    var fleetRequests: FleetOwnerRequestsSnapshot?
    var fleetFetchedAt: Date?

    init(
        tasks: [String: [TaskRecord]] = [:],
        tasksFetchedAt: [String: Date] = [:],
        pendingActions: [PendingAction]? = nil,
        clarifications: [Clarification]? = nil,
        inboxFetchedAt: Date? = nil,
        fleetState: FleetState? = nil,
        fleetHierarchy: FleetHierarchyResponse? = nil,
        fleetPortfolio: FleetPortfolio? = nil,
        fleetRequests: FleetOwnerRequestsSnapshot? = nil,
        fleetFetchedAt: Date? = nil
    ) {
        self.tasks = tasks
        self.tasksFetchedAt = tasksFetchedAt
        self.pendingActions = pendingActions
        self.clarifications = clarifications
        self.inboxFetchedAt = inboxFetchedAt
        self.fleetState = fleetState
        self.fleetHierarchy = fleetHierarchy
        self.fleetPortfolio = fleetPortfolio
        self.fleetRequests = fleetRequests
        self.fleetFetchedAt = fleetFetchedAt
    }

    private enum CodingKeys: String, CodingKey {
        case tasks, tasksFetchedAt, pendingActions, clarifications, inboxFetchedAt
        case fleetState, fleetHierarchy, fleetPortfolio, fleetRequests, fleetFetchedAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tasks = try c.decodeIfPresent([String: [TaskRecord]].self, forKey: .tasks) ?? [:]
        tasksFetchedAt = try c.decodeIfPresent([String: Date].self, forKey: .tasksFetchedAt) ?? [:]
        pendingActions = try c.decodeIfPresent([PendingAction].self, forKey: .pendingActions)
        clarifications = try c.decodeIfPresent([Clarification].self, forKey: .clarifications)
        inboxFetchedAt = try c.decodeIfPresent(Date.self, forKey: .inboxFetchedAt)
        fleetState = try c.decodeIfPresent(FleetState.self, forKey: .fleetState)
        fleetHierarchy = try c.decodeIfPresent(FleetHierarchyResponse.self, forKey: .fleetHierarchy)
        fleetPortfolio = try c.decodeIfPresent(FleetPortfolio.self, forKey: .fleetPortfolio)
        fleetRequests = try c.decodeIfPresent(FleetOwnerRequestsSnapshot.self, forKey: .fleetRequests)
        fleetFetchedAt = try c.decodeIfPresent(Date.self, forKey: .fleetFetchedAt)
    }
}

struct WorkspaceCache: Sendable {
    /// Threshold above which startup hydration runs asynchronously off the main thread.
    static let asyncLoadThresholdBytes: Int = 256 * 1024

    private let file: URL
    private let writer: WorkspaceCacheWriter

    init(credentials: Credentials, directory: URL) {
        let identity = "\(credentials.server.absoluteString)\n\(credentials.nodeID)\n\(credentials.token)"
        let key = SHA256.hash(data: Data(identity.utf8)).map { String(format: "%02x", $0) }.joined()
        let file = directory.appending(path: "workspace-\(key).json")
        self.file = file
        self.writer = WorkspaceCacheWriter(
            file: file,
            recentFile: file.deletingPathExtension().appendingPathExtension("recents.json")
        )
    }

    var fileSizeBytes: Int {
        (try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    }

    func shouldLoadAsynchronously() -> Bool {
        fileSizeBytes > Self.asyncLoadThresholdBytes
    }

    func load() -> WorkspaceSnapshot {
        Self.decodeSnapshot(from: file)
    }

    func loadAsync() async -> (snapshot: WorkspaceSnapshot, recents: [RecentChat]) {
        await writer.loadAll()
    }

    func save(_ snapshot: WorkspaceSnapshot) throws {
        try Self.writeSnapshot(snapshot, to: file)
    }

    /// Debounces rapid mutations (~350ms) and writes atomically on a utility background actor.
    /// Under XCTest, writes immediately so synchronous unit-test assertions never race the debounce timer.
    func scheduleSave(_ snapshot: WorkspaceSnapshot, delay: Duration = .milliseconds(350)) {
        if delay == .milliseconds(350), ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil {
            try? Self.writeSnapshot(snapshot, to: file)
            return
        }
        let seq = sequenceBox.nextSnapshot()
        Task(priority: .utility) {
            await writer.scheduleSave(snapshot, sequence: seq, delay: delay)
        }
    }

    private var recentFile: URL { file.deletingPathExtension().appendingPathExtension("recents.json") }

    /// Writes immediately on a background actor without blocking `@MainActor`.
    func flushSave(_ snapshot: WorkspaceSnapshot) async {
        await writer.saveNow(snapshot)
    }

    private final class SequenceBox: @unchecked Sendable {
        private let lock = NSLock()
        private var snapshotSeq: UInt64 = 0
        private var recentsSeq: UInt64 = 0
        func nextSnapshot() -> UInt64 { lock.lock(); defer { lock.unlock() }; snapshotSeq &+= 1; return snapshotSeq }
        func nextRecents() -> UInt64 { lock.lock(); defer { lock.unlock() }; recentsSeq &+= 1; return recentsSeq }
    }
    private let sequenceBox = SequenceBox()

    struct RecentChat: Codable, Sendable {
        var key: String
        var conversation: FleetConversation?
    }

    func loadRecents() -> [RecentChat] {
        Self.decodeRecents(from: recentFile)
    }

    func saveRecents(_ chats: [RecentChat]) throws {
        try Self.writeRecents(chats, to: recentFile)
    }

    /// Debounces and writes recent thread transcripts off the main thread.
    /// Under XCTest, writes immediately so synchronous unit-test assertions never race the debounce timer.
    func scheduleSaveRecents(_ chats: [RecentChat], delay: Duration = .milliseconds(350)) {
        if delay == .milliseconds(350), ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil {
            try? Self.writeRecents(chats, to: recentFile)
            return
        }
        Task(priority: .utility) {
            await writer.scheduleSaveRecents(chats, delay: delay)
        }
    }

    func cancelPendingWrites() {
        Task(priority: .utility) {
            await writer.cancelPending()
        }
    }

    func delete() {
        cancelPendingWrites()
        try? FileManager.default.removeItem(at: recentFile)
        try? FileManager.default.removeItem(at: file)
    }

    fileprivate static func decodeSnapshot(from url: URL) -> WorkspaceSnapshot {
        guard let data = try? Data(contentsOf: url),
              let snapshot = try? JSONDecoder().decode(WorkspaceSnapshot.self, from: data) else {
            return WorkspaceSnapshot()
        }
        return snapshot
    }

    fileprivate static func writeSnapshot(_ snapshot: WorkspaceSnapshot, to url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        // This is a private cache format, not the daemon's wire format.
        // Numeric dates preserve fractional seconds without expensive ISO
        // formatter creation for every cached task during app startup.
        try JSONEncoder().encode(snapshot).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    fileprivate static func decodeRecents(from url: URL) -> [RecentChat] {
        guard let data = try? Data(contentsOf: url) else { return [] }
        return (try? JSONDecoder().decode([RecentChat].self, from: data)) ?? []
    }

    fileprivate static func writeRecents(_ chats: [RecentChat], to url: URL) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(chats).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}

/// Serializes debounced cache writes and async startup reads off `@MainActor`.
private actor WorkspaceCacheWriter {
    private let file: URL
    private let recentFile: URL
    private var pendingSnapshot: WorkspaceSnapshot?
    private var latestSnapshotSeq: UInt64 = 0
    private var snapshotTask: Task<Void, Never>?
    private var pendingRecents: [WorkspaceCache.RecentChat]?
    private var recentsTask: Task<Void, Never>?

    init(file: URL, recentFile: URL) {
        self.file = file
        self.recentFile = recentFile
    }

    func loadAll() -> (snapshot: WorkspaceSnapshot, recents: [WorkspaceCache.RecentChat]) {
        (
            WorkspaceCache.decodeSnapshot(from: file),
            WorkspaceCache.decodeRecents(from: recentFile)
        )
    }

    func scheduleSave(_ snapshot: WorkspaceSnapshot, sequence: UInt64, delay: Duration) {
        guard sequence >= latestSnapshotSeq else { return }
        latestSnapshotSeq = sequence
        pendingSnapshot = snapshot
        snapshotTask?.cancel()
        snapshotTask = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            await self?.commitPendingSnapshot()
        }
    }

    func saveNow(_ snapshot: WorkspaceSnapshot) {
        snapshotTask?.cancel()
        snapshotTask = nil
        pendingSnapshot = nil
        try? WorkspaceCache.writeSnapshot(snapshot, to: file)
    }

    func scheduleSaveRecents(_ chats: [WorkspaceCache.RecentChat], delay: Duration) {
        pendingRecents = chats
        recentsTask?.cancel()
        recentsTask = Task { [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled else { return }
            await self?.commitPendingRecents()
        }
    }

    func cancelPending() {
        snapshotTask?.cancel()
        snapshotTask = nil
        pendingSnapshot = nil
        recentsTask?.cancel()
        recentsTask = nil
        pendingRecents = nil
    }

    private func commitPendingSnapshot() {
        guard let snapshot = pendingSnapshot else { return }
        pendingSnapshot = nil
        snapshotTask = nil
        try? WorkspaceCache.writeSnapshot(snapshot, to: file)
    }

    private func commitPendingRecents() {
        guard let chats = pendingRecents else { return }
        pendingRecents = nil
        recentsTask = nil
        try? WorkspaceCache.writeRecents(chats, to: recentFile)
    }
}
