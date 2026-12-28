import Foundation

// MARK: - Helpers

private struct LossyDecodable<Element: Decodable>: Decodable {
    let value: Element?

    init(from decoder: Decoder) throws {
        do {
            value = try Element(from: decoder)
        } catch {
            value = nil
        }
    }
}

private enum CompiledDecisionDecoding {
    static func trimmedString<K: CodingKey>(
        _ container: KeyedDecodingContainer<K>,
        forKey key: K
    ) -> String? {
        guard let raw = try? container.decodeIfPresent(String.self, forKey: key) else {
            return nil
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    static func string<K: CodingKey>(
        _ container: KeyedDecodingContainer<K>,
        forKey key: K,
        default defaultValue: String = ""
    ) -> String {
        trimmedString(container, forKey: key) ?? defaultValue
    }

    static func int<K: CodingKey>(
        _ container: KeyedDecodingContainer<K>,
        forKey key: K
    ) -> Int? {
        if let value = try? container.decodeIfPresent(Int.self, forKey: key) {
            return value
        }
        if let doubleValue = try? container.decodeIfPresent(Double.self, forKey: key) {
            return Int(doubleValue)
        }
        if let raw = try? container.decodeIfPresent(String.self, forKey: key) {
            return Int(raw.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return nil
    }

    static func bool<K: CodingKey>(
        _ container: KeyedDecodingContainer<K>,
        forKey key: K
    ) -> Bool? {
        if let value = try? container.decodeIfPresent(Bool.self, forKey: key) {
            return value
        }
        if let raw = try? container.decodeIfPresent(String.self, forKey: key) {
            switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            case "true", "1", "yes": return true
            case "false", "0", "no": return false
            default: return nil
            }
        }
        return nil
    }

    static func stringArray<K: CodingKey>(
        _ container: KeyedDecodingContainer<K>,
        forKey key: K
    ) -> [String] {
        let items = (try? container.decodeIfPresent([LossyDecodable<String>].self, forKey: key)) ?? []
        return items.compactMap { item in
            guard let raw = item.value else { return nil }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
    }

    static func lossyArray<T: Decodable, K: CodingKey>(
        _ container: KeyedDecodingContainer<K>,
        forKey key: K
    ) -> [T] {
        let items = (try? container.decodeIfPresent([LossyDecodable<T>].self, forKey: key)) ?? []
        return items.compactMap(\.value)
    }
}

// MARK: - CompiledDecision

/// Canonical compiled decision payload (Schema Version 3) produced by the hub's
/// 3-phase Decision Compiler & Zero-Context Critic.
public struct CompiledDecision: Codable, Sendable, Equatable {
    public var version: Int
    public var questionId: String
    public var threadKey: String?
    public var status: String
    public var verdict: String
    public var compiledAt: String
    public var sourceHash: String
    public var project: String
    public var subchannel: String?
    public var title: String
    public var situation: String
    public var blocker: String?
    public var ask: String
    public var goal: String?
    public var pr: CompiledDecisionPR?
    public var options: [CompiledDecisionOption]
    public var recommendation: CompiledDecisionRecommendation
    public var media: [CompiledDecisionMedia]
    public var links: [CompiledDecisionLink]
    public var autoHandle: CompiledDecisionAutoHandle?
    public var critic: CompiledDecisionCritic

    enum CodingKeys: String, CodingKey {
        case version
        case questionId
        case threadKey
        case status
        case verdict
        case compiledAt
        case sourceHash
        case project
        case subchannel
        case title
        case situation
        case blocker
        case ask
        case goal
        case pr
        case options
        case recommendation
        case media
        case links
        case autoHandle
        case critic
    }

    public init(
        version: Int = 3,
        questionId: String = "",
        threadKey: String? = nil,
        status: String = "ready",
        verdict: String = "needs_owner",
        compiledAt: String = "",
        sourceHash: String = "",
        project: String = "",
        subchannel: String? = nil,
        title: String = "",
        situation: String = "",
        blocker: String? = nil,
        ask: String = "",
        goal: String? = nil,
        pr: CompiledDecisionPR? = nil,
        options: [CompiledDecisionOption] = [],
        recommendation: CompiledDecisionRecommendation = CompiledDecisionRecommendation(),
        media: [CompiledDecisionMedia] = [],
        links: [CompiledDecisionLink] = [],
        autoHandle: CompiledDecisionAutoHandle? = nil,
        critic: CompiledDecisionCritic = CompiledDecisionCritic()
    ) {
        self.version = version
        self.questionId = questionId
        self.threadKey = threadKey
        self.status = status
        self.verdict = verdict
        self.compiledAt = compiledAt
        self.sourceHash = sourceHash
        self.project = project
        self.subchannel = subchannel
        self.title = title
        self.situation = situation
        self.blocker = blocker
        self.ask = ask
        self.goal = goal
        self.pr = pr
        self.options = options
        self.recommendation = recommendation
        self.media = media
        self.links = links
        self.autoHandle = autoHandle
        self.critic = critic
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = CompiledDecisionDecoding.int(c, forKey: .version) ?? 3
        questionId = CompiledDecisionDecoding.string(c, forKey: .questionId)
        threadKey = CompiledDecisionDecoding.trimmedString(c, forKey: .threadKey)
        status = CompiledDecisionDecoding.string(c, forKey: .status, default: "ready")
        verdict = CompiledDecisionDecoding.string(c, forKey: .verdict, default: "needs_owner")
        compiledAt = CompiledDecisionDecoding.string(c, forKey: .compiledAt)
        sourceHash = CompiledDecisionDecoding.string(c, forKey: .sourceHash)
        project = CompiledDecisionDecoding.string(c, forKey: .project)
        subchannel = CompiledDecisionDecoding.trimmedString(c, forKey: .subchannel)
        title = CompiledDecisionDecoding.string(c, forKey: .title)
        situation = CompiledDecisionDecoding.string(c, forKey: .situation)
        blocker = CompiledDecisionDecoding.trimmedString(c, forKey: .blocker)
        ask = CompiledDecisionDecoding.string(c, forKey: .ask)
        goal = CompiledDecisionDecoding.trimmedString(c, forKey: .goal)
        pr = try? c.decodeIfPresent(CompiledDecisionPR.self, forKey: .pr)
        options = CompiledDecisionDecoding.lossyArray(c, forKey: .options)
        recommendation = (try? c.decodeIfPresent(CompiledDecisionRecommendation.self, forKey: .recommendation))
            ?? CompiledDecisionRecommendation()
        media = CompiledDecisionDecoding.lossyArray(c, forKey: .media)
        links = CompiledDecisionDecoding.lossyArray(c, forKey: .links)
        autoHandle = try? c.decodeIfPresent(CompiledDecisionAutoHandle.self, forKey: .autoHandle)
        critic = (try? c.decodeIfPresent(CompiledDecisionCritic.self, forKey: .critic))
            ?? CompiledDecisionCritic()
    }

    /// True iff this compiled decision should appear in the owner-facing Inbox and Briefs.
    /// Cards in `"enriching"` or `"auto_handled"` or with non-owner verdicts are hidden.
    public var isVisibleInInbox: Bool {
        let normalizedStatus = status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let normalizedVerdict = verdict.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard normalizedStatus == "ready" || normalizedStatus == "unreachable" else {
            return false
        }
        return normalizedVerdict == "needs_owner"
    }

    /// Shared visibility gate for compiled/projected cards when checking Inbox counts or rows.
    /// Returns `false` when `status` is `"enriching"` or `"auto_handled"`, or when `needsYou == false`.
    public static func isVisibleCompiledCard(status: String?, needsYou: Bool?) -> Bool {
        SupervisorAttentionCounting.isVisibleCompiledCard(status: status, needsYou: needsYou)
    }
}

// MARK: - Sub-Models

public struct CompiledDecisionPR: Codable, Sendable, Equatable {
    public var ref: String
    public var repo: String
    public var number: Int
    public var url: String
    public var title: String?
    public var state: String?
    public var isDraft: Bool?
    public var headRef: String?
    public var baseRef: String?
    public var ciState: String?
    public var mergeStateStatus: String?
    public var reviewDecision: String?
    public var unresolvedThreads: Int?
    public var userStory: String?
    public var diffSummary: String?

    enum CodingKeys: String, CodingKey {
        case ref
        case repo
        case number
        case url
        case title
        case state
        case isDraft
        case headRef
        case baseRef
        case ciState
        case mergeStateStatus
        case reviewDecision
        case unresolvedThreads
        case userStory
        case diffSummary
    }

    public init(
        ref: String = "",
        repo: String = "",
        number: Int = 0,
        url: String = "",
        title: String? = nil,
        state: String? = nil,
        isDraft: Bool? = nil,
        headRef: String? = nil,
        baseRef: String? = nil,
        ciState: String? = nil,
        mergeStateStatus: String? = nil,
        reviewDecision: String? = nil,
        unresolvedThreads: Int? = nil,
        userStory: String? = nil,
        diffSummary: String? = nil
    ) {
        self.ref = ref
        self.repo = repo
        self.number = number
        self.url = url
        self.title = title
        self.state = state
        self.isDraft = isDraft
        self.headRef = headRef
        self.baseRef = baseRef
        self.ciState = ciState
        self.mergeStateStatus = mergeStateStatus
        self.reviewDecision = reviewDecision
        self.unresolvedThreads = unresolvedThreads
        self.userStory = userStory
        self.diffSummary = diffSummary
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedRepo = CompiledDecisionDecoding.string(c, forKey: .repo)
        let decodedNumber = CompiledDecisionDecoding.int(c, forKey: .number) ?? 0
        let decodedRef = CompiledDecisionDecoding.trimmedString(c, forKey: .ref)
        let decodedURL = CompiledDecisionDecoding.string(c, forKey: .url)
        let decodedTitle = CompiledDecisionDecoding.trimmedString(c, forKey: .title)
        if decodedRef == nil, decodedRepo.isEmpty, decodedNumber <= 0, decodedURL.isEmpty, decodedTitle == nil {
            throw DecodingError.dataCorruptedError(forKey: .ref, in: c, debugDescription: "PR with no ref, repo, number, url, or title")
        }
        if let decodedRef {
            ref = decodedRef
        } else if !decodedRepo.isEmpty, decodedNumber > 0 {
            ref = "\(decodedRepo)#\(decodedNumber)"
        } else {
            ref = ""
        }
        repo = decodedRepo
        number = decodedNumber
        url = decodedURL
        title = decodedTitle
        state = CompiledDecisionDecoding.trimmedString(c, forKey: .state)
        isDraft = CompiledDecisionDecoding.bool(c, forKey: .isDraft)
        headRef = CompiledDecisionDecoding.trimmedString(c, forKey: .headRef)
        baseRef = CompiledDecisionDecoding.trimmedString(c, forKey: .baseRef)
        ciState = CompiledDecisionDecoding.trimmedString(c, forKey: .ciState)
        mergeStateStatus = CompiledDecisionDecoding.trimmedString(c, forKey: .mergeStateStatus)
        reviewDecision = CompiledDecisionDecoding.trimmedString(c, forKey: .reviewDecision)
        unresolvedThreads = CompiledDecisionDecoding.int(c, forKey: .unresolvedThreads)
        userStory = CompiledDecisionDecoding.trimmedString(c, forKey: .userStory)
        diffSummary = CompiledDecisionDecoding.trimmedString(c, forKey: .diffSummary)
    }
}

public struct CompiledDecisionOption: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var value: String
    public var label: String
    public var summary: String
    public var tradeoffs: String
    public var consequence: String
    public var after: String
    public var undo: String?
    public var undoHow: String?
    public var adminBypass: Bool
    public var recommended: Bool
    public var recommendedBecause: String?
    public var requiresInput: Bool
    public var inputPrompt: String?

    enum CodingKeys: String, CodingKey {
        case id
        case value
        case label
        case summary
        case tradeoffs
        case consequence
        case after
        case undo
        case undoHow
        case adminBypass
        case recommended
        case recommendedBecause
        case requiresInput
        case inputPrompt
    }

    public init(
        id: String = "",
        value: String = "",
        label: String = "",
        summary: String = "",
        tradeoffs: String = "",
        consequence: String = "",
        after: String = "",
        undo: String? = nil,
        undoHow: String? = nil,
        adminBypass: Bool = false,
        recommended: Bool = false,
        recommendedBecause: String? = nil,
        requiresInput: Bool = false,
        inputPrompt: String? = nil
    ) {
        self.id = id.isEmpty ? (value.isEmpty ? label : value) : id
        self.value = value
        self.label = label
        self.summary = summary
        self.tradeoffs = tradeoffs
        self.consequence = consequence
        self.after = after
        self.undo = undo
        self.undoHow = undoHow
        self.adminBypass = adminBypass
        self.recommended = recommended
        self.recommendedBecause = recommendedBecause
        self.requiresInput = requiresInput
        self.inputPrompt = inputPrompt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawValue = CompiledDecisionDecoding.trimmedString(c, forKey: .value)
        let rawLabel = CompiledDecisionDecoding.trimmedString(c, forKey: .label)
        guard let primary = rawValue ?? rawLabel else {
            throw DecodingError.dataCorruptedError(forKey: .value, in: c, debugDescription: "option with no value or label")
        }
        let resolvedValue = rawValue ?? primary
        let resolvedLabel = rawLabel ?? primary
        let resolvedId = CompiledDecisionDecoding.trimmedString(c, forKey: .id) ?? resolvedValue

        id = resolvedId
        value = resolvedValue
        label = resolvedLabel
        summary = CompiledDecisionDecoding.string(c, forKey: .summary)
        tradeoffs = CompiledDecisionDecoding.string(c, forKey: .tradeoffs)
        consequence = CompiledDecisionDecoding.string(c, forKey: .consequence)
        after = CompiledDecisionDecoding.string(c, forKey: .after)
        undo = CompiledDecisionDecoding.trimmedString(c, forKey: .undo)
        undoHow = CompiledDecisionDecoding.trimmedString(c, forKey: .undoHow)
        adminBypass = CompiledDecisionDecoding.bool(c, forKey: .adminBypass) ?? false
        recommended = CompiledDecisionDecoding.bool(c, forKey: .recommended) ?? false
        recommendedBecause = CompiledDecisionDecoding.trimmedString(c, forKey: .recommendedBecause)
        requiresInput = CompiledDecisionDecoding.bool(c, forKey: .requiresInput) ?? false
        inputPrompt = CompiledDecisionDecoding.trimmedString(c, forKey: .inputPrompt)
    }
}

public struct CompiledDecisionRecommendation: Codable, Sendable, Equatable {
    public var optionValue: String?
    public var label: String?
    public var rationale: String?
    public var confidence: String

    enum CodingKeys: String, CodingKey {
        case optionValue
        case label
        case rationale
        case confidence
    }

    public init(
        optionValue: String? = nil,
        label: String? = nil,
        rationale: String? = nil,
        confidence: String = "none"
    ) {
        self.optionValue = optionValue
        self.label = label
        self.rationale = rationale
        self.confidence = confidence
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        optionValue = CompiledDecisionDecoding.trimmedString(c, forKey: .optionValue)
        label = CompiledDecisionDecoding.trimmedString(c, forKey: .label)
        rationale = CompiledDecisionDecoding.trimmedString(c, forKey: .rationale)
        confidence = CompiledDecisionDecoding.string(c, forKey: .confidence, default: "none")
    }
}

public struct CompiledDecisionMedia: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var mediaId: String?
    public var kind: String
    public var mediaType: String
    public var mimeType: String
    public var label: String
    public var url: String
    public var tailscaleUrl: String?
    public var previewUrl: String?
    public var localPathHash: String?
    public var byteSize: Int?
    public var pairGroupId: String?

    enum CodingKeys: String, CodingKey {
        case id
        case mediaId
        case kind
        case mediaType
        case mimeType
        case label
        case url
        case tailscaleUrl
        case previewUrl
        case localPathHash
        case byteSize
        case pairGroupId
    }

    public init(
        id: String = "",
        mediaId: String? = nil,
        kind: String = "screenshot",
        mediaType: String = "image",
        mimeType: String = "",
        label: String = "",
        url: String = "",
        tailscaleUrl: String? = nil,
        previewUrl: String? = nil,
        localPathHash: String? = nil,
        byteSize: Int? = nil,
        pairGroupId: String? = nil
    ) {
        self.id = id.isEmpty ? (mediaId ?? url) : id
        self.mediaId = mediaId
        self.kind = kind
        self.mediaType = mediaType
        self.mimeType = mimeType
        self.label = label
        self.url = url
        self.tailscaleUrl = tailscaleUrl
        self.previewUrl = previewUrl
        self.localPathHash = localPathHash
        self.byteSize = byteSize
        self.pairGroupId = pairGroupId
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedMediaId = CompiledDecisionDecoding.trimmedString(c, forKey: .mediaId)
        let decodedURL = CompiledDecisionDecoding.string(c, forKey: .url)
        let decodedTailscaleURL = CompiledDecisionDecoding.trimmedString(c, forKey: .tailscaleUrl)
        let decodedPreviewURL = CompiledDecisionDecoding.trimmedString(c, forKey: .previewUrl)
        if decodedURL.isEmpty, decodedTailscaleURL == nil, decodedPreviewURL == nil {
            throw DecodingError.dataCorruptedError(forKey: .url, in: c, debugDescription: "media with no url")
        }
        let decodedId = CompiledDecisionDecoding.trimmedString(c, forKey: .id)
            ?? decodedMediaId
            ?? (decodedURL.isEmpty ? (decodedPreviewURL ?? decodedTailscaleURL ?? "") : decodedURL)
        let decodedKind = CompiledDecisionDecoding.string(c, forKey: .kind, default: "screenshot")
        let decodedMimeType = CompiledDecisionDecoding.string(c, forKey: .mimeType)
        let explicitMediaType = CompiledDecisionDecoding.trimmedString(c, forKey: .mediaType)

        id = decodedId
        mediaId = decodedMediaId
        kind = decodedKind
        mimeType = decodedMimeType
        mediaType = explicitMediaType ?? Self.inferMediaType(mimeType: decodedMimeType, kind: decodedKind)
        label = CompiledDecisionDecoding.string(c, forKey: .label)
        url = decodedURL
        tailscaleUrl = decodedTailscaleURL
        previewUrl = decodedPreviewURL
        localPathHash = CompiledDecisionDecoding.trimmedString(c, forKey: .localPathHash)
        byteSize = CompiledDecisionDecoding.int(c, forKey: .byteSize)
        pairGroupId = CompiledDecisionDecoding.trimmedString(c, forKey: .pairGroupId)
    }

    /// Resolves the best preview URL (`previewUrl` -> `tailscaleUrl` -> `url`) against `baseURL`
    /// and validates it using `TailscaleURLPolicy`.
    public func preferredPreviewURL(relativeTo baseURL: URL? = nil) -> URL? {
        for candidate in [previewUrl, tailscaleUrl, url].compactMap({ $0 }) {
            if let resolved = TailscaleURLPolicy.resolveAndValidatePreviewURL(candidate, relativeTo: baseURL) {
                return resolved
            }
        }
        return nil
    }

    private static func inferMediaType(mimeType: String, kind: String) -> String {
        let lowerMime = mimeType.lowercased()
        if lowerMime.hasPrefix("video/") { return "video" }
        if lowerMime.hasPrefix("text/html") { return "html" }
        let lowerKind = kind.lowercased()
        if lowerKind == "video" { return "video" }
        if lowerKind == "html" { return "html" }
        return "image"
    }
}

public struct CompiledDecisionLink: Codable, Sendable, Equatable {
    public var label: String
    public var url: String
    public var kind: String

    enum CodingKeys: String, CodingKey {
        case label
        case url
        case kind
    }

    public init(label: String = "", url: String = "", kind: String = "other") {
        self.label = label
        self.url = url
        self.kind = kind
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard let decodedURL = CompiledDecisionDecoding.trimmedString(c, forKey: .url) else {
            throw DecodingError.dataCorruptedError(forKey: .url, in: c, debugDescription: "link with no url")
        }
        label = CompiledDecisionDecoding.trimmedString(c, forKey: .label) ?? decodedURL
        url = decodedURL
        kind = CompiledDecisionDecoding.string(c, forKey: .kind, default: "other")
    }
}

public struct CompiledDecisionAutoHandle: Codable, Sendable, Equatable {
    public var eligible: Bool
    public var action: String?
    public var reason: String?
    public var crossedRedLine: Bool
    public var redLineCode: String?
    public var executedAt: String?
    public var executionDetail: String?

    enum CodingKeys: String, CodingKey {
        case eligible
        case action
        case reason
        case crossedRedLine
        case redLineCode
        case executedAt
        case executionDetail
    }

    public init(
        eligible: Bool = false,
        action: String? = nil,
        reason: String? = nil,
        crossedRedLine: Bool = false,
        redLineCode: String? = nil,
        executedAt: String? = nil,
        executionDetail: String? = nil
    ) {
        self.eligible = eligible
        self.action = action
        self.reason = reason
        self.crossedRedLine = crossedRedLine
        self.redLineCode = redLineCode
        self.executedAt = executedAt
        self.executionDetail = executionDetail
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        eligible = CompiledDecisionDecoding.bool(c, forKey: .eligible) ?? false
        action = CompiledDecisionDecoding.trimmedString(c, forKey: .action)
        reason = CompiledDecisionDecoding.trimmedString(c, forKey: .reason)
        crossedRedLine = CompiledDecisionDecoding.bool(c, forKey: .crossedRedLine) ?? false
        redLineCode = CompiledDecisionDecoding.trimmedString(c, forKey: .redLineCode)
        executedAt = CompiledDecisionDecoding.trimmedString(c, forKey: .executedAt)
        executionDetail = CompiledDecisionDecoding.trimmedString(c, forKey: .executionDetail)
    }
}

public struct CompiledDecisionCriticScores: Codable, Sendable, Equatable {
    public var selfContained: Int
    public var prContext: Int
    public var mediaAccessible: Int
    public var optionsClear: Int
    public var noNoise: Int

    enum CodingKeys: String, CodingKey {
        case selfContained
        case prContext
        case mediaAccessible
        case optionsClear
        case noNoise
    }

    public init(
        selfContained: Int = 0,
        prContext: Int = 0,
        mediaAccessible: Int = 0,
        optionsClear: Int = 0,
        noNoise: Int = 0
    ) {
        self.selfContained = selfContained
        self.prContext = prContext
        self.mediaAccessible = mediaAccessible
        self.optionsClear = optionsClear
        self.noNoise = noNoise
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        selfContained = CompiledDecisionDecoding.int(c, forKey: .selfContained) ?? 0
        prContext = CompiledDecisionDecoding.int(c, forKey: .prContext) ?? 0
        mediaAccessible = CompiledDecisionDecoding.int(c, forKey: .mediaAccessible) ?? 0
        optionsClear = CompiledDecisionDecoding.int(c, forKey: .optionsClear) ?? 0
        noNoise = CompiledDecisionDecoding.int(c, forKey: .noNoise) ?? 0
    }
}

public struct CompiledDecisionCritic: Codable, Sendable, Equatable {
    public var passed: Bool
    public var passNumber: Int
    public var gradedAt: String
    public var scores: CompiledDecisionCriticScores
    public var failedGates: [String]
    public var issues: [String]
    public var selfFetchAttempted: Bool
    public var askBackAttempted: Bool
    public var askBackCount: Int
    public var askBackRoute: String?
    public var askBackAt: String?
    public var askBackQuestion: String?
    public var askBackDeadlineAt: String?

    enum CodingKeys: String, CodingKey {
        case passed
        case passNumber
        case gradedAt
        case scores
        case failedGates
        case issues
        case selfFetchAttempted
        case askBackAttempted
        case askBackCount
        case askBackRoute
        case askBackAt
        case askBackQuestion
        case askBackDeadlineAt
    }

    public init(
        passed: Bool = false,
        passNumber: Int = 0,
        gradedAt: String = "",
        scores: CompiledDecisionCriticScores = CompiledDecisionCriticScores(),
        failedGates: [String] = [],
        issues: [String] = [],
        selfFetchAttempted: Bool = false,
        askBackAttempted: Bool = false,
        askBackCount: Int = 0,
        askBackRoute: String? = nil,
        askBackAt: String? = nil,
        askBackQuestion: String? = nil,
        askBackDeadlineAt: String? = nil
    ) {
        self.passed = passed
        self.passNumber = passNumber
        self.gradedAt = gradedAt
        self.scores = scores
        self.failedGates = failedGates
        self.issues = issues
        self.selfFetchAttempted = selfFetchAttempted
        self.askBackAttempted = askBackAttempted
        self.askBackCount = askBackCount
        self.askBackRoute = askBackRoute
        self.askBackAt = askBackAt
        self.askBackQuestion = askBackQuestion
        self.askBackDeadlineAt = askBackDeadlineAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        passed = CompiledDecisionDecoding.bool(c, forKey: .passed) ?? false
        passNumber = CompiledDecisionDecoding.int(c, forKey: .passNumber) ?? 0
        gradedAt = CompiledDecisionDecoding.string(c, forKey: .gradedAt)
        scores = (try? c.decodeIfPresent(CompiledDecisionCriticScores.self, forKey: .scores))
            ?? CompiledDecisionCriticScores()
        failedGates = CompiledDecisionDecoding.stringArray(c, forKey: .failedGates)
        issues = CompiledDecisionDecoding.stringArray(c, forKey: .issues)
        selfFetchAttempted = CompiledDecisionDecoding.bool(c, forKey: .selfFetchAttempted) ?? false
        askBackAttempted = CompiledDecisionDecoding.bool(c, forKey: .askBackAttempted) ?? false
        askBackCount = CompiledDecisionDecoding.int(c, forKey: .askBackCount) ?? 0
        askBackRoute = CompiledDecisionDecoding.trimmedString(c, forKey: .askBackRoute)
        askBackAt = CompiledDecisionDecoding.trimmedString(c, forKey: .askBackAt)
        askBackQuestion = CompiledDecisionDecoding.trimmedString(c, forKey: .askBackQuestion)
        askBackDeadlineAt = CompiledDecisionDecoding.trimmedString(c, forKey: .askBackDeadlineAt)
    }
}
