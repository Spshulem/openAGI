import Foundation

// GET /fleet/api/portfolio — canonical live Supervisor portfolio across all
// projects (src/fleet/portfolio.js, src/fleet/routes.js), plus Owner Requests
// Ledger (GET /fleet/api/requests) and Supervisor Reasoning Effort
// (GET/POST /conversations/supervisor/reasoning-effort).
//
// NOTE: This file is compiled into both `OpenAGI` and `OpenAGIWidget`.
// Keep it strictly Foundation-only (no SwiftUI, no SupervisorChannelsKit).

enum FleetPortfolioLinkHelper {
    static func clean(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    static func shortPRRef(_ ref: String?) -> String? {
        guard let cleanRef = clean(ref) else { return nil }
        if let hashIndex = cleanRef.lastIndex(of: "#") {
            let suffix = String(cleanRef[hashIndex...])
            if suffix.count > 1 { return "PR \(suffix)" }
        }
        return cleanRef
    }

    static func githubPRURL(ref: String?, explicitURL: String?, fallbackRepo: String? = nil) -> URL? {
        func parseExplicit(_ raw: String?) -> (repo: String, number: Int, url: URL)? {
            guard let cleanURL = clean(raw),
                  let regex = try? NSRegularExpression(
                    pattern: #"^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/(\d+)(?:[/?#].*)?$"#
                  ),
                  let match = regex.firstMatch(in: cleanURL, range: NSRange(cleanURL.startIndex..., in: cleanURL)),
                  let repoRange = Range(match.range(at: 1), in: cleanURL),
                  let numRange = Range(match.range(at: 2), in: cleanURL),
                  let num = Int(cleanURL[numRange]), num > 0,
                  let parsed = URL(string: cleanURL) else {
                return nil
            }
            return (String(cleanURL[repoRange]), num, parsed)
        }

        let explicit = parseExplicit(explicitURL)
        guard let cleanRef = clean(ref) else {
            return explicit?.url
        }
        if let refAsURL = parseExplicit(cleanRef) {
            return refAsURL.url
        }

        let stripped: String = {
            let lower = cleanRef.lowercased()
            if lower.hasPrefix("pull request ") {
                return String(cleanRef.dropFirst("pull request ".count)).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if lower.hasPrefix("pr ") {
                return String(cleanRef.dropFirst("pr ".count)).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            return cleanRef
        }()

        let parts = stripped.split(separator: "#", maxSplits: 1).map(String.init)
        if parts.count == 2 {
            let numStr = parts[1].trimmingCharacters(in: .whitespacesAndNewlines)
            guard let num = Int(numStr), num > 0 else { return nil }
            let rawRepo = parts[0].trimmingCharacters(in: .whitespacesAndNewlines)
            if rawRepo.contains("/"),
               rawRepo.range(of: #"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"#, options: .regularExpression) != nil {
                // Qualified owner/repo#N always wins over a stale/wrong-repo explicitURL.
                if let explicit,
                   explicit.number == num,
                   explicit.repo.lowercased() == rawRepo.lowercased() {
                    return explicit.url
                }
                return URL(string: "https://github.com/\(rawRepo)/pull/\(num)")
            }
            // Bare #N: only reuse explicitURL if its PR number matches N.
            if let explicit, explicit.number == num {
                return explicit.url
            }
            if let repo = clean(fallbackRepo),
               repo.range(of: #"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"#, options: .regularExpression) != nil {
                return URL(string: "https://github.com/\(repo)/pull/\(num)")
            }
        }
        return nil
    }
}

public struct FleetPortfolioCounts: Codable, Sendable, Equatable {
    public var running: Int
    public var waitingCi: Int
    public var needsYou: Int
    public var orphanedNeedsHuman: Int
    public var stalled: Int
    public var done: Int
    public var total: Int
    public var activeWork: Int
    public var blocked: Int?
    public var openPrs: Int?
    public var agentWork: Int?
    public var prNotReady: Int?

    public init(
        running: Int = 0,
        waitingCi: Int = 0,
        needsYou: Int = 0,
        orphanedNeedsHuman: Int = 0,
        stalled: Int = 0,
        done: Int = 0,
        total: Int = 0,
        activeWork: Int = 0,
        blocked: Int? = nil,
        openPrs: Int? = nil,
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
        self.blocked = blocked
        self.openPrs = openPrs
        self.agentWork = agentWork
        self.prNotReady = prNotReady
    }

    private enum CodingKeys: String, CodingKey {
        case running, waitingCi, needsYou, orphanedNeedsHuman, stalled, done, total, activeWork
        case blocked, openPrs, agentWork, prNotReady
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        running = c.lenient(Int.self, .running) ?? 0
        waitingCi = c.lenient(Int.self, .waitingCi) ?? 0
        needsYou = c.lenient(Int.self, .needsYou) ?? 0
        orphanedNeedsHuman = c.lenient(Int.self, .orphanedNeedsHuman) ?? 0
        stalled = c.lenient(Int.self, .stalled) ?? 0
        done = c.lenient(Int.self, .done) ?? 0
        total = c.lenient(Int.self, .total) ?? 0
        activeWork = c.lenient(Int.self, .activeWork) ?? 0
        blocked = c.lenient(Int.self, .blocked)
        openPrs = c.lenient(Int.self, .openPrs)
        agentWork = c.lenient(Int.self, .agentWork)
        prNotReady = c.lenient(Int.self, .prNotReady)
    }
}

public struct FleetPortfolioQuestion: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var kind: String?
    public var title: String
    public var threadKey: String?
    public var prRef: String?
    public var createdAt: String?
    public var body: String?
    public var goal: String?
    public var recommendation: String?
    public var options: [String]?

    public init(
        id: String,
        kind: String? = nil,
        title: String = "",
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

    private enum CodingKeys: String, CodingKey {
        case id, kind, title, threadKey, prRef, createdAt, body, goal, recommendation, options
    }

    private enum AliasKeys: String, CodingKey {
        case context
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let alias = try? decoder.container(keyedBy: AliasKeys.self)
        let decodedID = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .id))
        id = decodedID ?? UUID().uuidString
        kind = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .kind))
        title = c.lenient(String.self, .title) ?? ""
        threadKey = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .threadKey))
        prRef = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .prRef))
        createdAt = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .createdAt))
        body = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .body))
        let directGoal = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .goal))
        let aliasContext = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .context))
        goal = directGoal ?? aliasContext
        recommendation = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .recommendation))
        if c.contains(.options), (try? c.decodeNil(forKey: .options)) != true {
            options = c.lenientList(String.self, .options)
                .compactMap { FleetPortfolioLinkHelper.clean($0) }
        } else {
            options = nil
        }
    }
}

public struct FleetPortfolioThread: Codable, Sendable, Equatable, Identifiable {
    public var id: String {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? (title ?? "thread") : trimmed
    }
    public var key: String
    public var title: String?
    public var state: String?
    public var reason: String?
    public var prRef: String?
    public var hasOpenQuestion: Bool
    public var muted: Bool
    public var lastActivityAt: String?

    public init(
        key: String,
        title: String? = nil,
        state: String? = nil,
        reason: String? = nil,
        prRef: String? = nil,
        hasOpenQuestion: Bool = false,
        muted: Bool = false,
        lastActivityAt: String? = nil
    ) {
        self.key = key
        self.title = title
        self.state = state
        self.reason = reason
        self.prRef = prRef
        self.hasOpenQuestion = hasOpenQuestion
        self.muted = muted
        self.lastActivityAt = lastActivityAt
    }

    private enum CodingKeys: String, CodingKey {
        case key, title, state, reason, prRef, hasOpenQuestion, muted, lastActivityAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        key = c.lenient(String.self, .key) ?? ""
        title = c.lenient(String.self, .title)
        state = c.lenient(String.self, .state)
        reason = c.lenient(String.self, .reason)
        prRef = c.lenient(String.self, .prRef)
        hasOpenQuestion = c.lenient(Bool.self, .hasOpenQuestion) ?? false
        muted = c.lenient(Bool.self, .muted) ?? false
        lastActivityAt = c.lenient(String.self, .lastActivityAt)
    }
}

public struct FleetPortfolioActiveWork: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var goal: String
    public var nextAction: String?
    public var permittedNudges: String?
    public var ownerThreadKey: String?
    public var prRef: String?
    public var state: String?
    public var blocker: String?
    public var urgency: String?

    public init(
        id: String,
        goal: String = "",
        nextAction: String? = nil,
        permittedNudges: String? = nil,
        ownerThreadKey: String? = nil,
        prRef: String? = nil,
        state: String? = nil,
        blocker: String? = nil,
        urgency: String? = nil
    ) {
        self.id = id
        self.goal = goal
        self.nextAction = nextAction
        self.permittedNudges = permittedNudges
        self.ownerThreadKey = ownerThreadKey
        self.prRef = prRef
        self.state = state
        self.blocker = blocker
        self.urgency = urgency
    }

    private enum CodingKeys: String, CodingKey {
        case id, goal, nextAction, permittedNudges, ownerThreadKey, prRef
        case state, blocker, urgency
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedID = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .id))
        id = decodedID ?? UUID().uuidString
        goal = c.lenient(String.self, .goal) ?? ""
        nextAction = c.lenient(String.self, .nextAction)
        permittedNudges = c.lenient(String.self, .permittedNudges)
        ownerThreadKey = c.lenient(String.self, .ownerThreadKey)
        prRef = c.lenient(String.self, .prRef)
        state = c.lenient(String.self, .state)
        blocker = c.lenient(String.self, .blocker)
        urgency = c.lenient(String.self, .urgency)
    }
}

public struct FleetPortfolioPR: Codable, Sendable, Equatable, Identifiable {
    public var id: String {
        let trimmedRef = (ref ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedRef.isEmpty { return trimmedRef }
        if let url, !url.isEmpty { return url }
        if let number { return "#\(number)" }
        return title ?? "pr"
    }
    public var ref: String?
    public var number: Int?
    public var title: String?
    public var url: String?
    public var state: String?
    public var ciStatus: String?
    public var threadKey: String?

    public init(
        ref: String? = nil,
        number: Int? = nil,
        title: String? = nil,
        url: String? = nil,
        state: String? = nil,
        ciStatus: String? = nil,
        threadKey: String? = nil
    ) {
        self.ref = ref
        self.number = number
        self.title = title
        self.url = url
        self.state = state
        self.ciStatus = ciStatus
        self.threadKey = threadKey
    }

    private enum CodingKeys: String, CodingKey {
        case ref, number, title, url, state, ciStatus, threadKey
    }

    private enum AliasKeys: String, CodingKey {
        case prRef, ci, ciState
    }

    public init(from decoder: Decoder) throws {
        if let single = try? decoder.singleValueContainer(),
           let rawRef = try? single.decode(String.self) {
            let trimmed = rawRef.trimmingCharacters(in: .whitespacesAndNewlines)
            ref = trimmed.isEmpty ? nil : trimmed
            number = nil
            title = nil
            url = nil
            state = nil
            ciStatus = nil
            threadKey = nil
            return
        }
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let alias = try? decoder.container(keyedBy: AliasKeys.self)
        let directRef = c.lenient(String.self, .ref)
        let aliasRef = alias?.lenient(String.self, .prRef)
        ref = directRef ?? aliasRef
        number = c.lenient(Int.self, .number)
        title = c.lenient(String.self, .title)
        url = c.lenient(String.self, .url)
        state = c.lenient(String.self, .state)
        let directCI = c.lenient(String.self, .ciStatus)
        let aliasCI = alias?.lenient(String.self, .ci)
        let aliasCIState = alias?.lenient(String.self, .ciState)
        ciStatus = directCI ?? aliasCI ?? aliasCIState
        threadKey = c.lenient(String.self, .threadKey)
    }

    public var shortRef: String? {
        if let short = FleetPortfolioLinkHelper.shortPRRef(ref) { return short }
        if let number, number > 0 { return "PR #\(number)" }
        return FleetPortfolioLinkHelper.clean(title)
    }

    public var githubURL: URL? {
        FleetPortfolioLinkHelper.githubPRURL(ref: ref, explicitURL: url)
    }
}

public struct FleetPortfolioBlockedItem: Codable, Sendable, Equatable, Identifiable {
    public var id: String {
        if let tk = FleetPortfolioLinkHelper.clean(threadKey) { return tk }
        if let pr = FleetPortfolioLinkHelper.clean(prRef) { return "pr:\(pr.lowercased())" }
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return cleanTitle.isEmpty ? "blocked-item" : cleanTitle.lowercased()
    }
    public var threadKey: String?
    public var title: String
    public var prRef: String?
    public var prUrl: String?
    public var state: String?
    public var reason: String?
    public var recommendedAction: String?
    public var lastActivityAt: String?
    public var remediationStatus: String?
    public var failureKind: String?
    public var goal: String?
    public var blockerDetail: String?
    public var supervisorTried: String?
    public var nextRetryAt: String?
    public var attempts: Int?

    public init(
        threadKey: String? = nil,
        title: String,
        prRef: String? = nil,
        prUrl: String? = nil,
        state: String? = nil,
        reason: String? = nil,
        recommendedAction: String? = nil,
        lastActivityAt: String? = nil,
        remediationStatus: String? = nil,
        failureKind: String? = nil,
        goal: String? = nil,
        blockerDetail: String? = nil,
        supervisorTried: String? = nil,
        nextRetryAt: String? = nil,
        attempts: Int? = nil
    ) {
        self.threadKey = threadKey
        self.title = title
        self.prRef = prRef
        self.prUrl = prUrl
        self.state = state
        self.reason = reason
        self.recommendedAction = recommendedAction
        self.lastActivityAt = lastActivityAt
        self.remediationStatus = remediationStatus
        self.failureKind = failureKind
        self.goal = goal
        self.blockerDetail = blockerDetail
        self.supervisorTried = supervisorTried
        self.nextRetryAt = nextRetryAt
        self.attempts = attempts
    }

    private enum CodingKeys: String, CodingKey {
        case threadKey, title, prRef, prUrl, state, reason, recommendedAction, lastActivityAt
        case remediationStatus, failureKind
        case goal, blockerDetail, supervisorTried, nextRetryAt, attempts
    }

    private enum AliasKeys: String, CodingKey {
        case key, name, threadTitle, pr, prURL, status, blocker, summary, detail, nextAction, action, updatedAt, at
        case remediation_status, remediationState, failure_kind
        case blocker_detail, supervisor_tried, next_retry_at, retryAttempts, retry_attempts
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let alias = try? decoder.container(keyedBy: AliasKeys.self)

        let rawThreadKey = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .threadKey))
        let altKey = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .key))
        let resolvedThreadKey = rawThreadKey ?? altKey

        let rawTitle = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .title))
        let altName = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .name))
        let altThreadTitle = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .threadTitle))
        let titlePrimary = rawTitle ?? altName
        let titleFallback = altThreadTitle ?? resolvedThreadKey
        let resolvedTitle = titlePrimary ?? titleFallback ?? "(blocked item)"

        let rawPrRef = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .prRef))
        let altPr = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .pr))
        let resolvedPrRef = rawPrRef ?? altPr

        let rawPrUrl = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .prUrl))
        let altPrURL = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .prURL))
        let resolvedPrUrl = rawPrUrl ?? altPrURL

        let rawState = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .state))
        let altStatus = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .status))
        let resolvedState = rawState ?? altStatus

        let rawReason = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .reason))
        let altBlocker = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .blocker))
        let altSummary = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .summary))
        let altDetail = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .detail))
        let reasonPrimary = rawReason ?? altBlocker
        let reasonSecondary = altSummary ?? altDetail
        let resolvedReason = reasonPrimary ?? reasonSecondary

        let rawRec = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .recommendedAction))
        let altNext = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .nextAction))
        let altAction = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .action))
        let recPrimary = rawRec ?? altNext
        let resolvedRec = recPrimary ?? altAction

        let rawLast = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .lastActivityAt))
        let altUpdated = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .updatedAt))
        let altAt = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .at))
        let lastPrimary = rawLast ?? altUpdated
        let resolvedLast = lastPrimary ?? altAt

        let rawRemediation = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .remediationStatus))
        let altRemediationSnake = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .remediation_status))
        let altRemediationState = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .remediationState))
        let resolvedRemediation = rawRemediation ?? altRemediationSnake ?? altRemediationState

        let rawFailureKind = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .failureKind))
        let altFailureKindSnake = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .failure_kind))
        let resolvedFailureKind = rawFailureKind ?? altFailureKindSnake

        let resolvedGoal = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .goal))

        let rawBlockerDetail = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .blockerDetail))
        let altBlockerDetailSnake = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .blocker_detail))
        let resolvedBlockerDetail = rawBlockerDetail ?? altBlockerDetailSnake

        let rawSupervisorTried = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .supervisorTried))
        let altSupervisorTriedSnake = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .supervisor_tried))
        let resolvedSupervisorTried = rawSupervisorTried ?? altSupervisorTriedSnake

        let rawNextRetryAt = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .nextRetryAt))
        let altNextRetryAtSnake = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .next_retry_at))
        let numericNextRetryAt = c.lenient(Double.self, .nextRetryAt) ?? alias?.lenient(Double.self, .next_retry_at)
        let formattedNumericRetry: String? = numericNextRetryAt.flatMap { ms -> String? in
            guard ms > 0 else { return nil }
            let seconds = ms > 10_000_000_000 ? ms / 1000.0 : ms
            return ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: seconds))
        }
        let resolvedNextRetryAt = rawNextRetryAt ?? altNextRetryAtSnake ?? formattedNumericRetry

        let rawAttempts = c.lenient(Int.self, .attempts)
        let altRetryAttempts = alias?.lenient(Int.self, .retryAttempts)
        let altRetryAttemptsSnake = alias?.lenient(Int.self, .retry_attempts)
        let resolvedAttempts = rawAttempts ?? altRetryAttempts ?? altRetryAttemptsSnake

        threadKey = resolvedThreadKey
        title = resolvedTitle
        prRef = resolvedPrRef
        prUrl = resolvedPrUrl
        state = resolvedState
        reason = resolvedReason
        recommendedAction = resolvedRec
        lastActivityAt = resolvedLast
        remediationStatus = resolvedRemediation
        failureKind = resolvedFailureKind
        goal = resolvedGoal
        blockerDetail = resolvedBlockerDetail
        supervisorTried = resolvedSupervisorTried
        nextRetryAt = resolvedNextRetryAt
        attempts = resolvedAttempts
    }

    public var normalizedRemediationStatus: String? {
        FleetPortfolioLinkHelper.clean(remediationStatus)?.lowercased()
    }

    public var isTransientAutoRecoverableFallback: Bool {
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

    public var isAutoRecovering: Bool {
        if let st = normalizedRemediationStatus {
            return st == "auto_retrying" || st == "switching_model" || st == "auto_recovering" || st == "retrying"
        }
        return isTransientAutoRecoverableFallback
    }

    public var autoRecoveryBadgeLabel: String? {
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

    public var needsOwnerUnblock: Bool {
        normalizedRemediationStatus == "needs_owner"
    }

    public var isModelOrCapacityError: Bool {
        if let fk = FleetPortfolioLinkHelper.clean(failureKind)?.lowercased() {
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

    public var shortPrRef: String? {
        FleetPortfolioLinkHelper.shortPRRef(prRef)
    }

    public var githubURL: URL? {
        FleetPortfolioLinkHelper.githubPRURL(ref: prRef, explicitURL: prUrl)
    }
}

public struct FleetPortfolioWaitingCIItem: Codable, Sendable, Equatable, Identifiable {
    public var id: String {
        if let pr = FleetPortfolioLinkHelper.clean(prRef) { return "ci:\(pr.lowercased())" }
        if let tk = FleetPortfolioLinkHelper.clean(threadKey) { return "ci:\(tk)" }
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return cleanTitle.isEmpty ? "waiting-ci" : "ci:\(cleanTitle.lowercased())"
    }
    public var threadKey: String?
    public var title: String
    public var prRef: String?
    public var prUrl: String?
    public var ciState: String?
    public var lastActivityAt: String?

    public init(
        threadKey: String? = nil,
        title: String,
        prRef: String? = nil,
        prUrl: String? = nil,
        ciState: String? = nil,
        lastActivityAt: String? = nil
    ) {
        self.threadKey = threadKey
        self.title = title
        self.prRef = prRef
        self.prUrl = prUrl
        self.ciState = ciState
        self.lastActivityAt = lastActivityAt
    }

    private enum CodingKeys: String, CodingKey {
        case threadKey, title, prRef, prUrl, ciState, lastActivityAt
    }

    private enum AliasKeys: String, CodingKey {
        case key, name, ref, prURL, url, ci, status, updatedAt, at
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let alias = try? decoder.container(keyedBy: AliasKeys.self)

        let rawThreadKey = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .threadKey))
        let altKey = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .key))
        let resolvedThreadKey = rawThreadKey ?? altKey

        let rawPrRef = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .prRef))
        let altRef = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .ref))
        let resolvedPrRef = rawPrRef ?? altRef

        let rawTitle = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .title))
        let altName = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .name))
        let titlePrimary = rawTitle ?? altName
        let titleFallback = resolvedPrRef ?? resolvedThreadKey
        let resolvedTitle = titlePrimary ?? titleFallback ?? "Waiting on CI"

        let rawPrUrl = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .prUrl))
        let altPrURL = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .prURL))
        let altUrl = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .url))
        let urlPrimary = rawPrUrl ?? altPrURL
        let resolvedPrUrl = urlPrimary ?? altUrl

        let rawCiState = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .ciState))
        let altCi = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .ci))
        let altStatus = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .status))
        let ciPrimary = rawCiState ?? altCi
        let resolvedCiState = ciPrimary ?? altStatus

        let rawLast = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .lastActivityAt))
        let altUpdated = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .updatedAt))
        let altAt = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .at))
        let lastPrimary = rawLast ?? altUpdated
        let resolvedLast = lastPrimary ?? altAt

        threadKey = resolvedThreadKey
        title = resolvedTitle
        prRef = resolvedPrRef
        prUrl = resolvedPrUrl
        ciState = resolvedCiState
        lastActivityAt = resolvedLast
    }

    public var shortPrRef: String? {
        FleetPortfolioLinkHelper.shortPRRef(prRef)
    }

    public var githubURL: URL? {
        FleetPortfolioLinkHelper.githubPRURL(ref: prRef, explicitURL: prUrl)
    }
}

public struct FleetProjectCharter: Codable, Sendable, Equatable {
    public var mode: String?
    public var objective: String?
    public var strategy: String?
    public var successCriteria: [String]
    public var metrics: [String]
    public var safeAutonomy: [String]
    public var approvalGates: [String]
    public var cadence: String?
    public var lastScorecardAt: String?
    public var updatedAt: String?

    public init(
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

    private enum CodingKeys: String, CodingKey {
        case mode, objective, strategy, successCriteria, metrics
        case safeAutonomy, approvalGates, cadence, lastScorecardAt, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        mode = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .mode))
        objective = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .objective))
        strategy = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .strategy))
        successCriteria = c.lenientList(String.self, .successCriteria)
            .compactMap { FleetPortfolioLinkHelper.clean($0) }
        metrics = c.lenientList(String.self, .metrics)
            .compactMap { FleetPortfolioLinkHelper.clean($0) }
        safeAutonomy = c.lenientList(String.self, .safeAutonomy)
            .compactMap { FleetPortfolioLinkHelper.clean($0) }
        approvalGates = c.lenientList(String.self, .approvalGates)
            .compactMap { FleetPortfolioLinkHelper.clean($0) }
        cadence = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .cadence))
        lastScorecardAt = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .lastScorecardAt))
        updatedAt = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .updatedAt))
    }

    public var normalizedMode: String {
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

    public var modeLabel: String {
        switch normalizedMode {
        case "continuous_iteration":
            return "Continuous Iteration"
        case "milestone_ship":
            return "Milestone Ship"
        default:
            return "Ongoing Ops"
        }
    }

    public var cadenceLabel: String? {
        switch (cadence ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "daily": return "Daily"
        case "weekly": return "Weekly"
        default: return nil
        }
    }

    public var hasContent: Bool {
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

public struct FleetPortfolioProject: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String
    public var pinned: Bool?
    public var priority: String?
    public var repo: String?
    public var status: String?
    public var stage: String?
    public var stageReason: String?
    public var approvedDone: Bool?
    public var headline: String?
    public var goal: String?
    public var hasExplicitGoal: Bool?
    public var matchers: [String]?
    public var deadlineAt: String?
    public var counts: FleetPortfolioCounts
    public var latestActivityAt: String?
    public var openQuestions: [FleetPortfolioQuestion]
    public var activeWork: [FleetPortfolioActiveWork]
    public var threads: [FleetPortfolioThread]
    public var openPrs: [FleetPortfolioPR]?
    public var blockedItems: [FleetPortfolioBlockedItem]?
    public var waitingCiItems: [FleetPortfolioWaitingCIItem]?
    public var charter: FleetProjectCharter?

    public init(
        id: String,
        name: String,
        pinned: Bool? = nil,
        priority: String? = nil,
        repo: String? = nil,
        status: String? = nil,
        stage: String? = nil,
        stageReason: String? = nil,
        approvedDone: Bool? = nil,
        headline: String? = nil,
        goal: String? = nil,
        hasExplicitGoal: Bool? = nil,
        matchers: [String]? = nil,
        deadlineAt: String? = nil,
        counts: FleetPortfolioCounts = FleetPortfolioCounts(),
        latestActivityAt: String? = nil,
        openQuestions: [FleetPortfolioQuestion] = [],
        activeWork: [FleetPortfolioActiveWork] = [],
        threads: [FleetPortfolioThread] = [],
        openPrs: [FleetPortfolioPR]? = nil,
        blockedItems: [FleetPortfolioBlockedItem]? = nil,
        waitingCiItems: [FleetPortfolioWaitingCIItem]? = nil,
        charter: FleetProjectCharter? = nil
    ) {
        self.id = id
        self.name = name
        self.pinned = pinned
        self.priority = priority
        self.repo = repo
        self.status = status
        self.stage = stage
        self.stageReason = stageReason
        self.approvedDone = approvedDone
        self.headline = headline
        self.goal = goal
        self.hasExplicitGoal = hasExplicitGoal
        self.matchers = matchers
        self.deadlineAt = deadlineAt
        self.counts = counts
        self.latestActivityAt = latestActivityAt
        self.openQuestions = openQuestions
        self.activeWork = activeWork
        self.threads = threads
        self.openPrs = openPrs
        self.blockedItems = blockedItems
        self.waitingCiItems = waitingCiItems
        self.charter = charter
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, pinned, priority, repo, status, stage, stageReason, approvedDone
        case headline, goal, hasExplicitGoal, matchers, deadlineAt, counts, latestActivityAt, openQuestions
        case activeWork, threads, openPrs, blockedItems, waitingCiItems, charter
    }

    private enum AliasKeys: String, CodingKey {
        case openPRs, waitingCIItems, summary
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let alias = try? decoder.container(keyedBy: AliasKeys.self)
        let resolvedName = c.lenient(String.self, .name) ?? "General"
        let decodedID = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .id))
        id = decodedID ?? resolvedName.lowercased()
        name = resolvedName
        pinned = c.lenient(Bool.self, .pinned)
        priority = c.lenient(String.self, .priority)
        repo = c.lenient(String.self, .repo)
        status = c.lenient(String.self, .status)
        stage = c.lenient(String.self, .stage)
        stageReason = c.lenient(String.self, .stageReason)
        approvedDone = c.lenient(Bool.self, .approvedDone)
        let directHeadline = c.lenient(String.self, .headline)
        let aliasSummary = alias?.lenient(String.self, .summary)
        headline = directHeadline ?? aliasSummary
        goal = c.lenient(String.self, .goal)
        hasExplicitGoal = c.lenient(Bool.self, .hasExplicitGoal)
        if c.contains(.matchers), (try? c.decodeNil(forKey: .matchers)) != true {
            matchers = c.lenientList(String.self, .matchers)
                .compactMap { FleetPortfolioLinkHelper.clean($0) }
        } else {
            matchers = nil
        }
        deadlineAt = c.lenient(String.self, .deadlineAt)
        counts = c.lenient(FleetPortfolioCounts.self, .counts) ?? FleetPortfolioCounts()
        latestActivityAt = c.lenient(String.self, .latestActivityAt)
        openQuestions = c.lenientList(FleetPortfolioQuestion.self, .openQuestions)
        activeWork = c.lenientList(FleetPortfolioActiveWork.self, .activeWork)
        threads = c.lenientList(FleetPortfolioThread.self, .threads)
        if c.contains(.openPrs), (try? c.decodeNil(forKey: .openPrs)) != true {
            openPrs = c.lenientList(FleetPortfolioPR.self, .openPrs)
        } else if let alias, alias.contains(.openPRs), (try? alias.decodeNil(forKey: .openPRs)) != true {
            openPrs = alias.lenientList(FleetPortfolioPR.self, .openPRs)
        } else {
            openPrs = nil
        }
        if c.contains(.blockedItems), (try? c.decodeNil(forKey: .blockedItems)) != true {
            blockedItems = c.lenientList(FleetPortfolioBlockedItem.self, .blockedItems)
        } else {
            blockedItems = nil
        }
        if c.contains(.waitingCiItems), (try? c.decodeNil(forKey: .waitingCiItems)) != true {
            waitingCiItems = c.lenientList(FleetPortfolioWaitingCIItem.self, .waitingCiItems)
        } else if let alias, alias.contains(.waitingCIItems), (try? alias.decodeNil(forKey: .waitingCIItems)) != true {
            waitingCiItems = alias.lenientList(FleetPortfolioWaitingCIItem.self, .waitingCIItems)
        } else {
            waitingCiItems = nil
        }
        charter = c.lenient(FleetProjectCharter.self, .charter)
    }
}

public struct FleetPortfolioTotals: Codable, Sendable, Equatable {
    public var projects: Int
    public var threads: Int
    public var running: Int
    public var waitingCi: Int
    public var needsYou: Int
    public var orphanedNeedsHuman: Int
    public var stalled: Int
    public var activeWorkItems: Int
    public var activeWorkUnowned: Int
    public var pinned: Int?
    public var blocked: Int?
    public var working: Int?
    public var waitingOnYou: Int?
    public var movingForward: Int?
    public var done: Int?
    public var shippedLast24hCount: Int?
    public var autoUnblockingCount: Int?

    public init(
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
        working: Int? = nil,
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
        self.working = working
        self.waitingOnYou = waitingOnYou
        self.movingForward = movingForward
        self.done = done
        self.shippedLast24hCount = shippedLast24hCount
        self.autoUnblockingCount = autoUnblockingCount
    }

    private enum CodingKeys: String, CodingKey {
        case projects, threads, running, waitingCi, needsYou, orphanedNeedsHuman
        case stalled, activeWorkItems, activeWorkUnowned, pinned, blocked, working
        case waitingOnYou, movingForward, done, shippedLast24hCount, autoUnblockingCount
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        projects = c.lenient(Int.self, .projects) ?? 0
        threads = c.lenient(Int.self, .threads) ?? 0
        running = c.lenient(Int.self, .running) ?? 0
        waitingCi = c.lenient(Int.self, .waitingCi) ?? 0
        needsYou = c.lenient(Int.self, .needsYou) ?? 0
        orphanedNeedsHuman = c.lenient(Int.self, .orphanedNeedsHuman) ?? 0
        stalled = c.lenient(Int.self, .stalled) ?? 0
        activeWorkItems = c.lenient(Int.self, .activeWorkItems) ?? 0
        activeWorkUnowned = c.lenient(Int.self, .activeWorkUnowned) ?? 0
        pinned = c.lenient(Int.self, .pinned)
        blocked = c.lenient(Int.self, .blocked)
        working = c.lenient(Int.self, .working)
        waitingOnYou = c.lenient(Int.self, .waitingOnYou)
        movingForward = c.lenient(Int.self, .movingForward)
        done = c.lenient(Int.self, .done)
        shippedLast24hCount = c.lenient(Int.self, .shippedLast24hCount)
        autoUnblockingCount = c.lenient(Int.self, .autoUnblockingCount)
    }
}

public struct FleetPortfolioSummary: Codable, Sendable, Equatable {
    public var shippedLast24hCount: Int?
    public var autoUnblockingCount: Int?
    public var missingGoalCount: Int?

    public init(
        shippedLast24hCount: Int? = nil,
        autoUnblockingCount: Int? = nil,
        missingGoalCount: Int? = nil
    ) {
        self.shippedLast24hCount = shippedLast24hCount
        self.autoUnblockingCount = autoUnblockingCount
        self.missingGoalCount = missingGoalCount
    }

    private enum CodingKeys: String, CodingKey {
        case shippedLast24hCount, autoUnblockingCount, missingGoalCount
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        shippedLast24hCount = c.lenient(Int.self, .shippedLast24hCount)
        autoUnblockingCount = c.lenient(Int.self, .autoUnblockingCount)
        missingGoalCount = c.lenient(Int.self, .missingGoalCount)
    }
}

public struct FleetPortfolio: Codable, Sendable, Equatable {
    public var at: String?
    public var snapshotAt: String?
    public var totals: FleetPortfolioTotals
    public var projects: [FleetPortfolioProject]
    public var briefPrompt: String?
    public var summary: FleetPortfolioSummary?

    public init(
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

    private enum CodingKeys: String, CodingKey {
        case at, snapshotAt, totals, projects, briefPrompt, summary
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        at = c.lenient(String.self, .at)
        snapshotAt = c.lenient(String.self, .snapshotAt)
        projects = c.lenientList(FleetPortfolioProject.self, .projects)
        totals = c.lenient(FleetPortfolioTotals.self, .totals) ?? FleetPortfolioTotals(projects: projects.count)
        briefPrompt = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .briefPrompt))
        summary = c.lenient(FleetPortfolioSummary.self, .summary)
    }
}

// MARK: - 3x/Day Chief-of-Staff Brief Schedule (GET/PUT /fleet/api/brief-schedule)

public struct BriefScheduleSlot: Codable, Hashable, Identifiable, Sendable {
    public let id: String
    public var label: String
    public var dailyAt: String
    public var enabled: Bool
    public let lastRunAt: String?
    public let lastRunStatus: String?
    public let nextRunAt: String?

    public init(
        id: String,
        label: String,
        dailyAt: String,
        enabled: Bool,
        lastRunAt: String? = nil,
        lastRunStatus: String? = nil,
        nextRunAt: String? = nil
    ) {
        self.id = id
        self.label = label
        self.dailyAt = dailyAt
        self.enabled = enabled
        self.lastRunAt = lastRunAt
        self.lastRunStatus = lastRunStatus
        self.nextRunAt = nextRunAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, label, dailyAt, enabled, lastRunAt, lastRunStatus, nextRunAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        label = c.lenient(String.self, .label) ?? id.capitalized
        dailyAt = c.lenient(String.self, .dailyAt) ?? "09:00"
        enabled = c.lenient(Bool.self, .enabled) ?? true
        lastRunAt = c.lenient(String.self, .lastRunAt)
        lastRunStatus = c.lenient(String.self, .lastRunStatus)
        nextRunAt = c.lenient(String.self, .nextRunAt)
    }
}

public struct BriefScheduleConfig: Codable, Equatable, Sendable {
    public let ok: Bool?
    public var enabled: Bool
    public var timezone: String
    public var slots: [BriefScheduleSlot]

    public init(
        ok: Bool? = true,
        enabled: Bool = true,
        timezone: String = TimeZone.current.identifier,
        slots: [BriefScheduleSlot] = []
    ) {
        self.ok = ok
        self.enabled = enabled
        self.timezone = timezone
        self.slots = slots
    }

    private enum CodingKeys: String, CodingKey {
        case ok, enabled, timezone, slots
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = c.lenient(Bool.self, .ok)
        enabled = c.lenient(Bool.self, .enabled) ?? false
        timezone = c.lenient(String.self, .timezone) ?? TimeZone.current.identifier
        slots = c.lenientList(BriefScheduleSlot.self, .slots)
    }
}

public struct BriefScheduleRunResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let queued: Bool?
    public let jobId: String?
    public let slotId: String?

    public init(ok: Bool, queued: Bool? = nil, jobId: String? = nil, slotId: String? = nil) {
        self.ok = ok
        self.queued = queued
        self.jobId = jobId
        self.slotId = slotId
    }
}

// MARK: - Owner Requests Ledger (GET /fleet/api/requests)

public struct FleetOwnerRequestAction: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var label: String
    public var kind: String
    public var prompt: String?

    public init(
        id: String = UUID().uuidString,
        label: String,
        kind: String = "nudge",
        prompt: String? = nil
    ) {
        self.id = id
        self.label = label
        self.kind = kind
        self.prompt = prompt
    }

    private enum CodingKeys: String, CodingKey {
        case id, label, kind, prompt
    }

    private enum AliasKeys: String, CodingKey {
        case title, type, text, message
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let alias = try? decoder.container(keyedBy: AliasKeys.self)

        let rawLabel = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .label))
        let altTitle = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .title))
        let resolvedLabel = rawLabel ?? altTitle ?? ""

        guard !resolvedLabel.isEmpty else {
            throw DecodingError.dataCorruptedError(
                forKey: .label,
                in: c,
                debugDescription: "FleetOwnerRequestAction requires non-empty label"
            )
        }

        let rawPrompt = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .prompt))
        let altText = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .text))
        let altMessage = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .message))
        let promptPrimary = rawPrompt ?? altText
        let resolvedPrompt = promptPrimary ?? altMessage

        let rawKind = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .kind))
        let altType = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .type))
        let resolvedKind = rawKind ?? altType ?? "nudge"

        let decodedID = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .id))
        let fallbackID = "\(resolvedKind):\(resolvedLabel.lowercased())"

        id = decodedID ?? fallbackID
        label = resolvedLabel
        kind = resolvedKind
        prompt = resolvedPrompt
    }
}

public struct FleetOwnerRequestTurn: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var messageId: String?
    public var summary: String
    public var createdAt: String?
    public var replySummary: String?

    public init(
        id: String = UUID().uuidString,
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

    private enum CodingKeys: String, CodingKey {
        case id, messageId, summary, createdAt, replySummary
    }

    private enum AliasKeys: String, CodingKey {
        case message_id, created_at, reply_summary, lastReply, reply, text, title
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let alias = try? decoder.container(keyedBy: AliasKeys.self)

        let rawMsgId = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .messageId))
        let altMsgId = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .message_id))
        let resolvedMsgId = rawMsgId ?? altMsgId

        let rawSummary = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .summary))
        let altText = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .text))
        let altTitle = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .title))
        let resolvedSummary = rawSummary ?? altText ?? altTitle ?? ""

        let rawCreated = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .createdAt))
        let altCreated = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .created_at))
        let resolvedCreated = rawCreated ?? altCreated

        let rawReply = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .replySummary))
        let altReplySnake = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .reply_summary))
        let altLastReply = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .lastReply))
        let altReply = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .reply))
        let resolvedReply = rawReply ?? altReplySnake ?? altLastReply ?? altReply

        guard !resolvedSummary.isEmpty || resolvedReply != nil else {
            throw DecodingError.dataCorruptedError(
                forKey: .summary,
                in: c,
                debugDescription: "FleetOwnerRequestTurn requires summary or replySummary"
            )
        }

        let decodedID = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .id))
        id = decodedID ?? resolvedMsgId ?? resolvedCreated ?? UUID().uuidString
        messageId = resolvedMsgId
        summary = resolvedSummary.isEmpty ? "(follow-up)" : resolvedSummary
        createdAt = resolvedCreated
        replySummary = resolvedReply
    }
}

public struct FleetOwnerRequestReceipt: Codable, Sendable, Equatable {
    public struct Blocker: Codable, Sendable, Equatable {
        public var who: String
        public var what: String?

        public init(who: String = "nobody", what: String? = nil) {
            self.who = who
            self.what = what
        }
    }

    public var heardAt: String?
    public var handedTo: String?
    public var lastProof: String?
    public var blocker: Blocker?
    public var nextCheckAt: String?

    public init(
        heardAt: String? = nil,
        handedTo: String? = nil,
        lastProof: String? = nil,
        blocker: Blocker? = nil,
        nextCheckAt: String? = nil
    ) {
        self.heardAt = heardAt
        self.handedTo = handedTo
        self.lastProof = lastProof
        self.blocker = blocker
        self.nextCheckAt = nextCheckAt
    }
}

public struct FleetOwnerRequest: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var messageId: String?
    public var requestId: String?
    public var summary: String
    public var project: String?
    public var stage: String
    public var status: String?
    public var statusReason: String?
    public var lastReply: String?
    public var threadKey: String?
    public var threadTitle: String?
    public var questionId: String?
    public var prRef: String?
    public var prUrl: String?
    public var handoffConfirmed: Bool?
    public var createdAt: String?
    public var updatedAt: String?
    public var suggestedActions: [FleetOwnerRequestAction]
    public var readyToVerify: Bool?
    public var theme: String?
    public var turnCount: Int?
    public var latestSummary: String?
    public var rootMessageId: String?
    public var threadRootId: String?
    public var mergedIds: [String]?
    public var closedBy: String?
    public var turns: [FleetOwnerRequestTurn]?
    public var receipt: FleetOwnerRequestReceipt?

    public init(
        id: String,
        messageId: String? = nil,
        requestId: String? = nil,
        summary: String,
        project: String? = nil,
        stage: String = "waiting_on_you",
        status: String? = "open",
        statusReason: String? = nil,
        threadKey: String? = nil,
        threadTitle: String? = nil,
        questionId: String? = nil,
        prRef: String? = nil,
        prUrl: String? = nil,
        handoffConfirmed: Bool? = nil,
        createdAt: String? = nil,
        updatedAt: String? = nil,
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
        self.lastReply = lastReply
        self.threadKey = threadKey
        self.threadTitle = threadTitle
        self.questionId = questionId
        self.prRef = prRef
        self.prUrl = prUrl
        self.handoffConfirmed = handoffConfirmed
        self.createdAt = createdAt
        self.updatedAt = updatedAt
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

    private enum CodingKeys: String, CodingKey {
        case id, messageId, requestId, summary, project, stage, status, statusReason
        case lastReply, threadKey, threadTitle, questionId, prRef, prUrl, handoffConfirmed
        case createdAt, updatedAt, suggestedActions, readyToVerify
        case theme, turnCount, latestSummary, rootMessageId, threadRootId, mergedIds, closedBy, turns, receipt
    }

    private enum AliasKeys: String, CodingKey {
        case title, text, prompt, reason, stageReason, prURL, replyText, reply, actions
        case turn_count, latest_summary, root_message_id, thread_root_id, merged_ids, closed_by
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let alias = try? decoder.container(keyedBy: AliasKeys.self)

        let decodedID = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .id))
        id = decodedID ?? UUID().uuidString
        messageId = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .messageId))
        requestId = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .requestId))

        let rawSummary = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .summary))
        let altTitle = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .title))
        let altText = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .text))
        let altPrompt = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .prompt))
        let sumPrimary = rawSummary ?? altTitle
        let sumSecondary = altText ?? altPrompt
        summary = sumPrimary ?? sumSecondary ?? "(untitled request)"

        project = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .project))
        let rawStatus = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .status))
        status = rawStatus
        let rawStage = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .stage))
        if let rawStage {
            stage = rawStage
        } else if let rawStatus {
            let lowered = rawStatus.lowercased()
            if lowered == "done" || lowered == "completed" || lowered == "dismissed" {
                stage = "done"
            } else if lowered == "moving_forward" || lowered == "moving-forward" {
                stage = "moving_forward"
            } else {
                stage = "waiting_on_you"
            }
        } else {
            stage = "waiting_on_you"
        }

        let rawReason = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .statusReason))
        let altReason = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .reason))
        let altStageReason = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .stageReason))
        let reasonPrimary = rawReason ?? altReason
        statusReason = reasonPrimary ?? altStageReason

        let rawLastReply = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .lastReply))
        let altReplyText = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .replyText))
        let altReply = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .reply))
        let replyPrimary = rawLastReply ?? altReplyText
        lastReply = replyPrimary ?? altReply

        threadKey = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .threadKey))
        threadTitle = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .threadTitle))
        questionId = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .questionId))
        prRef = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .prRef))
        let rawPrUrl = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .prUrl))
        let altPrURL = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .prURL))
        prUrl = rawPrUrl ?? altPrURL
        handoffConfirmed = c.lenient(Bool.self, .handoffConfirmed)
        createdAt = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .createdAt))
        updatedAt = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .updatedAt))

        let directActions = c.lenientList(FleetOwnerRequestAction.self, .suggestedActions)
        if !directActions.isEmpty {
            suggestedActions = directActions
        } else if let alias {
            suggestedActions = alias.lenientList(FleetOwnerRequestAction.self, .actions)
        } else {
            suggestedActions = []
        }
        readyToVerify = c.lenient(Bool.self, .readyToVerify) ?? false

        theme = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .theme))
        turnCount = c.lenient(Int.self, .turnCount) ?? alias?.lenient(Int.self, .turn_count)

        let rawLatest = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .latestSummary))
        let altLatest = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .latest_summary))
        latestSummary = rawLatest ?? altLatest

        let rawRoot = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .rootMessageId))
        let altRoot = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .root_message_id))
        rootMessageId = rawRoot ?? altRoot

        let rawThreadRoot = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .threadRootId))
        let altThreadRoot = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .thread_root_id))
        threadRootId = rawThreadRoot ?? altThreadRoot ?? rootMessageId ?? messageId

        if c.contains(.mergedIds), (try? c.decodeNil(forKey: .mergedIds)) != true {
            mergedIds = c.lenientList(String.self, .mergedIds).compactMap { FleetPortfolioLinkHelper.clean($0) }
        } else if let alias, alias.contains(.merged_ids), (try? alias.decodeNil(forKey: .merged_ids)) != true {
            mergedIds = alias.lenientList(String.self, .merged_ids).compactMap { FleetPortfolioLinkHelper.clean($0) }
        } else {
            mergedIds = nil
        }

        let rawClosedBy = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .closedBy))
        let altClosedBy = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .closed_by))
        closedBy = rawClosedBy ?? altClosedBy

        if c.contains(.turns), (try? c.decodeNil(forKey: .turns)) != true {
            turns = c.lenientList(FleetOwnerRequestTurn.self, .turns)
        } else {
            turns = nil
        }
        receipt = c.lenient(FleetOwnerRequestReceipt.self, .receipt)
    }

    public var effectiveThreadRootId: String? {
        for raw in [threadRootId, rootMessageId, messageId] {
            if let cleaned = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !cleaned.isEmpty {
                return cleaned
            }
        }
        return nil
    }

    public var resolvedTurnCount: Int {
        max(1, turnCount ?? turns?.count ?? 1)
    }

    public var isAutoClosed: Bool {
        isDone && (closedBy?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix("auto_") == true)
    }

    public var normalizedStage: String {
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

    public var isDone: Bool {
        if normalizedStage == "done" { return true }
        let st = status?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return st == "done" || st == "completed" || st == "dismissed"
    }

    public var isClosedWithoutProof: Bool {
        normalizedStage == "closed_without_proof"
    }

    public var isHiddenNoise: Bool {
        normalizedStage == "not_a_request"
    }

    public var isDismissed: Bool {
        status?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "dismissed"
    }

    public var shortPrRef: String? {
        FleetPortfolioLinkHelper.shortPRRef(prRef)
    }

    public var githubURL: URL? {
        FleetPortfolioLinkHelper.githubPRURL(ref: prRef, explicitURL: prUrl)
    }
}

public struct FleetOwnerRequestsTotals: Codable, Sendable, Equatable {
    public var total: Int
    public var open: Int
    public var waitingOnYou: Int
    public var movingForward: Int
    public var done: Int
    public var dismissed: Int
    public var blocked: Int
    public var autoClosed: Int?
    public var turnsConsolidated: Int?

    public init(
        total: Int = 0,
        open: Int = 0,
        waitingOnYou: Int = 0,
        movingForward: Int = 0,
        done: Int = 0,
        dismissed: Int = 0,
        blocked: Int = 0,
        autoClosed: Int? = nil,
        turnsConsolidated: Int? = nil
    ) {
        self.total = total
        self.open = open
        self.waitingOnYou = waitingOnYou
        self.movingForward = movingForward
        self.done = done
        self.dismissed = dismissed
        self.blocked = blocked
        self.autoClosed = autoClosed
        self.turnsConsolidated = turnsConsolidated
    }

    private enum CodingKeys: String, CodingKey {
        case total, open, waitingOnYou, movingForward, done, dismissed, blocked
        case autoClosed, turnsConsolidated
    }

    private enum AliasKeys: String, CodingKey {
        case auto_closed, turns_consolidated
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let alias = try? decoder.container(keyedBy: AliasKeys.self)
        total = c.lenient(Int.self, .total) ?? 0
        waitingOnYou = c.lenient(Int.self, .waitingOnYou) ?? 0
        movingForward = c.lenient(Int.self, .movingForward) ?? 0
        done = c.lenient(Int.self, .done) ?? 0
        dismissed = c.lenient(Int.self, .dismissed) ?? 0
        blocked = c.lenient(Int.self, .blocked) ?? 0
        open = c.lenient(Int.self, .open) ?? (waitingOnYou + movingForward)
        autoClosed = c.lenient(Int.self, .autoClosed) ?? alias?.lenient(Int.self, .auto_closed)
        turnsConsolidated = c.lenient(Int.self, .turnsConsolidated) ?? alias?.lenient(Int.self, .turns_consolidated)
    }
}

public struct FleetOwnerRequestsSnapshot: Codable, Sendable, Equatable {
    public var at: String?
    public var windowDays: Int?
    public var totals: FleetOwnerRequestsTotals?
    public var requests: [FleetOwnerRequest]

    public init(
        at: String? = nil,
        windowDays: Int? = nil,
        totals: FleetOwnerRequestsTotals? = nil,
        requests: [FleetOwnerRequest] = []
    ) {
        self.at = at
        self.windowDays = windowDays
        self.totals = totals
        self.requests = requests
    }

    private enum CodingKeys: String, CodingKey {
        case at, windowDays, totals, requests
    }

    private enum AliasKeys: String, CodingKey {
        case items, counts
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let alias = try? decoder.container(keyedBy: AliasKeys.self)
        at = c.lenient(String.self, .at)
        windowDays = c.lenient(Int.self, .windowDays)

        let directTotals = c.lenient(FleetOwnerRequestsTotals.self, .totals)
        let aliasCounts = alias?.lenient(FleetOwnerRequestsTotals.self, .counts)
        totals = directTotals ?? aliasCounts

        if c.contains(.requests), (try? c.decodeNil(forKey: .requests)) != true {
            requests = c.lenientList(FleetOwnerRequest.self, .requests)
        } else if let alias, alias.contains(.items), (try? alias.decodeNil(forKey: .items)) != true {
            requests = alias.lenientList(FleetOwnerRequest.self, .items)
        } else {
            requests = []
        }
    }

    public var openCount: Int {
        if let open = totals?.open { return open }
        return requests.filter { !$0.isDone }.count
    }
}

// MARK: - Supervisor Reasoning Effort (GET/POST /conversations/supervisor/reasoning-effort)

public struct SupervisorReasoningEffortState: Codable, Sendable, Equatable {
    public var supported: Bool
    public var provider: String?
    public var model: String?
    public var effort: String?
    public var configuredDefault: String?
    public var options: [String]
    public var reason: String?

    public init(
        supported: Bool = false,
        provider: String? = nil,
        model: String? = nil,
        effort: String? = nil,
        configuredDefault: String? = nil,
        options: [String] = [],
        reason: String? = nil
    ) {
        self.supported = supported
        self.provider = provider
        self.model = model
        self.effort = effort
        self.configuredDefault = configuredDefault
        self.options = options
        self.reason = reason
    }

    private enum CodingKeys: String, CodingKey {
        case supported, provider, model, effort, configuredDefault, options, reason
    }

    private enum AliasKeys: String, CodingKey {
        case sessionOverride, effective, unavailableReason, note
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let alias = try? decoder.container(keyedBy: AliasKeys.self)

        supported = c.lenient(Bool.self, .supported) ?? false
        provider = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .provider))
        model = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .model))

        let rawEffort = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .effort))
        let altOverride = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .sessionOverride))
        let resolvedOverride = rawEffort ?? altOverride
        let normalizedOverride: String? = {
            guard let val = resolvedOverride?.lowercased() else { return nil }
            if val == "default" || val == "provider default" || val == "auto" { return nil }
            return val
        }()
        effort = normalizedOverride

        let rawDefault = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .configuredDefault))
        let altEffective = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .effective))
        let resolvedDefault: String? = {
            if let rawDefault { return rawDefault.lowercased() }
            if normalizedOverride == nil, let eff = altEffective?.lowercased(),
               eff != "default" && eff != "provider default" && eff != "auto" {
                return eff
            }
            return nil
        }()
        configuredDefault = resolvedDefault

        options = c.lenientList(String.self, .options)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            .filter { !$0.isEmpty }

        let rawReason = FleetPortfolioLinkHelper.clean(c.lenient(String.self, .reason))
        let altUnavailable = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .unavailableReason))
        let altNote = FleetPortfolioLinkHelper.clean(alias?.lenient(String.self, .note))
        let reasonPrimary = rawReason ?? altUnavailable
        reason = reasonPrimary ?? altNote
    }

    public var effectiveEffort: String? {
        effort ?? configuredDefault
    }

    public var displayLabel: String {
        Self.label(for: effort ?? configuredDefault)
    }

    public static let defaultOptions: [String] = ["low", "medium", "high", "xhigh"]

    public static func label(for effort: String?) -> String {
        switch (effort ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "none", "off": return "Off"
        case "minimal", "min": return "Minimal"
        case "low": return "Low"
        case "medium", "med": return "Medium"
        case "high": return "High"
        case "xhigh", "extra_high", "extra-high", "extra high": return "Extra High"
        default: return "Default"
        }
    }
}

// MARK: - Day-1 Customer Bootstrap (POST /fleet/api/bootstrap)

public struct DayOneBootstrapResult: Codable, Sendable, Equatable {
    public var ok: Bool
    public var discoveredRepos: Int
    public var addedProjects: Int
    public var pinnedCount: Int
    public var goalsSeeded: Int
    public var briefScheduleEnabled: Bool
    public var directRunnerEnabled: Bool

    public init(
        ok: Bool = true,
        discoveredRepos: Int = 0,
        addedProjects: Int = 0,
        pinnedCount: Int = 0,
        goalsSeeded: Int = 0,
        briefScheduleEnabled: Bool = false,
        directRunnerEnabled: Bool = false
    ) {
        self.ok = ok
        self.discoveredRepos = discoveredRepos
        self.addedProjects = addedProjects
        self.pinnedCount = pinnedCount
        self.goalsSeeded = goalsSeeded
        self.briefScheduleEnabled = briefScheduleEnabled
        self.directRunnerEnabled = directRunnerEnabled
    }

    private enum CodingKeys: String, CodingKey {
        case ok, discoveredRepos, addedProjects, pinnedCount, goalsSeeded, briefScheduleEnabled, directRunnerEnabled
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = c.lenient(Bool.self, .ok) ?? false
        discoveredRepos = c.lenient(Int.self, .discoveredRepos) ?? 0
        addedProjects = c.lenient(Int.self, .addedProjects) ?? 0
        pinnedCount = c.lenient(Int.self, .pinnedCount) ?? 0
        goalsSeeded = c.lenient(Int.self, .goalsSeeded) ?? 0
        briefScheduleEnabled = c.lenient(Bool.self, .briefScheduleEnabled) ?? false
        directRunnerEnabled = c.lenient(Bool.self, .directRunnerEnabled) ?? false
    }

    public var summaryLine: String {
        let repoWord = discoveredRepos == 1 ? "repo" : "repos"
        let projectWord = pinnedCount == 1 ? "project" : "projects"
        let goalWord = goalsSeeded == 1 ? "goal" : "goals"
        var parts = [
            "Mapped \(discoveredRepos) \(repoWord)",
            "Pinned \(pinnedCount) \(projectWord)",
            "Seeded \(goalsSeeded) \(goalWord)"
        ]
        if briefScheduleEnabled {
            parts.append("3×/day Briefs scheduled")
        }
        return parts.joined(separator: " · ")
    }

    public static func needsBootstrap(
        fleetEnabled: Bool?,
        projectCount: Int?,
        fleetUnconfiguredError: Bool = false
    ) -> Bool {
        if fleetUnconfiguredError { return true }
        if fleetEnabled == false { return true }
        if let projectCount, projectCount == 0 { return true }
        return false
    }
}
