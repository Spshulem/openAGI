import Foundation

/// A conversation's unsent draft and reply target, kept across an app
/// relaunch so reopening the Supervisor chat continues where it was left:
/// the same half-typed message, about the same decision or coding thread.
/// Text only; attached images are not written here. One entry per pairing
/// and conversation, so Chat and Supervisor never share a draft.
public struct ChatComposerState: Codable, Equatable, Sendable {
    public var draft: String
    public var focusedCardID: String?
    public var focusedThreadKey: String?
    public var selectedCardID: String?
    /// What each recent turn was about, by turn id, newest last. A resend
    /// after a relaunch (same turn id) goes about the same item, so the hub
    /// sees the same message rather than a conflicting one. Optional, so
    /// files written before it decode.
    public var turns: [TurnFocus]?

    public struct TurnFocus: Codable, Equatable, Sendable {
        public var requestID: String
        public var cardID: String?
        public var threadKey: String?

        public init(requestID: String, cardID: String?, threadKey: String?) {
            self.requestID = requestID
            self.cardID = cardID
            self.threadKey = threadKey
        }
    }

    /// Turns remembered; older ones are long past any resend.
    public static let maxTurns = 30

    public init(draft: String = "", focusedCardID: String? = nil, focusedThreadKey: String? = nil, selectedCardID: String? = nil,
                turns: [TurnFocus]? = nil) {
        self.draft = draft
        self.focusedCardID = focusedCardID
        self.focusedThreadKey = focusedThreadKey
        self.selectedCardID = selectedCardID
        self.turns = turns
    }

    /// `turns` with this turn's focus recorded (replacing an earlier entry
    /// for the same id), bounded to `maxTurns`.
    public static func recording(_ turn: TurnFocus, in turns: [TurnFocus]) -> [TurnFocus] {
        var next = turns.filter { $0.requestID != turn.requestID }
        next.append(turn)
        return Array(next.suffix(maxTurns))
    }

    /// Drafts beyond this are cut when saved (the hub takes 64 KiB).
    public static let maxDraftCharacters = 16_000

    public var isEmpty: Bool {
        draft.isEmpty && focusedCardID == nil && focusedThreadKey == nil && selectedCardID == nil && (turns ?? []).isEmpty
    }

    /// What to write: nil when there is nothing to keep (the file is then
    /// removed). Long drafts are cut to `maxDraftCharacters`.
    public func encoded() -> Data? {
        var bounded = self
        if bounded.draft.count > Self.maxDraftCharacters { bounded.draft = String(bounded.draft.prefix(Self.maxDraftCharacters)) }
        guard !bounded.isEmpty else { return nil }
        return try? JSONEncoder().encode(bounded)
    }

    /// A torn or foreign file reads as nothing saved.
    public static func decode(_ data: Data?) -> ChatComposerState? {
        guard let data else { return nil }
        return try? JSONDecoder().decode(ChatComposerState.self, from: data)
    }
}
