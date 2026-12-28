import Foundation
import SupervisorChannelsKit

// The two shared conversations every paired device (phones and G2) talks
// into: one fixed daemon session per thread for this owner, so a question
// asked on the glasses shows up in the phone's Chat and the other way round.
// `POST /message` carries `thread`, and `GET /conversations/:thread/messages`
// reads it back.
public enum ConversationThread: String, Codable, Sendable, CaseIterable {
    case agent
    case supervisor
}

public struct ConversationSummary: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let thread: ConversationThread
    public let title: String
    public let preview: String
    public let updatedAt: Date
    public let messageCount: Int
    public let readOnly: Bool
    public var key: String { "\(thread.rawValue):\(id)" }
}

public struct ConversationCatalog: Codable, Sendable {
    public let conversations: [ConversationSummary]
}

// An agent session dispatched or nudged by a Supervisor turn. Decoded leniently
// so an older daemon, missing optional fields, or malformed entries never break
// the surrounding chat message.
public struct DispatchedAgentRef: Codable, Sendable, Equatable, Identifiable {
    public let threadKey: String
    public let title: String?
    public let project: String?
    public let host: String?
    public let action: String?
    public let state: String?
    public let at: Date?

    public var id: String { threadKey }

    public init(
        threadKey: String,
        title: String? = nil,
        project: String? = nil,
        host: String? = nil,
        action: String? = nil,
        state: String? = nil,
        at: Date? = nil
    ) {
        self.threadKey = threadKey
        self.title = title
        self.project = project
        self.host = host
        self.action = action
        self.state = state
        self.at = at
    }

    private enum CodingKeys: String, CodingKey {
        case threadKey
        case threadKeySnake = "thread_key"
        case title
        case project
        case host
        case action
        case state
        case at
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawKey = Self.cleanString((try? c.decodeIfPresent(String.self, forKey: .threadKey)) ?? nil)
            ?? Self.cleanString((try? c.decodeIfPresent(String.self, forKey: .threadKeySnake)) ?? nil)
        guard let threadKey = rawKey else {
            throw DecodingError.dataCorruptedError(forKey: .threadKey, in: c, debugDescription: "Missing or empty threadKey")
        }
        self.threadKey = threadKey
        self.title = Self.cleanString((try? c.decodeIfPresent(String.self, forKey: .title)) ?? nil)
        self.project = Self.cleanString((try? c.decodeIfPresent(String.self, forKey: .project)) ?? nil)
        self.host = Self.cleanString((try? c.decodeIfPresent(String.self, forKey: .host)) ?? nil)
        self.action = Self.cleanString((try? c.decodeIfPresent(String.self, forKey: .action)) ?? nil)
        self.state = Self.cleanString((try? c.decodeIfPresent(String.self, forKey: .state)) ?? nil)
        self.at = Self.decodeLenientDate(from: c, forKey: .at)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(threadKey, forKey: .threadKey)
        try c.encodeIfPresent(title, forKey: .title)
        try c.encodeIfPresent(project, forKey: .project)
        try c.encodeIfPresent(host, forKey: .host)
        try c.encodeIfPresent(action, forKey: .action)
        try c.encodeIfPresent(state, forKey: .state)
        try c.encodeIfPresent(at, forKey: .at)
    }

    private static func cleanString(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private static func decodeLenientDate(from container: KeyedDecodingContainer<CodingKeys>, forKey key: CodingKeys) -> Date? {
        guard container.contains(key), (try? !container.decodeNil(forKey: key)) ?? false else {
            return nil
        }
        if let rawString = try? container.decode(String.self, forKey: key) {
            let trimmed = rawString.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }
            return CachedISO8601Parser.parse(trimmed, allowDateOnly: true)
        }
        if let date = try? container.decode(Date.self, forKey: key) {
            return date
        }
        if let epoch = try? container.decode(Double.self, forKey: key), epoch.isFinite, epoch > 0 {
            let seconds = epoch > 100_000_000_000 ? epoch / 1000.0 : epoch
            return Date(timeIntervalSince1970: seconds)
        }
        return nil
    }
}

/// An inline visual attached to an assistant reply, parsed from Markdown
/// `![alt](url)`, or rendered on a Needs You decision card.
/// Kept Foundation-only in `Sources/Protocol` so both `OpenAGI` and
/// `OpenAGIWidget` compile cleanly.
public struct InlineVisualItem: Identifiable, Hashable, Codable, Sendable {
    public let id: String
    public let url: String
    public let label: String?
    public let kind: String
    public let pairGroupId: String?
    public let mimeType: String?
    public let mediaType: String?
    public let tailscaleUrl: String?
    public let previewUrl: String?

    private enum CodingKeys: String, CodingKey {
        case id, url, label, kind, pairGroupId, mimeType, mediaType, tailscaleUrl, previewUrl
    }

    public init(
        id: String = "",
        url: String,
        label: String? = nil,
        kind: String? = nil,
        pairGroupId: String? = nil,
        mimeType: String? = nil,
        mediaType: String? = nil,
        tailscaleUrl: String? = nil,
        previewUrl: String? = nil
    ) {
        let trimmedURL = url.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanedTailscale = tailscaleUrl?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedTailscale = (cleanedTailscale?.isEmpty == false) ? cleanedTailscale : nil
        let cleanedPreview = previewUrl?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedPreview = (cleanedPreview?.isEmpty == false) ? cleanedPreview : nil
        let effectiveURL = trimmedURL.isEmpty ? (resolvedPreview ?? resolvedTailscale ?? "") : trimmedURL
        let trimmedID = id.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanedLabel = label?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedLabel = (cleanedLabel?.isEmpty == false) ? cleanedLabel : nil
        let cleanedKind = kind?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let resolvedKind = (cleanedKind?.isEmpty == false)
            ? cleanedKind!
            : Self.inferKind(label: resolvedLabel, url: effectiveURL)
        let cleanedPair = pairGroupId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanedMime = mimeType?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanedMediaType = mediaType?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        self.id = trimmedID.isEmpty ? effectiveURL : trimmedID
        self.url = effectiveURL
        self.label = resolvedLabel
        self.kind = resolvedKind
        self.pairGroupId = (cleanedPair?.isEmpty == false) ? cleanedPair : nil
        self.mimeType = (cleanedMime?.isEmpty == false) ? cleanedMime : nil
        self.mediaType = (cleanedMediaType?.isEmpty == false) ? cleanedMediaType : nil
        self.tailscaleUrl = resolvedTailscale
        self.previewUrl = resolvedPreview
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawURL = (try? c.decodeIfPresent(String.self, forKey: .url))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let rawTailscale = (try? c.decodeIfPresent(String.self, forKey: .tailscaleUrl))?.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawPreview = (try? c.decodeIfPresent(String.self, forKey: .previewUrl))?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasAnyURL = !rawURL.isEmpty || (rawTailscale?.isEmpty == false) || (rawPreview?.isEmpty == false)
        guard hasAnyURL else {
            throw DecodingError.dataCorruptedError(forKey: .url, in: c, debugDescription: "InlineVisualItem missing url")
        }
        let rawID = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        let rawLabel = try? c.decodeIfPresent(String.self, forKey: .label)
        let rawKind = try? c.decodeIfPresent(String.self, forKey: .kind)
        let rawPair = try? c.decodeIfPresent(String.self, forKey: .pairGroupId)
        let rawMime = try? c.decodeIfPresent(String.self, forKey: .mimeType)
        let rawMediaType = try? c.decodeIfPresent(String.self, forKey: .mediaType)
        self.init(
            id: rawID,
            url: rawURL,
            label: rawLabel,
            kind: rawKind,
            pairGroupId: rawPair,
            mimeType: rawMime,
            mediaType: rawMediaType,
            tailscaleUrl: rawTailscale,
            previewUrl: rawPreview
        )
    }

    public var resolvedMediaType: String {
        if let mediaType, !mediaType.isEmpty {
            return mediaType
        }
        let lowerMime = mimeType?.lowercased() ?? ""
        if lowerMime.hasPrefix("video/") { return "video" }
        if lowerMime.hasPrefix("text/html") { return "html" }
        let lowerKind = normalizedKind
        if lowerKind == "video" { return "video" }
        if lowerKind == "html" { return "html" }
        let candidatePath = (previewUrl ?? tailscaleUrl ?? url)
            .split(separator: "?", maxSplits: 1).first.map(String.init)?.lowercased() ?? ""
        if candidatePath.hasSuffix(".mp4") || candidatePath.hasSuffix(".mov")
            || candidatePath.hasSuffix(".m4v") || candidatePath.hasSuffix(".webm") {
            return "video"
        }
        if candidatePath.hasSuffix(".html") || candidatePath.hasSuffix(".htm") {
            return "html"
        }
        return "image"
    }

    public var preferredRawURL: String {
        for candidate in [previewUrl, tailscaleUrl, url] {
            if let trimmed = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
                return trimmed
            }
        }
        return url
    }

    public func asDecisionMedia() -> SupervisorDecisionView.Media {
        SupervisorDecisionView.Media(
            id: id,
            kind: kind,
            mediaType: resolvedMediaType,
            mimeType: mimeType,
            label: label,
            url: url,
            tailscaleUrl: tailscaleUrl,
            previewUrl: previewUrl,
            pairGroupId: pairGroupId
        )
    }

    public var normalizedKind: String {
        kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    public var badgeText: String {
        switch normalizedKind {
        case "before": return "BEFORE"
        case "after": return "AFTER"
        case "diff": return "DIFF"
        case "asset": return "ASSET"
        default: return "SCREENSHOT"
        }
    }

    public var normalizedURLKey: String {
        url.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func inferKind(label: String?, url: String) -> String {
        let lowerLabel = (label ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if matchesWord(lowerLabel, word: "before") { return "before" }
        if matchesWord(lowerLabel, word: "after") { return "after" }
        if matchesWord(lowerLabel, word: "diff") { return "diff" }

        let lowerURL = url.lowercased()
        if lowerURL.contains("before") && !lowerURL.contains("after") { return "before" }
        if lowerURL.contains("after") && !lowerURL.contains("before") { return "after" }
        if lowerURL.contains("diff") { return "diff" }
        return "screenshot"
    }

    private static func matchesWord(_ text: String, word: String) -> Bool {
        guard !text.isEmpty else { return false }
        if text == word || text.hasPrefix("\(word):") || text.hasPrefix("\(word) ") || text.hasPrefix("\(word)-") || text.hasPrefix("\(word)_") {
            return true
        }
        return text.range(of: #"\b\#(word)\b"#, options: .regularExpression) != nil
    }

    /// Pairs consecutive `before` + `after` items that do not yet share a `pairGroupId`.
    public static func pairConsecutive(_ items: [InlineVisualItem]) -> [InlineVisualItem] {
        guard items.count >= 2 else { return items }
        var out: [InlineVisualItem] = []
        out.reserveCapacity(items.count)
        var idx = 0
        var pairCounter = 0
        while idx < items.count {
            let current = items[idx]
            if idx + 1 < items.count {
                let next = items[idx + 1]
                let curKind = current.normalizedKind
                let nextKind = next.normalizedKind
                let canPair = current.pairGroupId == nil
                    && next.pairGroupId == nil
                    && ((curKind == "before" && nextKind == "after") || (curKind == "after" && nextKind == "before"))
                if canPair {
                    pairCounter += 1
                    let groupId = "pair_\(pairCounter)"
                    let first = InlineVisualItem(
                        id: current.id,
                        url: current.url,
                        label: current.label,
                        kind: current.kind,
                        pairGroupId: groupId,
                        mimeType: current.mimeType,
                        mediaType: current.mediaType,
                        tailscaleUrl: current.tailscaleUrl,
                        previewUrl: current.previewUrl
                    )
                    let second = InlineVisualItem(
                        id: next.id,
                        url: next.url,
                        label: next.label,
                        kind: next.kind,
                        pairGroupId: groupId,
                        mimeType: next.mimeType,
                        mediaType: next.mediaType,
                        tailscaleUrl: next.tailscaleUrl,
                        previewUrl: next.previewUrl
                    )
                    if curKind == "before" {
                        out.append(first)
                        out.append(second)
                    } else {
                        out.append(second)
                        out.append(first)
                    }
                    idx += 2
                    continue
                }
            }
            out.append(current)
            idx += 1
        }
        return out
    }
}

/// A structured inline decision card attached to a Supervisor reply (Before/After
/// comparison, visual media pair, approval prompt, or masked secret request).
/// Kept Foundation-only in `Sources/Protocol` so both `OpenAGI` and
/// `OpenAGIWidget` compile cleanly.
public struct DecisionCardItem: Codable, Hashable, Identifiable, Sendable {
    public struct ComparisonSide: Codable, Hashable, Sendable {
        public let label: String
        public let points: [String]

        public init(label: String, points: [String]) {
            self.label = label
            self.points = points
        }
    }

    public struct Badge: Codable, Hashable, Identifiable, Sendable {
        public let label: String
        public let tone: String
        public var id: String { "\(tone):\(label)" }

        public init(label: String, tone: String = "neutral") {
            self.label = label
            self.tone = tone
        }
    }

    public struct Option: Codable, Hashable, Identifiable, Sendable {
        public let label: String
        public let reply: String
        public let style: String
        public var id: String { "\(style):\(label):\(reply)" }

        public init(label: String, reply: String, style: String = "secondary") {
            self.label = label
            self.reply = reply
            self.style = style
        }
    }

    public let id: String
    public let title: String
    public let summary: String?
    public let kind: String
    public let before: ComparisonSide?
    public let after: ComparisonSide?
    public let badges: [Badge]
    public let recommendation: String?
    public let media: [InlineVisualItem]
    public let targetThreadKey: String?
    public let envName: String?
    public let options: [Option]
    public let questionId: String?
    public let resolvedStatus: String?

    private enum CodingKeys: String, CodingKey {
        case id, title, summary, kind, before, after, badges, recommendation, media
        case targetThreadKey
        case targetThreadKeySnake = "target_thread_key"
        case envName
        case envNameSnake = "env_name"
        case options
        case questionId
        case questionIdSnake = "question_id"
        case resolvedStatus
        case resolvedStatusSnake = "resolved_status"
    }

    public init(
        id: String,
        title: String,
        summary: String? = nil,
        kind: String = "choice",
        before: ComparisonSide? = nil,
        after: ComparisonSide? = nil,
        badges: [Badge] = [],
        recommendation: String? = nil,
        media: [InlineVisualItem] = [],
        targetThreadKey: String? = nil,
        envName: String? = nil,
        options: [Option] = [],
        questionId: String? = nil,
        resolvedStatus: String? = nil
    ) {
        let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedID = id.trimmingCharacters(in: .whitespacesAndNewlines)
        self.id = trimmedID.isEmpty ? trimmedTitle : trimmedID
        self.title = trimmedTitle
        self.summary = Self.cleanString(summary)
        let cleanedKind = Self.cleanString(kind)?.lowercased() ?? "choice"
        self.kind = cleanedKind
        self.before = before
        self.after = after
        self.badges = badges
        self.recommendation = Self.cleanString(recommendation)
        self.media = media
        self.targetThreadKey = Self.cleanString(targetThreadKey)
        self.envName = Self.cleanString(envName)
        self.options = options
        self.questionId = Self.cleanString(questionId)
        self.resolvedStatus = Self.cleanString(resolvedStatus)?.lowercased()
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard let title = Self.cleanString((try? c.decodeIfPresent(String.self, forKey: .title)) ?? nil) else {
            throw DecodingError.dataCorruptedError(forKey: .title, in: c, debugDescription: "DecisionCardItem missing title")
        }
        let rawID = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        let summary = try? c.decodeIfPresent(String.self, forKey: .summary)
        let kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? "choice"
        let before = try? c.decodeIfPresent(ComparisonSide.self, forKey: .before)
        let after = try? c.decodeIfPresent(ComparisonSide.self, forKey: .after)
        let badges = (try? c.decodeIfPresent([Lenient<Badge>].self, forKey: .badges))?.compactMap(\.value) ?? []
        let recommendation = try? c.decodeIfPresent(String.self, forKey: .recommendation)
        let media = (try? c.decodeIfPresent([Lenient<InlineVisualItem>].self, forKey: .media))?.compactMap(\.value) ?? []
        let targetThreadKey = Self.cleanString((try? c.decodeIfPresent(String.self, forKey: .targetThreadKey)) ?? nil)
            ?? Self.cleanString((try? c.decodeIfPresent(String.self, forKey: .targetThreadKeySnake)) ?? nil)
        let envName = Self.cleanString((try? c.decodeIfPresent(String.self, forKey: .envName)) ?? nil)
            ?? Self.cleanString((try? c.decodeIfPresent(String.self, forKey: .envNameSnake)) ?? nil)
        let options = (try? c.decodeIfPresent([Lenient<Option>].self, forKey: .options))?.compactMap(\.value) ?? []
        let questionId = Self.cleanString((try? c.decodeIfPresent(String.self, forKey: .questionId)) ?? nil)
            ?? Self.cleanString((try? c.decodeIfPresent(String.self, forKey: .questionIdSnake)) ?? nil)
        let resolvedStatus = Self.cleanString((try? c.decodeIfPresent(String.self, forKey: .resolvedStatus)) ?? nil)
            ?? Self.cleanString((try? c.decodeIfPresent(String.self, forKey: .resolvedStatusSnake)) ?? nil)
        self.init(
            id: rawID,
            title: title,
            summary: summary,
            kind: kind,
            before: before,
            after: after,
            badges: badges,
            recommendation: recommendation,
            media: media,
            targetThreadKey: targetThreadKey,
            envName: envName,
            options: options,
            questionId: questionId,
            resolvedStatus: resolvedStatus
        )
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(title, forKey: .title)
        try c.encodeIfPresent(summary, forKey: .summary)
        try c.encode(kind, forKey: .kind)
        try c.encodeIfPresent(before, forKey: .before)
        try c.encodeIfPresent(after, forKey: .after)
        if !badges.isEmpty { try c.encode(badges, forKey: .badges) }
        try c.encodeIfPresent(recommendation, forKey: .recommendation)
        if !media.isEmpty { try c.encode(media, forKey: .media) }
        try c.encodeIfPresent(targetThreadKey, forKey: .targetThreadKey)
        try c.encodeIfPresent(envName, forKey: .envName)
        if !options.isEmpty { try c.encode(options, forKey: .options) }
        try c.encodeIfPresent(questionId, forKey: .questionId)
        try c.encodeIfPresent(resolvedStatus, forKey: .resolvedStatus)
    }

    private static func cleanString(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}

// One stored turn, user or assistant text -- plus, on a reply, the names of
// the tools it used and whether each worked (never their arguments or
// results). `sourceName` is the device that sent a user turn
// ("Spencer's G2"), so the phone can say where a message came from when it
// was not this phone.
public struct ConversationMessage: Codable, Sendable, Equatable, Identifiable {
    public enum Role: String, Codable, Sendable {
        case user, assistant
    }

    public let id: String
    public let threadRootId: String?
    public let replyToMessageId: String?
    public let replyToText: String?
    public let replySpans: [ReplySpan]?
    public let inThreadOnly: Bool?
    public let threadDetail: Bool?
    public let autoLinkedThread: Bool?
    public let threadTitle: String?
    public let threadRequestId: String?
    public let threadReplyCount: Int?
    public let threadLastReplyAt: String?
    public let threadLastReplyPreview: String?
    public let threadHasDetail: Bool?
    public let role: Role
    public let text: String
    public let at: Date
    public let sourceNodeId: String?
    public let sourceName: String?
    public let attachments: [ChatAttachment]?
    // The turn this line belongs to (mobile/PROTOCOL.md §3.1, "Recovering a
    // turn"): a phone matches its own send and the reply to it by this.
    public let requestId: String?
    // "failed" on the record main stores when a turn could not finish.
    public let status: String?
    // Optional structured error code (e.g. "budget", "input-limit", "provider-rate-limit").
    public let errorCode: String?
    public let tools: [ConversationTool]?
    // Coding agents dispatched or nudged during this Supervisor reply.
    public let dispatchedAgents: [DispatchedAgentRef]?
    // Inline visual media attached to this assistant reply.
    public let media: [InlineVisualItem]?
    // Structured inline decision cards attached to this assistant reply.
    public let decisionCards: [DecisionCardItem]?

    public var isBudgetError: Bool {
        guard role == .assistant else { return false }
        if let code = errorCode?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           code == "budget" {
            return true
        }
        return text.localizedCaseInsensitiveContains("daily budget")
    }

    public init(id: String, threadRootId: String? = nil, replyToMessageId: String? = nil, replyToText: String? = nil,
                replySpans: [ReplySpan]? = nil,
                inThreadOnly: Bool? = nil, threadDetail: Bool? = nil, autoLinkedThread: Bool? = nil,
                threadTitle: String? = nil, threadRequestId: String? = nil,
                threadReplyCount: Int? = nil, threadLastReplyAt: String? = nil,
                threadLastReplyPreview: String? = nil, threadHasDetail: Bool? = nil,
                role: Role, text: String, at: Date, sourceNodeId: String? = nil, sourceName: String? = nil,
                attachments: [ChatAttachment]? = nil, requestId: String? = nil, status: String? = nil,
                errorCode: String? = nil, tools: [ConversationTool]? = nil,
                dispatchedAgents: [DispatchedAgentRef]? = nil, media: [InlineVisualItem]? = nil,
                decisionCards: [DecisionCardItem]? = nil) {
        self.threadRootId = threadRootId
        self.replyToMessageId = replyToMessageId
        self.replyToText = replyToText
        self.replySpans = replySpans
        self.inThreadOnly = inThreadOnly
        self.threadDetail = threadDetail
        self.autoLinkedThread = autoLinkedThread
        self.threadTitle = threadTitle
        self.threadRequestId = threadRequestId
        self.threadReplyCount = threadReplyCount
        self.threadLastReplyAt = threadLastReplyAt
        self.threadLastReplyPreview = threadLastReplyPreview
        self.threadHasDetail = threadHasDetail
        self.id = id
        self.role = role
        self.text = text
        self.at = at
        self.sourceNodeId = sourceNodeId
        self.sourceName = sourceName
        self.attachments = attachments
        self.requestId = requestId
        self.status = status
        self.errorCode = errorCode
        self.tools = tools
        self.dispatchedAgents = dispatchedAgents
        self.media = media
        self.decisionCards = decisionCards
    }

    private enum CodingKeys: String, CodingKey {
        case id, threadRootId, replyToMessageId, replyToText, replySpans, inThreadOnly, threadDetail, autoLinkedThread
        case threadTitle, threadRequestId, threadReplyCount, threadLastReplyAt, threadLastReplyPreview, threadHasDetail
        case role, text, at, sourceNodeId, sourceName, attachments, requestId, status, errorCode, tools, dispatchedAgents, media
        case decisionCards
        case decisionCardsSnake = "decision_cards"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        threadRootId = try? c.decodeIfPresent(String.self, forKey: .threadRootId)
        replyToMessageId = try? c.decodeIfPresent(String.self, forKey: .replyToMessageId)
        replyToText = try? c.decodeIfPresent(String.self, forKey: .replyToText)
        if let rawSpans = (try? c.decodeIfPresent([Lenient<ReplySpan>].self, forKey: .replySpans)) ?? nil {
            let valid = rawSpans.compactMap(\.value)
            replySpans = valid.isEmpty ? nil : valid
        } else {
            replySpans = nil
        }
        inThreadOnly = try? c.decodeIfPresent(Bool.self, forKey: .inThreadOnly)
        threadDetail = try? c.decodeIfPresent(Bool.self, forKey: .threadDetail)
        autoLinkedThread = try? c.decodeIfPresent(Bool.self, forKey: .autoLinkedThread)
        threadTitle = try? c.decodeIfPresent(String.self, forKey: .threadTitle)
        threadRequestId = try? c.decodeIfPresent(String.self, forKey: .threadRequestId)
        threadReplyCount = try? c.decodeIfPresent(Int.self, forKey: .threadReplyCount)
        threadLastReplyAt = try? c.decodeIfPresent(String.self, forKey: .threadLastReplyAt)
        threadLastReplyPreview = try? c.decodeIfPresent(String.self, forKey: .threadLastReplyPreview)
        threadHasDetail = try? c.decodeIfPresent(Bool.self, forKey: .threadHasDetail)
        id = try c.decode(String.self, forKey: .id)
        role = try c.decode(Role.self, forKey: .role)
        text = try c.decode(String.self, forKey: .text)
        at = try c.decode(Date.self, forKey: .at)
        sourceNodeId = try? c.decodeIfPresent(String.self, forKey: .sourceNodeId)
        sourceName = try? c.decodeIfPresent(String.self, forKey: .sourceName)
        attachments = try? c.decodeIfPresent([ChatAttachment].self, forKey: .attachments)
        requestId = try? c.decodeIfPresent(String.self, forKey: .requestId)
        status = try? c.decodeIfPresent(String.self, forKey: .status)
        errorCode = try? c.decodeIfPresent(String.self, forKey: .errorCode)
        tools = try? c.decodeIfPresent([ConversationTool].self, forKey: .tools)
        if let rawAgents = (try? c.decodeIfPresent([Lenient<DispatchedAgentRef>].self, forKey: .dispatchedAgents)) ?? nil {
            let valid = rawAgents.compactMap(\.value)
            dispatchedAgents = valid.isEmpty ? nil : valid
        } else {
            dispatchedAgents = nil
        }
        if let rawMedia = (try? c.decodeIfPresent([Lenient<InlineVisualItem>].self, forKey: .media)) ?? nil {
            let validMedia = rawMedia.compactMap(\.value)
            media = validMedia.isEmpty ? nil : validMedia
        } else {
            media = nil
        }
        if let rawCards = (try? c.decodeIfPresent([Lenient<DecisionCardItem>].self, forKey: .decisionCards)) ?? nil
            ?? (try? c.decodeIfPresent([Lenient<DecisionCardItem>].self, forKey: .decisionCardsSnake)) ?? nil {
            let validCards = rawCards.compactMap(\.value)
            decisionCards = validCards.isEmpty ? nil : validCards
        } else {
            decisionCards = nil
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(threadRootId, forKey: .threadRootId)
        try c.encodeIfPresent(replyToMessageId, forKey: .replyToMessageId)
        try c.encodeIfPresent(replyToText, forKey: .replyToText)
        try c.encodeIfPresent(replySpans, forKey: .replySpans)
        try c.encodeIfPresent(inThreadOnly, forKey: .inThreadOnly)
        try c.encodeIfPresent(threadDetail, forKey: .threadDetail)
        try c.encodeIfPresent(autoLinkedThread, forKey: .autoLinkedThread)
        try c.encodeIfPresent(threadTitle, forKey: .threadTitle)
        try c.encodeIfPresent(threadRequestId, forKey: .threadRequestId)
        try c.encodeIfPresent(threadReplyCount, forKey: .threadReplyCount)
        try c.encodeIfPresent(threadLastReplyAt, forKey: .threadLastReplyAt)
        try c.encodeIfPresent(threadLastReplyPreview, forKey: .threadLastReplyPreview)
        try c.encodeIfPresent(threadHasDetail, forKey: .threadHasDetail)
        try c.encode(id, forKey: .id)
        try c.encode(role, forKey: .role)
        try c.encode(text, forKey: .text)
        try c.encode(at, forKey: .at)
        try c.encodeIfPresent(sourceNodeId, forKey: .sourceNodeId)
        try c.encodeIfPresent(sourceName, forKey: .sourceName)
        try c.encodeIfPresent(attachments, forKey: .attachments)
        try c.encodeIfPresent(requestId, forKey: .requestId)
        try c.encodeIfPresent(status, forKey: .status)
        try c.encodeIfPresent(errorCode, forKey: .errorCode)
        try c.encodeIfPresent(tools, forKey: .tools)
        try c.encodeIfPresent(dispatchedAgents, forKey: .dispatchedAgents)
        try c.encodeIfPresent(media, forKey: .media)
        try c.encodeIfPresent(decisionCards, forKey: .decisionCards)
    }
}

public struct ConversationTool: Codable, Sendable, Equatable {
    public let name: String
    public let ok: Bool
    // Queued for the owner's approval instead of running (`ok` is then false).
    public let approval: Bool?
    public init(name: String, ok: Bool, approval: Bool? = nil) {
        self.name = name
        self.ok = ok
        self.approval = approval
    }
}

// A turn main is still running in this thread with no client attached.
/// GET /conversations/:thread/turns?ids=… (PROTOCOL.md §3.1): what main knows
/// about each named turn. `state` is queued or running (still on main), done
/// (its reply is in history), failed (a failure record), interrupted (a retry
/// is a new turn), or unknown (never taken: safe to send again with the same
/// id). `active` is every turn main is running in the thread.
public struct TurnStates: Decodable, Sendable, Equatable {
    public struct Turn: Decodable, Sendable, Equatable {
        public let requestId: String
        public let state: String
        public let code: String?
        public init(requestId: String, state: String, code: String? = nil) {
            self.requestId = requestId
            self.state = state
            self.code = code
        }
    }
    public let active: [InFlightTurn]
    public let turns: [Turn]

    public init(active: [InFlightTurn] = [], turns: [Turn] = []) {
        self.active = active
        self.turns = turns
    }

    private enum CodingKeys: String, CodingKey { case active, turns }
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        active = (try? c.decode([InFlightTurn].self, forKey: .active)) ?? []
        turns = (try? c.decode([Turn].self, forKey: .turns)) ?? []
    }

    public func state(of requestID: String) -> String? { turns.first { $0.requestId == requestID }?.state }
}

public struct InFlightTurn: Codable, Sendable, Equatable {
    public let requestId: String
    public let stage: String?
    /// When main took the message (it may have waited in the queue first).
    public let startedAt: Date?
    /// When it began running; its last progress; the action running now.
    /// Absent from mains older than per-turn status.
    public let runningSince: Date?
    public let updatedAt: Date?
    public let tool: String?

    public init(requestId: String, stage: String? = nil, startedAt: Date? = nil,
                runningSince: Date? = nil, updatedAt: Date? = nil, tool: String? = nil) {
        self.requestId = requestId
        self.stage = stage
        self.startedAt = startedAt
        self.runningSince = runningSince
        self.updatedAt = updatedAt
        self.tool = tool
    }
}

// `GET /conversations/:thread/messages` -- oldest first, with `nextBefore`
// naming the id to page back from (nil once the start is reached). A message
// with an unknown role or no id is dropped rather than failing the page: one
// odd record must not blank the whole conversation.
public struct ConversationPage: Decodable, Sendable, Equatable {
    public let thread: String?
    public let messages: [ConversationMessage]
    public let nextBefore: String?
    // Turns still running (newest page only). nil from a main older than
    // turn recovery, which cannot say: the phone then waits for the reply.
    public let inFlight: [InFlightTurn]?

    public init(thread: String?, messages: [ConversationMessage], nextBefore: String?, inFlight: [InFlightTurn]? = nil) {
        self.thread = thread
        self.messages = messages
        self.nextBefore = nextBefore
        self.inFlight = inFlight
    }

    private enum CodingKeys: String, CodingKey { case thread, messages, nextBefore, inFlight }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        thread = try? container.decodeIfPresent(String.self, forKey: .thread)
        nextBefore = try? container.decodeIfPresent(String.self, forKey: .nextBefore)
        let raw = (try? container.decodeIfPresent([Lenient<ConversationMessage>].self, forKey: .messages)) ?? []
        messages = raw.compactMap(\.value)
        inFlight = (try? container.decodeIfPresent([Lenient<InFlightTurn>].self, forKey: .inFlight))?.compactMap(\.value)
    }
}

// Decodes one array element, or nil when that element is malformed, so a
// list can drop a bad entry instead of throwing for the whole payload.
public struct Lenient<T: Decodable & Sendable>: Decodable, Sendable {
    public let value: T?

    public init(from decoder: Decoder) throws {
        value = try? T(from: decoder)
    }
}
