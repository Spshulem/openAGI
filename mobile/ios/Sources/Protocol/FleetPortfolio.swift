import Foundation

// GET /fleet/api/portfolio — canonical live Supervisor portfolio across all
// projects (src/fleet/portfolio.js, src/fleet/routes.js). Every field is
// optional or leniently defaulted so older hubs or newly enriched fields never
// cause a decode failure.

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
        openPrs: Int? = nil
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
    }

    private enum CodingKeys: String, CodingKey {
        case running, waitingCi, needsYou, orphanedNeedsHuman, stalled, done, total, activeWork
        case blocked, openPrs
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
    }
}

public struct FleetPortfolioQuestion: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var kind: String?
    public var title: String
    public var threadKey: String?
    public var prRef: String?
    public var createdAt: String?

    public init(
        id: String,
        kind: String? = nil,
        title: String = "",
        threadKey: String? = nil,
        prRef: String? = nil,
        createdAt: String? = nil
    ) {
        self.id = id
        self.kind = kind
        self.title = title
        self.threadKey = threadKey
        self.prRef = prRef
        self.createdAt = createdAt
    }

    private enum CodingKeys: String, CodingKey {
        case id, kind, title, threadKey, prRef, createdAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedID = c.lenient(String.self, .id)?.trimmingCharacters(in: .whitespacesAndNewlines)
        id = (decodedID?.isEmpty == false ? decodedID! : nil) ?? UUID().uuidString
        kind = c.lenient(String.self, .kind)
        title = c.lenient(String.self, .title) ?? ""
        threadKey = c.lenient(String.self, .threadKey)
        prRef = c.lenient(String.self, .prRef)
        createdAt = c.lenient(String.self, .createdAt)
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
        let decodedID = c.lenient(String.self, .id)?.trimmingCharacters(in: .whitespacesAndNewlines)
        id = (decodedID?.isEmpty == false ? decodedID! : nil) ?? UUID().uuidString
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
        case prRef, ci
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
        ref = c.lenient(String.self, .ref) ?? alias?.lenient(String.self, .prRef)
        number = c.lenient(Int.self, .number)
        title = c.lenient(String.self, .title)
        url = c.lenient(String.self, .url)
        state = c.lenient(String.self, .state)
        ciStatus = c.lenient(String.self, .ciStatus) ?? alias?.lenient(String.self, .ci)
        threadKey = c.lenient(String.self, .threadKey)
    }
}

public struct FleetPortfolioProject: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String
    public var pinned: Bool?
    public var priority: String?
    public var repo: String?
    public var status: String?
    public var headline: String?
    public var goal: String?
    public var deadlineAt: String?
    public var counts: FleetPortfolioCounts
    public var latestActivityAt: String?
    public var openQuestions: [FleetPortfolioQuestion]
    public var activeWork: [FleetPortfolioActiveWork]
    public var threads: [FleetPortfolioThread]
    public var openPrs: [FleetPortfolioPR]?

    public init(
        id: String,
        name: String,
        pinned: Bool? = nil,
        priority: String? = nil,
        repo: String? = nil,
        status: String? = nil,
        headline: String? = nil,
        goal: String? = nil,
        deadlineAt: String? = nil,
        counts: FleetPortfolioCounts = FleetPortfolioCounts(),
        latestActivityAt: String? = nil,
        openQuestions: [FleetPortfolioQuestion] = [],
        activeWork: [FleetPortfolioActiveWork] = [],
        threads: [FleetPortfolioThread] = [],
        openPrs: [FleetPortfolioPR]? = nil
    ) {
        self.id = id
        self.name = name
        self.pinned = pinned
        self.priority = priority
        self.repo = repo
        self.status = status
        self.headline = headline
        self.goal = goal
        self.deadlineAt = deadlineAt
        self.counts = counts
        self.latestActivityAt = latestActivityAt
        self.openQuestions = openQuestions
        self.activeWork = activeWork
        self.threads = threads
        self.openPrs = openPrs
    }

    private enum CodingKeys: String, CodingKey {
        case id, name, pinned, priority, repo, status, headline, goal, deadlineAt
        case counts, latestActivityAt, openQuestions, activeWork, threads, openPrs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let resolvedName = c.lenient(String.self, .name) ?? "General"
        let decodedID = c.lenient(String.self, .id)?.trimmingCharacters(in: .whitespacesAndNewlines)
        id = (decodedID?.isEmpty == false ? decodedID! : nil) ?? resolvedName.lowercased()
        name = resolvedName
        pinned = c.lenient(Bool.self, .pinned)
        priority = c.lenient(String.self, .priority)
        repo = c.lenient(String.self, .repo)
        status = c.lenient(String.self, .status)
        headline = c.lenient(String.self, .headline)
        goal = c.lenient(String.self, .goal)
        deadlineAt = c.lenient(String.self, .deadlineAt)
        counts = c.lenient(FleetPortfolioCounts.self, .counts) ?? FleetPortfolioCounts()
        latestActivityAt = c.lenient(String.self, .latestActivityAt)
        openQuestions = c.lenientList(FleetPortfolioQuestion.self, .openQuestions)
        activeWork = c.lenientList(FleetPortfolioActiveWork.self, .activeWork)
        threads = c.lenientList(FleetPortfolioThread.self, .threads)
        if c.contains(.openPrs), (try? c.decodeNil(forKey: .openPrs)) != true {
            openPrs = c.lenientList(FleetPortfolioPR.self, .openPrs)
        } else {
            openPrs = nil
        }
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
        working: Int? = nil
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
    }

    private enum CodingKeys: String, CodingKey {
        case projects, threads, running, waitingCi, needsYou, orphanedNeedsHuman
        case stalled, activeWorkItems, activeWorkUnowned, pinned, blocked, working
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
    }
}

public struct FleetPortfolio: Codable, Sendable, Equatable {
    public var at: String?
    public var snapshotAt: String?
    public var totals: FleetPortfolioTotals
    public var projects: [FleetPortfolioProject]

    public init(
        at: String? = nil,
        snapshotAt: String? = nil,
        totals: FleetPortfolioTotals = FleetPortfolioTotals(),
        projects: [FleetPortfolioProject] = []
    ) {
        self.at = at
        self.snapshotAt = snapshotAt
        self.totals = totals
        self.projects = projects
    }

    private enum CodingKeys: String, CodingKey {
        case at, snapshotAt, totals, projects
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        at = c.lenient(String.self, .at)
        snapshotAt = c.lenient(String.self, .snapshotAt)
        projects = c.lenientList(FleetPortfolioProject.self, .projects)
        totals = c.lenient(FleetPortfolioTotals.self, .totals) ?? FleetPortfolioTotals(projects: projects.count)
    }
}
