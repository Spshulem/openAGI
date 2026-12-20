import Foundation

// `POST /message` with `Accept: text/event-stream` streams its reply
// directly on that same response -- a different mechanism from the
// always-on `GET /events` broadcast (src/hosted-interface.js's
// `streamLocalMessage`; its own comment is explicit that these delta frames
// "are not broadcast on /events"). mobile/PROTOCOL.md and mobile/FEATURES.md
// describe `POST /message` and `GET /events` as the two allowlisted routes
// without spelling out that the streamed reply rides on the POST itself;
// this client follows the daemon's actual source, not that ambiguity. See
// the phase report for the full note.
public struct ChatStatusFrame: Codable, Sendable, Equatable {
    public let stage: String
    public let sessionId: String?
    // The tool a hop is running ("fleet_status"), when the stage is one.
    public let tool: String?

    public init(stage: String, sessionId: String? = nil, tool: String? = nil) {
        self.stage = stage
        self.sessionId = sessionId
        self.tool = tool
    }

    // Plain words for what the agent is doing, shown while a reply streams:
    // the tool it is running, else its stage. Matches Android's
    // chatActivityLabel.
    public var activityLabel: String? {
        if let tool = tool?.trimmingCharacters(in: .whitespacesAndNewlines), !tool.isEmpty {
            return "Using " + tool.replacingOccurrences(of: "_", with: " ")
        }
        let stage = stage.trimmingCharacters(in: .whitespacesAndNewlines)
        switch stage {
        case "": return nil
        // Every model hop reports `model`, and a queued local turn `queued`:
        // say what the person sees, not the pipeline's stage name.
        case "routing", "queued": return "Getting started"
        case "thinking", "model": return "Thinking"
        case "saving": return "Saving"
        default:
            let words = stage.replacingOccurrences(of: "-", with: " ")
            return words.prefix(1).uppercased() + words.dropFirst()
        }
    }
}

public struct ChatSessionFrame: Codable, Sendable, Equatable {
    public let id: String
    public let messageCount: Int?
}

// `reset == true` means this delta starts a new tool hop and replaces
// whatever text had accumulated for the turn so far, rather than appending.
public struct ChatDeltaFrame: Codable, Sendable, Equatable {
    public let text: String
    public let reset: Bool
    public let sessionId: String?
}

public struct ChatFinalFrame: Codable, Sendable, Equatable {
    public let reply: String?
    public let session: ChatSessionFrame?
    public let dispatchedAgents: [DispatchedAgentRef]?
    public let media: [InlineVisualItem]?
    public let decisionCards: [DecisionCardItem]?

    public init(
        reply: String?,
        session: ChatSessionFrame? = nil,
        dispatchedAgents: [DispatchedAgentRef]? = nil,
        media: [InlineVisualItem]? = nil,
        decisionCards: [DecisionCardItem]? = nil
    ) {
        self.reply = reply
        self.session = session
        self.dispatchedAgents = dispatchedAgents
        self.media = media
        self.decisionCards = decisionCards
    }

    private enum CodingKeys: String, CodingKey {
        case reply, session, dispatchedAgents, media
        case decisionCards
        case decisionCardsSnake = "decision_cards"
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        reply = try? c.decodeIfPresent(String.self, forKey: .reply)
        session = try? c.decodeIfPresent(ChatSessionFrame.self, forKey: .session)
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
        try c.encodeIfPresent(reply, forKey: .reply)
        try c.encodeIfPresent(session, forKey: .session)
        try c.encodeIfPresent(dispatchedAgents, forKey: .dispatchedAgents)
        try c.encodeIfPresent(media, forKey: .media)
        try c.encodeIfPresent(decisionCards, forKey: .decisionCards)
    }
}

public struct ChatFailureFrame: Codable, Sendable, Equatable {
    public let code: String?
    public let error: String?
    public let sessionId: String?
}

public enum ChatEvent: Sendable, Equatable {
    case status(ChatStatusFrame)
    case session(ChatSessionFrame)
    case delta(ChatDeltaFrame)
    case final(ChatFinalFrame)
    case failure(ChatFailureFrame)

    // "heartbeat" (a keep-alive while a turn is outstanding) and anything
    // else this daemon might one day add both decode to nil: there is
    // nothing for the chat UI to do with them.
    public static func decode(_ event: SSEEvent) -> ChatEvent? {
        guard let data = event.data.data(using: .utf8) else { return nil }
        switch event.name {
        case "status":
            return (try? ProtocolDecoder.json.decode(ChatStatusFrame.self, from: data)).map(ChatEvent.status)
        case "session":
            return (try? ProtocolDecoder.json.decode(ChatSessionFrame.self, from: data)).map(ChatEvent.session)
        case "delta":
            return (try? ProtocolDecoder.json.decode(ChatDeltaFrame.self, from: data)).map(ChatEvent.delta)
        case "final":
            return (try? ProtocolDecoder.json.decode(ChatFinalFrame.self, from: data)).map(ChatEvent.final)
        case "failure":
            return (try? ProtocolDecoder.json.decode(ChatFailureFrame.self, from: data)).map(ChatEvent.failure)
        default:
            return nil
        }
    }
}
