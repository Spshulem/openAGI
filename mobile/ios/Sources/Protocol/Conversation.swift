import Foundation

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
    public let tools: [ConversationTool]?

    public init(id: String, role: Role, text: String, at: Date, sourceNodeId: String? = nil, sourceName: String? = nil,
                attachments: [ChatAttachment]? = nil, requestId: String? = nil, status: String? = nil,
                tools: [ConversationTool]? = nil) {
        self.id = id
        self.role = role
        self.text = text
        self.at = at
        self.sourceNodeId = sourceNodeId
        self.sourceName = sourceName
        self.attachments = attachments
        self.requestId = requestId
        self.status = status
        self.tools = tools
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
