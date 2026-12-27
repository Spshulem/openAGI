import CryptoKit
import Foundation

// The end-to-end envelope every supervisor push carries
// (docs/superpowers/specs/2026-10-15-ios-supervisor-push-design.md, "Envelope").
// The daemon seals with the 32-byte key this phone generated; the relay and
// APNs only ever see the wire string. Compiled into the app, the widget
// extension (Live Activity) and the notification service extension, so it
// depends on Foundation and CryptoKit only.
//
// Wire: `v1.<base64url(nonce)>.<base64url(ciphertext || tag)>`, AES-256-GCM,
// 12-byte nonce, 16-byte tag, AAD `openagi-push:v1:<kind>`. The AAD binds the
// kind, so an activity payload can never be replayed as an alert, nor a
// question alert as an approval.
public enum PushKind: String, Sendable {
    case activity, alert, approval
}

public enum PushEnvelopeError: Error, Equatable {
    case malformed
    case badKey
    case authenticationFailed
}

public enum PushEnvelope {
    static let version = "v1"
    static let nonceSize = 12
    static let tagSize = 16
    public static let keySize = 32

    public static func aad(_ kind: PushKind) -> Data {
        Data("openagi-push:v1:\(kind.rawValue)".utf8)
    }

    public static func open(_ wire: String, key: Data, kind: PushKind) throws -> Data {
        guard key.count == keySize else { throw PushEnvelopeError.badKey }
        let parts = wire.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == version,
              let nonceData = Data(base64URLEncoded: String(parts[1])), nonceData.count == nonceSize,
              let sealed = Data(base64URLEncoded: String(parts[2])), sealed.count >= tagSize
        else { throw PushEnvelopeError.malformed }
        do {
            let box = try AES.GCM.SealedBox(
                nonce: AES.GCM.Nonce(data: nonceData),
                ciphertext: sealed.prefix(sealed.count - tagSize),
                tag: sealed.suffix(tagSize)
            )
            return try AES.GCM.open(box, using: SymmetricKey(data: key), authenticating: aad(kind))
        } catch {
            throw PushEnvelopeError.authenticationFailed
        }
    }

    // The daemon is the only real sealer; this exists so tests can build
    // envelopes (and tampered ones) without a Node round-trip.
    public static func seal(_ plaintext: Data, key: Data, kind: PushKind, nonce: Data? = nil) throws -> String {
        guard key.count == keySize else { throw PushEnvelopeError.badKey }
        let gcmNonce = try nonce.map { try AES.GCM.Nonce(data: $0) } ?? AES.GCM.Nonce()
        let box = try AES.GCM.seal(plaintext, using: SymmetricKey(data: key), nonce: gcmNonce, authenticating: aad(kind))
        let nonceData = Data(gcmNonce)
        return "\(version).\(nonceData.base64URLEncodedString()).\((box.ciphertext + box.tag).base64URLEncodedString())"
    }

    public static func decode<T: Decodable>(_ type: T.Type, from wire: String, key: Data, kind: PushKind) throws -> T {
        let plaintext = try open(wire, key: key, kind: kind)
        do {
            return try JSONDecoder().decode(type, from: plaintext)
        } catch {
            throw PushEnvelopeError.malformed
        }
    }
}

// MARK: - Plaintexts

// Kind `activity`. Dates stay ISO-8601 strings on the wire and are parsed on
// read, so one odd timestamp blanks one "since", never the whole activity.
public struct SupervisorActivityPlaintext: Codable, Sendable, Equatable {
    public struct Counts: Codable, Sendable, Equatable {
        public var you: Int
        public var working: Int
        public var waiting: Int
        public var blocked: Int
        /// Of `waiting`, the sessions waiting on CI. Absent from an older hub.
        public var ci: Int

        public init(you: Int = 0, working: Int = 0, waiting: Int = 0, blocked: Int = 0, ci: Int = 0) {
            self.you = you
            self.working = working
            self.waiting = waiting
            self.blocked = blocked
            self.ci = max(0, min(waiting, ci))
        }

        private enum CodingKeys: String, CodingKey { case you, working, waiting, blocked, ci }

        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            you = (try? c.decodeIfPresent(Int.self, forKey: .you)) ?? 0
            working = (try? c.decodeIfPresent(Int.self, forKey: .working)) ?? 0
            waiting = (try? c.decodeIfPresent(Int.self, forKey: .waiting)) ?? 0
            blocked = (try? c.decodeIfPresent(Int.self, forKey: .blocked)) ?? 0
            ci = max(0, min(waiting, (try? c.decodeIfPresent(Int.self, forKey: .ci)) ?? 0))
        }
    }

    public struct Row: Codable, Sendable, Equatable, Identifiable {
        public var key: String
        public var title: String
        // `you` | `blocked` | `working` | `waiting`.
        public var group: String
        public var waitingOn: String?
        public var since: String?
        public var project: String?
        public var step: String?
        public var harness: String?
        public var questionId: String?
        public var progressDone: Int?
        public var progressTotal: Int?
        public var cardId: String?
        public var primaryLabel: String?
        public var primaryOp: String?
        public var primaryValue: String?
        public var canQuickAct: Bool?

        private static let placeholderDetails: Set<String> = [
            "your answer", "owner", "waiting", "needs you", "review", "answer", "pending"
        ]

        public static func meaningfulDetail(_ raw: String?) -> String? {
            guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !trimmed.isEmpty else { return nil }
            if placeholderDetails.contains(trimmed.lowercased()) { return nil }
            return trimmed
        }

        public var id: String { key }
        public var sinceDate: Date? { since.flatMap(PushDates.parse) }
        public var detailLine: String? {
            if let s = Self.meaningfulDetail(step) { return s }
            if let w = Self.meaningfulDetail(waitingOn) { return w }
            return nil
        }

        public init(
            key: String,
            title: String,
            group: String,
            waitingOn: String? = nil,
            since: String? = nil,
            project: String? = nil,
            step: String? = nil,
            harness: String? = nil,
            questionId: String? = nil,
            progressDone: Int? = nil,
            progressTotal: Int? = nil,
            cardId: String? = nil,
            primaryLabel: String? = nil,
            primaryOp: String? = nil,
            primaryValue: String? = nil,
            canQuickAct: Bool? = nil
        ) {
            self.key = key
            self.title = title
            self.group = group
            self.waitingOn = waitingOn
            self.since = since
            self.project = project
            self.step = step
            self.harness = harness
            self.questionId = questionId
            self.progressDone = progressDone
            self.progressTotal = progressTotal
            self.cardId = cardId
            self.primaryLabel = primaryLabel
            self.primaryOp = primaryOp
            self.primaryValue = primaryValue
            self.canQuickAct = canQuickAct
        }
    }

    public var at: String?
    public var counts: Counts
    public var rows: [Row]
    public var observedAt: String?
    public var partial: Bool
    public var headline: String?
    public var topQuestionId: String?
    public var topThreadKey: String?

    public var atDate: Date? { at.flatMap(PushDates.parse) }
    public var observedDate: Date? { observedAt.flatMap(PushDates.parse) }

    public var displayHeadline: String {
        if counts.you > 0 { return "Needs you" }
        if counts.blocked > 0 { return "Blocked" }
        if counts.working > 0 { return "Working" }
        if counts.waiting > 0 { return "Waiting" }
        if let h = headline?.trimmingCharacters(in: .whitespacesAndNewlines), !h.isEmpty { return h }
        return "Agent sessions"
    }

    public init(
        at: String? = nil,
        counts: Counts = Counts(),
        rows: [Row] = [],
        observedAt: String? = nil,
        partial: Bool = false,
        headline: String? = nil,
        topQuestionId: String? = nil,
        topThreadKey: String? = nil
    ) {
        self.at = at
        self.counts = counts
        self.rows = rows
        self.observedAt = observedAt ?? at
        self.partial = partial
        self.headline = headline
        self.topQuestionId = topQuestionId
        self.topThreadKey = topThreadKey
    }

    private enum CodingKeys: String, CodingKey {
        case at, counts, rows, observedAt, partial, headline, topQuestionId, topThreadKey
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        at = try? c.decodeIfPresent(String.self, forKey: .at)
        counts = (try? c.decodeIfPresent(Counts.self, forKey: .counts)) ?? Counts()
        rows = Array(((try? c.decodeIfPresent([Row].self, forKey: .rows)) ?? []).prefix(3))
        // Old daemons sent only `at`. An explicit null from a new daemon
        // means no source scan exists, rather than a fresh observation.
        observedAt = c.contains(.observedAt) ? (try? c.decodeIfPresent(String.self, forKey: .observedAt)) : at
        partial = (try? c.decodeIfPresent(Bool.self, forKey: .partial)) ?? false
        headline = try? c.decodeIfPresent(String.self, forKey: .headline)
        topQuestionId = try? c.decodeIfPresent(String.self, forKey: .topQuestionId)
        topThreadKey = try? c.decodeIfPresent(String.self, forKey: .topThreadKey)
    }
}

extension SupervisorActivityPlaintext {
    // What the Live Activity draws from its sealed content state. nil (no
    // key, another pairing's key, tampered) shows the fallback line instead.
    public static func open(sealed: String, key: Data?) -> SupervisorActivityPlaintext? {
        guard let key else { return nil }
        return try? PushEnvelope.decode(SupervisorActivityPlaintext.self, from: sealed, key: key, kind: .activity)
    }

    public static let unreadableLine = "Open OpenAGI to refresh"

    // "1 needs you · 2 working · 1 waiting", zero counts left out.
    public var countsLine: String {
        let parts = [
            counts.you > 0 ? "\(counts.you) needs you" : nil,
            counts.blocked > 0 ? "\(counts.blocked) blocked" : nil,
            counts.working > 0 ? "\(counts.working) working" : nil,
            counts.ci > 0 ? "\(counts.ci) in CI" : nil,
            counts.waiting - counts.ci > 0 ? "\(counts.waiting - counts.ci) waiting" : nil
        ].compactMap { $0 }
        return parts.isEmpty ? "Nothing running" : parts.joined(separator: " · ")
    }

    public func isOutdated(now: Date = Date()) -> Bool {
        guard let observedDate else { return true }
        return now.timeIntervalSince(observedDate) >= 30 * 60
    }
}

// Kind `alert`.
public struct SupervisorAlertPlaintext: Codable, Sendable, Equatable {
    public var questionId: String
    public var title: String?
    public var body: String?
    public var options: [String]
    public var threadKey: String?
    // The answer route takes typed text for this question (a Reply field).
    // Absent from older daemons: no field.
    public var canReply: Bool

    public init(questionId: String, title: String? = nil, body: String? = nil, options: [String] = [], threadKey: String? = nil,
                canReply: Bool = false) {
        self.questionId = questionId
        self.title = title
        self.body = body
        self.options = options
        self.threadKey = threadKey
        self.canReply = canReply
    }

    private enum CodingKeys: String, CodingKey { case questionId, title, body, options, threadKey, canReply }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        questionId = try c.decode(String.self, forKey: .questionId)
        title = try? c.decodeIfPresent(String.self, forKey: .title)
        body = try? c.decodeIfPresent(String.self, forKey: .body)
        options = (try? c.decodeIfPresent([String].self, forKey: .options)) ?? []
        threadKey = try? c.decodeIfPresent(String.self, forKey: .threadKey)
        canReply = (try? c.decodeIfPresent(Bool.self, forKey: .canReply)) ?? false
    }
}

// Kind `approval`: a pending action waiting on the owner. Display text only;
// Approve and Deny go through the authenticated approve/deny routes.
public struct ApprovalAlertPlaintext: Codable, Sendable, Equatable {
    public var actionId: String
    public var summary: String?
    // The spoken "yes NN" code, when the card has one.
    public var code: String?

    public init(actionId: String, summary: String? = nil, code: String? = nil) {
        self.actionId = actionId
        self.summary = summary
        self.code = code
    }

    private enum CodingKeys: String, CodingKey { case actionId, summary, code }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        actionId = try c.decode(String.self, forKey: .actionId)
        summary = try? c.decodeIfPresent(String.self, forKey: .summary)
        code = try? c.decodeIfPresent(String.self, forKey: .code)
    }
}

enum PushDates {
    private static let lock = NSLock()
    nonisolated(unsafe) private static let fractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    nonisolated(unsafe) private static let plain: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    static func parse(_ raw: String) -> Date? {
        guard !raw.isEmpty else { return nil }
        lock.lock()
        defer { lock.unlock() }
        return fractional.date(from: raw) ?? plain.date(from: raw)
    }
}

// MARK: - base64url (RFC 4648 §5, no padding)

extension Data {
    public init?(base64URLEncoded string: String) {
        guard !string.contains("="), !string.contains("+"), !string.contains("/") else { return nil }
        var base64 = string.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let remainder = base64.count % 4
        if remainder == 1 { return nil }
        if remainder > 0 { base64 += String(repeating: "=", count: 4 - remainder) }
        self.init(base64Encoded: base64)
    }

    public func base64URLEncodedString() -> String {
        base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
