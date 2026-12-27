import Foundation
import SupervisorChannelsKit

public enum MainConnectionIssue: String, Sendable, Equatable {
    case authorizationRequired = "main-pairing-required"
    case unavailable = "main-unavailable"
    case routingLoop = "main-routing-loop"

    public var message: String {
        switch self {
        case .authorizationRequired:
            "This worker reached main, but main hasn't authorized this phone. Use your existing main-issued phone pairing in Connection Settings. Your current pairing has been kept."
        case .unavailable:
            "This worker can't reach main. Check the worker's main connection, then refresh. Your saved work and pairing have been kept."
        case .routingLoop:
            "This worker's main address points to another worker in a loop. Correct its main connection, then refresh."
        }
    }
}

public enum DaemonError: Error {
    case unreachableHost(String)
    case unauthorized
    case notFound
    case conflict
    case server(Int, String? = nil)
    case invalidThreadKey
    case malformedResponse
    case transport(Error)
    // `POST /message` (and `/setup/test`) 503 with `{"error":"agent-host-
    // disabled"}` when the daemon has no model provider configured yet
    // (src/hosted-interface.js). A bare test daemon looks exactly like this,
    // and it is not "the server broke" -- it is a legible, expected state
    // chat's UI must say plainly rather than showing a generic server error.
    case agentHostDisabled
    case imagesUnsupported
    case invalidImages(String)
    case mainConnection(MainConnectionIssue)
}

extension DaemonError {
    // Main (or the worker in front of it) answered and refused the request
    // before running anything. Otherwise the connection itself failed, and
    // whether main got the message is unknown.
    public var isRejection: Bool {
        switch self {
        case .transport, .unreachableHost: false
        default: true
        }
    }
}

// `Error` doesn't conform to `Equatable`, so adding `.transport(Error)` above
// breaks synthesized conformance. Written by hand: every case compares by its
// own stable payload, and `.transport` compares only by case — two transport
// failures are "the same kind of error" for test/UI purposes regardless of
// what the underlying `URLError`/etc. actually was.
extension DaemonError: Equatable {
    public static func == (lhs: DaemonError, rhs: DaemonError) -> Bool {
        switch (lhs, rhs) {
        case let (.unreachableHost(a), .unreachableHost(b)): return a == b
        case (.unauthorized, .unauthorized): return true
        case (.notFound, .notFound): return true
        case (.conflict, .conflict): return true
        case let (.server(a, _), .server(b, _)): return a == b
        case (.invalidThreadKey, .invalidThreadKey): return true
        case (.malformedResponse, .malformedResponse): return true
        case (.transport, .transport): return true
        case (.agentHostDisabled, .agentHostDisabled), (.imagesUnsupported, .imagesUnsupported): return true
        case let (.invalidImages(a), .invalidImages(b)): return a == b
        case let (.mainConnection(a), .mainConnection(b)): return a == b
        default: return false
        }
    }
}

extension DaemonError: LocalizedError {
    public var errorDescription: String? {
        switch self {
        case .unreachableHost(let host):
            return "Can't reach \(host)."
        case .unauthorized:
            return "This phone is no longer authorized by the OpenAGI server."
        case .notFound:
            return "The requested item or route wasn't found on this OpenAGI server."
        case .conflict:
            return "That item already changed on the server."
        case .server(let code, let message):
            if let clean = message?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty {
                return clean
            }
            return "Server returned HTTP \(code)."
        case .invalidThreadKey:
            return "Can't open this thread."
        case .malformedResponse:
            return "The server returned an unexpected response."
        case .transport(let underlying):
            return underlying.localizedDescription
        case .agentHostDisabled:
            return "No agent host is configured on this OpenAGI daemon."
        case .imagesUnsupported:
            return "Update OpenAGI on your main server to send images."
        case .invalidImages(let detail):
            return detail
        case .mainConnection(let issue):
            return issue.message
        }
    }
}

public enum SummaryResponse: Sendable {
    case unchanged
    case fresh(MobileSummary, etag: String?)
}

public struct Enrollment: Codable, Sendable {
    public struct Node: Codable, Sendable { public let id: String; public let name: String; public let platform: String }
    public let node: Node
    public let nodeToken: String
}

// `POST /mobile/push`'s answer.
public struct PushRegistrationResult: Decodable, Sendable, Equatable {
    public var renew: Bool

    public init(renew: Bool = false) {
        self.renew = renew
    }

    private enum CodingKeys: String, CodingKey { case renew }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        renew = (try? c.decodeIfPresent(Bool.self, forKey: .renew)) ?? false
    }
}

public struct PushRegistrationStatus: Decodable, Sendable, Equatable {
    public struct Delivery: Decodable, Sendable, Equatable {
        public var attemptedAt: Date?
        public var type: String?
        public var collapseId: String?
        public var result: String?
        public var error: String?
        public var apnsId: String?
    }

    public var registered: Bool
    public var updatedAt: Date?
    public var environment: String?
    public var delivery: Delivery?
    public var sendingEnabled: Bool?
    public var messages: Bool?
    public var alerts: Bool
    public var questions: Bool
    public var approvals: Bool
    public var outcomes: Bool
    public var activities: Bool
    public var previews: String
    public var renew: Bool
    public var noLiveActivity: Bool
    public var activityRunning: Bool

    public init(registered: Bool = false, updatedAt: Date? = nil, environment: String? = nil,
                delivery: Delivery? = nil, alerts: Bool = false, questions: Bool = false,
                approvals: Bool = false, outcomes: Bool = false, activities: Bool = false,
                previews: String = "full", renew: Bool = false,
                noLiveActivity: Bool = false, activityRunning: Bool = false) {
        self.registered = registered
        self.updatedAt = updatedAt
        self.environment = environment
        self.delivery = delivery
        self.alerts = alerts
        self.questions = questions
        self.approvals = approvals
        self.outcomes = outcomes
        self.activities = activities
        self.previews = previews
        self.renew = renew
        self.noLiveActivity = noLiveActivity
        self.activityRunning = activityRunning
    }

    private enum CodingKeys: String, CodingKey {
        case registered, updatedAt, environment, delivery, sendingEnabled, messages, alerts, questions, approvals, outcomes, activities, previews,
             renew, noLiveActivity, activityRunning
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            registered: (try? c.decodeIfPresent(Bool.self, forKey: .registered)) ?? false,
            updatedAt: (try? c.decodeIfPresent(Date.self, forKey: .updatedAt)) ?? nil,
            environment: try? c.decodeIfPresent(String.self, forKey: .environment),
            delivery: try? c.decodeIfPresent(Delivery.self, forKey: .delivery),
            alerts: (try? c.decodeIfPresent(Bool.self, forKey: .alerts)) ?? false,
            questions: (try? c.decodeIfPresent(Bool.self, forKey: .questions)) ?? true,
            approvals: (try? c.decodeIfPresent(Bool.self, forKey: .approvals)) ?? false,
            outcomes: (try? c.decodeIfPresent(Bool.self, forKey: .outcomes)) ?? false,
            activities: (try? c.decodeIfPresent(Bool.self, forKey: .activities)) ?? false,
            previews: (try? c.decodeIfPresent(String.self, forKey: .previews)) ?? "full",
            renew: (try? c.decodeIfPresent(Bool.self, forKey: .renew)) ?? false,
            noLiveActivity: (try? c.decodeIfPresent(Bool.self, forKey: .noLiveActivity)) ?? false,
            activityRunning: (try? c.decodeIfPresent(Bool.self, forKey: .activityRunning)) ?? false
        )
        sendingEnabled = try? c.decodeIfPresent(Bool.self, forKey: .sendingEnabled)
        messages = try? c.decodeIfPresent(Bool.self, forKey: .messages)
    }
}

public actor DaemonClient {
    public static let sseReadIdleTimeoutSeconds: TimeInterval = 60
    public static let sseResourceTimeoutSeconds: TimeInterval = 86_400
    private static let transientGETRetryDelayNanoseconds: UInt64 = 350_000_000

    public static func makeSSESessionConfiguration() -> URLSessionConfiguration {
        let config = URLSessionConfiguration.default
        // Half-open NAT/Tailscale watchdog: the daemon sends a heartbeat every
        // 15s, so 60s of silence between bytes means a dead socket; meanwhile
        // timeoutIntervalForResource keeps healthy streams open all day.
        config.timeoutIntervalForRequest = sseReadIdleTimeoutSeconds
        config.timeoutIntervalForResource = sseResourceTimeoutSeconds
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.waitsForConnectivity = false
        return config
    }

    private static let defaultSSESession: URLSession = URLSession(configuration: makeSSESessionConfiguration())

    private let server: URL
    private let nodeID: String
    private let token: String
    private let session: URLSession
    private let sseSession: URLSession
    // Set when this pairing's main rejected `thread` on `/message` (it
    // predates shared threads). In memory only: a relaunch probes again, so
    // an updated main is picked up.
    private var sharedThreadsUnsupported = false
    private var focusedCardUnsupported = false
    // A hub from before coding-thread focus refuses `focusedThreadKey` as an
    // unsupported field; the message then goes without it (the thread is
    // only context, never a target), once per client.
    private var focusedThreadUnsupported = false
    private var replyThreadingUnsupported = false
    private var inThreadOnlyUnsupported = false
    // A main older than turn recovery rejects `requestId` (400, before the
    // turn runs). Remembered until relaunch; such a main cannot replay or
    // attach to a turn, so the chat falls back to "check before resending".
    public private(set) var turnIdsUnsupported = false

    /// Which OpenAGI pairing this client talks to (server and node). A
    /// queued action is only ever sent through the pairing it was
    /// confirmed for.
    public nonisolated var pairingID: String { "\(server.absoluteString)#\(nodeID)" }

    public init(server: URL, nodeID: String, token: String, session: URLSession = .shared, sseSession: URLSession? = nil) {
        self.server = server
        self.nodeID = nodeID
        self.token = token
        self.session = session
        self.sseSession = sseSession ?? (session === URLSession.shared ? Self.defaultSSESession : session)
    }

    public func summary(ifNoneMatch etag: String?) async throws -> SummaryResponse {
        var request = try authorizedRequest(path: "/mobile/summary", method: "GET")
        if let etag { request.setValue(etag, forHTTPHeaderField: "If-None-Match") }
        let (data, http) = try await performIdempotentGET(request)
        if http.statusCode == 304 { return .unchanged }
        let summary = try Self.decodeJSON(MobileSummary.self, from: data)
        return .fresh(summary, etag: http.value(forHTTPHeaderField: "ETag"))
    }

    // The morning plan and evening recap, for phone-only mode's local
    // notifications (a Mac sends its own).
    public func dailyPlan() async throws -> DailyPlanDigest {
        let request = try authorizedRequest(path: "/plan/daily", method: "GET", queryItems: [URLQueryItem(name: "llm", value: "0")])
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(DailyPlanDigest.self, from: data)
    }

    public func dailyRecap() async throws -> DailyRecapDigest {
        let (data, _) = try await perform(try authorizedRequest(path: "/recap/daily", method: "GET"))
        return try Self.decodeJSON(DailyRecapDigest.self, from: data)
    }

    public func complete(taskID: String) async throws {
        var request = try authorizedRequest(path: "/tasks/\(taskID)/complete", method: "POST")
        request.httpBody = Data(#"{"completedVia":"mobile"}"#.utf8)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        _ = try await perform(request)
    }

    public func heartbeat() async throws {
        var request = try authorizedRequest(path: "/nodes/heartbeat", method: "POST")
        // role is required and must be exactly "node". The name is deliberately
        // omitted: the daemon stores the name this node enrolled with and ignores
        // anything the wire claims, so sending one could only ever disagree. Sent
        // as a literal string (like complete()) rather than through JSONEncoder,
        // whose Dictionary-backed encoding has no guaranteed key order — a body a
        // test can assert on byte-for-byte has to be built the same way every time.
        request.httpBody = Data(#"{"nodeId":"\#(nodeID)","role":"node"}"#.utf8)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        _ = try await perform(request)
    }

    public func revoke() async throws {
        var request = try authorizedRequest(path: "/nodes/revoke", method: "POST")
        request.httpBody = Data(#"{"nodeId":"\#(nodeID)"}"#.utf8)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        _ = try await perform(request)
    }

    // MARK: - Tasks (mobile/PROTOCOL.md §5, mobile/FEATURES.md's Tasks tab)

    public func tasks(queue: String = "user", bucket: String? = nil, status: String? = nil, limit: Int? = nil) async throws -> [TaskRecord] {
        var items = [URLQueryItem(name: "queue", value: queue)]
        if let bucket { items.append(URLQueryItem(name: "bucket", value: bucket)) }
        if let status { items.append(URLQueryItem(name: "status", value: status)) }
        if let limit { items.append(URLQueryItem(name: "limit", value: String(limit))) }
        let request = try authorizedRequest(path: "/tasks", method: "GET", queryItems: items)
        let (data, _) = try await performIdempotentGET(request)
        return try Self.decodeJSON(TasksListResponse.self, from: data).tasks
    }

    public func staleAgentTasksCleanup(maxAgeDays: Int = 7) async throws -> StaleAgentTasksCleanupPreview {
        let items = [URLQueryItem(name: "maxAgeDays", value: String(max(1, min(365, maxAgeDays))))]
        let request = try authorizedRequest(path: "/tasks/agent-cleanup", method: "GET", queryItems: items)
        let (data, _) = try await performIdempotentGET(request)
        return try Self.decodeJSON(StaleAgentTasksCleanupPreview.self, from: data)
    }

    public func clearAgentTasks(ids: [String], reason: String = "owner_cleanup_review") async throws -> ClearAgentTasksResult {
        var request = try authorizedRequest(path: "/tasks/agent-cleanup", method: "POST")
        let body: [String: Any] = ["confirmed": true, "ids": ids, "reason": reason]
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(ClearAgentTasksResult.self, from: data)
    }

    public func task(id: String) async throws -> TaskRecord {
        let request = try authorizedRequest(path: "/tasks/\(id)", method: "GET")
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(TaskRecord.self, from: data)
    }

    public func createTask(_ input: NewTaskInput) async throws -> TaskRecord {
        var request = try authorizedRequest(path: "/tasks", method: "POST")
        var body: [String: Any] = ["title": input.title, "bucket": input.bucket.rawValue]
        if let priority = input.priority { body["priority"] = priority }
        if let dueDate = input.dueDate { body["dueDate"] = Self.isoString(dueDate) }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(TaskRecord.self, from: data)
    }

    // Only fields the caller actually set are sent -- `TaskPatch`'s
    // properties are all optional so a screen editing just the title, say,
    // never overwrites bucket/priority/status with stale local values.
    public func updateTask(id: String, patch: TaskPatch) async throws -> TaskRecord {
        var request = try authorizedRequest(path: "/tasks/\(id)", method: "PATCH")
        var body: [String: Any] = [:]
        if let title = patch.title { body["title"] = title }
        if let bucket = patch.bucket { body["bucket"] = bucket.rawValue }
        if let priority = patch.priority { body["priority"] = priority }
        if let dueDate = patch.dueDate { body["dueDate"] = dueDate.map(Self.isoString) ?? NSNull() }
        if let status = patch.status { body["status"] = status.rawValue }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(TaskRecord.self, from: data)
    }

    public func deleteTask(id: String) async throws {
        let request = try authorizedRequest(path: "/tasks/\(id)", method: "DELETE")
        _ = try await perform(request)
    }

    // MARK: - Clarifications

    public func clarifications(status: String? = "pending") async throws -> [Clarification] {
        let items = status.map { [URLQueryItem(name: "status", value: $0)] } ?? []
        let request = try authorizedRequest(path: "/tasks/clarifications", method: "GET", queryItems: items)
        let (data, _) = try await perform(request)
        return try Self.decodeJSON([Clarification].self, from: data)
    }

    // The daemon accepts exactly one of four fixed values here -- see
    // `ClarificationAnswer`'s doc comment -- never free text.
    public func answerClarification(id: String, answer: ClarificationAnswer) async throws -> ClarificationAnswerResponse {
        var request = try authorizedRequest(path: "/tasks/clarifications/\(id)/answer", method: "POST")
        request.httpBody = Data(#"{"answer":"\#(answer.rawValue)"}"#.utf8)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(ClarificationAnswerResponse.self, from: data)
    }

    // MARK: - Pending actions (mobile/PROTOCOL.md §6)

    public func pendingActions(status: String? = "pending") async throws -> [PendingAction] {
        let items = status.map { [URLQueryItem(name: "status", value: $0)] } ?? []
        let request = try authorizedRequest(path: "/pending-actions", method: "GET", queryItems: items)
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(PendingActionsResponse.self, from: data).actions
    }

    // Not routed through `perform()`: the daemon answers 400 (not just 200)
    // with a real `{ok:false, error:"..."}` body when the approved tool ran
    // and failed -- src/hosted-interface.js's approve handler returns
    // `invokeResult.ok ? 200 : 400`. Rejecting that status before decoding
    // made the Inbox's `!outcome.ok` branch unreachable and reported a failed
    // tool as "Can't reach OpenAGI". Android's `approveAction` does the same.
    public func approvePendingAction(id: String) async throws -> ApprovalOutcome {
        var request = try authorizedRequest(path: "/pending-actions/\(id)/approve", method: "POST")
        // Approved fleet sends/merges can take 30-60s to confirm over remote Paseo
        // hosts; the default 12s GET timeout caused false "Couldn't confirm" errors
        // even when the server succeeded seconds later.
        request.timeoutInterval = 120
        let (data, response) = try await Self.networkCall(request, session: session)
        if (response as? HTTPURLResponse)?.statusCode == 400 {
            return try Self.decodeJSON(ApprovalOutcome.self, from: data)
        }
        _ = try validate(response, data: data)
        return try Self.decodeJSON(ApprovalOutcome.self, from: data)
    }

    public func denyPendingAction(id: String, reason: String?) async throws -> DenyOutcome {
        var request = try authorizedRequest(path: "/pending-actions/\(id)/deny", method: "POST")
        request.timeoutInterval = 30
        request.httpBody = try JSONSerialization.data(withJSONObject: reason.map { ["reason": $0] } ?? [:])
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(DenyOutcome.self, from: data)
    }

    // MARK: - Chat (mobile/FEATURES.md's Chat tab)

    // `POST /message` with `Accept: text/event-stream` streams its own
    // reply directly on this response -- a different mechanism from the
    // always-on `GET /events` broadcast below. See ChatEvent's doc comment.
    // Throws before returning a stream if the request itself can't even be
    // sent (bad host, non-2xx status); streaming failures thereafter surface
    // through the returned stream's `AsyncThrowingStream` itself.
    //
    // `thread` puts the turn in one of the owner's two shared device threads
    // ("agent" or "supervisor"), the same conversation the G2 glasses and
    // any other paired phone read and write. A main from before shared
    // threads rejects the field with a 400, so the send is retried once
    // without it and keyed on `from` instead -- which is why the Supervisor
    // chat also sends `from`/`sessionId` as "mobile-supervisor": on an older
    // main that still keeps it apart from Chat, and on a newer one the
    // thread wins.
    public func sendMessageStreaming(text: String, thread: ConversationThread? = nil,
                                     from: String? = nil, sessionId: String? = nil, attachments: [ChatAttachment] = [],
                                     conversationId: String = "main", focusedCardId: String? = nil,
                                     focusedThreadKey: String? = nil,
                                     replyToMessageId: String? = nil,
                                     threadRootId: String? = nil,
                                     inThreadOnly: Bool = false,
                                     replySpans: [ReplySpan] = [],
                                     requestId: String? = nil) async throws -> AsyncThrowingStream<ChatEvent, Error> {
        // Check before uploading pixels. Older mains can reject a large body
        // before returning a useful error; that is not a dropped agent turn.
        if !attachments.isEmpty { try await requireImageSupport() }
        let useReplySpans: Bool
        if replySpans.isEmpty {
            useReplySpans = false
        } else {
            useReplySpans = await supportsReplySpans()
        }
        let effectiveText = (!replySpans.isEmpty && !useReplySpans)
            ? ReplySpan.formatPlainTextFallback(spans: replySpans, trailingText: text)
            : text
        var body: [String: Any] = ["text": effectiveText]
        if useReplySpans {
            body["replySpans"] = try JSONSerialization.jsonObject(with: ProtocolDecoder.jsonEncoder.encode(replySpans))
        }
        if !attachments.isEmpty {
            body["attachments"] = try JSONSerialization.jsonObject(with: ProtocolDecoder.jsonEncoder.encode(attachments))
        }
        if let from { body["from"] = from }
        if let sessionId { body["sessionId"] = sessionId }
        if let requestId, !turnIdsUnsupported { body["requestId"] = requestId }
        if conversationId != "main" { body["conversationId"] = conversationId }
        if conversationId != "main" && sharedThreadsUnsupported { throw DaemonError.notFound }
        let bytes: URLSession.AsyncBytes
        if let thread, !sharedThreadsUnsupported {
            var threaded = body
            threaded["thread"] = thread.rawValue
            if thread == .supervisor { threaded["parallel"] = false }
            if let focusedCardId, !focusedCardId.isEmpty, !focusedCardUnsupported {
                threaded["focusedCardId"] = focusedCardId
            } else if let focusedThreadKey, !focusedThreadKey.isEmpty, !focusedThreadUnsupported, !focusedCardUnsupported {
                threaded["focusedThreadKey"] = focusedThreadKey
            }
            if !replyThreadingUnsupported {
                if let replyToMessageId, !replyToMessageId.isEmpty { threaded["replyToMessageId"] = replyToMessageId }
                if let threadRootId, !threadRootId.isEmpty { threaded["threadRootId"] = threadRootId }
            }
            if inThreadOnly, !inThreadOnlyUnsupported {
                threaded["inThreadOnly"] = true
            }
            func openWithFallbacks(_ initial: [String: Any]) async throws -> URLSession.AsyncBytes {
                var current = initial
                while true {
                    do {
                        return try await openMessageStream(body: current)
                    } catch is InThreadOnlyRejected {
                        inThreadOnlyUnsupported = true
                        current.removeValue(forKey: "inThreadOnly")
                    } catch is ReplyThreadingRejected {
                        replyThreadingUnsupported = true
                        current.removeValue(forKey: "replyToMessageId")
                        current.removeValue(forKey: "threadRootId")
                    } catch is FocusedThreadRejected {
                        focusedThreadUnsupported = true
                        current.removeValue(forKey: "focusedThreadKey")
                    } catch is FocusedCardRejected {
                        focusedCardUnsupported = true
                        current.removeValue(forKey: "focusedCardId")
                    } catch is SharedThreadsRejected {
                        guard conversationId == "main" else { throw DaemonError.notFound }
                        sharedThreadsUnsupported = true
                        return try await openMessageStream(body: body)
                    }
                }
            }
            bytes = try await openWithFallbacks(threaded)
        } else {
            bytes = try await openMessageStream(body: body)
        }
        return AsyncThrowingStream { continuation in
            let pump = Task {
                var parser = SSEFrameParser()
                do {
                    for try await line in Self.lines(of: bytes) {
                        if Task.isCancelled { break }
                        if let frame = parser.feed(line), let chatEvent = ChatEvent.decode(frame) {
                            continuation.yield(chatEvent)
                        }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: DaemonError.transport(error))
                }
            }
            continuation.onTermination = { _ in pump.cancel() }
        }
    }

    private struct SharedThreadsRejected: Error {}
    private struct TurnIdRejected: Error {}
    private struct FocusedCardRejected: Error {}
    private struct FocusedThreadRejected: Error {}
    private struct ReplyThreadingRejected: Error {}
    private struct InThreadOnlyRejected: Error {}

    private struct MessageCapabilities: Decodable {
        let imageAttachments: Bool
        let maxImageAttachments: Int?
        let threadLiveStream: Bool?
        let replySpans: Bool?
    }

    private var cachedReplySpansSupport: Bool?

    public func supportsThreadLiveStream() async -> Bool {
        guard let request = try? authorizedRequest(path: "/mobile/capabilities", method: "GET"),
              let (data, http) = try? await performIdempotentGET(request),
              http.statusCode == 200,
              let caps = try? Self.decodeJSON(MessageCapabilities.self, from: data) else {
            return false
        }
        return caps.threadLiveStream == true
    }

    public func supportsReplySpans() async -> Bool {
        if let cachedReplySpansSupport { return cachedReplySpansSupport }
        guard let request = try? authorizedRequest(path: "/mobile/capabilities", method: "GET"),
              let (data, http) = try? await perform(request),
              http.statusCode == 200,
              let caps = try? Self.decodeJSON(MessageCapabilities.self, from: data) else {
            return false
        }
        let supported = caps.replySpans == true
        cachedReplySpansSupport = supported
        return supported
    }

    public func fleetThreadLiveStream(
        key: String,
        afterSeq: Int? = nil,
        limit: Int = 40
    ) -> AsyncThrowingStream<FleetThreadLiveEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    guard Self.isValidFleetThreadKey(key) else {
                        continuation.finish(throwing: DaemonError.invalidThreadKey)
                        return
                    }
                    var items = [URLQueryItem(name: "limit", value: String(max(1, min(200, limit))))]
                    if let afterSeq {
                        items.append(URLQueryItem(name: "afterSeq", value: String(afterSeq)))
                    }
                    var request = try authorizedRequest(
                        path: "/fleet/api/threads/\(key)/live",
                        method: "GET",
                        queryItems: items
                    )
                    request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                    request.timeoutInterval = 3600
                    let (bytes, response) = try await session.bytes(for: request)
                    guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
                        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
                        continuation.finish(throwing: DaemonError.server(status, "Thread live stream unavailable."))
                        return
                    }
                    var parser = SSEFrameParser()
                    for try await line in bytes.lines {
                        if Task.isCancelled { break }
                        if let frame = parser.feed(line),
                           let event = FleetThreadLiveEvent.decode(name: frame.name, data: frame.data) {
                            continuation.yield(event)
                        }
                    }
                    continuation.finish()
                } catch is CancellationError {
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private static let legacyFourImageMessage =
        "Connected OpenAGI server only accepts up to 4 images per message. Update your main server to v0.0.118+ or switch to an updated host (up to \(ChatAttachment.maximumCount) images supported)."

    static func legacyFourImageOutdatedMessage(code: String?, message: String?) -> String? {
        let text = "\(code ?? "") \(message ?? "")".lowercased()
        guard text.contains("up to 4 image") || text.contains("at most 4 image") else { return nil }
        return legacyFourImageMessage
    }

    static func parseInvalidImagesRejection(text: String) -> String? {
        guard let data = text.data(using: .utf8),
              let body = try? ProtocolDecoder.json.decode(QueueRefusalBody.self, from: data) else {
            return nil
        }
        if let outdated = legacyFourImageOutdatedMessage(code: body.error, message: body.message) {
            return outdated
        }
        if body.error == "invalid_images" {
            let clean = body.message?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return clean.isEmpty ? "One or more attached images were rejected by the server." : clean
        }
        return nil
    }

    static func attachmentRejectionError(status: Int, text: String) -> DaemonError {
        if let parsed = parseInvalidImagesRejection(text: text) {
            return .invalidImages(parsed)
        }
        if status == 413 {
            return .invalidImages("Attached images exceed this server's upload limit. If you attached more than 4 images, update your main server to v0.0.118+ or switch to an updated host.")
        }
        return .server(status, parseServerErrorMessage(from: Data(text.utf8)))
    }

    private func requireImageSupport() async throws {
        let request = try authorizedRequest(path: "/mobile/capabilities", method: "GET")
        do {
            let (data, http) = try await perform(request)
            try Self.requireConversationJSON(data: data, response: http)
            guard try Self.decodeJSON(MessageCapabilities.self, from: data).imageAttachments else {
                throw DaemonError.imagesUnsupported
            }
        } catch DaemonError.unauthorized {
            // A legacy route can be owner-only even though this enrollment
            // is valid. Prove that separately; never replace its credential.
            try await heartbeat()
            throw DaemonError.imagesUnsupported
        } catch DaemonError.notFound {
            throw DaemonError.imagesUnsupported
        } catch DaemonError.malformedResponse {
            throw DaemonError.imagesUnsupported
        }
    }

    private func performConversationRequest(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        do { return try await perform(request) }
        catch DaemonError.unauthorized {
            // A valid heartbeat plus a rejected catalog means this feature
            // is unavailable, not that the saved enrollment has expired.
            try await heartbeat()
            throw DaemonError.notFound
        }
    }

    private func openMessageStream(body: [String: Any]) async throws -> URLSession.AsyncBytes {
        do {
            return try await openMessageStreamOnce(body: body)
        } catch is TurnIdRejected {
            // Rejected during validation, before anything ran: resending
            // without the id cannot double-send.
            turnIdsUnsupported = true
            var without = body
            without.removeValue(forKey: "requestId")
            return try await openMessageStreamOnce(body: without)
        }
    }

    private func openMessageStreamOnce(body: [String: Any]) async throws -> URLSession.AsyncBytes {
        var request = try authorizedRequest(path: "/message", method: "POST")
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        // A chat turn can run a tool loop; the daemon sends a heartbeat
        // frame every 15s specifically so this doesn't need to be short.
        request.timeoutInterval = 120
        let (bytes, response) = try await Self.bytesCall(request, session: session)
        guard let http = response as? HTTPURLResponse else { throw DaemonError.malformedResponse }
        if !(200...299).contains(http.statusCode) {
            if [502, 508].contains(http.statusCode) {
                let text = (try? await Self.collectText(bytes, byteLimit: 4096)) ?? ""
                _ = try validate(response, data: Data(text.utf8))
            }
            // A non-2xx status here is a plain JSON error body, not an SSE
            // stream -- `validate(_:)` alone would report it as a bare
            // `.server(503)`, which is exactly what shipped as "Can't reach
            // OpenAGI" for the single most common test-daemon state (no
            // agent host configured). Read a short bounded prefix of the
            // same byte sequence to tell that case apart before falling
            // back to the generic status-code mapping.
            if http.statusCode == 503 {
                let text = (try? await Self.collectText(bytes, byteLimit: 4096)) ?? ""
                if text.contains("agent-host-disabled") { throw DaemonError.agentHostDisabled }
                _ = try validate(response, data: Data(text.utf8))
            }
            // src/hosted-interface.js before shared threads: "node message
            // contains unsupported fields". Only meaningful when `thread`
            // was sent; the caller retries once without it.
            if http.statusCode == 413, body["attachments"] != nil {
                let text = (try? await Self.collectText(bytes, byteLimit: 4096)) ?? ""
                throw Self.attachmentRejectionError(status: 413, text: text)
            }
            if http.statusCode == 400 {
                let text = (try? await Self.collectText(bytes, byteLimit: 4096)) ?? ""
                if text.contains("unsupported fields") {
                    // Newest field first: blaming the attachments here would
                    // tell an image-capable main that it cannot take images.
                    if body["inThreadOnly"] != nil { throw InThreadOnlyRejected() }
                    if body["replyToMessageId"] != nil || body["threadRootId"] != nil { throw ReplyThreadingRejected() }
                    if body["focusedThreadKey"] != nil { throw FocusedThreadRejected() }
                    if body["requestId"] != nil { throw TurnIdRejected() }
                    if body["attachments"] != nil { throw DaemonError.imagesUnsupported }
                    if body["focusedCardId"] != nil { throw FocusedCardRejected() }
                    if body["thread"] != nil { throw SharedThreadsRejected() }
                }
                if body["attachments"] != nil,
                   let parsed = Self.parseInvalidImagesRejection(text: text) {
                    throw DaemonError.invalidImages(parsed)
                }
                _ = try validate(response, data: Data(text.utf8))
            }
            let errorText = (try? await Self.collectText(bytes, byteLimit: 4096)) ?? ""
            _ = try validate(response, data: errorText.isEmpty ? nil : Data(errorText.utf8))
        }
        return bytes
    }

    // `GET /conversations/:thread/messages` -- the shared thread's stored
    // user/assistant turns, oldest first. A main from before shared threads
    // answers 404 (`DaemonError.notFound`); callers keep their local cache
    // and say the main needs updating.
    public func conversationMessages(thread: ConversationThread, before: String? = nil, limit: Int = 50, conversationId: String = "main") async throws -> ConversationPage {
        var items = [URLQueryItem(name: "limit", value: String(min(max(limit, 1), 100)))]
        if conversationId != "main" { items.append(URLQueryItem(name: "conversationId", value: conversationId)) }
        if let before { items.append(URLQueryItem(name: "before", value: before)) }
        let request = try authorizedRequest(path: "/conversations/\(thread.rawValue)/messages", method: "GET", queryItems: items)
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(ConversationPage.self, from: data)
    }

    /// Loads every message belonging to one persistent thread (`threadRootId`), including archived turns.
    public func conversationThreadMessages(thread: ConversationThread, threadRootId: String, limit: Int = 100, conversationId: String = "main") async throws -> ConversationPage {
        var items = [
            URLQueryItem(name: "threadRootId", value: threadRootId),
            URLQueryItem(name: "limit", value: String(min(max(limit, 1), 100)))
        ]
        if conversationId != "main" { items.append(URLQueryItem(name: "conversationId", value: conversationId)) }
        let request = try authorizedRequest(path: "/conversations/\(thread.rawValue)/messages", method: "GET", queryItems: items)
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(ConversationPage.self, from: data)
    }

    private struct InterruptAnswer: Decodable { let status: String?; let tool: String? }

    // `POST /conversations/:thread/interrupt` -- ask main to stop the reply
    // named `requestId` so a queued message can go first. Never throws: the
    // answer is what main confirmed, and a request with no answer is
    // `.unreachable` (it may or may not have stopped), never a success. An
    // older main without the route reads as `.unsupported`: it answers a
    // phone's unknown route with 401, which `performConversationRequest`
    // tells apart from a lost pairing with a heartbeat.
    public func interruptTurn(thread: ConversationThread, requestId: String, conversationId: String = "main") async -> TurnInterruptOutcome {
        if sharedThreadsUnsupported || turnIdsUnsupported { return .unsupported }
        var body: [String: Any] = ["requestId": requestId]
        if conversationId != "main" { body["conversationId"] = conversationId }
        do {
            var request = try authorizedRequest(path: "/conversations/\(thread.rawValue)/interrupt", method: "POST")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
            // Main waits up to ~4s for the reply to stop before answering.
            request.timeoutInterval = 20
            let (data, http) = try await performConversationRequest(request)
            try Self.requireConversationJSON(data: data, response: http)
            let answer = try Self.decodeJSON(InterruptAnswer.self, from: data)
            return TurnInterruptOutcome.fromServer(status: answer.status, tool: answer.tool)
        } catch DaemonError.notFound {
            return .unsupported
        } catch {
            return .unreachable
        }
    }

    // MARK: - The hub's conversation queue (mobile/PROTOCOL.md §3.1)

    private struct QueueEnvelope: Decodable {
        struct SendNow: Decodable { let status: String?; let tool: String? }
        let queue: HubQueueSnapshot?
        let sendNow: SendNow?
    }
    private struct QueueRefusalBody: Decodable { let error: String?; let message: String? }
    private struct SendNowAnswer: Decodable { let status: String?; let tool: String?; let queue: HubQueueSnapshot? }

    // The newest history page and the hub's queue from the same response.
    // The queue is nil from a hub that does not keep one (then the phone
    // keeps its own, as before).
    public func conversationPageWithQueue(thread: ConversationThread, conversationId: String = "main") async throws -> (ConversationPage, HubQueueSnapshot?) {
        var items = [URLQueryItem(name: "limit", value: "50")]
        if conversationId != "main" { items.append(URLQueryItem(name: "conversationId", value: conversationId)) }
        let request = try authorizedRequest(path: "/conversations/\(thread.rawValue)/messages", method: "GET", queryItems: items)
        let (data, _) = try await perform(request)
        let page = try Self.decodeJSON(ConversationPage.self, from: data)
        let queue = (try? ProtocolDecoder.json.decode(QueueEnvelope.self, from: data))?.queue
        return (page, queue)
    }

    /// How each named turn stands on main (GET /conversations/:thread/turns),
    /// for sends this phone never heard back about. Nil from a main older than
    /// the route (404, or 401 for a phone): then history alone decides.
    public func turnStates(thread: ConversationThread, conversationId: String = "main", ids: [String]) async throws -> TurnStates? {
        guard !ids.isEmpty else { return TurnStates() }
        var items = [URLQueryItem(name: "ids", value: ids.prefix(50).joined(separator: ","))]
        if conversationId != "main" { items.append(URLQueryItem(name: "conversationId", value: conversationId)) }
        let request = try authorizedRequest(path: "/conversations/\(thread.rawValue)/turns", method: "GET", queryItems: items)
        let (data, response) = try await Self.networkCall(request, session: session)
        guard let http = response as? HTTPURLResponse else { throw DaemonError.malformedResponse }
        if http.statusCode == 404 || http.statusCode == 401 { return nil }
        guard (200...299).contains(http.statusCode) else {
            throw DaemonError.server(http.statusCode, Self.parseServerErrorMessage(from: data))
        }
        return try ProtocolDecoder.json.decode(TurnStates.self, from: data)
    }

    // Sends one queue request. A refusal (held, conflict, already sent, full)
    // is a HubQueueRefused with the hub's own code, never a generic failure.
    private func queueCall(_ path: String, method: String, body: [String: Any]? = nil, query: [URLQueryItem] = []) async throws -> Data {
        var request = try authorizedRequest(path: path, method: method, queryItems: query)
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        request.timeoutInterval = 20
        let (data, response) = try await Self.networkCall(request, session: session)
        guard let http = response as? HTTPURLResponse else { throw DaemonError.malformedResponse }
        if http.statusCode == 404, path.hasSuffix("/run-parallel") {
            let refusal = try? ProtocolDecoder.json.decode(QueueRefusalBody.self, from: data)
            if refusal?.error == "queue_item_not_found" {
                throw HubQueueRefused(code: "queue_item_not_found", message: refusal?.message)
            }
            throw HubQueueRefused(code: "parallel_hub_outdated", message: "Update your OpenAGI hub to run queued messages in parallel.")
        }
        if [400, 409, 413, 429].contains(http.statusCode) {
            let refusal = try? ProtocolDecoder.json.decode(QueueRefusalBody.self, from: data)
            if let message = Self.legacyFourImageOutdatedMessage(code: refusal?.error, message: refusal?.message) {
                throw HubQueueRefused(code: "images_hub_outdated", message: message)
            }
            if http.statusCode == 413 {
                let fallback = refusal?.message ?? "Attached images exceed this server's upload limit. If you attached more than 4 images, update your OpenAGI server to v0.0.118+ or switch to an updated host."
                throw HubQueueRefused(code: refusal?.error ?? "payload_too_large", message: fallback)
            }
            throw HubQueueRefused(code: refusal?.error ?? "status_\(http.statusCode)", message: refusal?.message)
        }
        _ = try validate(response, data: data)
        return data
    }

    // Adds a message to the hub's queue without holding a stream open. Safe
    // to repeat with the same requestId: the hub keeps one.
    // `next`: "Send anyway" -- the hub puts it next and stops what runs now
    // in the same request; the outcome is only what the hub confirmed.
    private struct EnqueueOutcome: Decodable { let requestId: String?; let duplicate: Bool?; let outcome: String? }

    /// A plain-text message into the shared conversation's queue (the Watch's
    /// path), returning what the hub says about it: a resend of the same id
    /// carries how that turn already ended (complete, removed, stopped...).
    /// `acknowledged`: the hub's answer names this request id. Anything else
    /// (empty, HTML, unrelated JSON) proves nothing about the message.
    public func enqueueQueuedMessage(thread: ConversationThread, text: String, requestId: String) async throws -> (acknowledged: Bool, duplicate: Bool, outcome: String?) {
        let data = try await queueCall("/conversations/\(thread.rawValue)/queue", method: "POST", body: ["text": text, "requestId": requestId, "parallel": false])
        let decoded = try? ProtocolDecoder.json.decode(EnqueueOutcome.self, from: data)
        return (decoded?.requestId == requestId, decoded?.duplicate == true, decoded?.outcome)
    }

    public func enqueueMessage(thread: ConversationThread, text: String, attachments: [ChatAttachment] = [],
                               focusedCardId: String? = nil, focusedThreadKey: String? = nil,
                               replyToMessageId: String? = nil, threadRootId: String? = nil,
                               inThreadOnly: Bool = false,
                               replySpans: [ReplySpan] = [],
                               requestId: String, conversationId: String = "main",
                               next: Bool = false) async throws -> (HubQueueSnapshot?, TurnInterruptOutcome?) {
        let useReplySpans: Bool
        if replySpans.isEmpty {
            useReplySpans = false
        } else {
            useReplySpans = await supportsReplySpans()
        }
        let effectiveText = (!replySpans.isEmpty && !useReplySpans)
            ? ReplySpan.formatPlainTextFallback(spans: replySpans, trailingText: text)
            : text
        var body: [String: Any] = ["text": effectiveText, "requestId": requestId, "parallel": false]
        if useReplySpans {
            body["replySpans"] = try JSONSerialization.jsonObject(with: ProtocolDecoder.jsonEncoder.encode(replySpans))
        }
        if next { body["next"] = true }
        if !attachments.isEmpty {
            try await requireImageSupport()
            body["attachments"] = try JSONSerialization.jsonObject(with: ProtocolDecoder.jsonEncoder.encode(attachments))
        }
        if let focusedCardId, !focusedCardId.isEmpty { body["focusedCardId"] = focusedCardId }
        else if let focusedThreadKey, !focusedThreadKey.isEmpty, !focusedThreadUnsupported { body["focusedThreadKey"] = focusedThreadKey }
        if !replyThreadingUnsupported {
            if let replyToMessageId, !replyToMessageId.isEmpty { body["replyToMessageId"] = replyToMessageId }
            if let threadRootId, !threadRootId.isEmpty { body["threadRootId"] = threadRootId }
        }
        if inThreadOnly, !inThreadOnlyUnsupported { body["inThreadOnly"] = true }
        if conversationId != "main" { body["conversationId"] = conversationId }
        var data: Data
        while true {
            do {
                data = try await queueCall("/conversations/\(thread.rawValue)/queue", method: "POST", body: body)
                break
            } catch let refused as HubQueueRefused where "\(refused.code) \(refused.message ?? "")".contains("unsupported fields") {
                if body["inThreadOnly"] != nil {
                    inThreadOnlyUnsupported = true
                    body.removeValue(forKey: "inThreadOnly")
                } else if body["replyToMessageId"] != nil || body["threadRootId"] != nil {
                    replyThreadingUnsupported = true
                    body.removeValue(forKey: "replyToMessageId")
                    body.removeValue(forKey: "threadRootId")
                } else if body["focusedThreadKey"] != nil {
                    focusedThreadUnsupported = true
                    body.removeValue(forKey: "focusedThreadKey")
                } else {
                    throw refused
                }
            }
        }
        let envelope = try? ProtocolDecoder.json.decode(QueueEnvelope.self, from: data)
        return (envelope?.queue, envelope?.sendNow.map { TurnInterruptOutcome.fromServer(status: $0.status, tool: $0.tool) })
    }

    // Edit (hold the item while its editor is open; save text against the
    // revision it was opened at) or release it.
    public func updateQueued(thread: ConversationThread, requestId: String, text: String? = nil, hold: Bool? = nil,
                             replySpans: [ReplySpan]? = nil,
                             baseRevision: Int? = nil, conversationId: String = "main") async throws -> HubQueueSnapshot? {
        var body: [String: Any] = [:]
        if let text { body["text"] = text }
        if let hold { body["hold"] = hold }
        if let replySpans, await supportsReplySpans() {
            body["replySpans"] = try JSONSerialization.jsonObject(with: ProtocolDecoder.jsonEncoder.encode(replySpans))
        }
        if let baseRevision { body["baseRevision"] = baseRevision }
        if conversationId != "main" { body["conversationId"] = conversationId }
        let data = try await queueCall("/conversations/\(thread.rawValue)/queue/\(requestId)", method: "PATCH", body: body)
        return (try? ProtocolDecoder.json.decode(QueueEnvelope.self, from: data))?.queue
    }

    public func removeQueued(thread: ConversationThread, requestId: String, baseRevision: Int?, conversationId: String = "main") async throws -> HubQueueSnapshot? {
        var query: [URLQueryItem] = []
        if let baseRevision { query.append(URLQueryItem(name: "baseRevision", value: String(baseRevision))) }
        if conversationId != "main" { query.append(URLQueryItem(name: "conversationId", value: conversationId)) }
        let data = try await queueCall("/conversations/\(thread.rawValue)/queue/\(requestId)", method: "DELETE", query: query)
        return (try? ProtocolDecoder.json.decode(QueueEnvelope.self, from: data))?.queue
    }

    // Moves the item first and has the hub stop whatever runs now (any
    // device's turn). The outcome is only what the hub confirmed.
    public func sendQueuedNow(thread: ConversationThread, requestId: String, conversationId: String = "main") async throws -> (TurnInterruptOutcome, HubQueueSnapshot?) {
        var query: [URLQueryItem] = []
        if conversationId != "main" { query.append(URLQueryItem(name: "conversationId", value: conversationId)) }
        let data = try await queueCall("/conversations/\(thread.rawValue)/queue/\(requestId)/send-now", method: "POST", query: query)
        let answer = try Self.decodeJSON(SendNowAnswer.self, from: data)
        return (TurnInterruptOutcome.fromServer(status: answer.status, tool: answer.tool), answer.queue)
    }

    /// Launch one queued message without interrupting the primary reply.
    public func runQueuedInParallel(thread: ConversationThread, requestId: String, conversationId: String) async throws -> HubQueueSnapshot {
        let query = conversationId == "main" ? [] : [URLQueryItem(name: "conversationId", value: conversationId)]
        let data = try await queueCall("/conversations/\(thread.rawValue)/queue/\(requestId)/run-parallel", method: "POST", query: query)
        guard let snapshot = try Self.decodeJSON(QueueEnvelope.self, from: data).queue else {
            throw DaemonError.malformedResponse
        }
        return snapshot
    }

    public func conversations() async throws -> [ConversationSummary] {
        let request = try authorizedRequest(path: "/conversations", method: "GET")
        let (data, http) = try await performConversationRequest(request)
        try Self.requireConversationJSON(data: data, response: http)
        return try Self.decodeJSON(ConversationCatalog.self, from: data).conversations
    }

    public func createConversation(thread: ConversationThread, sourceId: String? = nil) async throws -> ConversationSummary {
        var body = ["thread": thread.rawValue]
        if let sourceId { body["sourceId"] = sourceId }
        var request = try authorizedRequest(path: "/conversations", method: "POST")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, http) = try await performConversationRequest(request)
        try Self.requireConversationJSON(data: data, response: http)
        return try Self.decodeJSON(ConversationSummary.self, from: data)
    }

    private static func requireConversationJSON(data: Data, response: HTTPURLResponse) throws {
        // Older dashboards return their HTML app shell with 200 for unknown
        // GET routes. That is an unsupported catalog, not a lost pairing.
        let type = response.value(forHTTPHeaderField: "Content-Type")?.lowercased() ?? ""
        let prefix = String(decoding: data.prefix(128), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if type.contains("text/html") || prefix.hasPrefix("<!doctype html") || prefix.hasPrefix("<html") {
            throw DaemonError.notFound
        }
    }

    // MARK: - Lifelog

    // `GET /lifelog/moments` -- what the owner's G2 glasses heard, newest
    // first. `date` is a local calendar day ("2026-09-28"); `query` filters
    // by words, person, or topic. 404 on a main from before this route.
    public func lifelogMoments(date: String?, query: String?, limit: Int = 100) async throws -> [LifelogMoment] {
        var items: [URLQueryItem] = []
        if let date, !date.isEmpty { items.append(URLQueryItem(name: "date", value: date)) }
        if let query = query?.trimmingCharacters(in: .whitespacesAndNewlines), !query.isEmpty {
            items.append(URLQueryItem(name: "query", value: query))
        }
        items.append(URLQueryItem(name: "limit", value: String(min(max(limit, 1), 100))))
        let request = try authorizedRequest(path: "/lifelog/moments", method: "GET", queryItems: items)
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(LifelogMomentsResponse.self, from: data).moments
    }

    // MARK: - Fleet supervisor (mobile/FEATURES.md's Supervisor tab)

    // 503 always means "no supervisor on this daemon", as does a 404 on
    // state/scan/mode; the Supervisor screen maps both. On a question or an
    // action a 404 means that one item is gone and 409 that it was already
    // closed elsewhere -- `.notFound` / `.conflict`, as everywhere else.
    public func fleetThreadDetail(key: String, limit: Int? = 30, before: String? = nil) async throws -> FleetThreadDetail {
        // One identity segment, never an arbitrary caller-supplied path.
        guard Self.isValidFleetThreadKey(key) else {
            throw DaemonError.invalidThreadKey
        }
        var queryItems: [URLQueryItem] = []
        if let limit {
            queryItems.append(URLQueryItem(name: "limit", value: String(max(1, min(limit, 200)))))
        }
        if let before = before?.trimmingCharacters(in: .whitespacesAndNewlines), !before.isEmpty {
            queryItems.append(URLQueryItem(name: "before", value: before))
        }
        var request = try authorizedRequest(path: "/fleet/api/threads/\(key)", method: "GET", queryItems: queryItems)
        request.timeoutInterval = 25
        let (data, _) = try await performIdempotentGET(request)
        let detail = try Self.decodeJSON(FleetThreadDetailResponse.self, from: data).thread
        guard detail.key == key else { throw DaemonError.malformedResponse }
        return detail
    }

    public func fleetThreadSettings(key: String) async throws -> FleetSessionSettings {
        guard Self.isValidFleetThreadKey(key) else {
            throw DaemonError.invalidThreadKey
        }
        var request = try authorizedRequest(path: "/fleet/api/threads/\(key)/settings", method: "GET")
        request.timeoutInterval = 30
        let (data, _) = try await performIdempotentGET(request)
        let decoded = try Self.decodeJSON(FleetSessionSettingsResponse.self, from: data)
        guard let settings = decoded.settings else {
            throw DaemonError.server(503, decoded.detail ?? "Couldn't load session settings.")
        }
        return settings
    }

    public func fleetUpdateThreadSettings(
        key: String,
        update: FleetSessionSettingsUpdate
    ) async throws -> FleetSessionSettingsResponse {
        guard Self.isValidFleetThreadKey(key) else {
            throw DaemonError.invalidThreadKey
        }
        guard !update.isEmpty else {
            throw DaemonError.malformedResponse
        }
        var request = try authorizedRequest(path: "/fleet/api/threads/\(key)/settings", method: "POST")
        var body: [String: Any] = ["confirmed": true]
        if let fp = update.targetFingerprint, !fp.isEmpty { body["targetFingerprint"] = fp }
        if let model = update.model, !model.isEmpty { body["model"] = model }
        if let effort = update.reasoningEffort, !effort.isEmpty { body["reasoningEffort"] = effort }
        if let permissions = update.permissions, !permissions.isEmpty { body["permissions"] = permissions }
        if let tier = update.serviceTier, !tier.isEmpty { body["serviceTier"] = tier }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 30
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(FleetSessionSettingsResponse.self, from: data)
    }

    public static func isValidFleetThreadKey(_ key: String) -> Bool {
        key.range(of: #"^(codex|claude|conductor|antigravity|paseo|workbench|coding):[A-Za-z0-9_.-]{1,120}$"#, options: .regularExpression) != nil
    }

    public func fleetState() async throws -> FleetState {
        let request = try authorizedRequest(path: "/fleet/api/state", method: "GET")
        let (data, _) = try await performIdempotentGET(request)
        return try Self.decodeJSON(FleetState.self, from: data)
    }

    public func fetchLoadBalancerStatus(forceRefresh: Bool = false) async throws -> LoadBalancerStatus {
        let items = forceRefresh ? [URLQueryItem(name: "refresh", value: "1")] : []
        var request = try authorizedRequest(path: "/fleet/api/load-balancer", method: "GET", queryItems: items)
        // BuildBot3's authenticated pool catalog can take about 74s while it
        // scans account state. Keep the UI alive long enough to receive the
        // current model list instead of reporting a false empty/degraded pool.
        request.timeoutInterval = 90
        let (data, _) = forceRefresh ? try await perform(request) : try await performIdempotentGET(request)
        return try Self.decodeJSON(LoadBalancerStatus.self, from: data)
    }

    // The Needs You walkthrough is main-owned and shared with G2. Navigation
    // changes only the cursor; card/question actions still use their normal
    // approval-gated routes and must be resolved by identity on the main.
    public func fleetWalkthrough(operation: String = "view", expectedId: String? = nil) async throws -> SupervisorWalkthrough {
        let allowed = Set(["view", "start", "next", "back", "skip", "pause", "resume"])
        guard allowed.contains(operation) else { throw DaemonError.malformedResponse }
        let request: URLRequest
        if operation == "view" {
            request = try authorizedRequest(path: "/fleet/api/walkthrough", method: "GET")
        } else {
            var mutable = try authorizedRequest(path: "/fleet/api/walkthrough", method: "POST")
            var body: [String: Any] = ["operation": operation]
            if let expectedId, !expectedId.isEmpty { body["expectedId"] = expectedId }
            mutable.httpBody = try JSONSerialization.data(withJSONObject: body)
            mutable.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request = mutable
        }
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(SupervisorWalkthrough.self, from: data)
    }

    // A scan can take up to ~100s. No body: the route reads none.
    public func fleetScan() async throws -> FleetState {
        var request = try authorizedRequest(path: "/fleet/api/scan", method: "POST")
        request.timeoutInterval = 120
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(FleetState.self, from: data)
    }

    public func fleetSetMode(_ mode: FleetMode) async throws -> FleetState {
        var request = try authorizedRequest(path: "/fleet/api/mode", method: "POST")
        request.httpBody = Data(#"{"mode":"\#(mode.rawValue)"}"#.utf8)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(FleetState.self, from: data)
    }

    // The answer must be one of the question's own options. Relaying it to
    // the agent can take up to ~190s.
    public func fleetAnswer(questionID: String, answer: String) async throws -> FleetMutationResult {
        var request = try authorizedRequest(path: "/fleet/api/questions/\(questionID)", method: "POST")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["answer": answer])
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 200
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(FleetMutationResult.self, from: data)
    }

    // Free text to a question that takes it (its alert's canReply): the
    // daemon types it into the question's own thread, or sends it as the
    // clarification of a suggestion's "Answer question". The same long wait
    // as an answer. Android's fleetReply posts the same body.
    public func fleetReply(questionID: String, reply: String) async throws -> FleetMutationResult {
        var request = try authorizedRequest(path: "/fleet/api/questions/\(questionID)", method: "POST")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["reply": reply])
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 200
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(FleetMutationResult.self, from: data)
    }

    public func fleetDismiss(questionID: String) async throws -> FleetMutationResult {
        var request = try authorizedRequest(path: "/fleet/api/questions/\(questionID)", method: "POST")
        request.httpBody = Data(#"{"dismiss":true}"#.utf8)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(FleetMutationResult.self, from: data)
    }

    // Propose mode only; the daemon answers 409 for anything not "proposed".
    public func fleetSendAction(id: String) async throws -> FleetMutationResult {
        var request = try authorizedRequest(path: "/fleet/api/actions/\(id)/send", method: "POST")
        request.timeoutInterval = 200
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(FleetMutationResult.self, from: data)
    }

    public func fleetSendMessage(threadKey: String, message: String,
                                 images: [ChatAttachment] = []) async throws -> FleetMutationResult {
        var request = try authorizedRequest(path: "/fleet/api/send", method: "POST")
        let encodedImages = Self.encodedFleetImages(images)
        let effectiveMessage = message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !encodedImages.isEmpty
            ? "Please inspect the attached image(s)."
            : message
        var body: [String: Any] = ["threadKey": threadKey, "message": effectiveMessage, "fastAck": true]
        if !encodedImages.isEmpty { body["images"] = encodedImages }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 200
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(FleetMutationResult.self, from: data)
    }

    func fleetMergeOptions(id: String) async throws -> LiveMergeOptions {
        guard !id.isEmpty, !id.contains("/") else { throw DaemonError.malformedResponse }
        var request = try authorizedRequest(path: "/fleet/api/cards/\(id)/merge-options", method: "GET")
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 90
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(LiveMergeOptions.self, from: data)
    }

    public func fleetActCard(id: String, op: String, value: String? = nil,
                             confirmed: Bool = false,
                             clarification: String? = nil, instructions: String? = nil,
                             images: [ChatAttachment] = [],
                             idempotencyKey: String? = nil, expected: [String: Any] = [:]) async throws -> FleetCardActResult {
        guard !id.isEmpty, !id.contains("/") else { throw DaemonError.malformedResponse }
        var request = try authorizedRequest(path: "/fleet/api/cards/\(id)/act", method: "POST")
        var body: [String: Any] = ["op": op]
        // The once-only key and the decision the owner saw (a stale one is
        // a 409 here and nothing is sent). An older hub ignores both.
        if let idempotencyKey { body["idempotencyKey"] = idempotencyKey }
        if !expected.isEmpty { body["expected"] = expected }
        if let value { body["value"] = value }
        if confirmed { body["confirmed"] = true }
        if let clarification { body["clarification"] = clarification }
        if let instructions { body["instructions"] = instructions }
        let encodedImages = Self.encodedFleetImages(images)
        if !encodedImages.isEmpty { body["images"] = encodedImages }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 200
        return try await cardAct(request)
    }

    /// A card action's answer. The statuses the app already explains keep
    /// their DaemonError (401/403 unpaired, 404 no longer open or an older
    /// hub, 409 answered elsewhere, a main-connection 502/508); any other
    /// status, or a reply this app can't read, is a FleetCardActRefusal with
    /// the hub's own reason, never "can't reach OpenAGI".
    private func cardAct(_ request: URLRequest) async throws -> FleetCardActResult {
        let (data, response) = try await Self.networkCall(request, session: session)
        guard let http = response as? HTTPURLResponse else { throw DaemonError.malformedResponse }
        switch http.statusCode {
        case 200...299:
            do { return try Self.decodeJSON(FleetCardActResult.self, from: data) }
            catch { throw FleetCardActRefusal(status: http.statusCode, reason: nil, nothingSent: false) }
        case 409:
            // A stale decision says so; any other 409 is "already handled".
            let refusal = FleetCardActRefusal(status: http.statusCode, body: data)
            if refusal.stale { throw refusal }
            _ = try validate(http, data: data)
        case 401, 403, 404:
            _ = try validate(http, data: data)
        case 502, 508:
            if let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let code = body["error"] as? String, MainConnectionIssue(rawValue: code) != nil {
                _ = try validate(http, data: data)
            }
        default:
            break
        }
        throw FleetCardActRefusal(status: http.statusCode, body: data)
    }

    /// Partial answers to an ask with several questions (`answer_items`):
    /// only the given items, each with its own answer, plus the ids the
    /// owner skipped. Never a group reply or a recommendation applied in bulk.
    public func fleetAnswerCardItems(id: String, answers: [SupervisorQuestionItemAnswer],
                                     skip: [String] = [], idempotencyKey: String? = nil) async throws -> FleetCardActResult {
        guard !id.isEmpty, !id.contains("/") else { throw DaemonError.malformedResponse }
        var request = try authorizedRequest(path: "/fleet/api/cards/\(id)/act", method: "POST")
        var body = Self.answerItemsBody(answers: answers, skip: skip)
        // Once only, and refused (nothing sent) when every answered item
        // already went out from another device.
        if let idempotencyKey { body["idempotencyKey"] = idempotencyKey }
        if !answers.isEmpty { body["expected"] = ["itemIds": answers.map(\.itemId)] }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 200
        return try await cardAct(request)
    }

    /// A confirmed owner action on a card (phone, Watch or notification), with
    /// both guards. Its idempotency key makes a double tap or a relayed copy
    /// one action. Its `expected` decision means a stale one is refused and
    /// nothing is sent. Never throws: the result is what the owner is told.
    ///
    /// Only a failure that proves nothing reached OpenAGI (offline, no route
    /// to the host, a rate limit) is retried on its own. One that may have
    /// reached it (a timeout, a dropped connection, a server error, possibly
    /// from a proxy after forwarding) is unconfirmed and never resent
    /// automatically: the hub forgets keys (by age and by count), so a late
    /// resend could act twice.
    public func actOnCard(_ action: SupervisorDeviceAction, keyRound: Int = 0) async -> SupervisorActionState {
        guard let cardId = action.target.cardId, !cardId.isEmpty, !cardId.contains("/"), let body = action.cardActBody(keyRound: keyRound) else {
            return .failed("this action has no card to act on", retryable: false)
        }
        do {
            var request = try authorizedRequest(path: "/fleet/api/cards/\(cardId)/act", method: "POST")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.timeoutInterval = 200
            let (data, response) = try await Self.networkCall(request, session: session)
            guard let http = response as? HTTPURLResponse else {
                return .unconfirmed(Self.mayHaveReachedText)
            }
            let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            let state = SupervisorActionResult.state(httpStatus: http.statusCode, body: json)
            if http.statusCode >= 500, case .failed = state {
                return .unconfirmed("OpenAGI had a problem (HTTP \(http.statusCode)) and it may have gone through. Not resent: check before sending it again.")
            }
            return state
        } catch {
            if Self.neverSent(error) { return SupervisorActionResult.transportFailure(Self.connectionProblem(error)) }
            return .unconfirmed(Self.mayHaveReachedText)
        }
    }

    static let mayHaveReachedText = "The connection went before OpenAGI answered. It may have gone through: not resent, check before sending it again."

    /// Failures that prove the request never left this phone.
    static func neverSent(_ error: Error) -> Bool {
        if case let DaemonError.transport(underlying) = error { return neverSent(underlying) }
        if case DaemonError.unreachableHost = error { return true }
        guard let url = error as? URLError else { return false }
        return [.notConnectedToInternet, .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed,
                .internationalRoamingOff, .dataNotAllowed, .secureConnectionFailed].contains(url.code)
    }

    public struct SecretDeliveryResult: Sendable, Equatable {
        public let ok: Bool
        public let detail: String
        public let mode: String?

        public init(ok: Bool, detail: String, mode: String? = nil) {
            self.ok = ok
            self.detail = detail
            self.mode = mode
        }
    }

    /// Delivers a secret out-of-band to a Paseo coding session via
    /// `POST /fleet/api/secrets/deliver` without placing the raw value in chat text.
    /// Never echoes the raw secret value in error strings.
    public func deliverSecretOutOfBand(
        key: String,
        envName: String,
        value: String,
        instruction: String? = nil,
        queue: Bool = true,
        cleanupAfterUse: Bool = true
    ) async -> SecretDeliveryResult {
        let cleanKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanEnv = envName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanKey.isEmpty, !cleanEnv.isEmpty, !value.isEmpty else {
            return SecretDeliveryResult(
                ok: false,
                detail: "Target session, env variable name, and secret value are required."
            )
        }

        var payload: [String: Any] = [
            "key": cleanKey,
            "envName": cleanEnv,
            "value": value,
            "queue": queue,
            "cleanupAfterUse": cleanupAfterUse,
            "allowPlaintextFallback": false,
            "confirmed": true
        ]
        if let instruction, !instruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["instruction"] = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        do {
            var request = try authorizedRequest(path: "/fleet/api/secrets/deliver", method: "POST")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: payload)
            request.timeoutInterval = 30
            let (data, _) = try await perform(request)
            if let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let res = root["result"] as? [String: Any] {
                let ok = (res["ok"] as? Bool) ?? false
                let mode = res["mode"] as? String
                let rawDetail = (res["detail"] as? String) ?? (ok ? "Delivered out-of-band." : "Secret delivery failed.")
                let safeDetail = rawDetail.replacingOccurrences(of: value, with: "[redacted]")
                return SecretDeliveryResult(ok: ok, detail: safeDetail, mode: mode)
            }
            return SecretDeliveryResult(ok: true, detail: "Delivered out-of-band.", mode: "out_of_band_env_file")
        } catch {
            let safeError = error.localizedDescription.replacingOccurrences(of: value, with: "[redacted]")
            return SecretDeliveryResult(ok: false, detail: safeError)
        }
    }

    /// `GET /fleet/api/catch-up`: verified outcomes, what the Supervisor did,
    /// and decisions new or changed since the owner last looked.
    public func fleetCatchUp() async throws -> SupervisorCatchUp {
        let request = try authorizedRequest(path: "/fleet/api/catch-up", method: "GET")
        let (data, _) = try await perform(request)
        do { return try JSONDecoder().decode(SupervisorCatchUp.self, from: data) }
        catch { throw DaemonError.malformedResponse }
    }

    /// Records that the owner looked at this catch-up (shared by every device).
    public func fleetCatchUpSeen(_ token: SupervisorCatchUp.SeenToken) async throws {
        var request = try authorizedRequest(path: "/fleet/api/catch-up/seen", method: "POST")
        var body: [String: Any] = ["at": token.at, "revisions": token.revisions]
        if let outcomesAt = token.outcomesAt { body["outcomesAt"] = outcomesAt }
        if let actionsAt = token.actionsAt { body["actionsAt"] = actionsAt }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        _ = try await perform(request)
    }

    static func connectionProblem(_ error: Error) -> String {
        switch error {
        case let daemon as DaemonError:
            switch daemon {
            case let .transport(underlying): return connectionProblem(underlying)
            case .unreachableHost: return "OpenAGI's address is not reachable from here"
            case .unauthorized: return "this device is no longer paired"
            default: return "no connection to OpenAGI"
            }
        case let url as URLError where url.code == .notConnectedToInternet: return "offline"
        case let url as URLError where url.code == .timedOut: return "OpenAGI did not answer in time"
        default: return "no connection to OpenAGI"
        }
    }

    static func answerItemsBody(answers: [SupervisorQuestionItemAnswer], skip: [String]) -> [String: Any] {
        [
            "op": "answer_items",
            "items": answers.map { ["itemId": $0.itemId, "answer": $0.answer] },
            "skip": skip
        ]
    }

    public func fleetUnarchiveThread(key: String) async throws -> FleetCardActResult {
        guard Self.isValidFleetThreadKey(key) else {
            throw DaemonError.invalidThreadKey
        }
        var request = try authorizedRequest(path: "/fleet/api/threads/\(key)/unarchive", method: "POST")
        request.httpBody = Data("{}".utf8)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let (data, _) = try await perform(request)
        struct Response: Decodable {
            let result: FleetCardActResult?
            let state: FleetState?
        }
        let decoded = try Self.decodeJSON(Response.self, from: data)
        var res = decoded.result ?? FleetCardActResult(ok: true, status: "unarchived_session", message: "Restored coding chat in Paseo.")
        if res.state == nil { res.state = decoded.state }
        return res
    }

    private static func encodedFleetImages(_ images: [ChatAttachment]) -> [[String: Any]] {
        images.compactMap { att in
            guard let data = att.data, !data.isEmpty else { return nil }
            return [
                "id": att.id,
                "name": att.name,
                "mimeType": att.mimeType,
                "data": data
            ]
        }
    }

    public func fleetBatchCards(op: String, filter: String? = nil) async throws -> FleetBatchCardsResult {
        var request = try authorizedRequest(path: "/fleet/api/cards/batch", method: "POST")
        var body: [String: Any] = ["op": op]
        if let filter { body["filter"] = filter }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 200
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(FleetBatchCardsResult.self, from: data)
    }

    public func fleetUpdatePreferences(cadence: String? = nil, mergePolicy: String? = nil,
                                       autoApprove: Bool? = nil,
                                       allowAdminMergeOnOwnerApproval: Bool? = nil,
                                       defaultPermittedNudges: String? = nil,
                                       choice: String? = nil, vetoSlice: String? = nil,
                                       vetoActionID: String? = nil,
                                       defaultAgentLocation: String? = nil,
                                       defaultAgentHost: String? = nil) async throws -> FleetState {
        struct Response: Decodable { let state: FleetState? }
        var request = try authorizedRequest(path: "/fleet/api/preferences", method: "POST")
        var body: [String: Any] = [:]
        if let cadence { body["cadence"] = cadence }
        if let mergePolicy { body["mergePolicy"] = mergePolicy }
        if let autoApprove { body["autoApprove"] = autoApprove }
        if let allowAdminMergeOnOwnerApproval { body["allowAdminMergeOnOwnerApproval"] = allowAdminMergeOnOwnerApproval }
        if let defaultPermittedNudges { body["defaultPermittedNudges"] = defaultPermittedNudges }
        if let choice { body["choice"] = choice }
        if let vetoSlice { body["vetoSlice"] = vetoSlice }
        if let vetoActionID { body["vetoActionId"] = vetoActionID }
        if let loc = defaultAgentLocation?.trimmingCharacters(in: .whitespacesAndNewlines), !loc.isEmpty {
            body["defaultAgentLocation"] = loc
        }
        if let host = defaultAgentHost?.trimmingCharacters(in: .whitespacesAndNewlines), !host.isEmpty {
            body["defaultAgentHost"] = host
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let (data, _) = try await perform(request)
        if let state = (try? Self.decodeJSON(Response.self, from: data))?.state {
            return state
        }
        return try await fleetState()
    }

    public func fleetSearch(query: String, limit: Int = 20) async throws -> FleetSearchResponse {
        let items = [
            URLQueryItem(name: "query", value: query),
            URLQueryItem(name: "limit", value: String(min(max(limit, 1), 50)))
        ]
        let request = try authorizedRequest(path: "/fleet/api/search", method: "GET", queryItems: items)
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(FleetSearchResponse.self, from: data)
    }

    public func fleetHierarchy(project: String? = nil, limit: Int = 40) async throws -> FleetHierarchyResponse {
        var items = [URLQueryItem(name: "limit", value: String(min(max(limit, 1), 60)))]
        if let project, !project.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            items.append(URLQueryItem(name: "project", value: project))
        }
        var request = try authorizedRequest(path: "/fleet/api/hierarchy", method: "GET", queryItems: items)
        request.timeoutInterval = 35
        let (data, _) = try await performIdempotentGET(request)
        return try Self.decodeJSON(FleetHierarchyResponse.self, from: data)
    }

    public func fleetPortfolio(project: String? = nil, limit: Int = 60) async throws -> FleetPortfolio {
        var items = [URLQueryItem(name: "limit", value: String(min(max(limit, 1), 100)))]
        if let project, !project.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            items.append(URLQueryItem(name: "project", value: project))
        }
        var request = try authorizedRequest(path: "/fleet/api/portfolio", method: "GET", queryItems: items)
        request.timeoutInterval = 35
        let (data, _) = try await performIdempotentGET(request)
        return try Self.decodeJSON(FleetPortfolio.self, from: data)
    }

    public func runDayOneBootstrap() async throws -> DayOneBootstrapResult {
        var request = try authorizedRequest(path: "/fleet/api/bootstrap", method: "POST")
        request.httpBody = Data("{}".utf8)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 60
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(DayOneBootstrapResult.self, from: data)
    }

    public struct DeliveredBrief: Decodable, Sendable {
        public let text: String
        public let deliveredAt: TimeInterval
    }

    public func latestMorningBrief() async throws -> DeliveredBrief? {
        struct Response: Decodable { let brief: DeliveredBrief? }
        let request = try authorizedRequest(path: "/fleet/api/morning-brief", method: "GET")
        let (data, _) = try await performIdempotentGET(request)
        return try Self.decodeJSON(Response.self, from: data).brief
    }

    public func fetchBriefSchedule() async throws -> BriefScheduleConfig {
        var request = try authorizedRequest(path: "/fleet/api/brief-schedule", method: "GET")
        request.timeoutInterval = 20
        let (data, _) = try await performIdempotentGET(request)
        return try Self.decodeJSON(BriefScheduleConfig.self, from: data)
    }

    public func updateBriefSchedule(_ config: BriefScheduleConfig) async throws -> BriefScheduleConfig {
        let slotPayloads: [[String: Any]] = config.slots.map { slot in
            [
                "id": slot.id,
                "dailyAt": slot.dailyAt,
                "enabled": slot.enabled
            ]
        }
        let body: [String: Any] = [
            "enabled": config.enabled,
            "timezone": config.timezone,
            "slots": slotPayloads
        ]
        var request = try authorizedRequest(path: "/fleet/api/brief-schedule", method: "PUT")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 20
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(BriefScheduleConfig.self, from: data)
    }

    public func runBriefNow(slotId: String) async throws -> BriefScheduleRunResponse {
        var request = try authorizedRequest(path: "/fleet/api/brief-schedule/run", method: "POST")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["slotId": slotId])
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 20
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(BriefScheduleRunResponse.self, from: data)
    }

    public func fleetRequests(limit: Int = 250, status: String? = nil) async throws -> FleetOwnerRequestsSnapshot {
        var items = [URLQueryItem(name: "limit", value: String(min(max(limit, 1), 300)))]
        if let status, !status.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            items.append(URLQueryItem(name: "status", value: status.trimmingCharacters(in: .whitespacesAndNewlines)))
        }
        var request = try authorizedRequest(path: "/fleet/api/requests", method: "GET", queryItems: items)
        request.timeoutInterval = 25
        let (data, _) = try await performIdempotentGET(request)
        return try Self.decodeJSON(FleetOwnerRequestsSnapshot.self, from: data)
    }

    public func updateFleetRequestStatus(id: String, status: String) async throws {
        let cleanID = id.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanStatus = status.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanID.isEmpty, !cleanStatus.isEmpty else { throw DaemonError.malformedResponse }
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-_.")
        let encodedID = cleanID.addingPercentEncoding(withAllowedCharacters: allowed) ?? cleanID
        var request = try authorizedRequest(path: "/fleet/api/requests/\(encodedID)/status", method: "POST")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["status": cleanStatus])
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 20
        _ = try await perform(request)
    }

    public func updateProjectMeta(name: String, pinned: Bool? = nil, approvedDone: Bool? = nil) async throws {
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanName.isEmpty else { throw DaemonError.malformedResponse }
        var body: [String: Any] = ["name": cleanName]
        if let pinned { body["pinned"] = pinned }
        if let approvedDone { body["approvedDone"] = approvedDone }
        var request = try authorizedRequest(path: "/fleet/api/projects", method: "POST")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 20
        _ = try await perform(request)
    }

    public func supervisorReasoningEffort(conversationID: String = "main") async throws -> SupervisorReasoningEffortState {
        let items = conversationID == "main" ? [] : [URLQueryItem(name: "conversationId", value: conversationID)]
        var request = try authorizedRequest(path: "/conversations/supervisor/reasoning-effort", method: "GET", queryItems: items)
        request.timeoutInterval = 15
        let (data, _) = try await performIdempotentGET(request)
        return try Self.decodeJSON(SupervisorReasoningEffortState.self, from: data)
    }

    public func setSupervisorReasoningEffort(_ effort: String?, conversationID: String = "main") async throws -> SupervisorReasoningEffortState {
        var body: [String: Any] = [:]
        if let raw = effort?.trimmingCharacters(in: .whitespacesAndNewlines),
           !raw.isEmpty,
           raw.lowercased() != "default",
           raw.lowercased() != "reset",
           raw.lowercased() != "auto" {
            body["effort"] = raw.lowercased()
        } else {
            body["effort"] = NSNull()
        }
        if conversationID != "main" {
            body["conversationId"] = conversationID
        }
        var request = try authorizedRequest(path: "/conversations/supervisor/reasoning-effort", method: "POST")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 20
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(SupervisorReasoningEffortState.self, from: data)
    }

    public func fleetUpsertProject(name: String, theme: String? = nil) async throws {
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanName.isEmpty else { throw DaemonError.malformedResponse }
        var request = try authorizedRequest(path: "/fleet/api/projects", method: "POST")
        var body: [String: Any] = ["name": cleanName]
        if let cleanTheme = theme?.trimmingCharacters(in: .whitespacesAndNewlines), !cleanTheme.isEmpty {
            body["theme"] = cleanTheme
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        _ = try await perform(request)
    }

    public func fleetOrganizeThread(key: String, project: String?, theme: String?) async throws {
        guard Self.isValidFleetThreadKey(key) else {
            throw DaemonError.invalidThreadKey
        }
        var request = try authorizedRequest(path: "/fleet/api/threads/\(key)/organize", method: "POST")
        var body: [String: Any] = [:]
        if let project { body["project"] = project }
        if let theme { body["theme"] = theme }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        _ = try await perform(request)
    }

    public func fleetDispatchGoal(project: String, goal: String, mode: String = "auto", targetKey: String? = nil) async throws -> FleetDispatchGoalResponse {
        var request = try authorizedRequest(path: "/fleet/api/dispatch", method: "POST")
        var body: [String: Any] = [
            "project": project,
            "goal": goal,
            "mode": mode
        ]
        if let targetKey { body["targetKey"] = targetKey }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 90
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(FleetDispatchGoalResponse.self, from: data)
    }

    public func fleetClaimTask(
        taskId: String? = nil,
        title: String? = nil,
        description: String? = nil,
        workspace: String? = nil,
        project: String? = nil,
        subchannel: String? = nil,
        model: String? = nil,
        effort: String? = nil,
        prompt: String? = nil,
        labels: [String] = []
    ) async throws -> FleetTaskClaimResponse {
        var request = try authorizedRequest(path: "/fleet/api/tasks/claim", method: "POST")
        var body: [String: Any] = [:]
        if let taskId, !taskId.isEmpty { body["taskId"] = taskId }
        if let title, !title.isEmpty { body["title"] = title }
        if let description, !description.isEmpty { body["description"] = description }
        if let workspace, !workspace.isEmpty { body["workspace"] = workspace }
        if let project, !project.isEmpty { body["project"] = project }
        if let subchannel, !subchannel.isEmpty { body["subchannel"] = subchannel }
        if let model, !model.isEmpty { body["model"] = model }
        if let effort, !effort.isEmpty { body["effort"] = effort }
        if let prompt, !prompt.isEmpty { body["prompt"] = prompt }
        if !labels.isEmpty { body["labels"] = labels }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 60
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(FleetTaskClaimResponse.self, from: data)
    }

    // MARK: - Supervisor push (docs/superpowers/specs/2026-10-15-ios-supervisor-push-design.md)

    // Hands this phone's relay pass and push key to its own daemon, over the
    // tailnet. The daemon replaces this node's earlier record (re-posting the
    // same pass keeps its activity state). `activities: false` means this
    // phone has no push-to-start token; `alerts: false` that notifications
    // are not allowed. `renew` in the answer means the relay refused this
    // pass (expired, revoked, unknown) and the phone should mint a new one.
    // `approvals: true` says this build shows Approve/Deny approval alerts,
    // and `outcomes: true` that it shows verified-outcome alerts (opening the
    // catch-up); an older daemon ignores both.
    // Keys sorted so a test can assert the body byte for byte.
    public func registerPush(pass: String, key: String, env: String, activities: Bool,
                             alerts: Bool, questions: Bool = true, messages: Bool = true, approvals: Bool = true, outcomes: Bool = true,
                             previews: String = "full", activityMode: String? = nil) async throws -> PushRegistrationResult {
        var request = try authorizedRequest(path: "/mobile/push", method: "POST")
        var body: [String: Any] = ["pass": pass, "key": key, "env": env, "activities": activities, "alerts": alerts, "questions": questions, "messages": messages,
                                   "approvals": approvals, "outcomes": outcomes, "previews": previews]
        if let activityMode, !activityMode.isEmpty {
            body["activityMode"] = activityMode
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let (data, _) = try await perform(request)
        // An older daemon answers `{ ok: true }` only: no renew.
        return (try? JSONDecoder().decode(PushRegistrationResult.self, from: data)) ?? PushRegistrationResult()
    }

    public func unregisterPush() async throws {
        let request = try authorizedRequest(path: "/mobile/push", method: "DELETE")
        _ = try await perform(request)
    }

    public func pushRegistrationStatus() async throws -> PushRegistrationStatus {
        let request = try authorizedRequest(path: "/mobile/push/status", method: "GET")
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(PushRegistrationStatus.self, from: data)
    }

    // `GET /events` -- the long-lived broadcast connection (mobile/PROTOCOL.md
    // §7). Reconnect-with-backoff is the caller's job (see
    // `EventStreamController`): this returns one connection's worth of
    // events and finishes (or throws) when that connection ends.
    public func eventStream() async throws -> AsyncThrowingStream<DaemonEvent, Error> {
        var request = try authorizedRequest(path: "/events", method: "GET")
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        // The daemon pings every 15s; a 60s idle read timeout detects half-open
        // NAT/Tailscale sockets cleanly so EventStreamController recycles them,
        // while `sseSession` keeps healthy streams open all day (86400s).
        request.timeoutInterval = Self.sseReadIdleTimeoutSeconds
        let (bytes, response) = try await Self.bytesCall(request, session: sseSession)
        _ = try validate(response)
        return AsyncThrowingStream { continuation in
            let pump = Task {
                var parser = SSEFrameParser()
                do {
                    for try await line in Self.lines(of: bytes) {
                        if Task.isCancelled { break }
                        if let event = parser.feed(line) {
                            continuation.yield(DaemonEvent.from(name: event.name, data: event.data))
                        }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: DaemonError.transport(error))
                }
            }
            continuation.onTermination = { _ in pump.cancel() }
        }
    }

    // Enrollment happens before any credential exists, so it is static and
    // carries only the one-time code.
    public static func enroll(server: URL, code: String, nodeID: String, nodeToken: String,
                              name: String, session: URLSession = .shared) async throws -> Enrollment {
        let validated = try HostAllowlist.validate(server)
        var request = URLRequest(url: validated.appending(path: "/nodes/enroll/exchange"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "code": code, "platform": "mobile", "nodeId": nodeID, "nodeToken": nodeToken, "name": name
        ])
        let (data, response) = try await networkCall(request, session: session)
        guard let http = response as? HTTPURLResponse else { throw DaemonError.malformedResponse }
        switch http.statusCode {
        case 200: return try decodeJSON(Enrollment.self, from: data)
        // 403 belongs here for the same reason it does on every other route: it
        // means the node id and credential disagree, not that the server broke.
        // This switch omitted it while `validate` included it, so an enrolling
        // phone reported a 403 as a server fault. Android maps all three.
        case 401, 403, 429: throw DaemonError.unauthorized
        case 409: throw DaemonError.conflict
        default: throw DaemonError.server(http.statusCode, parseServerErrorMessage(from: data))
        }
    }

    // Nudges an open desktop OpenAGI app on the target host to display its
    // native "Connect a phone" window with a fresh 6-digit code. Never returns
    // any credential or code over HTTP.
    public static func requestPairingPrompt(
        server: URL,
        deviceName: String,
        session: URLSession = .shared
    ) async throws {
        let validated = try HostAllowlist.validate(server)
        var request = URLRequest(url: validated.appending(path: "/nodes/enroll/prompt"))
        request.httpMethod = "POST"
        request.timeoutInterval = 10
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["deviceName": deviceName])
        let (data, response) = try await networkCall(request, session: session)
        guard let http = response as? HTTPURLResponse else { throw DaemonError.malformedResponse }
        switch http.statusCode {
        case 200...299: return
        case 404: throw DaemonError.notFound
        case 429: throw DaemonError.conflict
        case 401, 403: throw DaemonError.unauthorized
        default: throw DaemonError.server(http.statusCode, parseServerErrorMessage(from: data))
        }
    }

    // `URL.appending(path:)` percent-encodes its argument as a single path
    // component -- a literal "?status=pending" passed as `path` becomes the
    // literal characters "%3Fstatus=pending" in the URL's path, never a real
    // query string. `queryItems` goes through `URLComponents` instead, which
    // is the only way to get an actual `?a=b&c=d` on the request.
    func authorizedRequest(path: String, method: String, queryItems: [URLQueryItem] = []) throws -> URLRequest {
        let base = try HostAllowlist.validate(server)
        var url = base.appending(path: path)
        if !queryItems.isEmpty {
            guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
                throw DaemonError.malformedResponse
            }
            components.queryItems = queryItems
            components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
            guard let composed = components.url else { throw DaemonError.malformedResponse }
            url = composed
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(nodeID, forHTTPHeaderField: "X-OpenAGI-Node-ID")
        request.setValue("openagi-ios", forHTTPHeaderField: "X-OpenAGI-Client")
        request.setValue(TimeZone.current.identifier, forHTTPHeaderField: "X-OpenAGI-Timezone")
        request.timeoutInterval = 12
        return request
    }

    public nonisolated static func shouldRetryTransientGET(_ error: Error) -> Bool {
        if case let DaemonError.transport(underlying) = error {
            return shouldRetryTransientGET(underlying)
        }
        guard let urlError = error as? URLError else { return false }
        switch urlError.code {
        case .networkConnectionLost, .timedOut, .cannotConnectToHost, .notConnectedToInternet, .dnsLookupFailed:
            return true
        default:
            return false
        }
    }

    private func performIdempotentGET(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        assert(request.httpMethod?.uppercased() == "GET", "performIdempotentGET must only be used for GET requests")
        do {
            return try await perform(request)
        } catch {
            guard !Task.isCancelled, Self.shouldRetryTransientGET(error) else { throw error }
            try await Task.sleep(nanoseconds: Self.transientGETRetryDelayNanoseconds)
            try Task.checkCancellation()
            return try await perform(request)
        }
    }

    func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await Self.networkCall(request, session: session)
        let http = try validate(response, data: data)
        return (data, http)
    }

    // A dropped connection, timeout, DNS failure, or TLS error throws a raw
    // URLError from URLSession — never let that escape untyped, since every
    // caller pattern-matches on DaemonError.
    private static func networkCall(_ request: URLRequest, session: URLSession) async throws -> (Data, URLResponse) {
        do {
            return try await session.data(for: request)
        } catch let error as DaemonError {
            throw error
        } catch {
            throw DaemonError.transport(error)
        }
    }

    // `URLSession.AsyncBytes.lines` never yielded a single line against
    // either this SDK's stubbed *or* real streaming responses in this
    // project's testing (verified live: the raw byte sequence underneath it
    // delivers every byte correctly -- `for try await _ in bytes` counted
    // the full response -- but `.lines` produced nothing). Splitting the
    // byte sequence into lines by hand sidesteps whatever that gap is, and
    // is simple enough to trust: accumulate until `\n`, drop a trailing
    // `\r`, decode as UTF-8, repeat.
    private static func lines(of bytes: URLSession.AsyncBytes) -> AsyncThrowingStream<String, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                var buffer: [UInt8] = []
                do {
                    for try await byte in bytes {
                        if Task.isCancelled { break }
                        if byte == 0x0A {
                            if buffer.last == 0x0D { buffer.removeLast() }
                            continuation.yield(String(decoding: buffer, as: UTF8.self))
                            buffer.removeAll(keepingCapacity: true)
                        } else {
                            buffer.append(byte)
                        }
                    }
                    if !buffer.isEmpty { continuation.yield(String(decoding: buffer, as: UTF8.self)) }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    // A bounded read of a byte sequence into a `String` -- used only to peek
    // at a non-2xx response's small JSON error body before deciding which
    // `DaemonError` it maps to. Never used on a 2xx stream, which can run
    // for minutes and must not be buffered into memory like this.
    private static func collectText(_ bytes: URLSession.AsyncBytes, byteLimit: Int) async throws -> String {
        var buffer: [UInt8] = []
        buffer.reserveCapacity(byteLimit)
        for try await byte in bytes {
            buffer.append(byte)
            if buffer.count >= byteLimit { break }
        }
        return String(decoding: buffer, as: UTF8.self)
    }

    // A dropped connection, timeout, DNS failure, or TLS error throws a raw
    // URLError here too -- same contract as `networkCall` above, just for
    // the streaming bytes API instead of `data(for:)`.
    private static func bytesCall(_ request: URLRequest, session: URLSession) async throws -> (URLSession.AsyncBytes, URLResponse) {
        do {
            return try await session.bytes(for: request)
        } catch let error as DaemonError {
            throw error
        } catch {
            throw DaemonError.transport(error)
        }
    }

    // The daemon's own dates round-trip through fractional-second ISO-8601
    // (see ProtocolDecoder); this is the encode-side counterpart for the
    // `[String: Any]` request bodies this file builds by hand, which
    // JSONEncoder's `.iso8601` strategy can't reach into.
    private static func isoString(_ date: Date) -> String {
        CachedISO8601Parser.format(date)
    }

    nonisolated static func decodeJSON<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try ProtocolDecoder.json.decode(type, from: data)
        } catch let error as DaemonError {
            throw error
        } catch {
            throw DaemonError.malformedResponse
        }
    }

    static func parseServerErrorMessage(from data: Data?) -> String? {
        guard let data, !data.isEmpty else { return nil }
        if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let candidates: [String?] = [
                json["message"] as? String,
                json["detail"] as? String,
                json["error"] as? String,
                json["reason"] as? String
            ]
            for raw in candidates {
                if let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
                    return trimmed
                }
            }
            if let errObj = json["error"] as? [String: Any] {
                for key in ["message", "detail", "code"] {
                    if let raw = errObj[key] as? String {
                        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !trimmed.isEmpty { return trimmed }
                    }
                }
            }
        }
        return nil
    }

    @discardableResult
    private func validate(_ response: URLResponse, data: Data? = nil) throws -> HTTPURLResponse {
        guard let http = response as? HTTPURLResponse else { throw DaemonError.malformedResponse }
        if [502, 508].contains(http.statusCode), let data,
           let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let code = body["error"] as? String, let issue = MainConnectionIssue(rawValue: code) {
            throw DaemonError.mainConnection(issue)
        }
        switch http.statusCode {
        case 200...299, 304: return http
        // 403 specifically means the bearer token doesn't match the
        // X-OpenAGI-Node-ID header's node (a scoping mismatch), not an
        // expired/invalid token — but a mobile client can't do anything
        // different for one versus the other, so both surface as
        // .unauthorized. Don't write UI copy on a 403 that claims "your
        // token expired"; it may not have.
        case 401, 403: throw DaemonError.unauthorized
        case 404: throw DaemonError.notFound
        case 409: throw DaemonError.conflict
        default: throw DaemonError.server(http.statusCode, Self.parseServerErrorMessage(from: data))
        }
    }
}

// The phone's workspace screens. Same credential as everything else; the
// daemon allows a phone node exactly these routes (src/mobile-node.js).
extension DaemonClient {
    private struct IntegrationList: Decodable { let integrations: [TaskIntegration] }

    public func taskIntegrations() async throws -> [TaskIntegration] {
        try await json(IntegrationList.self, path: "/workspace/integrations", method: "GET").integrations
    }

    public func updateTaskIntegration(id: String, apiKey: String?) async throws -> [TaskIntegration] {
        guard ["linear", "buildbetter"].contains(id) else { throw DaemonError.notFound }
        let body = try apiKey.map { try JSONSerialization.data(withJSONObject: ["apiKey": $0]) }
        return try await json(IntegrationList.self, path: "/workspace/integrations/\(id)",
                              method: apiKey == nil ? "DELETE" : "PUT", body: body).integrations
    }

    public func syncTaskIntegration(id: String) async throws -> TaskIntegrationSync {
        guard ["linear", "buildbetter"].contains(id) else { throw DaemonError.notFound }
        return try await json(TaskIntegrationSync.self, path: "/workspace/integrations/\(id)/sync", method: "POST",
                              body: Data("{}".utf8), timeout: 600)
    }

    private struct Wrapped<T: Decodable>: Decodable { let skills: T?; let jobs: T? }

    public func modelSettings(catalog: Bool = false) async throws -> ModelSettings {
        let items = catalog ? [URLQueryItem(name: "catalog", value: "1")] : []
        let request = try authorizedRequest(path: "/settings/models", method: "GET", queryItems: items)
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(ModelSettings.self, from: data)
    }

    public func updateModelSettings(_ update: ModelSettingsUpdate) async throws -> ModelSettings {
        try await json(ModelSettings.self, path: "/settings/models", method: "POST", body: try ProtocolDecoder.jsonEncoder.encode(update), timeout: 20)
    }

    public func testModel() async throws -> ModelTestResult {
        try await json(ModelTestResult.self, path: "/settings/models/test", method: "POST", body: Data("{}".utf8), timeout: 45)
    }

    public func budget() async throws -> BudgetStatus {
        try await performBudgetRequest(BudgetStatus.self, path: "/budget", method: "GET")
    }

    public func updateBudget(_ update: BudgetUpdate) async throws -> BudgetStatus {
        try await performBudgetRequest(BudgetStatus.self, path: "/budget", method: "POST", body: try ProtocolDecoder.jsonEncoder.encode(update), timeout: 20)
    }

    private func performBudgetRequest<T: Decodable>(_ type: T.Type, path: String, method: String, body: Data? = nil, timeout: TimeInterval? = nil) async throws -> T {
        do {
            return try await json(type, path: path, method: method, body: body, timeout: timeout)
        } catch DaemonError.unauthorized {
            // A main server running OpenAGI v0.0.83 or earlier rejects `/budget`
            // at the mobile scope gate (401/403) even when this phone's pairing
            // is healthy. Prove pairing health via heartbeat and report `.notFound`
            // so the UI asks to update main instead of blaming connectivity.
            try await heartbeat()
            throw DaemonError.notFound
        } catch DaemonError.mainConnection(.authorizationRequired) {
            // Same case when routed through a worker (`routeMainData` maps an
            // older main's 401/403 on `/budget` to 502 `main-pairing-required`).
            if (try? await heartbeat()) != nil {
                throw DaemonError.notFound
            }
            throw DaemonError.mainConnection(.authorizationRequired)
        }
    }

    public func persona() async throws -> PersonaDocument {
        try await json(PersonaDocument.self, path: "/workspace/persona", method: "GET")
    }

    public func savePersona(markdown: String) async throws -> PersonaDocument {
        let body = try JSONSerialization.data(withJSONObject: ["markdown": markdown])
        return try await json(PersonaDocument.self, path: "/workspace/persona", method: "PUT", body: body)
    }

    public func skills() async throws -> [SkillSummary] {
        try await json(Wrapped<[SkillSummary]>.self, path: "/workspace/skills", method: "GET").skills ?? []
    }

    public func skill(named name: String) async throws -> SkillDetail {
        try await json(SkillDetail.self, path: "/workspace/skills/\(name)", method: "GET")
    }

    public func saveSkill(name: String, description: String, instructions: String) async throws -> SkillDetail {
        let body = try JSONSerialization.data(withJSONObject: ["description": description, "instructions": instructions])
        return try await json(SkillDetail.self, path: "/workspace/skills/\(name)", method: "PUT", body: body)
    }

    public func deleteSkill(name: String) async throws {
        _ = try await perform(try authorizedRequest(path: "/workspace/skills/\(name)", method: "DELETE"))
    }

    public func scheduledJobs() async throws -> [ScheduledJob] {
        try await json(Wrapped<[ScheduledJob]>.self, path: "/workspace/jobs", method: "GET").jobs ?? []
    }

    public func setJob(id: String, enabled: Bool) async throws {
        let body = try JSONSerialization.data(withJSONObject: ["enabled": enabled])
        var request = try authorizedRequest(path: "/workspace/jobs/\(id)", method: "POST")
        request.httpBody = body
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        _ = try await perform(request)
    }

    // The offline copy: a snapshot of this daemon's agent, passed to the
    // phone's own daemon untouched, and what the phone did offline.
    public func mirrorSnapshot() async throws -> Data {
        var request = try authorizedRequest(path: "/mobile/mirror", method: "GET")
        request.timeoutInterval = 60
        return try await perform(request).0
    }

    public func sendOfflineWork(_ work: Data) async throws {
        var request = try authorizedRequest(path: "/mobile/offline-import", method: "POST")
        request.httpBody = work
        request.timeoutInterval = 60
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        _ = try await perform(request)
    }

    // Sign in with ChatGPT: the daemon owns the OAuth exchange.
    public func startChatGPTSignIn() async throws -> URL {
        struct Started: Decodable { let authorizeUrl: String }
        let body = try JSONSerialization.data(withJSONObject: ["returnTo": "openagi"])
        let started = try await json(Started.self, path: "/auth/chatgpt/start", method: "POST", body: body)
        guard let url = URL(string: started.authorizeUrl), url.scheme == "https" else { throw DaemonError.malformedResponse }
        return url
    }

    public func signOutChatGPT() async throws {
        var request = try authorizedRequest(path: "/auth/chatgpt/signout", method: "POST")
        request.httpBody = Data("{}".utf8)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        _ = try await perform(request)
    }

    private func json<T: Decodable>(_ type: T.Type, path: String, method: String, body: Data? = nil, timeout: TimeInterval? = nil) async throws -> T {
        var request = try authorizedRequest(path: path, method: method)
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if let timeout { request.timeoutInterval = timeout }
        let (data, _) = try await perform(request)
        return try Self.decodeJSON(type, from: data)
    }
}

// The hub refused a queue change (mobile/PROTOCOL.md §3.1): "held",
// "conflict", "already_sent", "already_removed", "queue_full", ...
public struct HubQueueRefused: Error, Equatable, Sendable {
    public let code: String
    public let message: String?
    public var displayMessage: String { HubQueueRefusal.message(code: code, fallback: message) }
}
