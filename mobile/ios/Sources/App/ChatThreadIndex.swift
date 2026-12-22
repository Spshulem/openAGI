import Foundation

/// Pure Slack/iMessage-style reply-thread grouping index over `ChatMessage` history.
/// Supports direct replies, chained replies-to-replies, server-provided thread
/// rollups, `inThreadOnly` hiding from the main homepage, and `threadDetail`
/// context replies attached to concise main-channel messages.
struct ChatThreadIndex: Sendable {
    let messages: [ChatMessage]
    private let byServerID: [String: ChatMessage]
    private let rootByServerID: [String: String]
    private let groupedByRoot: [String: [ChatMessage]]

    init(messages: [ChatMessage]) {
        self.messages = messages
        var lookup: [String: ChatMessage] = [:]
        lookup.reserveCapacity(messages.count)
        for msg in messages {
            if let sid = Self.clean(msg.serverID) {
                lookup[sid] = msg
            }
        }
        self.byServerID = lookup

        var resolvedRoots: [String: String] = [:]
        resolvedRoots.reserveCapacity(messages.count)
        var rootByRequestID: [String: String] = [:]

        func resolveRoot(for msg: ChatMessage) -> String? {
            guard let msgSID = Self.clean(msg.serverID) else {
                if let explicit = Self.clean(msg.threadRootId) ?? Self.clean(msg.replyToMessageId) {
                    return explicit
                }
                if msg.role != .user, let reqID = Self.clean(msg.requestID), let mapped = rootByRequestID[reqID] {
                    return mapped
                }
                return nil
            }
            if let cached = resolvedRoots[msgSID] { return cached }
            var currentID = Self.clean(msg.threadRootId) ?? Self.clean(msg.replyToMessageId)
            if currentID == nil,
               msg.role != .user,
               let reqID = Self.clean(msg.requestID),
               let mapped = rootByRequestID[reqID] {
                resolvedRoots[msgSID] = mapped
                return mapped
            }
            guard var cursor = currentID else {
                resolvedRoots[msgSID] = msgSID
                return msgSID
            }
            var visited: Set<String> = [msgSID]
            while let parent = lookup[cursor], visited.insert(cursor).inserted {
                if let cachedParentRoot = resolvedRoots[cursor], cachedParentRoot != cursor {
                    cursor = cachedParentRoot
                    continue
                }
                if let grandRoot = Self.clean(parent.threadRootId), grandRoot != cursor {
                    cursor = grandRoot
                    continue
                }
                if let grandParent = Self.clean(parent.replyToMessageId), grandParent != cursor {
                    cursor = grandParent
                    continue
                }
                if parent.role != .user,
                   let parentReqID = Self.clean(parent.requestID),
                   let mappedRoot = rootByRequestID[parentReqID],
                   mappedRoot != cursor {
                    cursor = mappedRoot
                    continue
                }
                break
            }
            resolvedRoots[msgSID] = cursor
            return cursor
        }

        // First pass: user messages record requestID -> rootID so streaming/local assistant replies attach properly.
        for msg in messages where msg.role == .user {
            if let root = resolveRoot(for: msg),
               let reqID = Self.clean(msg.requestID),
               root != Self.clean(msg.serverID) {
                rootByRequestID[reqID] = root
            }
        }

        // Second pass: group all messages belonging to a thread root.
        var groups: [String: [ChatMessage]] = [:]
        for msg in messages {
            guard let root = resolveRoot(for: msg) else { continue }
            let ownID = Self.clean(msg.serverID)
            if root != ownID {
                if groups[root] == nil, let rootMsg = lookup[root] {
                    groups[root] = [rootMsg]
                }
                groups[root, default: []].append(msg)
            }
        }

        for (rootID, list) in groups {
            var seenKeys = Set<String>()
            var ordered: [ChatMessage] = []
            if let rootMsg = lookup[rootID], seenKeys.insert(Self.dedupKey(for: rootMsg)).inserted {
                ordered.append(rootMsg)
            }
            for item in list where seenKeys.insert(Self.dedupKey(for: item)).inserted {
                ordered.append(item)
            }
            groups[rootID] = ordered
        }

        self.rootByServerID = resolvedRoots
        self.groupedByRoot = groups
    }

    /// Messages that belong on the clean main Supervisor / Agent feed.
    /// `inThreadOnly` replies and `threadDetail` context expansions stay tucked inside their thread.
    var mainFeedMessages: [ChatMessage] {
        messages.filter { $0.inThreadOnly != true && $0.threadDetail != true }
    }

    /// Canonical thread root ID to target when replying to or opening a thread from `message`.
    func resolvedThreadRootId(for message: ChatMessage) -> String? {
        if let sid = Self.clean(message.serverID) {
            if let root = rootByServerID[sid] {
                return root
            }
            if let explicit = Self.clean(message.threadRootId) ?? Self.clean(message.replyToMessageId) {
                return explicit
            }
            return sid
        }
        return Self.clean(message.threadRootId) ?? Self.clean(message.replyToMessageId)
    }

    /// Parent thread root ID when `message` itself is a reply or auto-linked follow-up.
    func parentThreadRootId(for message: ChatMessage) -> String? {
        let ownID = Self.clean(message.serverID)
        if let sid = ownID, let root = rootByServerID[sid], root != sid {
            return root
        }
        if let explicit = Self.clean(message.threadRootId) ?? Self.clean(message.replyToMessageId),
           explicit != ownID {
            return explicit
        }
        return nil
    }

    /// Full ordered thread conversation combining server-fetched history (`remote`) with live local turns.
    func threadMessages(for rootId: String, remote: [ChatMessage] = []) -> [ChatMessage] {
        let cleanRoot = rootId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanRoot.isEmpty else { return [] }

        var combined: [ChatMessage] = []
        var seen = Set<String>()

        func appendIfNew(_ msg: ChatMessage) {
            let key = Self.dedupKey(for: msg)
            if seen.insert(key).inserted {
                combined.append(msg)
            }
        }

        // Prefer server-fetched messages first (includes archived thread history).
        for msg in remote {
            appendIfNew(msg)
        }
        // Merge in any local messages belonging to this thread (e.g. optimistic/streaming replies).
        if let localGroup = groupedByRoot[cleanRoot] {
            for msg in localGroup {
                appendIfNew(msg)
            }
        } else if let rootMsg = byServerID[cleanRoot] {
            appendIfNew(rootMsg)
        }
        for msg in messages {
            let explicitRoot = Self.clean(msg.threadRootId) ?? Self.clean(msg.replyToMessageId)
            let resolved = msg.serverID.flatMap { rootByServerID[$0] }
            if Self.clean(msg.serverID) == cleanRoot || explicitRoot == cleanRoot || resolved == cleanRoot {
                appendIfNew(msg)
            }
        }

        // Keep root message first when present, then chronological order (streaming replies last).
        return combined.sorted { lhs, rhs in
            let lIsRoot = Self.clean(lhs.serverID) == cleanRoot
            let rIsRoot = Self.clean(rhs.serverID) == cleanRoot
            if lIsRoot != rIsRoot { return lIsRoot }
            if lhs.isStreaming != rhs.isStreaming { return !lhs.isStreaming }
            if lhs.timestamp != rhs.timestamp { return lhs.timestamp < rhs.timestamp }
            return lhs.id.uuidString < rhs.id.uuidString
        }
    }

    func localReplyCount(for message: ChatMessage) -> Int {
        guard let sid = Self.clean(message.serverID), let list = groupedByRoot[sid] else { return 0 }
        return list.filter { Self.clean($0.serverID) != sid }.count
    }

    func effectiveReplyCount(for message: ChatMessage) -> Int {
        max(localReplyCount(for: message), message.threadReplyCount ?? 0)
    }

    func hasDetailOnlyReply(for message: ChatMessage) -> Bool {
        let count = effectiveReplyCount(for: message)
        guard count == 1 else { return false }
        if message.threadHasDetail == true { return true }
        guard let sid = Self.clean(message.serverID), let list = groupedByRoot[sid] else { return false }
        return list.contains { Self.clean($0.serverID) != sid && $0.threadDetail == true }
    }

    func latestReplyPreview(for message: ChatMessage) -> String? {
        if let sid = Self.clean(message.serverID),
           let list = groupedByRoot[sid],
           let last = list.last(where: { Self.clean($0.serverID) != sid && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) {
            return Self.compactSnippet(last.text, maxLength: 72)
        }
        if let remote = Self.clean(message.threadLastReplyPreview) {
            return Self.compactSnippet(remote, maxLength: 72)
        }
        return nil
    }

    func quotedPreview(for message: ChatMessage) -> String? {
        if let explicit = Self.clean(message.replyToText) {
            return Self.compactSnippet(explicit, maxLength: 64)
        }
        if let title = Self.clean(message.threadTitle) {
            return Self.compactSnippet(title, maxLength: 64)
        }
        if let targetID = Self.clean(message.replyToMessageId), let target = byServerID[targetID] {
            return Self.compactSnippet(target.text, maxLength: 64)
        }
        if let rootID = Self.clean(message.threadRootId), rootID != Self.clean(message.serverID), let root = byServerID[rootID] {
            return Self.compactSnippet(root.text, maxLength: 64)
        }
        return nil
    }

    static func compactSnippet(_ text: String, maxLength: Int = 68) -> String {
        let single = text
            .replacingOccurrences(of: "\n", with: " ")
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")
        if single.count > maxLength {
            return String(single.prefix(maxLength - 1)) + "…"
        }
        return single
    }

    private static func clean(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private static func dedupKey(for msg: ChatMessage) -> String {
        if let sid = clean(msg.serverID) { return "srv:\(sid)" }
        if let reqID = clean(msg.requestID) { return "req:\(msg.role == .user ? "u" : "a"):\(reqID)" }
        return "local:\(msg.id.uuidString)"
    }
}
