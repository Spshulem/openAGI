#if DEBUG
import Foundation
import SwiftUI
import os

// UI tests exercise the real screens and transport decoder with synthetic
// responses. The test model uses a synthetic credential and an isolated store;
// its transport intercepts every request instead of contacting a real daemon.
@MainActor
struct UITestRoot: View {
    @State private var model = UITestProtocol.makeModel()
    @State private var session = AppSession.shared

    var body: some View {
        Group {
            if session.phase == .pairing {
                PairingView(prefillServer: session.pairingServer,
                            onCancel: { session.goBack() }, onPaired: { session.paired() })
            } else if ProcessInfo.processInfo.arguments.contains("--ui-guided-setup") {
                WelcomeView(availability: .unsupported, prefersChat: true)
            } else if StoreScreenshotProtocol.isOnboardingMode {
                WelcomeView(availability: .available, prefersChat: false)
            } else {
                RootTabView(testingModel: model)
            }
        }
        .preferredColorScheme(ProcessInfo.processInfo.arguments.contains("--ui-dark") ? .dark : nil)
    }
}

final class UITestProtocol: URLProtocol, @unchecked Sendable {
    static var isEnabled: Bool {
        ProcessInfo.processInfo.arguments.contains("--ui-testing") || StoreScreenshotProtocol.isEnabled
    }

    /// XCTest launches the app with OS_ACTIVITY_DT_MODE=YES and
    /// OS_ACTIVITY_MODE=info, so every log line is mirrored to stdout and
    /// stderr: a pseudo-terminal that xcodebuild drains. UI queries are
    /// evaluated on the app's main thread, and XCTest logs several lines for
    /// every accessibility attribute a query reads (about 60,000 lines in one
    /// long chat test). On a loaded CI runner the terminal fills, and the main
    /// thread blocks in write(2): idle waits hit their 60 s limit and queries
    /// fail with "Timed out while evaluating UI query". Send the UI-test
    /// console to a file in the app's temporary directory instead, where a
    /// write never waits on another process.
    static func divertConsoleOutput() {
        let path = FileManager.default.temporaryDirectory.appending(path: "ui-testing-console.log").path(percentEncoded: false)
        let descriptor = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0o644)
        guard descriptor >= 0 else { return }
        dup2(descriptor, STDOUT_FILENO)
        dup2(descriptor, STDERR_FILENO)
        close(descriptor)
    }
    private static let decidedActions = OSAllocatedUnfairLock(initialState: Set<String>())
    private struct BudgetFixtureState: Sendable {
        var dailyLimit: Double = 10.0
        var bonusToday: Double = 0.0
        var spent: Double = 2.5
    }
    private static let preference = OSAllocatedUnfairLock(initialState: "auto")
    private static let budgetState = OSAllocatedUnfairLock(initialState: BudgetFixtureState())
    private static let integrationKeySaved = OSAllocatedUnfairLock(initialState: false)
    private struct ChatLine: Sendable {
        let id: String
        let role: String
        let text: String
        let at: String
        let attachments: [[String: String]]
        var json: [String: Any] {
            var result: [String: Any] = ["id": id, "role": role, "text": text, "at": at]
            if !attachments.isEmpty { result["attachments"] = attachments }
            return result
        }
    }
    private static let chats = OSAllocatedUnfairLock(initialState: [String: [ChatLine]]())
    private static let namedChats = OSAllocatedUnfairLock(initialState: [String: String]())
    // --ui-chat-redesign: when a turn raised its approval, so it shows under
    // the reply that asked for it.
    private static let raisedApprovalAt = OSAllocatedUnfairLock<String?>(initialState: nil)
    private static let modelFailures = OSAllocatedUnfairLock(initialState: ProcessInfo.processInfo.arguments.contains("--ui-model-first-fails") ? 1 : 0)
    private static let date = "2026-10-18T12:00:00.000Z"

    @MainActor
    static func makeModel() -> AppModel {
        if StoreScreenshotProtocol.isEnabled { return StoreScreenshotProtocol.makeModel() }
        if let hub = hubModel() { return hub }
        let directory = FileManager.default.temporaryDirectory.appending(path: "ui-test-\(UUID().uuidString)")
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let credentials = Credentials(server: URL(string: "https://daemon.example.com")!,
                                      nodeID: "mobile:ui-fixture", token: "synthetic-ui-fixture")
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [UITestProtocol.self]
        let client = DaemonClient(server: credentials.server, nodeID: credentials.nodeID,
                                  token: credentials.token, session: URLSession(configuration: configuration))
        return AppModel(credentials: credentials, client: client,
                        store: SnapshotStore(directory: directory), queue: OutboundQueue(directory: directory),
                        chatDirectory: directory)
    }

    // App-to-hub smoke (qa/supervisor-continuity): the real app and transport
    // against an isolated QA hub with synthetic fixtures, instead of this
    // interceptor. The hub's address and the phone's test-only credential
    // come from the launch environment. The chat cache lives in Caches, so a
    // relaunch reopens the same conversation; `--ui-hub-reset` starts empty.
    @MainActor
    private static func hubModel() -> AppModel? {
        let env = ProcessInfo.processInfo.environment
        guard ProcessInfo.processInfo.arguments.contains("--ui-hub"),
              let server = env["OPENAGI_UI_HUB_URL"].flatMap(URL.init(string:)),
              let nodeID = env["OPENAGI_UI_HUB_NODE"], let token = env["OPENAGI_UI_HUB_TOKEN"] else { return nil }
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory
        let directory = base.appending(path: "ui-hub-smoke")
        if ProcessInfo.processInfo.arguments.contains("--ui-hub-reset") { try? FileManager.default.removeItem(at: directory) }
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let credentials = Credentials(server: server, nodeID: nodeID, token: token)
        let client = DaemonClient(server: server, nodeID: nodeID, token: token, session: URLSession(configuration: .ephemeral))
        // `--ui-pending-answer=<questionId>|<answer>`: as if that answer
        // button was tapped on a notification (the confirm sheet opens).
        if let arg = ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--ui-pending-answer=") }) {
            let parts = arg.dropFirst("--ui-pending-answer=".count).split(separator: "|", maxSplits: 1).map(String.init)
            if parts.count == 2 {
                PushRouter.shared.pendingNotificationAction = .answer(questionId: parts[0], answer: parts[1])
            }
        }
        return AppModel(credentials: credentials, client: client,
                        store: SnapshotStore(directory: directory), queue: OutboundQueue(directory: directory),
                        chatDirectory: directory)
    }

    private static let firstRequestUptime = ProcessInfo.processInfo.systemUptime
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        guard let url = request.url else { return }
        if ProcessInfo.processInfo.arguments.contains("--ui-unauthorized") {
            finish(status: 401, object: ["error": "unauthorized"])
            return
        }
        // --ui-offline: OpenAGI can't be reached at all (QA of every
        // "can't reach" state).
        if ProcessInfo.processInfo.arguments.contains("--ui-offline") {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        // --ui-offline-briefly: unreachable for the first 10 seconds after the
        // first request, then back (QA of error recovery with Retry).
        if ProcessInfo.processInfo.arguments.contains("--ui-offline-briefly"),
           ProcessInfo.processInfo.systemUptime - Self.firstRequestUptime < 10 {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        if url.path == "/message" {
            guard let data = Self.body(request), let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                finish(status: 400, object: ["error": "missing message body"])
                return
            }
            let thread = body["thread"] as? String ?? "agent"
            let conversationID = body["conversationId"] as? String ?? "main"
            let key = conversationID == "main" ? thread : "\(thread):\(conversationID)"
            let images = body["attachments"] as? [[String: String]] ?? []
            if images.contains(where: { image in
                guard image["mimeType"] == "image/jpeg", let encoded = image["data"],
                      let data = Data(base64Encoded: encoded) else { return true }
                return !data.starts(with: [255, 216, 255])
            }) {
                finish(status: 400, object: ["error": "Image pixels must reach the transport"])
                return
            }
            let reply = images.isEmpty ? "Synthetic reply" : "Synthetic image received in \(thread)"
            let at = ISO8601DateFormatter().string(from: Date())
            let previews = images.map { $0.filter { $0.key != "data" } }
            let text = body["text"] as? String ?? ""
            Self.chats.withLock { chats in
                chats[key, default: []].append(ChatLine(id: UUID().uuidString, role: "user", text: text, at: at, attachments: previews))
                chats[key, default: []].append(ChatLine(id: UUID().uuidString, role: "assistant", text: reply, at: at, attachments: []))
            }
            let delta = String(data: try! JSONSerialization.data(withJSONObject: ["text": reply, "reset": false]), encoding: .utf8)!
            let final = String(data: try! JSONSerialization.data(withJSONObject: ["reply": reply]), encoding: .utf8)!
            var stream = "event: delta\ndata: \(delta)\n\nevent: final\ndata: \(final)\n\n"
            let arguments = ProcessInfo.processInfo.arguments
            if arguments.contains("--ui-chat-redesign") {
                Self.raisedApprovalAt.withLock { $0 = at }
                stream = "event: status\ndata: {\"stage\":\"tool\",\"tool\":\"fleet_status\"}\n\n" + stream
            }
            if arguments.contains("--ui-chat-working") {
                // A turn still running: the tool hop has started, nothing more yet.
                let status = "event: status\ndata: {\"stage\":\"tool\",\"tool\":\"fleet_status\"}\n\n"
                guard let url = request.url, let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                                                                         headerFields: ["Content-Type": "text/event-stream"]) else { return }
                client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(status.utf8))
                return
            }
            deliver(status: 200, data: Data(stream.utf8), contentType: "text/event-stream")
            return
        }
        // Send Now in a fixture chat: the running tool hop has to finish
        // first, as main answers while a tool runs.
        if url.path == "/conversations/agent/interrupt" || url.path == "/conversations/supervisor/interrupt" {
            let requestId = Self.body(request).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["requestId"] as? String ?? ""
            finish(status: 200, object: ["status": "stopping", "tool": "fleet_status", "requestId": requestId])
            return
        }
        let empty = ProcessInfo.processInfo.arguments.contains("--ui-empty-today")
        let tasks = [Self.task(id: "demo-one", title: "Plan a synthetic demo"),
                     Self.task(id: "demo-two", title: "Review a synthetic demo")]
        switch url.path {
        case "/mobile/capabilities":
            finish(object: ["protocol": 1, "imageAttachments": true, "maxImageAttachments": 20, "conversationCatalog": true])
        case "/conversations":
            if request.httpMethod == "POST" {
                guard let body = Self.body(request), let payload = try? JSONSerialization.jsonObject(with: body) as? [String: String],
                      let thread = payload["thread"], ["agent", "supervisor"].contains(thread) else {
                    finish(status: 400, object: ["error": "invalid conversation"])
                    return
                }
                let id = UUID().uuidString.lowercased()
                Self.namedChats.withLock { $0[id] = thread }
                finish(status: 201, object: Self.summary(id: id, thread: thread))
            } else {
                let defaults = ["agent", "supervisor"].map { Self.summary(id: "main", thread: $0) }
                let named = Self.namedChats.withLock { $0 }.map { Self.summary(id: $0.key, thread: $0.value) }
                let web: [String: Any] = ["id": "web-" + String(repeating: "a", count: 32), "thread": "agent", "title": "A synthetic web conversation", "preview": "Earlier work on the web", "updatedAt": Self.date, "messageCount": 2, "readOnly": true]
                finish(object: ["conversations": defaults + named + [web]])
            }
        case "/mobile/summary":
            finish(object: ["generatedAt": Self.date, "today": empty ? [] : tasks.map { $0.merging(["overdue": false]) { _, new in new } },
                            "counts": ["today": empty ? 0 : 2, "this_week": 0, "overdue": 0, "pendingActions": Self.pendingActions.count],
                            "pendingActions": [], "brief": ["headline": empty ? "" : "Two tasks for your demo"]])
        case "/tasks":
            let queue = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "queue" }?.value
            finish(object: ["tasks": queue == "agent" ? [Self.task(id: "demo-agent", title: "Prepare a synthetic report", queue: "agent")] : tasks])
        case "/tasks/demo-one", "/tasks/demo-two":
            finish(object: tasks.first { $0["id"] as? String == url.lastPathComponent } ?? tasks[0])
        case "/pending-actions":
            finish(object: ["actions": Self.pendingActions])
        case "/pending-actions/computer-access/approve":
            Self.decidedActions.withLock { _ = $0.insert("computer-access") }
            finish(status: 400, object: ["ok": false, "error": "The computer-use node approved by the user is no longer online and control-ready."])
        case "/tasks/clarifications":
            finish(object: [["id": "question-one", "taskId": "demo-one", "question": "Is the synthetic demo ready?",
                             "context": "A synthetic UI test", "proposedAction": "Confirm the demo", "sources": [],
                             "status": "pending", "createdAt": Self.date]])
        case "/settings/models" where ProcessInfo.processInfo.arguments.contains("--ui-compact-supervisor"):
            finish(object: ["preference": "codex-cli", "active": ["provider": "codex-cli"],
                            "providers": ["anthropic": ["configured": false], "openai": ["configured": false],
                                          "codexCli": ["available": true]]])
        case "/conversations/supervisor/reasoning-effort" where ProcessInfo.processInfo.arguments.contains("--ui-compact-supervisor"):
            finish(object: ["supported": true, "effort": "high", "options": ["low", "medium", "high"]])
        case "/settings/models":
            let shouldFail = Self.modelFailures.withLock { remaining -> Bool in
                guard remaining > 0 else { return false }
                remaining -= 1
                return true
            }
            if shouldFail {
                finish(status: 404, object: ["error": "not found"])
                return
            }
            if request.httpMethod == "POST", let body = Self.body(request),
               let payload = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
               let selected = payload["preference"] as? String {
                Self.preference.withLock { $0 = selected }
            }
            finish(object: ["preference": Self.preference.withLock { $0 },
                            "active": ["provider": Self.preference.withLock { $0 == "openai" ? "openai" : "anthropic" }, "model": "demo-model"],
                            "providers": ["anthropic": ["configured": true, "model": "demo-model"],
                                          "openai": ["configured": true, "model": "demo-model"],
                                          "chatgpt": ["signedIn": false]]])
        case "/settings/models/test":
            finish(object: ["ok": true, "provider": Self.preference.withLock { $0 == "openai" ? "openai" : "anthropic" }, "model": "demo-model"])
        case "/budget":
            if request.httpMethod == "POST", let body = Self.body(request),
               let payload = try? JSONSerialization.jsonObject(with: body) as? [String: Any] {
                let limit = (payload["dailyUsdLimit"] as? NSNumber)?.doubleValue
                let resetBonus = payload["resetTodayBonus"] as? Bool == true
                let addBonus = (payload["addUsdToday"] as? NSNumber)?.doubleValue
                Self.budgetState.withLock { state in
                    if let limit { state.dailyLimit = limit }
                    if resetBonus { state.bonusToday = 0 }
                    if let addBonus { state.bonusToday += addBonus }
                }
            }
            let current = Self.budgetState.withLock { $0 }
            let effective = current.dailyLimit + current.bonusToday
            finish(object: [
                "today": "2026-10-18",
                "dailyUsdLimit": current.dailyLimit,
                "bonusUsdToday": current.bonusToday,
                "effectiveLimitUsd": effective,
                "spentUsd": current.spent,
                "remainingUsd": effective - current.spent,
                "exceeded": current.spent >= effective,
                "calls": 14
            ])
        case "/workspace/persona":
            finish(object: ["markdown": "Synthetic instructions for the UI test."])
        case "/workspace/skills": finish(object: ["skills": []])
        case "/workspace/jobs": finish(object: ["jobs": []])
        case "/workspace/integrations", "/workspace/integrations/linear":
            if request.httpMethod == "PUT" { Self.integrationKeySaved.withLock { $0 = true } }
            if request.httpMethod == "DELETE" { Self.integrationKeySaved.withLock { $0 = false } }
            let saved = Self.integrationKeySaved.withLock { $0 }
            finish(object: ["integrations": [["id": "linear", "name": "Linear", "available": true,
                                               "configured": saved, "apiKeySaved": saved]]])
        case "/workspace/integrations/linear/sync":
            finish(object: ["ok": true, "created": 1, "updated": 0, "completed": 0])
        case "/fleet/api/state" where ProcessInfo.processInfo.arguments.contains("--ui-question-items-fixture"):
            finish(object: UITestQuestionItemsFixture.state())
        case let path where path.hasPrefix("/fleet/api/threads/") && ProcessInfo.processInfo.arguments.contains("--ui-question-items-fixture"):
            // Not in the latest scan: the Thread sheet shows the card's saved context.
            finish(status: 404, object: ["error": "Thread not found"])
        case let path where path.hasPrefix("/fleet/api/cards/") && path.hasSuffix("/act")
            && ProcessInfo.processInfo.arguments.contains("--ui-question-items-fixture"):
            let cardID = path.dropFirst("/fleet/api/cards/".count).dropLast("/act".count)
            let body = Self.body(request).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
            let reply = UITestQuestionItemsFixture.act(cardID: String(cardID), body: body)
            finish(status: reply.status, object: reply.object)
        case "/fleet/api/state" where ProcessInfo.processInfo.arguments.contains("--ui-decision-view-fixture"):
            deliver(status: 200, data: Data(UITestNeedsYouFixture.decisionViewStateJSON.utf8), contentType: "application/json")
        case let path where path.hasPrefix("/fleet/api/threads/") && ProcessInfo.processInfo.arguments.contains("--ui-decision-view-fixture"):
            // Not in the latest scan: the Thread sheet shows the card's saved context.
            finish(status: 404, object: ["error": "Thread not found"])
        case "/fleet/api/state" where ProcessInfo.processInfo.arguments.contains("--ui-compact-supervisor"):
            var state = (try? JSONSerialization.jsonObject(with: Data(UITestNeedsYouFixture.stateJSON.utf8))) as? [String: Any] ?? [:]
            state["nextTickAt"] = ISO8601DateFormatter().string(from: Date().addingTimeInterval(45))
            state["autonomy"] = ["handledCount": 18, "autonomousPercent": 82,
                                 "recentActions": [["id": "veto-fixture", "canVeto": true,
                                                    "sliceLabel": "In-scope test & lint fixes"]]]
            state["catchUpSummary"] = "Two other checks finished overnight."
            finish(object: state)
        case "/fleet/api/state" where ProcessInfo.processInfo.arguments.contains("--ui-needs-you-fixture"):
            deliver(status: 200, data: Data(UITestNeedsYouFixture.stateJSON.utf8), contentType: "application/json")
        case "/fleet/api/state":
            finish(object: ["mode": "observe", "enabled": false, "running": false,
                            "snapshot": ["at": Self.date, "threads": [["key": "codex:fixture", "title": "Synthetic review thread", "workspace": "Demo workspace", "state": "needs-human"]]],
                            "questions": [["id": "context-fixture", "title": "Review the synthetic request", "body": "Read the recent activity before choosing a response.", "kind": "agent-ask", "threadKey": "codex:fixture", "options": ["yes", "no", "open thread"], "createdAt": Self.date]]])
        case "/fleet/api/search":
            finish(object: ["query": "synthetic", "totalIndexed": 1,
                            "results": [["key": "codex:fixture", "title": "Synthetic review thread", "workspace": "Demo workspace", "state": "needs-human", "health": "red", "snippet": "The synthetic change is ready for your review.", "live": true]]])
        case "/fleet/api/preferences":
            finish(object: ["ok": true, "preferences": ["mergePolicy": "manual_confirm", "cadence": "balanced", "autoSlices": []],
                            "state": ["mode": "observe", "enabled": false, "running": false,
                                      "snapshot": ["at": Self.date, "threads": [["key": "codex:fixture", "title": "Synthetic review thread", "workspace": "Demo workspace", "state": "needs-human"]]],
                                      "questions": [["id": "context-fixture", "title": "Review the synthetic request", "body": "Read the recent activity before choosing a response.", "kind": "agent-ask", "threadKey": "codex:fixture", "options": ["yes", "no", "open thread"], "createdAt": Self.date]]]])
        case "/fleet/api/threads/codex:fixture":
            finish(object: ["thread": ["key": "codex:fixture", "scannedAt": Self.date,
                                       "lastOwnerMessage": ["text": "Explain the synthetic change before I decide.", "at": Self.date],
                                       "lastAgentMessage": ["text": "The synthetic change is ready for your review. Nothing has been sent.", "at": Self.date],
                                       "conversation": ["messages": [
                                        ["id": "context-owner", "role": "user", "text": "Show the earlier synthetic request.", "at": Self.date],
                                        ["id": "context-agent", "role": "assistant", "text": "Here is the earlier synthetic explanation.", "at": Self.date]
                                       ], "truncated": false]]])
        case let path where path.hasPrefix("/fleet/api/questions/"):
            // Opening context is a read, never a submission of 'open thread'.
            finish(status: 500, object: ["error": "Opening context must not submit an answer"])
        case let path where path.hasPrefix("/conversations/"):
            let thread = path.contains("/supervisor/") ? "supervisor" : "agent"
            let id = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "conversationId" }?.value ?? "main"
            let key = id == "main" ? thread : "\(thread):\(id)"
            let sent = Self.chats.withLock { $0[key, default: []] }.map(\.json)
            if id != "main" && !id.hasPrefix("web-") {
                finish(object: ["thread": thread, "messages": sent])
                return
            }
            if thread == "supervisor", ProcessInfo.processInfo.arguments.contains("--ui-compact-supervisor") {
                let agents = (1...6).map { ["threadKey": "codex:demo-\($0)", "title": "Review \($0)", "state": "running"] }
                let history: [[String: Any]] = [
                    ["id": "jobs", "role": "assistant", "text": "Reply yes 11 to review. \nReply yes 12 to check. \nReply yes 13 to continue.", "at": Self.date, "dispatchedAgents": agents],
                    ["id": "ask", "role": "user", "text": "What changed in the checkout redesign?", "at": Self.date],
                    ["id": "answer", "role": "assistant", "text": "Customers can now check shipping costs before entering their payment details.\n\nThe preview passed keyboard navigation and the automated checks. The final review still needs a test on a small screen.\n\nI recommend keeping the current checkout live until that test passes.", "at": Self.date]
                ]
                finish(object: ["thread": thread, "messages": history + sent])
                return
            }
            if ProcessInfo.processInfo.arguments.contains("--ui-scroll-chat") {
                let rows: [[String: Any]] = (0..<50).map { index in
                    ["id": "scroll-\(index)", "role": index % 2 == 0 ? "user" : "assistant",
                     "text": index == 49 ? "Latest synthetic message" : "History item \(index). " + Self.longBullet,
                     "at": Self.date]
                }
                finish(object: ["thread": thread, "messages": rows + sent])
                return
            }
            if ProcessInfo.processInfo.arguments.contains("--ui-empty-chat") {
                finish(object: ["thread": thread, "messages": sent])
                return
            }
            if ProcessInfo.processInfo.arguments.contains("--ui-queue-chat") {
                // A long hub queue: one message running from another device
                // and several waiting, two of them long. Synthetic.
                let long = "Synthetic queued follow-up that is long enough to wrap across several lines on a phone, so the queue's height and its readability can be checked at every text size."
                let items: [[String: Any]] = [
                    ["requestId": "qa-running-0001", "text": "Synthetic message running now from the Mac", "state": "running",
                     "source": ["device": "mac", "name": "Mac"], "mine": false, "position": 0, "revision": 1],
                    ["requestId": "qa-queued-00002", "text": long, "state": "queued", "mine": true, "position": 1, "revision": 1],
                    ["requestId": "qa-queued-00003", "text": "Second synthetic queued message", "state": "queued", "mine": true, "position": 2, "revision": 1],
                    ["requestId": "qa-queued-00004", "text": long, "state": "queued", "source": ["device": "g2", "name": "G2"], "mine": false, "position": 3, "revision": 1],
                    ["requestId": "qa-queued-00005", "text": "Fourth synthetic queued message", "state": "queued", "mine": true, "position": 4, "revision": 1]
                ]
                finish(object: ["thread": thread, "messages": [
                    ["id": "queue-one", "role": "user", "text": "Earlier synthetic question", "at": Self.date],
                    ["id": "queue-two", "role": "assistant", "text": "Earlier synthetic answer", "at": Self.date]
                ] + sent, "nextBefore": NSNull(),
                    "inFlight": [["requestId": "qa-running-0001", "stage": "model"]],
                    "queue": ["revision": 3, "items": items, "ended": []]])
                return
            }
            if ProcessInfo.processInfo.arguments.contains("--ui-rich-chat") {
                // A compact reply: the tools it used, a table that has to
                // fit a phone, a list and a code block. Synthetic.
                let reply = "## Fleet summary\n\nTwo sessions need you; the rest are green.\n\n"
                    + "| Session | State | Next step |\n|---|---|---|\n"
                    + "| docs-build | Waiting on CI | Merge once the synthetic docs check passes and the preview link opens |\n"
                    + "| qa-bucket | Needs you | Approve the rename of the synthetic staging bucket |\n"
                    + "| api-tests | Green | Nothing to do |\n\n"
                    + "- Review **qa-bucket** first.\n- Then merge `docs-build`.\n\n"
                    + "```\nopenagi fleet status --synthetic\n```"
                finish(object: ["thread": "agent", "messages": [
                    ["id": "rich-one", "role": "user", "text": "How is the fleet?", "at": Self.date],
                    ["id": "rich-two", "role": "assistant", "text": reply, "at": Self.date,
                     "tools": [["name": "fleet_status", "ok": true], ["name": "github_pr_checks", "ok": true],
                               ["name": "github_pr_checks", "ok": true], ["name": "web_search", "ok": false]]]
                ]])
                return
            }
            if ProcessInfo.processInfo.arguments.contains("--ui-long-chat") {
                finish(object: ["thread": "agent", "messages": [
                    ["id": "history-one", "role": "user", "text": "yes", "at": Self.date],
                    ["id": "history-two", "role": "assistant", "text": "## Synthetic review\n\n- " + Self.longBullet + "\n\nThe final synthetic paragraph remains readable.", "at": Self.date]
                ]])
                return
            }
            finish(object: ["thread": "agent", "messages": [
                ["id": "history-one", "role": "user", "text": "Earlier synthetic question", "at": Self.date],
                ["id": "history-two", "role": "assistant", "text": "Earlier synthetic answer", "at": Self.date]
            ] + sent])
        default: finish(object: [:])
        }
    }

    static let dictationTranscript = String(repeating: "This synthetic dictated draft stays inside its native editor while the user reviews it. ", count: 12) + "End of synthetic dictation."

    private static var pendingActions: [[String: Any]] {
        var actions = [action(id: "approval-one", title: "Approve the first synthetic action"),
                       action(id: "approval-two", title: "Approve the second synthetic action")]
        if ProcessInfo.processInfo.arguments.contains("--ui-computer-approval") {
            actions.insert(["id": "computer-access", "toolName": "start_computer_use_session",
                            "summary": "Review the synthetic computer request",
                            "args": ["goal": "Read the synthetic project notes and prepare a draft for review. Keep all changes in the demo workspace until the owner reviews them. The final synthetic instruction must remain readable.",
                                     "nodeName": "Demo computer", "nodeId": "synthetic-computer"],
                            "reason": "Computer access is required to review the demo workspace.",
                            "status": "pending", "createdAt": date], at: 0)
        }
        if let raised = raisedApprovalAt.withLock({ $0 }) {
            actions.insert(["id": "raised-approval", "toolName": "send_email",
                            "summary": "Send Alex the QA access follow-up",
                            "reason": "You promised Alex an update on QA access. The draft recaps both workflows and keeps enablement pending until you confirm.",
                            "context": ["sessionId": "devices:agent:main"],
                            "status": "pending", "createdAt": raised], at: 0)
        }
        let decided = decidedActions.withLock { $0 }
        return actions.filter { !decided.contains($0["id"] as? String ?? "") }
    }

    static let longBullet = "This synthetic list item explains the context of a decision in enough detail to wrap naturally across several lines on a phone, including a cover display or one page of a book layout. The entire explanation must remain readable before anyone makes a decision."

    private static func summary(id: String, thread: String) -> [String: Any] {
        let key = id == "main" ? thread : "\(thread):\(id)"
        let lines = chats.withLock { $0[key, default: []] }
        return ["id": id, "thread": thread, "title": lines.first?.text ?? (id == "main" ? "Shared \(thread) chat" : "New chat"),
                "preview": lines.last?.text ?? "Start a conversation", "updatedAt": lines.last?.at ?? date,
                "messageCount": lines.count, "readOnly": false]
    }

    private static func task(id: String, title: String, queue: String = "user") -> [String: Any] {
        ["id": id, "queue": queue, "title": title, "description": "Synthetic UI test task", "bucket": "today",
         "priority": 50, "tags": [], "source": "manual", "status": "pending", "dependsOn": [],
         "createdAt": date, "updatedAt": date]
    }

    private static func action(id: String, title: String) -> [String: Any] {
        ["id": id, "toolName": "synthetic_demo", "summary": title, "status": "pending", "createdAt": date]
    }

    private static func body(_ request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var body = Data()
        var buffer = [UInt8](repeating: 0, count: 1024)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count <= 0 { break }
            body.append(buffer, count: count)
        }
        return body
    }

    private func finish(status: Int = 200, object: Any) {
        do { deliver(status: status, data: try JSONSerialization.data(withJSONObject: object), contentType: "application/json") }
        catch { client?.urlProtocol(self, didFailWithError: error) }
    }

    private func deliver(status: Int, data: Data, contentType: String) {
        guard let url = request.url, let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil,
                                                                 headerFields: ["Content-Type": contentType]) else { return }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
}
#endif
