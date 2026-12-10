#if DEBUG
import Foundation

// Fictional content for captures of the real native views. Every request is
// intercepted, so this mode cannot read a person's tasks, keys or chat history.
// Screenshot fixtures demonstrate UI only; they do not test local inference.
final class StoreScreenshotProtocol: URLProtocol, @unchecked Sendable {
    static var isEnabled: Bool { ProcessInfo.processInfo.arguments.contains("--store-screenshots") }
    static var isFleetMode: Bool { ProcessInfo.processInfo.arguments.contains("--store-fleet") }
    static var isLocalAgentMode: Bool { ProcessInfo.processInfo.arguments.contains("--store-local-agent") }
    static var isOnboardingMode: Bool { ProcessInfo.processInfo.arguments.contains("--store-onboarding") }

    private static var emptyDict: [String: Any] { [:] }
    private static var emptyList: [Any] { [] }
    private static let emptyStrings: [String] = []

    private static func isoDate(offsetSeconds: TimeInterval = 0) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: Date().addingTimeInterval(offsetSeconds))
    }

    private static func isoDaysAgo(_ days: Int, hourOffset: Int = 0) -> String {
        let calendar = Calendar.current
        let base = calendar.date(byAdding: .day, value: -days, to: Date()) ?? Date()
        let shifted = calendar.date(byAdding: .hour, value: hourOffset, to: base) ?? base
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: shifted)
    }

    @MainActor static func makeModel() -> AppModel {
        let directory = FileManager.default.temporaryDirectory.appending(path: "store-capture-\(UUID().uuidString)")
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let credentials: Credentials
        if isFleetMode {
            credentials = Credentials(
                server: URL(string: "https://studio-mac.tailnet.ts.net")!,
                nodeID: "mobile:store-fleet-fixture",
                token: "fictional-store-fixture"
            )
        } else {
            // Match a running embedded origin for HostAllowlist. This process's
            // fixture session still intercepts every request; no socket is opened.
            EmbeddedLoopback.port = 19999
            credentials = Credentials(
                server: URL(string: "http://127.0.0.1:19999")!,
                nodeID: "mobile:store-fixture",
                token: "fictional-store-fixture"
            )
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StoreScreenshotProtocol.self]
        let client = DaemonClient(
            server: credentials.server,
            nodeID: credentials.nodeID,
            token: credentials.token,
            session: URLSession(configuration: configuration)
        )
        let model = AppModel(
            credentials: credentials,
            client: client,
            store: SnapshotStore(directory: directory),
            queue: OutboundQueue(directory: directory),
            chatDirectory: directory
        )
        if isFleetMode {
            model.selectedTab = .chat
            model.requestedChatThread = .supervisor
        } else if isLocalAgentMode {
            model.selectedTab = .chat
            model.requestedChatThread = .agent
        }
        return model
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        guard let url = request.url else { return }
        let object: Any = Self.responseObject(for: url)
        do {
            let data = try JSONSerialization.data(withJSONObject: object)
            let response = HTTPURLResponse(
                url: url, statusCode: 200, httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]
            )!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    private static func responseObject(for url: URL) -> Any {
        let now = isoDate()
        let today: [[String: Any]] = [
            task("outline", "Outline the Q4 roadmap", priority: 80),
            task("notes", "Review yesterday's notes", priority: 60),
            task("walk", "Take a 30-minute walk outside", priority: 40)
        ]

        switch url.path {
        case "/mobile/capabilities":
            let caps: [String: Any] = [
                "protocol": 1,
                "imageAttachments": true,
                "maxImageAttachments": 20,
                "conversationCatalog": true
            ]
            return caps
        case "/mobile/summary":
            let summaryTasks: [[String: Any]] = today.map { $0.merging(["overdue": false]) { _, new in new } }
            let counts: [String: Any] = ["today": 3, "this_week": 2, "overdue": 0, "pendingActions": 0]
            let brief: [String: Any] = [
                "headline": isFleetMode ? "4 agents active · 1 decision waiting on you." : "Private on-device focus plan ready."
            ]
            let summary: [String: Any] = [
                "generatedAt": now,
                "today": summaryTasks,
                "counts": counts,
                "pendingActions": emptyList,
                "brief": brief
            ]
            return summary
        case "/tasks":
            let queue = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "queue" }?.value
            let items: [[String: Any]] = queue == "agent"
                ? [task("ci-verify", "Verify Xcode 27.2 release build", bucket: "today", priority: 90, queue: "agent")]
                : today + [task("reading", "Make time for a new book", bucket: "this_week")]
            return ["tasks": items]
        case "/tasks/clarifications":
            let question: [String: Any] = [
                "id": "outline-time", "taskId": "outline",
                "question": "How much time would you like for the Q4 roadmap outline?",
                "context": "Your morning plan", "proposedAction": "Set aside 45 minutes",
                "sources": emptyStrings, "status": "pending", "createdAt": now
            ]
            return [question]
        case "/pending-actions":
            return ["actions": emptyList]
        case "/settings/models":
            return modelSettingsPayload()
        case "/settings/models/test":
            let res: [String: Any] = ["ok": true, "model": isFleetMode ? "gpt-6.2-sol" : "Apple Intelligence"]
            return res
        case "/budget":
            let budget: [String: Any] = [
                "today": "2026-12-10",
                "dailyUsdLimit": 25.0,
                "bonusUsdToday": 0.0,
                "effectiveLimitUsd": 25.0,
                "spentUsd": 4.82,
                "remainingUsd": 20.18,
                "exceeded": false,
                "calls": 42
            ]
            return budget
        case "/workspace/persona":
            return ["markdown": "# OpenAGI\n\nKeep updates concise, highlight risks early, and verify every PR before asking to merge."]
        case "/workspace/skills":
            return ["skills": emptyList]
        case "/workspace/jobs":
            return ["jobs": emptyList]
        case "/workspace/integrations":
            return ["integrations": emptyList]
        case "/conversations":
            let supRow: [String: Any] = [
                "id": "main", "thread": "supervisor", "title": "Supervisor",
                "preview": "All 3 pinned projects are on track — PR #412 is ready for your call.",
                "updatedAt": now, "messageCount": 2, "readOnly": false
            ]
            let agentRow: [String: Any] = [
                "id": "main", "thread": "agent", "title": "Morning Focus Plan",
                "preview": "All handled privately on this iPhone with Apple Intelligence",
                "updatedAt": now, "messageCount": 2, "readOnly": false
            ]
            return ["conversations": [supRow, agentRow]]
        case "/conversations/supervisor/reasoning-effort":
            let effort: [String: Any] = [
                "supported": true,
                "provider": "openai",
                "model": "gpt-6.2-sol",
                "effort": "high",
                "configuredDefault": "medium",
                "options": ["low", "medium", "high", "xhigh"]
            ]
            return effort
        case let path where path.hasPrefix("/conversations/supervisor/"):
            return supervisorMessagesPayload()
        case let path where path.hasPrefix("/conversations/"):
            return localAgentMessagesPayload()
        case "/fleet/api/state":
            return fleetStatePayload()
        case "/fleet/api/hierarchy":
            return fleetHierarchyPayload()
        case "/fleet/api/portfolio":
            return fleetPortfolioPayload()
        case "/fleet/api/requests":
            return fleetRequestsPayload()
        case "/fleet/api/load-balancer":
            return loadBalancerPayload()
        case "/fleet/api/search":
            return fleetSearchPayload()
        case "/fleet/api/walkthrough":
            let walkthrough: [String: Any] = ["active": false, "paused": false, "total": 2, "items": emptyList]
            return walkthrough
        case "/fleet/api/catch-up":
            let seenToken: [String: Any] = ["at": now, "revisions": emptyDict]
            let catchUp: [String: Any] = [
                "generatedAt": now,
                "verifiedOutcomes": emptyList,
                "supervisorActions": emptyList,
                "changedDecisions": emptyList,
                "seenToken": seenToken
            ]
            return catchUp
        case "/coding/api/projects":
            return codingProjectsPayload()
        case "/coding/api/chats":
            return codingChatsPayload()
        case "/coding/api/search":
            return codingSearchPayload()
        default:
            return emptyDict
        }
    }

    // MARK: - Fictional Payloads

    private static func task(
        _ id: String,
        _ title: String,
        bucket: String = "today",
        priority: Int = 50,
        queue: String = "user"
    ) -> [String: Any] {
        let now = isoDate()
        return [
            "id": id, "queue": queue, "title": title, "description": "", "bucket": bucket,
            "priority": priority, "tags": emptyStrings, "source": "manual", "status": "pending",
            "dependsOn": emptyStrings, "createdAt": now, "updatedAt": now
        ]
    }

    private static func modelSettingsPayload() -> [String: Any] {
        if isFleetMode {
            let active: [String: Any] = ["provider": "openai", "model": "gpt-6.2-sol"]
            let anthropic: [String: Any] = ["configured": true, "model": "claude-sonnet-5-5"]
            let openai: [String: Any] = ["configured": true, "model": "gpt-6.2-sol"]
            let chatgpt: [String: Any] = ["signedIn": true, "email": "alex@northstar.dev"]
            let claudeCli: [String: Any] = ["available": true, "model": "claude-sonnet-5-5"]
            let codexCli: [String: Any] = ["available": true, "model": "gpt-6.2-sol"]
            let onDevice: [String: Any] = ["available": true, "connected": true]
            let providers: [String: Any] = [
                "anthropic": anthropic, "openai": openai, "chatgpt": chatgpt,
                "claudeCli": claudeCli, "codexCli": codexCli, "onDevice": onDevice
            ]
            return ["preference": "auto", "active": active, "wordOfModel": true, "providers": providers]
        }
        let active: [String: Any] = ["provider": "on-device", "model": "Apple Intelligence"]
        let anthropic: [String: Any] = ["configured": false]
        let openai: [String: Any] = ["configured": false]
        let chatgpt: [String: Any] = ["signedIn": false]
        let onDevice: [String: Any] = ["available": true, "connected": true]
        let providers: [String: Any] = [
            "anthropic": anthropic, "openai": openai, "chatgpt": chatgpt, "onDevice": onDevice
        ]
        return ["preference": "on-device", "active": active, "wordOfModel": true, "providers": providers]
    }

    private static func supervisorMessagesPayload() -> [String: Any] {
        let t1 = isoDate(offsetSeconds: -420)
        let t2 = isoDate(offsetSeconds: -300)
        let tool1: [String: Any] = ["name": "fleet_status", "ok": true]
        let tool2: [String: Any] = ["name": "github_pr_checks", "ok": true]
        let msg1: [String: Any] = [
            "id": "sup-msg-1", "role": "user", "at": t1,
            "text": "How's the 1.2 release looking across OpenAGI, Atlas API, and Harbor?"
        ]
        let msg2: [String: Any] = [
            "id": "sup-msg-2", "role": "assistant", "at": t2,
            "text": "All 3 pinned projects are moving smoothly — **4 coding agents** are active and **1 PR** is ready for your call:\n\n- **OpenAGI** · PR #412 (1.2 Onboarding & iPhone Duo polish) — CI green across iPhone, Duo, and iPad.\n- **Atlas API** · Claude Code finished streaming cache benchmarks (p95 down 42% to 34ms); PR #289 CI is running.\n- **Harbor** · Paseo verified zero-downtime staging key rotation.\n\nApprove **PR #412** in the Needs You card below whenever you're ready.",
            "tools": [tool1, tool2]
        ]
        return ["thread": "supervisor", "messages": [msg1, msg2]]
    }

    private static func localAgentMessagesPayload() -> [String: Any] {
        let t1 = isoDate(offsetSeconds: -360)
        let t2 = isoDate(offsetSeconds: -300)
        let msg1: [String: Any] = [
            "id": "local-msg-1", "role": "user", "at": t1,
            "text": "Plan my morning offline — outline the Q4 roadmap, review yesterday's notes, and fit in a 30-minute walk."
        ]
        let msg2: [String: Any] = [
            "id": "local-msg-2", "role": "assistant", "at": t2,
            "text": "All handled privately on this iPhone with **Apple Intelligence** (zero server):\n\n1. **9:45 AM — Q4 Roadmap Outline** (45 min focus block)\n2. **10:30 AM — Review Yesterday's Notes** (20 min · 3 action items)\n3. **11:00 AM — Walk Outside** (30 min reset)\n\nI added all three to Today and saved the roadmap focus to your on-device memory."
        ]
        return ["thread": "agent", "messages": [msg1, msg2]]
    }

    private static func fleetStatePayload() -> [String: Any] {
        let now = isoDate()
        let m5 = isoDate(offsetSeconds: -300)
        let m18 = isoDate(offsetSeconds: -1080)
        let m40 = isoDate(offsetSeconds: -2400)
        let h2 = isoDate(offsetSeconds: -7200)

        let pr412CI: [String: Any] = ["state": "SUCCESS", "failing": emptyStrings, "pending": emptyStrings]
        let pr412: [String: Any] = [
            "ref": "northstar/openagi#412", "url": "https://github.com/northstar/openagi/pull/412",
            "state": "OPEN", "title": "iOS 1.2 Onboarding, Word of Model & App Store Suite",
            "additions": 642, "deletions": 118, "changedFiles": 11, "ci": pr412CI
        ]
        let t1: [String: Any] = [
            "key": "codex:openagi-ios12", "kind": "codex",
            "title": "OpenAGI 1.2 Onboarding, Word of Model & Duo Polish",
            "project": "OpenAGI", "workspace": "openAGI", "repo": "northstar/openagi",
            "branch": "release/ios-1.2", "state": "ready-needs-human", "health": "red",
            "live": false, "actorLabel": "codex · gpt-6.2-sol", "subchannel": "OpenAGI/iOS",
            "lastActivityAt": m5,
            "lastAgentText": "All 148 unit & UI checks passed across iPhone 6.9\", Duo, and iPad 13\". Ready to merge PR #412.",
            "pr": pr412
        ]

        let pr289CI: [String: Any] = ["state": "PENDING", "failing": emptyStrings, "pending": ["load-bench"]]
        let pr289: [String: Any] = [
            "ref": "northstar/atlas-api#289", "url": "https://github.com/northstar/atlas-api/pull/289",
            "state": "OPEN", "title": "Streaming edge cache & pool warm-up",
            "additions": 384, "deletions": 91, "changedFiles": 8, "ci": pr289CI
        ]
        let t2: [String: Any] = [
            "key": "claude:atlas-cache", "kind": "claude",
            "title": "Streaming Edge Cache Benchmarks & Connection Pooling",
            "project": "Atlas API", "workspace": "atlas-api", "repo": "northstar/atlas-api",
            "branch": "perf/streaming-cache", "state": "waiting-ci", "health": "green",
            "live": true, "actorLabel": "claude · sonnet-5.5", "subchannel": "Atlas API/Edge",
            "lastActivityAt": m18,
            "lastAgentText": "p95 streaming latency dropped 42% (59ms -> 34ms). Waiting on final load-test check on PR #289.",
            "pr": pr289
        ]

        let t3: [String: Any] = [
            "key": "paseo:harbor-keys", "kind": "paseo",
            "title": "Zero-Downtime Multi-Region Deploy Key Rotation",
            "project": "Harbor", "workspace": "harbor-infra", "repo": "northstar/harbor",
            "branch": "ops/key-rotation", "state": "needs-human", "health": "red",
            "live": false, "actorLabel": "paseo · gpt-6.2-sol", "subchannel": "Harbor/Clusters",
            "lastActivityAt": m40,
            "lastAgentText": "Staging key rotation passed health probes in us-east-2 and eu-west-1. Promote to production now?"
        ]

        let t4: [String: Any] = [
            "key": "antigravity:ledger-charts", "kind": "antigravity",
            "title": "Real-Time Revenue Telemetry & Export Cards",
            "project": "Ledger Web", "workspace": "ledger-web", "repo": "northstar/ledger",
            "branch": "feat/telemetry-cards", "state": "running", "health": "green",
            "live": true, "actorLabel": "antigravity · gemini-2.5", "subchannel": "Ledger Web/UI",
            "lastActivityAt": h2,
            "lastAgentText": "Rendering accessible OLED chart palettes and running snapshot tests."
        ]

        let card1 = fleetDecisionCardPR412(noticedAt: m5)
        let card2 = fleetDecisionCardHarbor(noticedAt: m40)

        let q1: [String: Any] = [
            "id": "q-pr-412", "kind": "merge_ready",
            "title": "Merge PR #412 — OpenAGI 1.2 Onboarding & Duo Polish?",
            "body": "CI green across iPhone 6.9\", Duo & iPad 13\".",
            "options": ["Merge PR #412", "Hold for QA"],
            "threadKey": "codex:openagi-ios12", "prRef": "northstar/openagi#412",
            "createdAt": m5, "needsYou": true
        ]
        let q2: [String: Any] = [
            "id": "q-harbor-promote", "kind": "agent-ask",
            "title": "Promote Harbor zero-downtime key rotation to production?",
            "body": "Staging probes passed across both regions.",
            "options": ["Promote now", "Schedule tonight"],
            "threadKey": "paseo:harbor-keys",
            "createdAt": m40, "needsYou": true
        ]

        let ev1: [String: Any] = [
            "id": "ev-1", "kind": "pr_green", "actor": "codex", "project": "OpenAGI",
            "title": "PR #412 passed all 148 CI checks", "prRef": "northstar/openagi#412", "at": m5
        ]
        let ev2: [String: Any] = [
            "id": "ev-2", "kind": "benchmark", "actor": "claude", "project": "Atlas API",
            "title": "Streaming p95 latency cut 42% (34ms)", "prRef": "northstar/atlas-api#289", "at": m18
        ]
        let ev3: [String: Any] = [
            "id": "ev-3", "kind": "deploy", "actor": "paseo", "project": "Harbor",
            "title": "Staging key rotation verified", "at": m40
        ]

        let activeSummary: [String: Any] = ["running": 4, "waitingCi": 2, "needsYou": 2, "total": 8]
        let snapshot: [String: Any] = ["at": now, "threads": [t1, t2, t3, t4], "sourceErrors": emptyDict]
        let preferences: [String: Any] = [
            "autoApprove": true, "mergePolicy": "manual_confirm",
            "cadence": "balanced", "autoSlices": emptyStrings
        ]

        return [
            "mode": "propose", "enabled": true, "running": false, "lastTickAt": now,
            "activeSummary": activeSummary, "snapshot": snapshot,
            "questions": [q1, q2], "cards": [card1, card2],
            "actions": emptyList, "activityEvents": [ev1, ev2, ev3], "preferences": preferences
        ]
    }

    private static func fleetDecisionCardPR412(noticedAt: String) -> [String: Any] {
        let brief: [String: Any] = [
            "context": "Ship OpenAGI 1.2 onboarding, Word of Model routing, and full screenshot suite.",
            "whatChanged": "All 148 checks passed (+642 / -118 across 11 files) with zero warnings.",
            "decision": "Merge to main now, or hold for an extra device pass?"
        ]
        let primaryAction: [String: Any] = [
            "op": "answer", "label": "Merge PR #412", "value": "Merge PR #412", "recommended": true
        ]
        let secondaryAction: [String: Any] = ["op": "defer", "label": "Later", "value": "later"]
        let dvGoal: [String: Any] = [
            "title": "Ship OpenAGI 1.2 to TestFlight & App Store",
            "text": "Land the 1.2 onboarding upgrade, Word of Model support, and verified Duo/iPad UI.",
            "unknown": false
        ]
        let dvPR: [String: Any] = [
            "ref": "northstar/openagi#412",
            "title": "iOS 1.2 Onboarding, Word of Model & App Store Suite",
            "facts": ["CI green", "+642 / -118", "No conflicts"]
        ]
        let dvStatus: [String: Any] = [
            "done": ["148 unit & UI checks green", "iPhone 6.9\", Duo & iPad 13\" verified"],
            "blocked": emptyStrings, "unverified": emptyStrings, "prs": [dvPR], "unknown": false
        ]
        let opt1: [String: Any] = [
            "value": "Merge PR #412", "label": "Merge PR #412",
            "consequence": "Merges to main and prepares build 2187.", "recommended": true
        ]
        let opt2: [String: Any] = [
            "value": "Hold for QA", "label": "Hold for QA",
            "consequence": "Keeps PR open while you run an extra check."
        ]
        let dvDecision: [String: Any] = [
            "question": "Merge PR #412 into main?", "options": [opt1, opt2], "unknown": false
        ]
        let dvRec: [String: Any] = [
            "option": "Merge PR #412", "label": "Merge PR #412",
            "why": "Every automated suite passed cleanly.", "unknown": false
        ]
        let decisionView: [String: Any] = [
            "version": 1, "goal": dvGoal, "status": dvStatus, "decision": dvDecision,
            "recommendation": dvRec, "unknowns": emptyStrings, "evidence": emptyList, "media": emptyList
        ]
        return [
            "id": "card-pr-412", "questionId": "q-pr-412", "kind": "merge_ready", "kindLabel": "PR ready",
            "headline": "Merge PR #412 — OpenAGI 1.2 Onboarding & Duo Polish?",
            "needsYou": true,
            "decisionHeadline": "Merge PR #412 — OpenAGI 1.2 Onboarding & Duo Polish?",
            "decisionFact": "CI green across iPhone 6.9\", iPhone Duo & iPad 13\".",
            "brief": brief,
            "recommendation": "Merge PR #412 — every simulator suite and unit check is green.",
            "summary": "CI green across iPhone 6.9\", Duo & iPad 13\" (+642 / -118).",
            "canReply": true, "threadKey": "codex:openagi-ios12", "threadKeys": ["codex:openagi-ios12"],
            "project": "OpenAGI", "subchannel": "OpenAGI/iOS", "workspace": "openAGI",
            "repo": "northstar/openagi", "prRef": "northstar/openagi#412",
            "prUrl": "https://github.com/northstar/openagi/pull/412", "ciState": "SUCCESS",
            "noticedAt": noticedAt, "risky": false, "options": ["Merge PR #412", "Hold for QA"],
            "primaryAction": primaryAction, "secondaryAction": secondaryAction, "decisionView": decisionView
        ]
    }

    private static func fleetDecisionCardHarbor(noticedAt: String) -> [String: Any] {
        let primaryAction: [String: Any] = [
            "op": "answer", "label": "Promote now", "value": "Promote now", "recommended": true
        ]
        let secondaryAction: [String: Any] = ["op": "defer", "label": "Later", "value": "later"]
        return [
            "id": "card-harbor-promote", "questionId": "q-harbor-promote",
            "kind": "agent-ask", "kindLabel": "Needs decision",
            "headline": "Promote Harbor zero-downtime key rotation to production?",
            "needsYou": true,
            "decisionHeadline": "Promote Harbor zero-downtime key rotation to production?",
            "decisionFact": "Staging soaked 24h cleanly across us-east-2 & eu-west-1.",
            "summary": "Both staging regions passed all probes. Promote now or schedule tonight?",
            "canReply": true, "threadKey": "paseo:harbor-keys", "threadKeys": ["paseo:harbor-keys"],
            "project": "Harbor", "subchannel": "Harbor/Clusters", "workspace": "harbor-infra",
            "repo": "northstar/harbor", "noticedAt": noticedAt, "risky": true,
            "options": ["Promote now", "Schedule tonight"],
            "primaryAction": primaryAction, "secondaryAction": secondaryAction
        ]
    }

    private static func fleetHierarchyPayload() -> [String: Any] {
        let openagiSession: [String: Any] = [
            "key": "codex:openagi-ios12", "title": "OpenAGI 1.2 Onboarding, Word of Model & Duo Polish",
            "workspace": "openAGI", "theme": "iOS 1.2", "state": "ready-needs-human",
            "host": "studio-mac", "prRefs": ["northstar/openagi#412"], "needsYouCount": 1
        ]
        let openagiTheme: [String: Any] = [
            "id": "ios", "name": "iOS 1.2",
            "counts": ["running": 1, "idle": 1, "sleeping": 0, "total": 2],
            "needsYouCount": 1, "prRefs": ["northstar/openagi#412"], "sessions": [openagiSession]
        ]
        let openagiProj: [String: Any] = [
            "id": "openagi", "name": "OpenAGI", "supervisorTitle": "OpenAGI Supervisor",
            "repo": "northstar/openagi", "pinned": true, "priority": "P0",
            "goal": "Ship OpenAGI 1.2 across iPhone, Duo, iPad, Watch & Mac",
            "monitoringHeadline": "PR #412 green & ready for merge",
            "counts": ["running": 2, "idle": 1, "sleeping": 0, "total": 3],
            "needsYouCount": 1,
            "prSummary": ["total": 2, "open": 2, "ready": 1, "ciFailing": 0, "blocked": 0, "merged": 4],
            "themes": [openagiTheme]
        ]

        let atlasSession: [String: Any] = [
            "key": "claude:atlas-cache", "title": "Streaming Edge Cache Benchmarks & Connection Pooling",
            "workspace": "atlas-api", "theme": "Edge Streaming", "state": "waiting-ci",
            "host": "studio-mac", "prRefs": ["northstar/atlas-api#289"], "needsYouCount": 0
        ]
        let atlasTheme: [String: Any] = [
            "id": "edge", "name": "Edge Streaming",
            "counts": ["running": 1, "idle": 0, "sleeping": 0, "total": 1],
            "needsYouCount": 0, "prRefs": ["northstar/atlas-api#289"], "sessions": [atlasSession]
        ]
        let atlasProj: [String: Any] = [
            "id": "atlas-api", "name": "Atlas API", "supervisorTitle": "Atlas API Supervisor",
            "repo": "northstar/atlas-api", "pinned": true, "priority": "HIGH",
            "goal": "Sub-40ms p95 edge streaming latency",
            "monitoringHeadline": "PR #289 load benchmark CI running",
            "counts": ["running": 1, "idle": 1, "sleeping": 0, "total": 2],
            "needsYouCount": 0,
            "prSummary": ["total": 1, "open": 1, "ready": 0, "ciFailing": 0, "blocked": 0, "merged": 2],
            "themes": [atlasTheme]
        ]

        let harborSession: [String: Any] = [
            "key": "paseo:harbor-keys", "title": "Zero-Downtime Multi-Region Deploy Key Rotation",
            "workspace": "harbor-infra", "theme": "Clusters", "state": "needs-human",
            "host": "linux-hub", "prRefs": emptyStrings, "needsYouCount": 1
        ]
        let harborTheme: [String: Any] = [
            "id": "clusters", "name": "Clusters",
            "counts": ["running": 0, "idle": 1, "sleeping": 0, "total": 1],
            "needsYouCount": 1, "prRefs": emptyStrings, "sessions": [harborSession]
        ]
        let harborProj: [String: Any] = [
            "id": "harbor", "name": "Harbor", "supervisorTitle": "Harbor Supervisor",
            "repo": "northstar/harbor", "pinned": true, "priority": "HIGH",
            "goal": "Zero-downtime multi-region deploys",
            "monitoringHeadline": "Staging key rotation verified",
            "counts": ["running": 1, "idle": 0, "sleeping": 0, "total": 1],
            "needsYouCount": 1, "themes": [harborTheme]
        ]

        let ledgerProj: [String: Any] = [
            "id": "ledger-web", "name": "Ledger Web", "supervisorTitle": "Ledger Web Supervisor",
            "repo": "northstar/ledger", "pinned": false, "approvedDone": true,
            "counts": ["running": 0, "idle": 0, "sleeping": 2, "total": 2],
            "needsYouCount": 0, "themes": emptyList
        ]

        return [
            "totalProjects": 4, "totalThemes": 5, "totalSessions": 8,
            "projects": [openagiProj, atlasProj, harborProj, ledgerProj]
        ]
    }

    private static func fleetPortfolioPayload() -> [String: Any] {
        let now = isoDate()
        let m5 = isoDate(offsetSeconds: -300)
        let m18 = isoDate(offsetSeconds: -1080)
        let m40 = isoDate(offsetSeconds: -2400)
        let d1 = isoDaysAgo(1)

        let totals: [String: Any] = [
            "projects": 4, "threads": 8, "running": 4, "waitingCi": 2, "needsYou": 2,
            "orphanedNeedsHuman": 0, "stalled": 0, "activeWorkItems": 4, "activeWorkUnowned": 0,
            "pinned": 3, "blocked": 0, "working": 2, "waitingOnYou": 1, "movingForward": 2, "done": 1
        ]

        let openagiCharter: [String: Any] = [
            "mode": "milestone_ship",
            "objective": "Ship OpenAGI 1.2 with native iPhone Duo, iPad 13\", Watch & Apple Intelligence local mode",
            "strategy": "Zero-flake Xcode 27.2 verification, Pure Black OLED defaults, and Word of Model task-aware routing.",
            "successCriteria": [
                "100% green CI on iPhone 6.9\", iPhone Duo & iPad Pro 13\"",
                "Zero account required for Apple Intelligence local mode"
            ],
            "metrics": ["Crash-free sessions >= 99.9%", "App Store 1.2 approval"],
            "safeAutonomy": ["Run unit & UI tests", "Fix lint and CI regressions"],
            "approvalGates": ["Merge release PRs", "Submit to App Store Connect"],
            "cadence": "daily", "updatedAt": m5
        ]
        let openagiPR1: [String: Any] = [
            "ref": "northstar/openagi#412", "number": 412,
            "title": "iOS 1.2 Onboarding, Word of Model & App Store Suite",
            "url": "https://github.com/northstar/openagi/pull/412",
            "state": "OPEN", "ciStatus": "SUCCESS", "threadKey": "codex:openagi-ios12"
        ]
        let openagiPR2: [String: Any] = [
            "ref": "northstar/openagi#415", "number": 415,
            "title": "Apple Watch quick-reply haptics & Live Activity polish",
            "url": "https://github.com/northstar/openagi/pull/415",
            "state": "OPEN", "ciStatus": "PENDING", "threadKey": "codex:openagi-ios12"
        ]
        let openagiQ: [String: Any] = [
            "id": "q-pr-412", "kind": "merge_ready",
            "title": "Merge PR #412 — OpenAGI 1.2 Onboarding & Duo Polish?",
            "threadKey": "codex:openagi-ios12", "prRef": "northstar/openagi#412", "createdAt": m5
        ]
        let openagiCI: [String: Any] = [
            "threadKey": "codex:openagi-ios12", "title": "Apple Watch quick-reply haptics & Live Activity polish",
            "prRef": "northstar/openagi#415", "prUrl": "https://github.com/northstar/openagi/pull/415",
            "ciState": "PENDING", "lastActivityAt": m5
        ]
        let openagiWork: [String: Any] = [
            "id": "aw-1", "goal": "Cut OpenAGI 1.2 release candidate build 2187",
            "nextAction": "Merge PR #412 and upload refreshed App Store screenshots",
            "ownerThreadKey": "codex:openagi-ios12", "prRef": "northstar/openagi#412",
            "state": "waiting_on_you", "urgency": "P0"
        ]
        let openagiThread: [String: Any] = [
            "key": "codex:openagi-ios12", "title": "OpenAGI 1.2 Onboarding, Word of Model & Duo Polish",
            "state": "ready-needs-human", "prRef": "northstar/openagi#412",
            "hasOpenQuestion": true, "lastActivityAt": m5
        ]
        let openagiCounts: [String: Any] = [
            "running": 2, "waitingCi": 1, "needsYou": 1, "orphanedNeedsHuman": 0,
            "stalled": 0, "done": 3, "total": 3, "activeWork": 2, "blocked": 0, "openPrs": 2
        ]
        let proj1: [String: Any] = [
            "id": "openagi", "name": "OpenAGI", "pinned": true, "priority": "P0",
            "repo": "northstar/openagi", "stage": "waiting_on_you",
            "stageReason": "PR #412 green across iPhone, Duo & iPad — ready for merge",
            "headline": "Ship OpenAGI 1.2 with Onboarding, Word of Model & Duo",
            "goal": "Ship OpenAGI 1.2 across iOS, iPhone Duo, iPad, Watch & Mac",
            "latestActivityAt": m5, "counts": openagiCounts,
            "openQuestions": [openagiQ], "openPrs": [openagiPR1, openagiPR2],
            "waitingCiItems": [openagiCI], "activeWork": [openagiWork],
            "threads": [openagiThread], "charter": openagiCharter
        ]

        let atlasCharter: [String: Any] = [
            "mode": "continuous_iteration",
            "objective": "Keep global p95 token-stream latency under 40ms",
            "strategy": "Benchmark-gated PRs with automated regression checks on every merge.",
            "successCriteria": ["p95 <= 40ms across US & EU PoPs"],
            "cadence": "weekly", "updatedAt": m18
        ]
        let atlasPR: [String: Any] = [
            "ref": "northstar/atlas-api#289", "number": 289,
            "title": "Streaming edge cache & pool warm-up",
            "url": "https://github.com/northstar/atlas-api/pull/289",
            "state": "OPEN", "ciStatus": "PENDING", "threadKey": "claude:atlas-cache"
        ]
        let atlasCI: [String: Any] = [
            "threadKey": "claude:atlas-cache", "title": "Streaming edge cache & pool warm-up",
            "prRef": "northstar/atlas-api#289", "prUrl": "https://github.com/northstar/atlas-api/pull/289",
            "ciState": "PENDING", "lastActivityAt": m18
        ]
        let atlasWork: [String: Any] = [
            "id": "aw-2", "goal": "Land streaming edge cache PR #289",
            "nextAction": "Wait for load-bench CI check to pass",
            "ownerThreadKey": "claude:atlas-cache", "prRef": "northstar/atlas-api#289",
            "state": "moving_forward", "urgency": "HIGH"
        ]
        let atlasThread: [String: Any] = [
            "key": "claude:atlas-cache", "title": "Streaming Edge Cache Benchmarks & Connection Pooling",
            "state": "waiting-ci", "prRef": "northstar/atlas-api#289",
            "hasOpenQuestion": false, "lastActivityAt": m18
        ]
        let atlasCounts: [String: Any] = [
            "running": 2, "waitingCi": 1, "needsYou": 0, "orphanedNeedsHuman": 0,
            "stalled": 0, "done": 2, "total": 3, "activeWork": 1, "blocked": 0, "openPrs": 1
        ]
        let proj2: [String: Any] = [
            "id": "atlas-api", "name": "Atlas API", "pinned": true, "priority": "HIGH",
            "repo": "northstar/atlas-api", "stage": "moving_forward",
            "stageReason": "Claude Code cut p95 latency 42% (34ms) · PR #289 CI running",
            "headline": "Edge streaming cache & warm connection pools",
            "goal": "Sub-40ms p95 edge streaming latency",
            "latestActivityAt": m18, "counts": atlasCounts,
            "openPrs": [atlasPR], "waitingCiItems": [atlasCI],
            "activeWork": [atlasWork], "threads": [atlasThread], "charter": atlasCharter
        ]

        let harborCharter: [String: Any] = [
            "mode": "ongoing_ops",
            "objective": "Zero-downtime rolling upgrades and automated key rotation",
            "strategy": "24h staging soak before owner-approved production cutover.",
            "cadence": "weekly", "updatedAt": m40
        ]
        let harborPR: [String: Any] = [
            "ref": "northstar/harbor#94", "number": 94,
            "title": "Dual-key staging & production rotation workflow",
            "url": "https://github.com/northstar/harbor/pull/94",
            "state": "OPEN", "ciStatus": "SUCCESS", "threadKey": "paseo:harbor-keys"
        ]
        let harborThread: [String: Any] = [
            "key": "paseo:harbor-keys", "title": "Zero-Downtime Multi-Region Deploy Key Rotation",
            "state": "needs-human", "hasOpenQuestion": true, "lastActivityAt": m40
        ]
        let harborCounts: [String: Any] = [
            "running": 1, "waitingCi": 0, "needsYou": 1, "orphanedNeedsHuman": 0,
            "stalled": 0, "done": 1, "total": 2, "activeWork": 1, "blocked": 0, "openPrs": 1
        ]
        let proj3: [String: Any] = [
            "id": "harbor", "name": "Harbor", "pinned": true, "priority": "HIGH",
            "repo": "northstar/harbor", "stage": "moving_forward",
            "stageReason": "Zero-downtime staging key rotation verified in us-east-2 & eu-west-1",
            "headline": "Multi-region deploy key rotation",
            "goal": "Zero-downtime multi-region infrastructure deploys",
            "latestActivityAt": m40, "counts": harborCounts,
            "openPrs": [harborPR], "threads": [harborThread], "charter": harborCharter
        ]

        let ledgerCounts: [String: Any] = [
            "running": 0, "waitingCi": 0, "needsYou": 0, "orphanedNeedsHuman": 0,
            "stalled": 0, "done": 2, "total": 2, "activeWork": 0, "blocked": 0, "openPrs": 0
        ]
        let proj4: [String: Any] = [
            "id": "ledger-web", "name": "Ledger Web", "pinned": false, "approvedDone": true,
            "repo": "northstar/ledger", "stage": "done",
            "stageReason": "Invoice PDF v2 & OLED telemetry charts shipped and approved",
            "headline": "Q4 Billing & Telemetry Refresh", "latestActivityAt": d1,
            "counts": ledgerCounts, "threads": emptyList
        ]

        return ["at": now, "snapshotAt": now, "totals": totals, "projects": [proj1, proj2, proj3, proj4]]
    }

    private static func fleetRequestsPayload() -> [String: Any] {
        let now = isoDate()
        let todayRecent = isoDate(offsetSeconds: -240)
        let todayEarlier = isoDate(offsetSeconds: -900)
        let thisWeek1 = isoDaysAgo(3)
        let thisWeek2 = isoDaysAgo(4)

        let totals: [String: Any] = [
            "total": 4, "open": 3, "waitingOnYou": 1, "movingForward": 2,
            "done": 1, "dismissed": 0, "blocked": 0
        ]

        let act1: [String: Any] = [
            "id": "act-review-412", "label": "Review Decision", "kind": "review_decision",
            "prompt": "Walk me through PR #412 and confirm it's ready to merge."
        ]
        let req1: [String: Any] = [
            "id": "req-1", "messageId": "sup-msg-1",
            "summary": "Upgrade iOS 1.2 onboarding, add Word of Model toggle, and refresh App Store screenshots",
            "project": "OpenAGI", "stage": "waiting_on_you", "status": "open",
            "statusReason": "PR #412 is green across iPhone 6.9\", Duo & iPad 13\" — awaiting merge approval.",
            "lastReply": "All 148 checks passed on PR #412. Tap Review Decision to merge and prepare build 2187.",
            "threadKey": "codex:openagi-ios12", "threadTitle": "OpenAGI 1.2 Onboarding, Word of Model & Duo Polish",
            "questionId": "q-pr-412", "prRef": "northstar/openagi#412",
            "prUrl": "https://github.com/northstar/openagi/pull/412", "handoffConfirmed": true,
            "createdAt": todayEarlier, "updatedAt": todayRecent, "readyToVerify": false,
            "suggestedActions": [act1]
        ]

        let act2: [String: Any] = [
            "id": "act-check-289", "label": "Check Progress", "kind": "status",
            "prompt": "Check CI status on PR #289 in Atlas API."
        ]
        let req2: [String: Any] = [
            "id": "req-2",
            "summary": "Benchmark streaming edge cache in Atlas API and cut p95 latency under 40ms",
            "project": "Atlas API", "stage": "moving_forward", "status": "open",
            "statusReason": "p95 latency dropped 42% (59ms -> 34ms); PR #289 load check finishing.",
            "lastReply": "Claude Code verified 34ms p95 across 10k concurrent streams on PR #289.",
            "threadKey": "claude:atlas-cache", "threadTitle": "Streaming Edge Cache Benchmarks & Connection Pooling",
            "prRef": "northstar/atlas-api#289", "prUrl": "https://github.com/northstar/atlas-api/pull/289",
            "handoffConfirmed": true, "createdAt": todayEarlier, "updatedAt": todayEarlier,
            "readyToVerify": true, "suggestedActions": [act2]
        ]

        let act3: [String: Any] = [
            "id": "act-harbor-status", "label": "Check Progress", "kind": "status",
            "prompt": "Give me the latest Harbor staging soak metrics."
        ]
        let req3: [String: Any] = [
            "id": "req-3",
            "summary": "Verify zero-downtime staging deploy key rotation across us-east-2 & eu-west-1",
            "project": "Harbor", "stage": "moving_forward", "status": "open",
            "statusReason": "24h staging soak complete with zero dropped requests; ready for prod window.",
            "threadKey": "paseo:harbor-keys", "threadTitle": "Zero-Downtime Multi-Region Deploy Key Rotation",
            "prRef": "northstar/harbor#94", "prUrl": "https://github.com/northstar/harbor/pull/94",
            "handoffConfirmed": true, "createdAt": thisWeek1, "updatedAt": thisWeek1,
            "readyToVerify": false, "suggestedActions": [act3]
        ]

        let req4: [String: Any] = [
            "id": "req-4",
            "summary": "Ship Invoice PDF v2 layout fix and OLED telemetry cards",
            "project": "Ledger Web", "stage": "done", "status": "done",
            "statusReason": "Merged & verified in production.",
            "createdAt": thisWeek2, "updatedAt": thisWeek2, "readyToVerify": false
        ]

        return ["at": now, "windowDays": 14, "totals": totals, "requests": [req1, req2, req3, req4]]
    }

    private static func loadBalancerPayload() -> [String: Any] {
        let now = isoDate()
        let reset = isoDate(offsetSeconds: 3 * 3600)

        let claudeAcc1: [String: Any] = [
            "id": "claude-1", "email": "alex@northstar.dev", "organization": "Northstar Engineering",
            "provider": "claude", "status": "active", "disabled": false,
            "utilizationPct": 34.0, "window": "5h", "resetAt": reset
        ]
        let claudeAcc2: [String: Any] = [
            "id": "claude-2", "email": "pool-eu@northstar.dev", "organization": "Northstar Build Pool",
            "provider": "claude", "status": "active", "disabled": false,
            "utilizationPct": 18.0, "window": "5h", "resetAt": reset
        ]
        let claudePool: [String: Any] = [
            "id": "claude", "label": "Claude", "activeAccounts": 2, "totalAccounts": 2,
            "availableModels": 4, "models": ["claude-sonnet-5-5", "claude-opus-5-5"],
            "status": "healthy", "accounts": [claudeAcc1, claudeAcc2]
        ]

        let codexAcc1: [String: Any] = [
            "id": "codex-1", "email": "alex@northstar.dev", "provider": "codex",
            "status": "active", "disabled": false, "utilizationPct": 41.0, "window": "5h", "resetAt": reset
        ]
        let codexAcc2: [String: Any] = [
            "id": "codex-2", "email": "ci-worker@northstar.dev", "provider": "codex",
            "status": "active", "disabled": false, "utilizationPct": 15.0, "window": "5h", "resetAt": reset
        ]
        let codexPool: [String: Any] = [
            "id": "codex", "label": "OpenAI / Codex", "activeAccounts": 2, "totalAccounts": 2,
            "availableModels": 5, "models": ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-luna"],
            "status": "healthy", "accounts": [codexAcc1, codexAcc2]
        ]

        let localAcc1: [String: Any] = [
            "id": "local-apple", "email": "Apple Intelligence · On-Device", "provider": "on-device",
            "status": "active", "disabled": false, "utilizationPct": 0.0, "window": "local"
        ]
        let localAcc2: [String: Any] = [
            "id": "local-ollama", "email": "Ollama · Studio Mac (llama3.2)", "provider": "local",
            "status": "active", "disabled": false, "utilizationPct": 12.0, "window": "local"
        ]
        let localPool: [String: Any] = [
            "id": "local", "label": "Local Models (Apple Intelligence · Ollama)",
            "activeAccounts": 2, "totalAccounts": 2, "availableModels": 3,
            "models": ["apple-foundation-models", "llama3.2", "qwen2.5-coder"],
            "status": "healthy", "accounts": [localAcc1, localAcc2]
        ]

        let consumer1: [String: Any] = [
            "id": "codex:openagi-ios12", "title": "OpenAGI 1.2 Onboarding, Word of Model & Duo Polish",
            "project": "OpenAGI", "provider": "codex", "turns": 38,
            "outputTokens": 184_200, "cacheReadTokens": 2_410_000, "recent48h": true
        ]
        let consumer2: [String: Any] = [
            "id": "claude:atlas-cache", "title": "Streaming Edge Cache Benchmarks & Connection Pooling",
            "project": "Atlas API", "provider": "claude", "turns": 26,
            "outputTokens": 112_800, "cacheReadTokens": 1_780_000, "recent48h": true
        ]
        let procs: [String: Any] = ["claude": 3, "codex": 2, "antigravity": 1]

        return [
            "ok": true, "checkedAt": now, "proxyBaseUrl": "http://127.0.0.1:8317",
            "smartModelRouting": true, "subagentModel": "claude-sonnet-5-5",
            "activeProcesses": procs,
            "providers": [claudePool, codexPool, localPool],
            "topConsumers": [consumer1, consumer2]
        ]
    }

    private static func fleetSearchPayload() -> [String: Any] {
        let r1: [String: Any] = [
            "key": "codex:openagi-ios12", "title": "OpenAGI 1.2 Onboarding, Word of Model & Duo Polish",
            "workspace": "openAGI", "repo": "northstar/openagi", "branch": "release/ios-1.2",
            "prRef": "northstar/openagi#412", "state": "ready-needs-human", "health": "red",
            "snippet": "All 148 unit & UI checks passed across iPhone 6.9\", Duo & iPad 13\".", "live": false
        ]
        let r2: [String: Any] = [
            "key": "claude:atlas-cache", "title": "Streaming Edge Cache Benchmarks & Connection Pooling",
            "workspace": "atlas-api", "repo": "northstar/atlas-api", "branch": "perf/streaming-cache",
            "prRef": "northstar/atlas-api#289", "state": "waiting-ci", "health": "green",
            "snippet": "p95 streaming latency dropped 42% (34ms) under 10k concurrent streams.", "live": true
        ]
        let r3: [String: Any] = [
            "key": "paseo:harbor-keys", "title": "Zero-Downtime Multi-Region Deploy Key Rotation",
            "workspace": "harbor-infra", "repo": "northstar/harbor", "branch": "ops/key-rotation",
            "state": "needs-human", "health": "red",
            "snippet": "Staging rotation passed health probes in us-east-2 and eu-west-1.", "live": false
        ]
        let r4: [String: Any] = [
            "key": "antigravity:ledger-charts", "title": "Real-Time Revenue Telemetry & Export Cards",
            "workspace": "ledger-web", "repo": "northstar/ledger", "branch": "feat/telemetry-cards",
            "state": "running", "health": "green",
            "snippet": "Rendering OLED telemetry charts and verifying snapshot tests.", "live": true
        ]
        return ["query": "openagi", "totalIndexed": 4, "results": [r1, r2, r3, r4]]
    }

    private static func codingProjectsPayload() -> [String: Any] {
        let now = isoDate()
        let p1: [String: Any] = [
            "projectId": "proj-openagi", "slug": "openagi", "name": "OpenAGI",
            "repoSlug": "northstar/openagi", "roots": ["/Users/alex/dev/openagi"], "aliases": ["openAGI"],
            "stats": ["total": 3, "active": 2, "archived": 1, "waiting": 1, "lastActivityAt": now]
        ]
        let p2: [String: Any] = [
            "projectId": "proj-atlas", "slug": "atlas-api", "name": "Atlas API",
            "repoSlug": "northstar/atlas-api", "roots": ["/Users/alex/dev/atlas-api"], "aliases": emptyStrings,
            "stats": ["total": 2, "active": 2, "archived": 0, "waiting": 0, "lastActivityAt": now]
        ]
        let p3: [String: Any] = [
            "projectId": "proj-harbor", "slug": "harbor", "name": "Harbor",
            "repoSlug": "northstar/harbor", "roots": ["/Users/alex/dev/harbor"], "aliases": emptyStrings,
            "stats": ["total": 2, "active": 1, "archived": 1, "waiting": 1, "lastActivityAt": now]
        ]
        return ["projects": [p1, p2, p3]]
    }

    private static func codingChatsPayload() -> [String: Any] {
        let now = isoDate()
        let c1: [String: Any] = [
            "chatId": "chat-openagi-ios12", "projectId": "proj-openagi", "hostNodeId": "studio-mac",
            "title": "OpenAGI 1.2 Onboarding, Word of Model & Duo Polish",
            "executionState": "direct_owned",
            "executionBinding": ["mode": "direct", "runner": "codex", "hostNodeId": "studio-mac"],
            "provenance": emptyList, "prRefs": ["northstar/openagi#412"], "branch": "release/ios-1.2",
            "provider": "codex", "model": "gpt-6.2-sol", "status": "ready",
            "eventCount": 42, "lastSeq": 42,
            "lastMessagePreview": "All 148 unit & UI checks passed across iPhone 6.9\", Duo & iPad 13\".",
            "updatedAt": now
        ]
        let c2: [String: Any] = [
            "chatId": "chat-atlas-cache", "projectId": "proj-atlas", "hostNodeId": "studio-mac",
            "title": "Streaming Edge Cache Benchmarks & Connection Pooling",
            "executionState": "linked_live",
            "executionBinding": ["mode": "linked", "runner": "claude", "hostNodeId": "studio-mac"],
            "provenance": emptyList, "prRefs": ["northstar/atlas-api#289"], "branch": "perf/streaming-cache",
            "provider": "claude", "model": "claude-sonnet-5-5", "status": "running",
            "eventCount": 28, "lastSeq": 28,
            "lastMessagePreview": "p95 streaming latency dropped 42% (34ms). Waiting on load-bench CI.",
            "updatedAt": now
        ]
        let c3: [String: Any] = [
            "chatId": "chat-harbor-keys", "projectId": "proj-harbor", "hostNodeId": "linux-hub",
            "title": "Zero-Downtime Multi-Region Deploy Key Rotation",
            "executionState": "verified_resumable",
            "executionBinding": ["mode": "linked", "runner": "paseo", "hostNodeId": "linux-hub"],
            "provenance": emptyList, "prRefs": ["northstar/harbor#94"], "branch": "ops/key-rotation",
            "provider": "paseo", "model": "gpt-6.2-sol", "status": "waiting",
            "eventCount": 19, "lastSeq": 19,
            "lastMessagePreview": "Staging key rotation passed health probes across us-east-2 & eu-west-1.",
            "updatedAt": now
        ]
        let c4: [String: Any] = [
            "chatId": "chat-ledger-charts", "projectId": "proj-openagi", "hostNodeId": "studio-mac",
            "title": "Real-Time Revenue Telemetry & Export Cards",
            "executionState": "linked_live",
            "executionBinding": ["mode": "linked", "runner": "antigravity", "hostNodeId": "studio-mac"],
            "provenance": emptyList, "prRefs": emptyStrings, "branch": "feat/telemetry-cards",
            "provider": "antigravity", "model": "gemini-2.5-pro", "status": "running",
            "eventCount": 15, "lastSeq": 15,
            "lastMessagePreview": "Rendering OLED telemetry charts and verifying snapshot tests.",
            "updatedAt": now
        ]
        return ["chats": [c1, c2, c3, c4]]
    }

    private static func codingSearchPayload() -> [String: Any] {
        let now = isoDate()
        let h1: [String: Any] = [
            "eventId": "ev-codex-1", "chatId": "chat-openagi-ios12", "projectId": "proj-openagi",
            "hostNodeId": "studio-mac", "sourceKind": "codex", "archived": false,
            "ts": now, "role": "assistant",
            "snippet": "Verified Word of Model toggle and iPhone Duo split-pane layout on PR #412."
        ]
        let h2: [String: Any] = [
            "eventId": "ev-claude-1", "chatId": "chat-atlas-cache", "projectId": "proj-atlas",
            "hostNodeId": "studio-mac", "sourceKind": "claude_code", "archived": false,
            "ts": now, "role": "assistant",
            "snippet": "Edge streaming cache benchmark reached 34ms p95 across 10k streams."
        ]
        let h3: [String: Any] = [
            "eventId": "ev-paseo-1", "chatId": "chat-harbor-keys", "projectId": "proj-harbor",
            "hostNodeId": "linux-hub", "sourceKind": "paseo", "archived": false,
            "ts": now, "role": "assistant",
            "snippet": "Zero-downtime staging key rotation verified in us-east-2 & eu-west-1."
        ]
        return ["hits": [h1, h2, h3]]
    }
}
#endif
